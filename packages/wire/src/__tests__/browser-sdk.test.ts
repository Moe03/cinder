// The browser build of the official `firebase/firestore` (WebChannel for Listen and Write, XHR REST for the rest) in
// a real headless Chromium, against the Firestore emulator and against cinder, connected the same way
// (connectFirestoreEmulator) from a page on its own origin. Every scenario of the shared corpus records what the SDK
// returned on both and the records must be identical; then forced long polling, IndexedDB persistence across page
// loads with resumed listeners, and policies with firebase/auth ID tokens. Skips without the emulator
// (WIRE_EMULATOR_HOST), Postgres or a Chromium (CINDER_TEST_CHROMIUM or the Playwright cache).
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import type { Page } from "playwright-core";
import { pgGate } from "@cinderdb/core/testing";
import { startCinder, type Cinder } from "./harness";
import { startAuthCinder, type AuthCinder } from "./auth-harness";
import { emulatorUp, EMULATOR_HOST } from "./parity/backends";
import { findChromium, startBrowser, type BrowserEnv } from "./browser/harness";
import { scenarios } from "./web-scenarios";

const up = await emulatorUp();
const CHROMIUM = findChromium();
const gated = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const { afterAll, beforeAll, describe } = gated;
const test = up && CHROMIUM ? gated.test : (T.skip as typeof T);
if (!up) console.warn(`[wire tests] Firestore emulator not reachable at ${EMULATOR_HOST}: browser SDK parity skipped`);
if (!CHROMIUM) console.warn("[wire tests] no Chromium found (set CINDER_TEST_CHROMIUM): browser SDK parity skipped");
const [EH, EP] = EMULATOR_HOST.split(":");

const call = <T = any>(page: Page, fn: string, ...args: any[]) => page.evaluate(([fn, args]) => (globalThis as any).wire[fn as string](...(args as any[])), [fn, args] as const) as Promise<T>;

describe("firebase/firestore in a browser (WebChannel): emulator vs cinder", () => {
  let cinder: Cinder;
  let env: BrowserEnv;
  let page: Page;
  beforeAll(async () => {
    if (!up || !CHROMIUM) return;
    cinder = await startCinder({ allowAnonymousWrites: true, allowCollectionGroupList: true });
    env = await startBrowser(CHROMIUM);
    page = await env.page();
    for (const [b, host, port] of [
      ["emulator", EH, Number(EP)],
      ["cinder", "127.0.0.1", cinder.port],
    ] as const) {
      for (const k of [0, 1]) await call(page, "open", { name: `${b}-${k}`, host, port });
      await call(page, "open", { name: `${b}-lp`, host, port, longPolling: "force" });
      await call(page, "open", { name: `${b}-lp2`, host, port, longPolling: "force" });
    }
  }, 60_000);
  afterAll(async () => {
    await env?.close();
    await cinder?.close();
  }, 60_000);

  const both = async (scenario: string, names: (b: string) => string[]) => {
    const p = `br_${scenario}_${Date.now().toString(36)}`;
    const [emulator, cin] = await Promise.all([call(page, "run", scenario, names("emulator"), p), call(page, "run", scenario, names("cinder"), p)]);
    expect(cin).toEqual(emulator);
    return cin as any[];
  };

  for (const name of Object.keys(scenarios)) {
    test(name, async () => {
      await both(name, (b) => [`${b}-0`]);
    }, 60_000);
  }
  test("resume after offline changes", async () => {
    const rec = await both("resume", (b) => [`${b}-0`, `${b}-1`]);
    expect(rec).toContainEqual(["resumed ids", ["a", "c", "d"]]);
  }, 60_000);
  test("long polling: listeners and crud", async () => {
    await both("listeners", (b) => [`${b}-lp`]);
    await both("crud", (b) => [`${b}-lp`]);
    const rec = await both("resume", (b) => [`${b}-lp`, `${b}-lp2`]);
    expect(rec).toContainEqual(["resumed ids", ["a", "c", "d"]]);
  }, 90_000);
});

describe("firebase/firestore in a browser: IndexedDB persistence across page loads", () => {
  let cinder: Cinder;
  let env: BrowserEnv;
  beforeAll(async () => {
    if (!up || !CHROMIUM) return;
    cinder = await startCinder({ allowAnonymousWrites: true });
    env = await startBrowser(CHROMIUM);
  }, 60_000);
  afterAll(async () => {
    await env?.close();
    await cinder?.close();
  }, 60_000);

  test("cache survives a reload, and the listener resumes with its persisted resume token", async () => {
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    const p = `persist_${Date.now().toString(36)}`;
    await Promise.all(
      (["emulator", "cinder"] as const).map(async (b) => {
        const rec = (l: string, v: unknown) => out[b].push([l, v]);
        const [host, port] = b === "emulator" ? [EH, Number(EP)] : ["127.0.0.1", cinder.port];
        const col = `${p}_${b === "emulator" ? "e" : "c"}`;
        // Page 1: write and listen with persistence on, then close the page (the cache stays in IndexedDB).
        const p1 = await env.page();
        await call(p1, "open", { name: `${b}-p`, host, port, persistence: true });
        await call(p1, "open", { name: `${b}-w`, host, port });
        for (const [id, v] of [["a", 1], ["b", 2], ["c", 3]] as const) await call(p1, "set", `${b}-w`, `${col}/${id}`, { v });
        await call(p1, "listen", `${b}-p`, "q", col);
        rec("page 1 listener", (await call(p1, "until", "q", "a,b,c")).at(-1));
        rec("page 1 get", await call(p1, "get", `${b}-p`, `${col}/a`));
        await call(p1, "close", `${b}-p`);
        // While no page listens: another client changes the collection.
        await call(p1, "set", `${b}-w`, `${col}/d`, { v: 4 });
        await call(p1, "set", `${b}-w`, `${col}/a`, { v: 5 });
        await p1.close();
        // Page 2: same app name and origin, so the same IndexedDB cache.
        const p2 = await env.page();
        await call(p2, "open", { name: `${b}-p`, host, port, persistence: true });
        rec("page 2 cache before network", await call(p2, "getFromCache", `${b}-p`, `${col}/b`));
        rec("page 2 cached query", await call(p2, "queryFromCache", `${b}-p`, col));
        await call(p2, "listen", `${b}-p`, "q", col);
        const evs = await call<any[]>(p2, "until", "q", "b,c,d,a");
        rec("page 2 resumed listener", evs.at(-1)?.ids);
        rec("page 2 get a", (await call(p2, "get", `${b}-p`, `${col}/a`)).data);
        await call(p2, "close", `${b}-p`);
        await p2.close();
      })
    );
    expect(out.cinder).toEqual(out.emulator);
    expect(out.cinder).toContainEqual(["page 2 resumed listener", ["b", "c", "d", "a"]]);
  }, 90_000);
});

describe("firebase/firestore in a browser: policies with firebase/auth ID tokens", () => {
  let cinder: AuthCinder;
  let env: BrowserEnv;
  let page: Page;
  beforeAll(async () => {
    if (!CHROMIUM) return;
    cinder = await startAuthCinder({
      allowAnonymous: true,
      // notes/{uid}/items/...: only that user.
      policy: {
        async check(ctx: any, _access: string, target: any) {
          const path = typeof target === "string" ? target : String(target.parent ?? "");
          const p = path.split("/");
          return p[0] === "notes" && ctx.uid != null && p[1] === ctx.uid;
        },
      },
    });
    env = await startBrowser(CHROMIUM);
    page = await env.page();
    const base = `http://127.0.0.1:${cinder.port}`;
    await call(page, "open", { name: "u1", host: "127.0.0.1", port: cinder.port, auth: base });
    await call(page, "open", { name: "u2", host: "127.0.0.1", port: cinder.port, auth: base });
    await call(page, "open", { name: "u1b", host: "127.0.0.1", port: cinder.port, auth: base });
  }, 60_000);
  afterAll(async () => {
    await env?.close();
    await cinder?.close();
  }, 60_000);

  (CHROMIUM ? gated.test : T.skip)("each user reads and listens to their own documents only", async () => {
    const email1 = `b1_${Date.now()}@example.com`;
    const uid1 = await call(page, "signUp", "u1", email1, "correct horse battery");
    expect(await call(page, "signIn", "u1b", email1, "correct horse battery")).toBe(uid1);
    const uid2 = await call(page, "signUp", "u2", `b2_${Date.now()}@example.com`, "correct horse battery");
    expect(await call(page, "attempt", "set", "u1", `notes/${uid1}/items/x`, { v: 1 })).toEqual({ ok: true });
    expect(await call(page, "attempt", "set", "u2", `notes/${uid1}/items/y`, { v: 2 })).toEqual({ error: "permission-denied" });
    expect((await call(page, "get", "u1", `notes/${uid1}/items/x`)).data).toEqual({ v: 1 });
    expect(await call(page, "attempt", "get", "u2", `notes/${uid1}/items/x`)).toEqual({ error: "permission-denied" });
    await call(page, "listen", "u1", "own", `notes/${uid1}/items`);
    expect((await call<any[]>(page, "until", "own", "x")).at(-1).ids).toEqual(["x"]);
    // Written by the same user from another client, so the listener sees a server change.
    await call(page, "set", "u1b", `notes/${uid1}/items/z`, { v: 3 });
    expect((await call<any[]>(page, "until", "own", "x,z")).at(-1).ids).toEqual(["x", "z"]);
    // A listener on someone else's documents is refused (the SDK reports it to the error callback and the
    // collector sees no server snapshot).
    await call(page, "listen", "u2", "other", `notes/${uid1}/items`);
    const evs = await call<any[]>(page, "until", "other", "x,z", 2500);
    expect(evs).toEqual([]);
    expect(uid2).not.toBe(uid1);
    // Signing out switches the channel to an anonymous caller, which the policy refuses.
    await call(page, "signOut", "u1");
    expect(await call(page, "attempt", "set", "u1", `notes/${uid1}/items/w`, { v: 4 })).toEqual({ error: "permission-denied" });
  }, 60_000);
});
