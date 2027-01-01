// The codemod on a small Next.js-style app (test/fixtures/next-app): client code on the modular web SDK, a React
// page, and a route handler on firebase-admin. Resolves the real Cinder packages of this repository, writes the
// files, and typechecks the result with tsc (the Cinder packages' dist/ types: run `bun scripts/build-all.ts` first).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveExports } from "../src/exports";
import { moduleTable } from "../src/map";
import { runCodemod, type CodemodReport } from "../src/run";

const PKG = resolve(import.meta.dir, "..");
const FIXTURE = join(PKG, "test/fixtures/next-app");
const TMP = join(PKG, "test/.tmp", `next-app-${process.pid}-${Date.now()}`);
const TSC = join(PKG, "node_modules/.bin/tsc");

function tsc(dir: string): { code: number; out: string } {
  const r = Bun.spawnSync([TSC, "-p", join(dir, "tsconfig.json")], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, out: r.stdout.toString() + r.stderr.toString() };
}

let dry: CodemodReport;
let written: CodemodReport;

beforeAll(async () => {
  for (const p of ["web", "auth", "storage", "switch"]) {
    if (!existsSync(join(PKG, `../${p}/dist`))) throw new Error(`packages/${p}/dist is missing: run bun scripts/build-all.ts before this test`);
  }
  mkdirSync(join(PKG, "test/.tmp"), { recursive: true });
  cpSync(FIXTURE, TMP, { recursive: true });
  dry = await runCodemod({ root: TMP, urls: { firestoreUrl: "ws://127.0.0.1:7300/docstore/ws", authUrl: "http://127.0.0.1:7201" } });
  written = await runCodemod({ root: TMP, write: true, urls: { firestoreUrl: "ws://127.0.0.1:7300/docstore/ws", authUrl: "http://127.0.0.1:7201" } });
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("sample Next.js app", () => {
  test("the original app typechecks against firebase (the baseline)", () => {
    const base = join(PKG, "test/.tmp", `next-app-base-${process.pid}`);
    cpSync(FIXTURE, base, { recursive: true });
    try {
      const r = tsc(base);
      expect(r.out).toBe("");
      expect(r.code).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a dry run writes nothing and shows a diff of every changed file", () => {
    expect(dry.written).toBe(false);
    expect(dry.changedFiles.sort()).toEqual(["app/api/orders/route.ts", "app/dashboard/page.tsx", "lib/firebase.ts", "lib/orders.ts"]);
    expect(Object.keys(dry.diffs!).sort()).toEqual(dry.changedFiles.sort());
    expect(dry.diffs!["lib/orders.ts"]).toContain(`-} from "firebase/firestore";\n`);
    expect(dry.diffs!["lib/orders.ts"]).toContain(`+} from "@cinderdb/web";\n`);
    expect(readFileSync(join(FIXTURE, "lib/orders.ts"), "utf8")).toContain(`from "firebase/firestore"`);
  });

  test("imports are rewritten to Cinder and initializeApp gets the cinder block", () => {
    const fb = readFileSync(join(TMP, "lib/firebase.ts"), "utf8");
    expect(fb).toContain(`import { initializeApp, getApps, getApp } from "@cinderdb/web/app";`);
    expect(fb).toContain(`initializeApp({ ...firebaseConfig, cinder: { firestoreUrl: "ws://127.0.0.1:7300/docstore/ws", authUrl: "http://127.0.0.1:7201" } })`);
    expect(fb).toContain(`from "@cinderdb/auth/web"`);
    expect(fb).toContain(`from "@cinderdb/storage/web"`);
    expect(fb).toContain(`import { getAnalytics, isSupported } from "firebase/analytics";`); // no Cinder analytics: kept
    const route = readFileSync(join(TMP, "app/api/orders/route.ts"), "utf8");
    expect(route).toContain(`from "@cinderdb/switch/firestore"`);
    expect(route).toContain(`from "firebase-admin/messaging"`);
    expect(written.packages).toEqual(["@cinderdb/auth", "@cinderdb/storage", "@cinderdb/switch", "@cinderdb/web"]);
  });

  test("the converted app typechecks", () => {
    const r = tsc(TMP);
    expect(r.out).toBe("");
    expect(r.code).toBe(0);
  });

  test("every unsupported call is listed with file and line, and is really missing from Cinder", () => {
    const lines = (f: string) => readFileSync(join(TMP, f), "utf8").split("\n");
    const exports = resolveExports(["@cinderdb/web", "@cinderdb/switch/firestore"], [TMP]);
    for (const u of written.unsupported) {
      expect(u.line).toBeGreaterThan(0);
      const text = lines(u.file)[u.line - 1];
      if (u.name && u.name !== "*" && u.name !== "default") expect(text).toContain(u.name);
      if (u.module === "firebase/firestore" && u.name) expect(exports.get("@cinderdb/web")!.names.has(u.name)).toBe(false);
    }
    const byKey = written.unsupported.map((u) => `${u.file}:${u.kind}:${u.name ?? u.module}`);
    expect(byKey).toContain("lib/firebase.ts:module:firebase/analytics");
    expect(byKey).toContain("lib/firebase.ts:usage:getAnalytics");
    expect(byKey).toContain("app/api/orders/route.ts:module:firebase-admin/messaging");
    expect(byKey).toContain("app/api/orders/route.ts:usage:getMessaging");
    // setLogLevel is unsupported for as long as @cinderdb/web does not export it.
    const hasSetLogLevel = exports.get("@cinderdb/web")!.names.has("setLogLevel");
    expect(byKey.includes("lib/firebase.ts:usage:setLogLevel")).toBe(!hasSetLogLevel);
    expect(written.warnings.map((w) => w.name)).toContain("connectFirestoreEmulator");
  });

  test("a second run changes nothing", async () => {
    const again = await runCodemod({ root: TMP, write: true, urls: { firestoreUrl: "ws://127.0.0.1:7300/docstore/ws", authUrl: "http://127.0.0.1:7201" } });
    expect(again.changedFiles).toEqual([]);
    expect(again.unsupported.length).toBe(written.unsupported.length);
  });

  test("--admin direct moves the route handler off the switch and still typechecks", async () => {
    const direct = await runCodemod({ root: TMP, write: true, admin: "direct" });
    expect(direct.changedFiles).toEqual(["app/api/orders/route.ts"]);
    const route = readFileSync(join(TMP, "app/api/orders/route.ts"), "utf8");
    expect(route).toContain(`import { getFirestore, FieldValue, Timestamp } from "@cinderdb/admin";`);
    expect(route).toContain(`import { getAuth } from "@cinderdb/auth/admin";`);
    expect(route).toContain(`import { initializeApp, getApps } from "firebase-admin/app";`);
    const r = tsc(TMP);
    expect(r.out).toBe("");
  });

  test("the module table covers every firebase subpath the fixture uses", () => {
    const t = moduleTable("switch");
    for (const s of ["firebase/app", "firebase/firestore", "firebase/auth", "firebase/storage", "firebase/analytics", "firebase-admin/app", "firebase-admin/firestore", "firebase-admin/auth", "firebase-admin/messaging"]) {
      expect(t[s]).toBeDefined();
    }
  });
});

describe("cinder-codemod command", () => {
  test("exits 1 when something stays on Firebase, prints file:line for it", () => {
    const dir = join(PKG, "test/.tmp", `cli-${process.pid}`);
    cpSync(FIXTURE, dir, { recursive: true });
    try {
      const r = Bun.spawnSync(["bun", join(PKG, "src/cli.ts"), "--root", dir], { stdout: "pipe", stderr: "pipe" });
      const out = r.stdout.toString();
      expect(r.exitCode).toBe(1);
      expect(out).toMatch(/lib\/firebase\.ts:\d+:\d+ {2}firebase\/analytics: Cinder has no analytics/);
      expect(out).toContain("would rewrite 4 of 4 files");
      expect(readFileSync(join(dir, "lib/firebase.ts"), "utf8")).toContain(`from "firebase/app"`); // dry run
      const w = Bun.spawnSync(["bun", join(PKG, "src/cli.ts"), "--root", dir, "--write", "--json"], { stdout: "pipe", stderr: "pipe" });
      expect(JSON.parse(w.stdout.toString()).changedFiles.length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
