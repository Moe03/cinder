// End to end: the cinder-functions command serves an unmodified Firebase functions folder (fixtures/mixed, v1 and
// v2 exports, firebase-functions and firebase-admin imports) against a throwaway local Postgres. Every definition
// registers, and each kind is exercised the way a client, the auth server or the storage server would.
// Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { pgGate } from "@cinderdb/core/testing";
import { createTestDb, waitFor, type TestDb } from "./pg";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const PROJECT = "demo-cinder-fx";
const SECRET = "hook-secret-" + "x".repeat(24);
const MAIN = path.join(import.meta.dir, "..", "main.ts");
const FIXTURE = path.join(import.meta.dir, "fixtures", "mixed");

let db: TestDb;
let child: ChildProcess;
let base = "";
let stderr = "";
let fs: import("@cinderdb/admin").Firestore;
let A: typeof import("@cinderdb/admin");
let E: typeof import("@cinderdb/triggers/events");

async function startHost(): Promise<{ proc: ChildProcess; url: string }> {
  const proc = spawn(process.execPath, [MAIN, FIXTURE, "--port", "0", "--host", "127.0.0.1"], {
    env: {
      ...process.env,
      CINDER_DATABASE_URL: db.url,
      CINDER_PROJECT_ID: PROJECT,
      CINDER_FUNCTIONS_HOOK_SECRET: SECRET,
      CINDER_STORAGE_BUCKET: "default-bucket",
      CINDER_TRIGGERS_SCHEDULES: "on",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let own = "";
  const url = await new Promise<string>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`host did not start:\n${own}`)), 20_000);
    proc.stderr!.on("data", (b: Buffer) => {
      own += b.toString();
      stderr += b.toString();
      for (const line of own.split("\n")) {
        if (!line.includes('"msg":"started"') || !line.includes('"svc":"cinder-functions"')) continue;
        clearTimeout(t);
        resolve(JSON.parse(line).url);
      }
    });
    (proc as any).on("exit", (code: number | null) => reject(new Error(`host exited ${code}:\n${own}`)));
  });
  return { proc, url };
}

beforeAll(async () => {
  A = await import("@cinderdb/admin");
  E = await import("@cinderdb/triggers/events");
  db = await createTestDb();
  fs = A.createFirestore({ pool: db.pool });
  await fs.ensureSchema();
  ({ proc: child, url: base } = await startHost());
}, 30_000);

afterAll(async () => {
  child?.kill("SIGTERM");
  await new Promise((r) => (child ? (child as any).once("exit", r) : r(null)));
  await A?.closeDocstore().catch(() => {});
  await db?.drop();
});

describe("cinder-functions host", () => {
  test("every definition registers; unsupported ones are reported, not fatal", async () => {
    const r = await fetch(`${base}/__cinder/health`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { functions: Array<{ name: string; kind: string }> };
    const byName = Object.fromEntries(body.functions.map((f) => [f.name, f.kind]));
    expect(byName).toEqual({
      hello: "https",
      add: "callable",
      v1hello: "https",
      v1double: "callable",
      auditV1: "document",
      auditV2: "document",
      welcome: "event",
      goodbye: "event",
      thumbs: "event",
      v1thumbs: "event",
      gate: "blocking",
      nightly: "schedule",
      v1weekly: "schedule",
      legacyTopic: "unsupported",
      "admin-ping": "callable",
    });
    expect(stderr).toContain('"msg":"function_not_supported"');
    expect(stderr).toContain('"function":"legacyTopic"');
  });

  test("onRequest: path after the function name, query, parsed JSON body, CORS, emulator layout", async () => {
    let r = await fetch(`${base}/hello/sub/path?x=1&x=2&y=z`, { method: "POST", headers: { "content-type": "application/json", origin: "http://app.test" }, body: '{"k":[1,2]}' });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("http://app.test");
    expect(await r.json()).toEqual({ path: "/sub/path", query: { x: ["1", "2"], y: "z" }, body: { k: [1, 2] }, method: "POST" });
    r = await fetch(`${base}/${PROJECT}/europe-west1/hello`);
    expect(((await r.json()) as any).path).toBe("/");
    r = await fetch(`${base}/hello`, { method: "OPTIONS", headers: { origin: "http://app.test", "access-control-request-method": "PUT" } });
    expect(r.status).toBe(204);
    r = await fetch(`${base}/v1hello/a?b=c`, { method: "PUT" });
    expect(r.status).toBe(201);
    expect(r.headers.get("x-fixture")).toBe("v1");
    expect(await r.text()).toBe("v1 PUT /a");
    r = await fetch(`${base}/nope`);
    expect(r.status).toBe(404);
  });

  test("callables through @cinderdb/functions/web", async () => {
    const W = await import("../web");
    const functions = W.getFunctions({ name: "host-test", options: { projectId: PROJECT } }, base);
    const add = W.httpsCallable<{ a: number; b: number }, { sum: number; uid: string | null; helper: string }>(functions, "add");
    expect((await add({ a: 2, b: 3 })).data).toEqual({ sum: 5, uid: null, helper: "from helper" });
    let err: any = await add({ a: -1, b: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(W.FunctionsError);
    expect(err.code).toBe("functions/permission-denied");
    expect(err.message).toBe("no negatives");
    err = await add({ a: "x" as any, b: 1 }).catch((e) => e);
    expect(err.code).toBe("functions/invalid-argument");
    expect(err.details).toEqual({ got: "string" });
    err = await add({ a: 13, b: 1 }).catch((e) => e);
    expect(err.code).toBe("functions/internal");
    expect(err.message).toBe("INTERNAL"); // the thrown message stays on the server
    expect((await W.httpsCallable(functions, "v1double")({ n: 21 })).data).toEqual({ doubled: 42, uid: null });
    expect((await W.httpsCallable(functions, "admin-ping")()).data).toBe("pong");
    err = await W.httpsCallable(functions, "missing")().catch((e) => e);
    expect(err.code).toBe("functions/not-found");
    const fromUrl = W.httpsCallableFromURL(functions, `${base}/add`);
    expect(((await fromUrl({ a: 1, b: 1 })).data as any).sum).toBe(2);
  });

  test("callables through the official firebase/functions client (connectFunctionsEmulator)", async () => {
    const { initializeApp, deleteApp } = await import("firebase/app");
    const F = await import("firebase/functions");
    const app = initializeApp({ projectId: PROJECT, apiKey: "fake-api-key", appId: "1:1:web:1" }, "official-client");
    try {
      const functions = F.getFunctions(app, "europe-west1");
      const u = new URL(base);
      F.connectFunctionsEmulator(functions, u.hostname, Number(u.port));
      const add = F.httpsCallable(functions, "add");
      expect(((await add({ a: 40, b: 2 })).data as any).sum).toBe(42);
      const err: any = await add({ a: -5, b: 0 }).catch((e) => e);
      expect(err.code).toBe("functions/permission-denied");
      expect(err.message).toBe("no negatives");
      const bad: any = await add({ a: "q", b: 0 }).catch((e) => e);
      expect(bad.code).toBe("functions/invalid-argument");
      expect(bad.details).toEqual({ got: "string" });
      expect((await F.httpsCallable(functions, "admin-ping")()).data).toBe("pong");
    } finally {
      await deleteApp(app);
    }
  });

  test("callable protocol errors match firebase-functions", async () => {
    const post = (body: string, ct = "application/json") => fetch(`${base}/add`, { method: "POST", headers: { "content-type": ct }, body });
    let r = await post('{"data":{"a":1,"b":2},"extra":1}');
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: { status: "INVALID_ARGUMENT", message: "Bad Request" } });
    r = await post('{"data":1}', "text/plain");
    expect(r.status).toBe(400);
    r = await fetch(`${base}/add`);
    expect(r.status).toBe(400);
    r = await fetch(`${base}/add`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer not-a-token" }, body: '{"data":null}' });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: { status: "UNAUTHENTICATED", message: "Unauthenticated" } });
    r = await fetch(`${base}/add`, { method: "OPTIONS", headers: { origin: "http://x.test", "access-control-request-headers": "authorization,content-type" } });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("http://x.test");
    expect(r.headers.get("access-control-allow-headers")).toBe("authorization,content-type");
  });

  test("v1 and v2 Firestore triggers fire on a write", async () => {
    await fs.doc("posts/p1").set({ title: "Hello" });
    await waitFor(async () => (await fs.doc("audit/p1").get()).exists && (await fs.doc("audit2/p1").get()).exists, 10_000, "audit docs");
    expect((await fs.doc("audit/p1").get()).data()).toEqual({ title: "Hello", via: "v1", eventType: "providers/cloud.firestore/eventTypes/document.created" });
    expect((await fs.doc("audit2/p1").get()).data()).toEqual({ title: "Hello" });
  });

  test("auth.user().onCreate fires once per created user, onDelete on delete", async () => {
    await E.publishEvent(db.pool, "auth.user.created", "u-1", { uid: "u-1", email: "u1@example.test", emailVerified: false, disabled: false, metadata: {}, providerData: [] });
    await waitFor(async () => (await fs.doc("welcome/u-1").get()).exists, 10_000, "welcome doc");
    await new Promise((r) => setTimeout(r, 300));
    expect((await fs.doc("welcome/u-1").get()).data()).toEqual({ email: "u1@example.test", count: 1, eventType: "providers/firebase.auth/eventTypes/user.create" });
    await E.publishEvent(db.pool, "auth.user.deleted", "u-1", { uid: "u-1" });
    await waitFor(async () => (await fs.doc("welcome/u-1").get()).data()?.deleted === true, 10_000, "deleted flag");
  });

  test("storage triggers: onObjectFinalized fires once for the default bucket; bucket('other-bucket') only for that bucket", async () => {
    await E.publishEvent(db.pool, "storage.object.finalized", "default-bucket/img/a.png", { bucket: "default-bucket", name: "img/a.png", size: "123", contentType: "image/png" });
    await E.publishEvent(db.pool, "storage.object.finalized", "other-bucket/b.txt", { bucket: "other-bucket", name: "b.txt", size: "1" });
    await waitFor(async () => (await fs.doc(`uploads/${encodeURIComponent("img/a.png")}`).get()).exists, 10_000, "upload doc");
    await waitFor(async () => (await fs.doc(`uploads-other/${encodeURIComponent("b.txt")}`).get()).exists, 10_000, "other-bucket doc");
    await new Promise((r) => setTimeout(r, 300));
    expect((await fs.doc(`uploads/${encodeURIComponent("img/a.png")}`).get()).data()).toEqual({
      bucket: "default-bucket",
      name: "img/a.png",
      size: "123",
      type: "google.cloud.storage.object.v1.finalized",
      count: 1,
    });
    expect((await fs.doc(`uploads/${encodeURIComponent("b.txt")}`).get()).exists).toBe(false); // other bucket: v2 trigger skipped
    expect((await fs.doc(`uploads-other/${encodeURIComponent("b.txt")}`).get()).data()).toEqual({ resource: "projects/_/buckets/other-bucket/objects/b.txt" });
  });

  test("beforeUserCreated through the blocking endpoint: a throw refuses, a return modifies", async () => {
    const hooks = E.createBlockingHookClient({ url: base, secret: SECRET });
    const ok = await hooks.beforeCreate({ user: { uid: "n1", email: "a@ok.test" }, providerId: "password", ipAddress: "203.0.113.7" });
    expect(ok).toEqual({ customClaims: { plan: "free" }, displayName: "New user" });
    const err: any = await hooks.beforeCreate({ user: { uid: "n2", email: "x@blocked.test" }, providerId: "password" }).catch((e) => e);
    expect(err).toBeInstanceOf(E.BlockingHookError);
    expect(err.code).toBe("permission-denied");
    expect(err.message).toBe("sign-ups from this domain are closed");
    expect(await hooks.beforeSignIn({ user: { uid: "n1" }, providerId: "password" })).toBeNull(); // none defined
    const wrong = E.createBlockingHookClient({ url: base, secret: "w".repeat(32) });
    expect(((await wrong.beforeCreate({ user: { uid: "n3" }, providerId: "password" }).catch((e) => e)) as any).code).toBe("unauthenticated");
  });

  test("SIGTERM stops the host cleanly", async () => {
    const { proc, url } = await startHost();
    expect((await fetch(`${url}/__cinder/health`)).status).toBe(200);
    proc.kill("SIGTERM");
    const code = await new Promise((r) => (proc as any).once("exit", r));
    expect(code).toBe(0);
  }, 30_000);
});
