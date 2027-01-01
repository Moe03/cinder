// Every role in one process, as `cinder serve --roles all` runs it: gateway + REST, auth (tokens verified in
// process), storage (fs backend), functions (a Firebase-style functions folder), ttl and the console, on one port,
// one database.
// Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { Rule } from "@cinderdb/policy";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import type { CinderConfig } from "../config";
import { migrateRoles, parseRoles, startCinder, type Role, type RunningCinder } from "../roles";
import { parseExposition, value } from "./exposition";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const ALL: Role[] = ["gateway", "auth", "storage", "functions", "ttl", "console"];
const CONSOLE_TOKEN = "console-" + "c".repeat(40);
const SERVER_TOKEN = "server-" + "s".repeat(40);
let db: TestDb;
let running: RunningCinder;
let base = "";
let dir = "";
let cookie = "";
const quiet = () => {};

const rules: Rule[] = [
  { name: "posts", pattern: "posts/{id}", read: (r) => !!r.v.uid, create: (r) => !!r.v.uid, update: (r) => !!r.v.uid },
];

// firestore.indexes.json with one TTL policy: sessions expire at expireAt.
const indexes = { indexes: [], fieldOverrides: [{ collectionGroup: "sessions", fieldPath: "expireAt", ttl: true, indexes: [] }] };

const config: CinderConfig = {
  rules,
  functions: join(import.meta.dir, "fixtures", "functions-app"),
  // Every test file signs in from 127.0.0.1 in one process; the per-IP limit is covered by the auth package's tests.
  auth: { options: { rateLimit: false } },
  storage: {
    authorize: ({ auth, path, action }) => !!auth && (path === `users/${auth.uid}` || path.startsWith(`users/${auth.uid}/`)) && action !== "delete",
  },
};

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s: any = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as any).port;
      s.close(() => res(port));
    });
  });
}

beforeAll(async () => {
  db = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), "cinder-stack-test-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    CINDER_DATABASE_URL: db.url,
    CINDER_SERVER_TOKEN: SERVER_TOKEN,
    BETTER_AUTH_SECRET: "auth-secret-" + "a".repeat(40),
    BETTER_AUTH_URL: base,
    CINDER_STORAGE_SECRET: "storage-secret-" + "b".repeat(40),
    CINDER_STORAGE_DIR: dir,
    CINDER_STORAGE_PUBLIC_URL: base,
    CINDER_CONSOLE_TOKEN: CONSOLE_TOKEN,
  };
  const roles = parseRoles("all", true, true);
  expect(roles).toEqual(ALL);
  await migrateRoles({ config, configDir: import.meta.dir, roles, indexes, env, log: quiet });
  running = await startCinder({ config, configDir: import.meta.dir, roles, indexes, env, log: quiet });
  await running.listen(port, "127.0.0.1");
});

afterAll(async () => {
  await running?.close();
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function consoleApi(method: string, path: string, body?: unknown) {
  const r = await fetch(base + "/console/api" + path, {
    method,
    headers: { cookie, "x-cinder-console": "1", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function authApi(path: string, init: { body?: unknown; token?: string } = {}) {
  const r = await fetch(base + "/api/auth" + path, {
    method: init.body ? "POST" : "GET",
    headers: { origin: base, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function signIn(email: string, password: string): Promise<string> {
  const s = await authApi("/sign-in/email", { body: { email, password } });
  expect(s.status).toBe(200);
  const t = await authApi("/token", { token: s.json.token });
  expect(t.status).toBe(200);
  return t.json.token;
}

function socket(): Promise<{ ws: WebSocket; next: (p: (m: any) => boolean) => Promise<any>; closed: Promise<number> }> {
  const ws = new WebSocket(base.replace("http", "ws") + "/docstore/ws");
  const msgs: any[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  const closed = new Promise<number>((r) => ws.once("close", (c) => r(c)));
  const next = async (p: (m: any) => boolean) => {
    const t0 = Date.now();
    for (;;) {
      const i = msgs.findIndex(p);
      if (i >= 0) return msgs.splice(i, 1)[0];
      if (Date.now() - t0 > 5000) throw new Error("timeout waiting for a message");
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return new Promise((res, rej) => (ws.once("open", () => res({ ws, next, closed })), ws.once("error", rej)));
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("all roles in one process", () => {
  let uid = "";
  let idToken = "";

  test("healthz reports every role healthy", async () => {
    const r = await fetch(base + "/healthz");
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.roles).toMatchObject({ auth: true });
  });

  test("metrics list the roles and every role's traffic", async () => {
    await fetch(base + "/api/auth/jwks");
    const fams = parseExposition(await (await fetch(base + "/metrics")).text());
    for (const role of ALL) expect(value(fams, "cinder_role_enabled", { role })).toBe(1);
    expect(value(fams, "cinder_http_requests_total", { role: "auth" })).toBeGreaterThanOrEqual(1);
    expect(value(fams, "cinder_pg_pool_connections", { pool: "auth", state: "total" })).toBeGreaterThanOrEqual(1);
  });

  test("the console signs in with its token and creates a user in the auth role", async () => {
    const login = await fetch(base + "/console/api/login", { method: "POST", headers: { "x-cinder-console": "1", "content-type": "application/json" }, body: JSON.stringify({ token: CONSOLE_TOKEN }) });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")!.split(";")[0];
    const session = await consoleApi("GET", "/session");
    expect(session.json).toMatchObject({ authenticated: true, features: { users: true, storage: true, metrics: true } });
    expect(session.json.roles).toEqual(ALL);
    const u = await consoleApi("POST", "/users", { email: "ada@example.com", password: "correct-horse-9", displayName: "Ada" });
    expect(u.status).toBe(200);
    uid = u.json.user.uid;
  });

  test("the gateway verifies auth-role ID tokens in process; writes fire the functions role", async () => {
    idToken = await signIn("ada@example.com", "correct-horse-9");
    const c = await socket();
    c.ws.send(JSON.stringify({ t: "hello", token: idToken }));
    expect(await c.next((m) => m.t === "ready")).toMatchObject({ uid });
    c.ws.send(JSON.stringify({ t: "write", id: "w1", ops: [{ op: "set", path: "posts/p1", data: { title: "Hello" } }] }));
    expect(await c.next((m) => m.id === "w1")).toMatchObject({ ok: true });
    const seen = await waitFor(async () => {
      const r = await fetch(base + "/docstore/v1/doc?path=posts/p1", { headers: { "x-docstore-key": SERVER_TOKEN } });
      const j = await r.json();
      return j.doc?.data?.seen === true ? j : null;
    }, "trigger marks the post seen");
    expect(seen.doc.data.title).toBe("Hello");
    c.ws.close();
  });

  test("a failing trigger shows up as a dead letter in the console", async () => {
    const r = await fetch(base + "/docstore/v1/commit", {
      method: "POST",
      headers: { "content-type": "application/json", "x-docstore-key": SERVER_TOKEN },
      body: JSON.stringify({ ops: [{ op: "set", path: "posts/boom1", data: { title: "x" } }] }),
    });
    expect(r.status).toBe(200);
    const f = await waitFor(async () => {
      const x = await consoleApi("GET", "/functions");
      return x.json.triggers?.deadLetters.length ? x.json.triggers : null;
    }, "dead letter");
    expect(f.deadLetters[0]).toMatchObject({ handler: "markSeen", path: "posts/boom1", kind: "created" });
    expect(f.deadLetters[0].error).toContain("boom on purpose");
  });

  test("HTTPS and callable functions answer under /functions, callables see the caller", async () => {
    const r = await fetch(base + "/functions/hello?name=ada");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("hello ada");
    const call = await fetch(base + "/functions/whoami", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ data: {} }),
    });
    expect(call.status).toBe(200);
    expect(await call.json()).toEqual({ result: { uid } });
    expect((await fetch(base + "/functions/nope")).status).toBe(404);
  });

  test("storage events from the outbox reach the functions role; a failure is an event dead letter in the console", async () => {
    const { publishEvent } = await import("@cinderdb/triggers/events");
    const object = (name: string) => ({ bucket: "default", name, size: "1", contentType: "image/png", generation: "1", metageneration: "1", timeCreated: new Date().toISOString(), updated: new Date().toISOString(), metadata: {} });
    expect(await publishEvent(db.pool, "storage.object.finalized", "default/img/ok.png", object("img/ok.png"))).not.toBeNull();
    expect(await publishEvent(db.pool, "storage.object.finalized", "default/img/bad-1.png", object("img/bad-1.png"))).not.toBeNull();
    await running.functions!.drain();
    const f = await waitFor(async () => {
      const x = await consoleApi("GET", "/functions");
      return x.json.events?.deadLetters.length ? x.json.events : null;
    }, "event dead letter");
    expect(f.cursors).toEqual([expect.objectContaining({ handler: "thumbnail", pending: 0 })]);
    expect(f.deadLetters).toHaveLength(1);
    expect(f.deadLetters[0]).toMatchObject({ handler: "thumbnail", kind: "storage.object.finalized", subject: "default/img/bad-1.png", attempts: 1 });
    const one = await consoleApi("GET", `/functions/event-dead-letters/${f.deadLetters[0].id}`);
    expect(one.json.error).toContain("cannot read img/bad-1.png");
    const fams = parseExposition(await (await fetch(base + "/metrics")).text());
    expect(value(fams, "cinder_events_delivered_total")).toBe(1);
    expect(value(fams, "cinder_events_dead_lettered_total")).toBe(1);
  });

  test("the ttl role deletes expired documents and counts them", async () => {
    const past = { __t: "ts", s: Math.floor(Date.now() / 1000) - 60, n: 0 };
    const future = { __t: "ts", s: Math.floor(Date.now() / 1000) + 3600, n: 0 };
    const r = await fetch(base + "/docstore/v1/commit", {
      method: "POST",
      headers: { "content-type": "application/json", "x-docstore-key": SERVER_TOKEN },
      body: JSON.stringify({
        ops: [
          { op: "set", path: "sessions/old", data: { expireAt: past } },
          { op: "set", path: "users/u1/sessions/old", data: { expireAt: past } },
          { op: "set", path: "sessions/fresh", data: { expireAt: future } },
          { op: "set", path: "sessions/forever", data: { note: "no ttl field" } },
        ],
      }),
    });
    expect(r.status).toBe(200);
    expect(running.ttl).toHaveLength(1);
    expect(await running.ttl[0]!.sweep()).toMatchObject({ deleted: 2, skipped: 0 });
    const left = await db.pool.query(`select path from docstore_docs where path like '%sessions/%' and not deleted order by path`);
    expect(left.rows.map((x: any) => x.path)).toEqual(["sessions/forever", "sessions/fresh"]);
    const fams = parseExposition(await (await fetch(base + "/metrics")).text());
    expect(value(fams, "cinder_ttl_deleted_total")).toBe(2);
    expect(value(fams, "cinder_ttl_sweeps_total", { outcome: "ok" })).toBeGreaterThanOrEqual(1);
  });

  test("storage authorizes with the same tokens; the console downloads the upload", async () => {
    const sign = await fetch(base + "/storage/sign", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ bucket: "default", path: `users/${uid}/hello.txt`, contentType: "text/plain", size: 5 }),
    });
    expect(sign.status).toBe(200);
    const { uploadUrl } = await sign.json();
    const up = await fetch(new URL(uploadUrl, base), { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" });
    expect(up.status).toBe(200);
    const other = await fetch(base + "/storage/sign", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ bucket: "default", path: "users/someone-else/x.txt", contentType: "text/plain", size: 1 }),
    });
    expect(other.status).toBe(403);
    const anon = await fetch(base + "/storage/sign", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bucket: "default", path: `users/${uid}/y.txt`, contentType: "text/plain", size: 1 }) });
    expect(anon.status).toBe(403);
    const list = await consoleApi("GET", `/storage/list?bucket=default&prefix=users/${uid}/`);
    expect(list.json.items.map((i: any) => i.name)).toEqual([`users/${uid}/hello.txt`]);
    const dl = await fetch(base + `/console/api/storage/download?bucket=default&path=users/${uid}/hello.txt`, { headers: { cookie } });
    expect(await dl.text()).toBe("hello");
  });

  test("disabling a user in the console locks them out of the gateway", async () => {
    expect((await consoleApi("PATCH", `/users/${uid}`, { disabled: true })).json.user.disabled).toBe(true);
    const c = await socket();
    c.ws.send(JSON.stringify({ t: "hello", token: idToken }));
    expect(await c.closed).toBe(4401);
  });

  test("the console sees the documents the gateway wrote", async () => {
    const r = await consoleApi("GET", "/documents?collection=posts");
    expect(r.json.docs.map((d: any) => d.id)).toEqual(["boom1", "p1"]);
    const overview = await consoleApi("GET", "/overview");
    expect(overview.json.users).toBe(1);
    expect(overview.json.live).not.toBeNull();
  });
});

_describe("role parsing", () => {
  _test("all, lists and unknown roles", () => {
    expect(parseRoles(undefined, false)).toEqual(["gateway"]);
    expect(parseRoles("all", false)).toEqual(["gateway", "auth", "storage", "console"]);
    expect(parseRoles("all", true, true)).toEqual(ALL);
    expect(parseRoles("all,-ttl,-functions", true, true)).toEqual(["gateway", "auth", "storage", "console"]);
    expect(parseRoles("ttl", false)).toEqual(["ttl"]);
    expect(parseRoles("all", false, false, true)).toEqual(["gateway", "wire", "auth", "storage", "console"]);
    expect(parseRoles("all,-wire", false, false, true)).toEqual(["gateway", "auth", "storage", "console"]);
    expect(parseRoles("wire", false)).toEqual(["wire"]);
    expect(parseRoles("all", false, false, false, true)).toEqual(["gateway", "database", "auth", "storage", "console"]);
    expect(parseRoles("all,-database", false, false, true, true)).toEqual(["gateway", "wire", "auth", "storage", "console"]);
    expect(parseRoles("database", false)).toEqual(["database"]);
    expect(parseRoles("console, AUTH", false)).toEqual(["auth", "console"]);
    expect(() => parseRoles("gateway,cache", false)).toThrow(/unknown role "cache"/);
  });
});
