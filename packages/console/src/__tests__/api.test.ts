// The console's HTTP API against a throwaway local database, the real auth tables and an fs storage bucket.
// Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { DocStore, ensureSchema } from "@cinderdb/core";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { installChangeFeed } from "@cinderdb/realtime/changefeed";
import { createAuthServer } from "@cinderdb/auth/server";
import { Auth } from "@cinderdb/auth/admin";
import { createStorage, fsAdapter } from "@cinderdb/storage";
import { createConsoleHandler, type ConsoleHandler } from "../index";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const TOKEN = "console-test-token-" + "x".repeat(24);
const SECRET = "auth-test-secret-" + "q".repeat(32);
const ORIGIN = "http://console.test";
let db: TestDb;
let authPool: pg.Pool;
let handler: ConsoleHandler;
let store: DocStore;
let admin: Auth;
let dir: string;
let cookie = "";
const audits: import("../audit").ConsoleAuditEvent[] = [];

async function call(method: string, path: string, opts: { body?: unknown; raw?: BodyInit; type?: string; headers?: Record<string, string>; auth?: boolean; csrf?: boolean } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.auth !== false && cookie) headers.cookie = cookie;
  if (opts.csrf !== false) headers["x-cinder-console"] = "1";
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.type) headers["content-type"] = opts.type;
  const res = await handler(new Request(ORIGIN + "/console/api" + path, { method, headers, body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)) }), { ip: "10.0.0.1" });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

beforeAll(async () => {
  db = await createTestDb();
  await ensureSchema(db.pool);
  await installChangeFeed(db.pool);
  store = new DocStore(db.pool);
  authPool = new pg.Pool({ connectionString: db.url, max: 4 });
  const auth = createAuthServer({ pool: authPool, secret: SECRET, baseURL: "http://auth.test", rateLimit: false, firebaseBridge: null });
  await auth.migrate();
  admin = new Auth({ pool: authPool, secret: SECRET, issuer: auth.issuer, audience: auth.audience });
  dir = mkdtempSync(join(tmpdir(), "cinder-console-test-"));
  const storage = createStorage({ adapter: fsAdapter({ root: dir }), defaultBucket: "media" });
  handler = createConsoleHandler({
    token: TOKEN,
    pool: db.pool,
    auth: { admin, pool: authPool },
    storage: { storage, buckets: ["media"] },
    projectId: "demo-console",
    roles: ["gateway", "console"],
    onError: () => {},
    onAudit: (a) => void audits.push(a),
  });
  await store.commit([
    { op: "set", path: "users/alice", data: { name: "Alice", age: 31, tags: ["a", "b"], profile: { city: "Cairo" } } },
    { op: "set", path: "users/bob", data: { name: "Bob", age: 25 } },
    { op: "set", path: "users/carol", data: { name: "Carol", age: 40 } },
    { op: "set", path: "users/alice/posts/p1", data: { title: "Hello" } },
    { op: "set", path: "rooms/r1", data: { topic: "general" } },
    { op: "set", path: "rooms/r1/messages/m1", data: { text: "hi" } },
  ]);
});

afterAll(async () => {
  await authPool?.end().catch(() => {});
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("login", () => {
  test("every API call needs a session", async () => {
    const r = await call("GET", "/collections", { auth: false });
    expect(r.status).toBe(401);
    const s = await call("GET", "/session", { auth: false });
    expect(s.json).toEqual({ authenticated: false });
  });

  test("a wrong token is refused, the right one sets an HttpOnly SameSite=Strict cookie", async () => {
    const bad = await call("POST", "/login", { body: { token: "nope" } });
    expect(bad.status).toBe(401);
    const ok = await call("POST", "/login", { body: { token: TOKEN } });
    expect(ok.status).toBe(200);
    const set = ok.headers.get("set-cookie")!;
    expect(set).toContain("HttpOnly");
    expect(set).toContain("SameSite=Strict");
    expect(set).toContain("Path=/console");
    cookie = set.split(";")[0];
    const s = await call("GET", "/session");
    expect(s.json.authenticated).toBe(true);
    expect(s.json.features).toEqual({ users: true, storage: true, metrics: false });
  });

  test("a forged cookie is refused", async () => {
    const r = await call("GET", "/collections", { auth: false, headers: { cookie: "cinder_console=9999999999999.abc.def" } });
    expect(r.status).toBe(401);
  });

  test("state changes need the console header (CSRF)", async () => {
    const r = await call("PUT", "/document", { body: { path: "users/x", fields: {} }, csrf: false });
    expect(r.status).toBe(403);
    const cross = await call("PUT", "/document", { body: { path: "users/x", fields: {} }, headers: { origin: "https://evil.example" } });
    expect(cross.status).toBe(403);
  });

  test("failed logins are rate limited per address", async () => {
    const h = createConsoleHandler({ token: TOKEN, pool: db.pool, onError: () => {} });
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const res = await h(new Request(ORIGIN + "/console/api/login", { method: "POST", headers: { "x-cinder-console": "1", "content-type": "application/json" }, body: JSON.stringify({ token: "wrong" }) }), { ip: "10.9.9.9" });
      last = res.status;
    }
    expect(last).toBe(429);
  });

  test("short tokens are refused at start", () => {
    expect(() => createConsoleHandler({ token: "short", pool: db.pool })).toThrow(/32/);
  });
});

describe("data", () => {
  test("lists root collections and subcollections", async () => {
    expect((await call("GET", "/collections")).json.ids).toEqual(["rooms", "users"]);
    const sub = await call("GET", "/collections?parent=users/alice");
    expect(sub.json.ids).toEqual(["posts"]);
  });

  test("pages documents of a collection", async () => {
    const p1 = await call("GET", "/documents?collection=users&pageSize=2");
    expect(p1.json.docs.map((d: any) => d.id)).toEqual(["alice", "bob"]);
    expect(p1.json.next).toBe("bob");
    const p2 = await call("GET", `/documents?collection=users&pageSize=2&after=${p1.json.next}`);
    expect(p2.json.docs.map((d: any) => d.id)).toEqual(["carol"]);
    expect(p2.json.next).toBeNull();
  });

  test("reads a document as typed Firestore JSON with its subcollections", async () => {
    const r = await call("GET", "/document?path=users/alice");
    expect(r.json.collections).toEqual(["posts"]);
    expect(r.json.doc.fields.age).toEqual({ integerValue: "31" });
    expect(r.json.doc.fields.profile).toEqual({ mapValue: { fields: { city: { stringValue: "Cairo" } } } });
    expect(r.json.doc.fields.tags).toEqual({ arrayValue: { values: [{ stringValue: "a" }, { stringValue: "b" }] } });
  });

  test("queries with filters and ordering", async () => {
    const r = await call("POST", "/query", { body: { collection: "users", where: [{ field: "age", op: ">=", value: { integerValue: "30" } }], orderBy: [{ field: "age", dir: "desc" }] } });
    expect(r.status).toBe(200);
    expect(r.json.docs.map((d: any) => d.id)).toEqual(["carol", "alice"]);
    const group = await call("POST", "/query", { body: { collection: "posts", group: true } });
    expect(group.json.docs.map((d: any) => d.path)).toEqual(["users/alice/posts/p1"]);
    const bad = await call("POST", "/query", { body: { collection: "users", where: [{ field: "age", op: "~", value: { integerValue: "1" } }] } });
    expect(bad.status).toBe(400);
  });

  test("saves typed fields, with an optimistic version check", async () => {
    const cur = (await call("GET", "/document?path=users/bob")).json.doc;
    const saved = await call("PUT", "/document", {
      body: { path: "users/bob", ifVersion: cur.version, fields: { name: { stringValue: "Robert" }, when: { timestampValue: "2026-01-02T03:04:05.123456Z" }, at: { geoPointValue: { latitude: 30, longitude: 31 } }, ref: { referenceValue: "projects/demo/databases/(default)/documents/users/alice" } } },
    });
    expect(saved.status).toBe(200);
    const stored = await store.get("users/bob");
    expect(stored!.data.name).toBe("Robert");
    expect(stored!.data.age).toBeUndefined();
    expect((stored!.data.when as any).__t).toBe("ts");
    const stale = await call("PUT", "/document", { body: { path: "users/bob", ifVersion: cur.version, fields: { name: { stringValue: "Bobby" } } } });
    expect(stale.status).toBe(409);
    expect((await store.get("users/bob"))!.data.name).toBe("Robert");
  });

  test("creates documents with a given id or an auto-id, and refuses duplicates", async () => {
    const r = await call("POST", "/document", { body: { collection: "rooms", id: "r2", fields: { topic: { stringValue: "random" } } } });
    expect(r.json.doc.path).toBe("rooms/r2");
    const dup = await call("POST", "/document", { body: { collection: "rooms", id: "r2", fields: {} } });
    expect(dup.status).toBe(409);
    const auto = await call("POST", "/document", { body: { collection: "rooms", fields: {} } });
    expect(auto.json.doc.id).toMatch(/^[A-Za-z0-9]{20}$/);
  });

  test("deletes a document, recursively when asked, and a whole collection", async () => {
    const plain = await call("DELETE", "/document?path=rooms/r1");
    expect(plain.json.deleted).toBe(1);
    expect(await store.get("rooms/r1/messages/m1")).not.toBeNull();
    await store.commit([{ op: "set", path: "rooms/r1", data: { topic: "again" } }]);
    const deep = await call("DELETE", "/document?path=rooms/r1&recursive=1");
    expect(deep.json.deleted).toBe(2);
    expect(await store.get("rooms/r1/messages/m1")).toBeNull();
    const coll = await call("DELETE", "/collection?path=rooms");
    expect(coll.json.deleted).toBe(2);
    expect((await call("GET", "/collections")).json.ids).toEqual(["users"]);
  });

  test("rejects bad paths", async () => {
    expect((await call("GET", "/document?path=users")).status).toBe(400);
    expect((await call("GET", "/documents?collection=users/alice")).status).toBe(400);
  });
});

describe("users", () => {
  let uid = "";
  test("creates, lists and searches users", async () => {
    const r = await call("POST", "/users", { body: { email: "dana@example.com", password: "s3cret-pass-1", displayName: "Dana" } });
    expect(r.status).toBe(200);
    uid = r.json.user.uid;
    await admin.createUser({ email: "eve@example.com" });
    const all = await call("GET", "/users");
    expect(all.json.total).toBe(2);
    expect(all.json.users.map((u: any) => u.email).sort()).toEqual(["dana@example.com", "eve@example.com"]);
    const found = await call("GET", "/users?q=dan");
    expect(found.json.users.map((u: any) => u.email)).toEqual(["dana@example.com"]);
  });

  test("disables, sets claims, revokes and deletes", async () => {
    const d = await call("PATCH", `/users/${uid}`, { body: { disabled: true } });
    expect(d.json.user.disabled).toBe(true);
    expect((await admin.getUser(uid)).disabled).toBe(true);
    const c = await call("PATCH", `/users/${uid}`, { body: { customClaims: { admin: true } } });
    expect(c.json.user.customClaims).toEqual({ admin: true });
    expect((await call("POST", `/users/${uid}/revoke`)).status).toBe(200);
    expect((await call("DELETE", `/users/${uid}`)).status).toBe(200);
    expect((await call("GET", `/users/${uid}`)).status).toBe(404);
  });
});

describe("storage", () => {
  test("uploads, lists folders, downloads and deletes", async () => {
    const up = await call("PUT", "/storage/upload?bucket=media&path=photos/cat.png", { raw: new Uint8Array([137, 80, 78, 71, 1, 2, 3]), type: "image/png" });
    expect(up.status).toBe(200);
    expect(up.json.size).toBe(7);
    await call("PUT", "/storage/upload?bucket=media&path=readme.txt", { raw: "hello", type: "text/plain" });
    const root = await call("GET", "/storage/list?bucket=media");
    expect(root.json.prefixes).toEqual(["photos/"]);
    expect(root.json.items.map((i: any) => i.name)).toEqual(["readme.txt"]);
    const inFolder = await call("GET", "/storage/list?bucket=media&prefix=photos/");
    expect(inFolder.json.items[0]).toMatchObject({ name: "photos/cat.png", size: 7, contentType: "image/png" });
    const res = await handler(new Request(ORIGIN + "/console/api/storage/download?bucket=media&path=photos/cat.png", { headers: { cookie } }));
    expect(res.headers.get("content-disposition")).toStartWith("attachment");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
    const inline = await handler(new Request(ORIGIN + "/console/api/storage/download?bucket=media&path=photos/cat.png&inline=1", { headers: { cookie } }));
    expect(inline.headers.get("content-type")).toBe("image/png");
    expect(inline.headers.get("content-disposition")).toStartWith("inline");
    expect((await call("DELETE", "/storage/object?bucket=media&path=photos/cat.png")).status).toBe(200);
    expect((await call("GET", "/storage/object?bucket=media&path=photos/cat.png")).status).toBe(404);
    expect((await call("GET", "/storage/list?bucket=other")).status).toBe(404);
  });

  test("never serves active content inline", async () => {
    await call("PUT", "/storage/upload?bucket=media&path=x.html", { raw: "<script>alert(1)</script>", type: "text/html" });
    const res = await handler(new Request(ORIGIN + "/console/api/storage/download?bucket=media&path=x.html&inline=1", { headers: { cookie } }));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toStartWith("attachment");
  });
});

describe("operations", () => {
  test("overview counts documents and users", async () => {
    const r = await call("GET", "/overview");
    expect(r.json.documents).toBe((await db.pool.query("select count(*)::int as n from docstore_docs where not deleted")).rows[0].n);
    expect(r.json.users).toBe(1);
    expect(r.json.collections.map((c: any) => c.id)).toContain("users");
  });

  test("live stream sends a backlog then new writes", async () => {
    const ac = new AbortController();
    const res = await handler(new Request(ORIGIN + "/console/api/live?prefix=users/", { headers: { cookie }, signal: ac.signal }));
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const until = async (pred: (s: string) => boolean) => {
      const t0 = Date.now();
      while (!pred(buf)) {
        if (Date.now() - t0 > 5000) throw new Error("timeout: " + buf);
        const { value } = await reader.read();
        buf += dec.decode(value);
      }
    };
    await until((s) => s.includes("event: backlog"));
    await store.commit([{ op: "set", path: "users/zed", data: { n: 1 } }, { op: "set", path: "other/x", data: {} }]);
    await until((s) => s.includes("event: changes"));
    const line = buf.split("\n").find((l, i, all) => all[i - 1] === "event: changes")!;
    const events = JSON.parse(line.slice("data: ".length));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ path: "users/zed", kind: "created" });
    ac.abort();
    await reader.cancel().catch(() => {});
  });

  test("migration view works with no migration tables", async () => {
    const r = await call("GET", "/migration");
    expect(r.status).toBe(200);
    expect(r.json.tracked).toBe(false);
    expect(r.json.authority).toBeNull();
    expect(r.json.collections.find((c: any) => c.id === "users").documents).toBeGreaterThan(0);
  });

  test("migration view reads the live copy, backfill and authority tables", async () => {
    const [{ ensureCdcSchema }, { BACKFILL_SCHEMA_SQL }] = await Promise.all([import("@cinderdb/sync/schema"), import("@cinderdb/backfill/pg-util")]);
    await ensureCdcSchema(db.pool);
    await db.pool.query(BACKFILL_SCHEMA_SQL);
    // users/alice still holds the state copied from Firestore; users/carol was written on Postgres since.
    const v = await db.pool.query(`select path, version from docstore_docs where path in ('users/alice', 'users/carol')`);
    const ver = Object.fromEntries(v.rows.map((r) => [r.path, Number(r.version)]));
    await db.pool.query(
      `insert into cdc_ledger (path, src_us, deleted, event_id, row_version) values ('users/alice', 1, false, 'e1', $1), ('users/carol', 1, false, 'e2', $2)`,
      [ver["users/alice"], ver["users/carol"] - 1]
    );
    await db.pool.query(`insert into cdc_authority (authority, note) values ('firestore', 'mirror phase')`);
    await db.pool.query(`insert into cdc_minute_stats (minute, received, applied, lag_ms_max, lag_ms_sum) values (date_trunc('minute', now()), 10, 9, 400, 2000)`);
    await db.pool.query(`insert into docstore_backfill_jobs (job, source_kind, shards) values ('initial', 'export', '["a","b"]')`);
    await db.pool.query(`insert into docstore_backfill_shards (job, shard, done, docs) values ('initial', 'a', true, 7), ('initial', 'b', false, 3)`);
    const r = await call("GET", "/migration?refresh=1");
    expect(r.status).toBe(200);
    expect(r.json.tracked).toBe(true);
    expect(r.json.authority).toMatchObject({ authority: "firestore", note: "mirror phase" });
    const users = r.json.collections.find((c: any) => c.id === "users");
    expect(users.firestoreOrigin).toBe(1);
    expect(users.postgresOnly).toBe(users.documents - 1);
    expect(r.json.liveCopy[0]).toMatchObject({ received: 10, applied: 9, lag_ms_max: 400, lag_ms_avg: 200 });
    expect(r.json.backfill[0]).toMatchObject({ job: "initial", shards: 2, shards_done: 1, docs: 10, rejects: 0 });
    expect(r.json.conflicts).toBe(0);
    expect(r.json.deadLetters).toBe(0);
    expect(r.json.mirrorFailures).toBeNull();
  });

  test("functions view says when no functions host has run", async () => {
    expect((await call("GET", "/functions")).json).toEqual({ installed: false, triggers: null, events: null });
  });

  test("functions view lists trigger cursors and dead letters", async () => {
    const { installTriggerSchema } = await import("@cinderdb/triggers/schema");
    await installTriggerSchema(db.pool);
    await db.pool.query(`insert into docstore_trigger_cursors (handler, position, attempts, last_error) values ('onUser', 5, 2, 'boom')`);
    await db.pool.query(`insert into docstore_trigger_dead_letters (handler, version, path, kind, attempts, error, event) values ('onUser', 4, 'users/alice', 'updated', 5, 'TypeError: x is undefined', '{"version":"4"}')`);
    const r = await call("GET", "/functions");
    expect(r.json.installed).toBe(true);
    expect(r.json.events).toBeNull();
    expect(r.json.triggers.cursors[0]).toMatchObject({ handler: "onUser", position: 5, attempts: 2, last_error: "boom" });
    expect(r.json.triggers.deadLetters[0]).toMatchObject({ handler: "onUser", path: "users/alice", kind: "updated", attempts: 5 });
    const one = await call("GET", `/functions/dead-letters/${r.json.triggers.deadLetters[0].id}`);
    expect(one.json.event).toEqual({ version: "4" });
    expect((await call("GET", "/functions/dead-letters/nope")).status).toBe(400);
    expect((await call("GET", "/functions/dead-letters/999999")).status).toBe(404);
  });

  test("functions view lists auth and storage event handlers and their dead letters", async () => {
    const { installEventsSchema } = await import("@cinderdb/triggers/events");
    await installEventsSchema(db.pool);
    await db.pool.query(`insert into cinder_events (kind, subject, data) values ('auth.user.created', 'u1', '{"uid":"u1"}'), ('storage.object.finalized', 'default/a.png', '{"name":"a.png"}')`);
    const [{ id: last }] = (await db.pool.query(`select max(id)::int as id from cinder_events`)).rows;
    await db.pool.query(`insert into cinder_event_cursors (handler, position) values ('welcomeEmail', $1), ('thumbnail', $2)`, [last, last - 1]);
    await db.pool.query(
      `insert into cinder_event_dead_letters (handler, event_id, kind, subject, attempts, error, event) values ('welcomeEmail', $1, 'auth.user.created', 'u1', 5, 'Error: smtp down', '{"uid":"u1"}')`,
      [last - 1]
    );
    const r = await call("GET", "/functions");
    expect(r.json.installed).toBe(true);
    expect(r.json.triggers).not.toBeNull();
    expect(r.json.events.head).toBe(last);
    expect(r.json.events.cursors).toEqual([
      expect.objectContaining({ handler: "thumbnail", position: last - 1, pending: 1 }),
      expect.objectContaining({ handler: "welcomeEmail", position: last, pending: 0 }),
    ]);
    expect(r.json.events.deadLetterCounts).toEqual([{ handler: "welcomeEmail", n: 1, open: 1 }]);
    const dl = r.json.events.deadLetters[0];
    expect(dl).toMatchObject({ handler: "welcomeEmail", kind: "auth.user.created", subject: "u1", attempts: 5, event_id: last - 1 });
    const one = await call("GET", `/functions/event-dead-letters/${dl.id}`);
    expect(one.json).toMatchObject({ error: "Error: smtp down", event: { uid: "u1" } });
    expect((await call("GET", "/functions/event-dead-letters/999999")).status).toBe(404);
  });
});

describe("dead-letter replay", () => {
  const trigger = (handler: string, version: number, path: string) =>
    db.pool.query(
      `insert into docstore_trigger_dead_letters (handler, version, path, kind, attempts, error, event) values ($1, $2, $3, 'created', 3, 'Error: boom', '{}') returning id`,
      [handler, version, path]
    ).then((r) => Number(r.rows[0].id));
  const state = (id: number) => db.pool.query(`select replay_requested_at, replay_requested_by, replayed_at from docstore_trigger_dead_letters where id = $1`, [id]).then((r) => r.rows[0]);

  test("needs a session and the console header", async () => {
    const id = await trigger("onOrder", 10, "orders/o1");
    expect((await call("POST", "/functions/dead-letters/replay", { body: { ids: [id] }, auth: false })).status).toBe(401);
    expect((await call("POST", "/functions/dead-letters/replay", { body: { ids: [id] }, csrf: false })).status).toBe(403);
    expect((await state(id)).replay_requested_at).toBeNull();
  });

  test("one dead letter: marked for replay, audited with the admin session, then shown as waiting", async () => {
    const id = await trigger("onOrder", 11, "orders/o2");
    const before = audits.length;
    const r = await call("POST", "/functions/dead-letters/replay", { body: { ids: [id] } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ requested: 1, ids: [id], skipped: 0 });
    const st = await state(id);
    expect(st.replay_requested_at).not.toBeNull();
    expect(st.replay_requested_by).toMatch(/^admin-token-1\/[A-Za-z0-9_-]{8}$/);
    // Audited: a row in the same database and the onAudit hook, with who, from where, what and the outcome.
    expect(audits.length).toBe(before + 1);
    expect(audits.at(-1)).toMatchObject({ action: "dead_letters.replay", actor: st.replay_requested_by, ip: "10.0.0.1", target: { source: "trigger", database: "(default)", ids: [id] }, result: { requested: 1 } });
    const row = (await db.pool.query(`select action, actor, ip, target, result from cinder_console_audit where id = $1`, [audits.at(-1)!.id])).rows[0];
    expect(row).toMatchObject({ action: "dead_letters.replay", actor: st.replay_requested_by, ip: "10.0.0.1", target: { ids: [id] }, result: { requested: 1, ids: [id], skipped: 0 } });
    // The view shows it as waiting; asking again marks nothing.
    const view = await call("GET", "/functions");
    expect(view.json.triggers.deadLetters.find((d: any) => d.id === id)).toMatchObject({ replay_requested_by: st.replay_requested_by, replay_error: null });
    expect((await call("POST", "/functions/dead-letters/replay", { body: { ids: [id] } })).json).toEqual({ requested: 0, ids: [], skipped: 1 });
  });

  test("bulk: every open dead letter, or every open one of a handler; replayed ones are left alone", async () => {
    await db.pool.query(`update docstore_trigger_dead_letters set replay_requested_at = null`);
    const a = await trigger("bulkA", 20, "a/1");
    const b = await trigger("bulkA", 21, "a/2");
    const c = await trigger("bulkB", 22, "b/1");
    const done = await trigger("bulkB", 23, "b/2");
    await db.pool.query(`update docstore_trigger_dead_letters set replayed_at = now() where id = $1`, [done]);
    const one = await call("POST", "/functions/dead-letters/replay", { body: { all: true, handler: "bulkA" } });
    expect(one.json).toEqual({ requested: 2, ids: [a, b], skipped: 0 });
    expect((await state(c)).replay_requested_at).toBeNull();
    const all = await call("POST", "/functions/dead-letters/replay", { body: { all: true } });
    expect(all.json.ids).toContain(c);
    expect(all.json.ids).not.toContain(done);
    expect(audits.at(-1)).toMatchObject({ target: { source: "trigger", all: true } });
  });

  test("rejects bad selections", async () => {
    for (const b of [{}, { ids: [] }, { ids: [1], all: true }, { ids: ["x"] }, { ids: [0] }, { all: true, handler: 5 }, { ids: Array.from({ length: 501 }, (_, i) => i + 1) }]) {
      const r = await call("POST", "/functions/dead-letters/replay", { body: b });
      expect({ b, status: r.status, code: r.json.code }).toEqual({ b, status: 400, code: "invalid-argument" });
    }
    expect((await call("POST", "/functions/dead-letters/replay?db=nope", { body: { all: true } })).status).toBe(404);
  });

  test("event dead letters (auth and storage outbox) replay the same way", async () => {
    const [{ id: ev }] = (await db.pool.query(`select max(id)::int as id from cinder_events`)).rows;
    const id = Number(
      (
        await db.pool.query(
          `insert into cinder_event_dead_letters (handler, event_id, kind, subject, attempts, error, event) values ('welcomeEmail', $1, 'auth.user.created', 'u2', 5, 'Error: smtp down', '{"uid":"u2"}') returning id`,
          [ev]
        )
      ).rows[0].id
    );
    const r = await call("POST", "/functions/event-dead-letters/replay", { body: { ids: [id] } });
    expect(r.json).toEqual({ requested: 1, ids: [id], skipped: 0 });
    expect(audits.at(-1)).toMatchObject({ target: { source: "event", ids: [id] } });
    expect(audits.at(-1)!.target.database).toBeUndefined();
    const view = await call("GET", "/functions");
    expect(view.json.events.deadLetters.find((d: any) => d.id === id).replay_requested_at).not.toBeNull();
  });

  test("a functions host picks the request up: the handler runs again and the letter is marked replayed", async () => {
    const T = await import("@cinderdb/triggers");
    let fixed = false;
    const seen: string[] = [];
    const runner = new T.TriggerRunner({
      pool: db.pool,
      listen: db.url,
      pollIntervalMs: 100,
      backoffBaseMs: 20,
      log: () => {},
      definitions: [
        T.onDocumentCreated({ document: "invoices/{id}", name: "onInvoice", maxAttempts: 2 }, (e) => {
          if (!fixed) throw new Error("mailer down");
          seen.push(e.params.id);
        }),
      ],
    });
    await runner.start();
    try {
      await store.commit([{ op: "set", path: "invoices/i1", data: { total: 5 } }]);
      let id = 0;
      for (let i = 0; i < 200 && !id; i++) {
        id = Number((await db.pool.query(`select id from docstore_trigger_dead_letters where handler = 'onInvoice'`)).rows[0]?.id ?? 0);
        if (!id) await Bun.sleep(25);
      }
      expect(id).toBeGreaterThan(0);
      fixed = true;
      expect((await call("POST", "/functions/dead-letters/replay", { body: { ids: [id] } })).json.requested).toBe(1);
      let row: any;
      for (let i = 0; i < 200; i++) {
        row = (await call("GET", "/functions")).json.triggers.deadLetters.find((d: any) => d.id === id);
        if (row.replayed_at) break;
        await Bun.sleep(25);
      }
      expect(row).toMatchObject({ replay_requested_at: null, replay_error: null });
      expect(row.replayed_at).not.toBeNull();
      expect(seen).toEqual(["i1"]);
    } finally {
      await runner.stop();
    }
  });
});

describe("app", () => {
  test("serves the single-page app with a strict CSP", async () => {
    const res = await handler(new Request(ORIGIN + "/console/"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    const js = /src="([^"]+app\.js[^"]*)"/.exec(html)![1];
    const asset = await handler(new Request(ORIGIN + js));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect((await asset.text()).length).toBeGreaterThan(10_000);
    expect((await handler(new Request(ORIGIN + "/console"))).status).toBe(308);
  }, 30_000);
});
