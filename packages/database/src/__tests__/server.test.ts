// End to end: the official firebase/database SDK and firebase-admin against createDatabaseServer, two server
// processes (two servers on one database, as two processes would be) for the multi-process paths.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import {
  connectDatabaseEmulator,
  get,
  getDatabase,
  increment,
  onChildAdded,
  onDisconnect,
  onValue,
  push,
  query,
  orderByChild,
  limitToLast,
  ref,
  remove,
  runTransaction,
  serverTimestamp,
  set,
  update,
  type Database,
} from "firebase/database";
import { get as httpGet } from "node:http";
import WebSocket from "ws";
import { createDatabaseServer, type DatabaseServer } from "../index";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const NS = "cinder-test";
let db: TestDb;
let a: DatabaseServer;
let b: DatabaseServer;
let portA = 0;
let portB = 0;
const apps: FirebaseApp[] = [];
const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";

// A test "identity provider": tokens are "user:<uid>".
const authenticate = async (token: string) => (token.startsWith("user:") ? { uid: token.slice(5), claims: { email: `${token.slice(5)}@example.com` } } : null);

function client(port: number, name = `c${apps.length}`): Database {
  const app = initializeApp({ projectId: "demo-cinder", databaseURL: `http://127.0.0.1:${port}?ns=${NS}` }, name);
  apps.push(app);
  const d = getDatabase(app);
  connectDatabaseEmulator(d, "127.0.0.1", port);
  return d;
}

const until = async (fn: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
};

const rest = (port: number, path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/${path}${path.includes("?") ? "&" : "?"}ns=${NS}`, init);

beforeAll(async () => {
  db = await createTestDb();
  const mk = () =>
    createDatabaseServer({ pool: db.pool, listenUrl: db.url, namespaces: [NS], authenticate, adminTokens: [ADMIN_TOKEN], defaultRules: "open", onDisconnectHeartbeatMs: 100 });
  a = mk();
  b = mk();
  portA = (await a.listen(0)).port;
  portB = (await b.listen(0)).port;
  // Creating a database takes a few seconds on a busy Postgres.
}, 30_000);

afterAll(async () => {
  await Promise.allSettled(apps.map((x) => deleteApp(x)));
  await Promise.allSettled([a?.close(), b?.close()]);
  await db?.drop();
});

describe("firebase/database SDK", () => {
  test("set, get, update, push, server values", async () => {
    const d = client(portA);
    const r = ref(d, "basic");
    await set(r, { a: 1, b: { c: "x" }, at: serverTimestamp() });
    await update(r, { "b/d": true, n: increment(2) });
    await update(r, { n: increment(3) });
    const k = push(ref(d, "basic/list"), "first").key!;
    const v = (await get(r)).val();
    expect(v.a).toBe(1);
    expect(v.b).toEqual({ c: "x", d: true });
    expect(v.n).toBe(5);
    expect(Math.abs(v.at - Date.now())).toBeLessThan(10_000);
    expect(v.list[k]).toBe("first");
  });

  test("a change made through one process reaches a listener on the other", async () => {
    const da = client(portA);
    const db2 = client(portB);
    const seen: unknown[] = [];
    const off = onValue(ref(db2, "cross/value"), (s) => seen.push(s.val()));
    await until(() => seen.length === 1);
    await set(ref(da, "cross/value"), 42);
    await until(() => seen.includes(42));
    off();
  });

  test("limit queries keep their window as children come and go", async () => {
    const d = client(portA);
    const w = client(portB);
    const base = ref(w, "scores");
    await set(base, { a: { s: 1 }, b: { s: 5 }, c: { s: 3 } });
    let last: string[] = [];
    const off = onValue(query(ref(d, "scores"), orderByChild("s"), limitToLast(2)), (snap) => {
      const keys: string[] = [];
      snap.forEach((c) => {
        keys.push(c.key!);
      });
      last = keys;
    });
    await until(() => last.join() === "c,b");
    await set(ref(w, "scores/d"), { s: 9 });
    await until(() => last.join() === "b,d");
    await remove(ref(w, "scores/b"));
    await until(() => last.join() === "c,d");
    off();
  });

  test("concurrent transactions on two processes lose no increments", async () => {
    const d1 = client(portA);
    const d2 = client(portB);
    await set(ref(d1, "tx/counter"), 0);
    const runs = [];
    for (let i = 0; i < 10; i++) runs.push(runTransaction(ref(i % 2 ? d1 : d2, "tx/counter"), (v) => (v ?? 0) + 1));
    const results = await Promise.all(runs);
    expect(results.every((r) => r.committed)).toBe(true);
    expect((await get(ref(d1, "tx/counter"))).val()).toBe(10);
  });

  test("child_added streams pushes in order", async () => {
    const d = client(portB);
    const w = client(portA);
    const got: string[] = [];
    const off = onChildAdded(ref(d, "chat"), (s) => got.push(s.val().text));
    for (const text of ["one", "two", "three"]) await push(ref(w, "chat"), { text });
    await until(() => got.length === 3);
    expect(got).toEqual(["one", "two", "three"]);
    off();
  });

  test("onDisconnect runs when the client goes away (presence)", async () => {
    const watcher = client(portB);
    const d = client(portA, "presence");
    const status = ref(d, "presence/alice");
    await set(status, "online");
    await onDisconnect(status).set("offline");
    const seen: unknown[] = [];
    const off = onValue(ref(watcher, "presence/alice"), (s) => seen.push(s.val()));
    await until(() => seen.at(-1) === "online");
    await deleteApp(apps.splice(apps.findIndex((x) => x.name === "presence"), 1)[0]);
    await until(() => seen.at(-1) === "offline");
    off();
  });
});

describe("onDisconnect of a crashed process", () => {
  test("another process runs it once the owner's heartbeat stops", async () => {
    const t = db.pool;
    await t.query(`insert into rtdb_owners (owner, heartbeat) values ('dead-1', now() - interval '1 hour')`);
    await t.query(
      `insert into rtdb_ondisconnect (owner, conn, ns, kind, path, data, auth) values ('dead-1', 'c1', $1, 's', 'crash/status', '"offline"', '{"admin":true}')`,
      [NS]
    );
    await rest(portA, "crash/status.json", { method: "PUT", body: '"online"' });
    await until(async () => (await (await rest(portA, "crash/status.json")).json()) === "offline", 20_000);
    const left = await t.query(`select count(*)::int as n from rtdb_owners where owner = 'dead-1'`);
    expect(left.rows[0].n).toBe(0);
  }, 30_000);
});

describe("REST", () => {
  test("PUT, PATCH, POST, DELETE, shallow and queries", async () => {
    expect((await rest(portA, "r.json", { method: "PUT", body: JSON.stringify({ a: { x: 1 }, b: 2, c: 3 }) })).status).toBe(200);
    expect(await (await rest(portA, "r.json", { method: "PATCH", body: JSON.stringify({ "a/y": 2 }) })).json()).toEqual({ "a/y": 2 });
    const posted = await (await rest(portA, "r/list.json", { method: "POST", body: '"v"' })).json();
    expect(typeof posted.name).toBe("string");
    expect(await (await rest(portA, "r.json?shallow=true")).json()).toEqual({ a: true, b: true, c: true, list: true });
    expect(await (await rest(portA, 'r.json?orderBy="$key"&limitToFirst=2')).json()).toEqual({ a: { x: 1, y: 2 }, b: 2 });
    expect(await (await rest(portA, 'r.json?orderBy="$key"&startAt="b"&endAt="c"')).json()).toEqual({ b: 2, c: 3 });
    // As on Firebase, value and child orderings need an .indexOn rule over REST.
    expect((await rest(portA, 'r.json?orderBy="$value"&startAt=3')).status).toBe(400);
    expect((await rest(portA, 'r.json?orderBy="x"')).status).toBe(400);
    expect((await rest(portA, "r/b.json", { method: "DELETE" })).status).toBe(200);
    expect(await (await rest(portA, "r/b.json")).json()).toBeNull();
  });

  test("ETag conditional writes", async () => {
    await rest(portA, "etag.json", { method: "PUT", body: "1" });
    const res = await rest(portA, "etag.json", { headers: { "X-Firebase-ETag": "true" } });
    const tag = res.headers.get("etag")!;
    expect(tag).toBeTruthy();
    expect((await rest(portA, "etag.json", { method: "PUT", body: "2", headers: { "if-match": tag } })).status).toBe(200);
    const stale = await rest(portA, "etag.json", { method: "PUT", body: "3", headers: { "if-match": tag } });
    expect(stale.status).toBe(412);
    expect(await stale.json()).toBe(2);
    expect((await rest(portA, "nothing.json", { method: "PUT", body: "1", headers: { "if-match": "null_etag" } })).status).toBe(200);
  });

  test("if-none-match: 304 while the value is unchanged, the value and its ETag after a change", async () => {
    await rest(portA, "inm.json", { method: "PUT", body: "1" });
    const read = (tag: string) => rest(portA, "inm.json", { headers: { "if-none-match": tag } });
    const first = await read("wrong_etag");
    expect([first.status, await first.json()]).toEqual([200, 1]);
    const tag = first.headers.get("etag")!;
    const same = await read(tag);
    expect([same.status, await same.text()]).toEqual([304, ""]);
    await rest(portA, "inm.json", { method: "PUT", body: "2" });
    const changed = await read(tag);
    expect([changed.status, await changed.json()]).toEqual([200, 2]);
    expect(changed.headers.get("etag")).not.toBe(tag);
  });

  test("server values over REST", async () => {
    await rest(portA, "sv.json", { method: "PUT", body: JSON.stringify({ t: { ".sv": "timestamp" }, n: { ".sv": { increment: 4 } } }) });
    const v = await (await rest(portA, "sv.json")).json();
    expect(v.n).toBe(4);
    expect(typeof v.t).toBe("number");
  });

  test("SSE streaming sends put and patch events", async () => {
    await rest(portA, "sse.json", { method: "PUT", body: JSON.stringify({ a: 1 }) });
    const ctl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${portB}/sse.json?ns=${NS}`, { headers: { accept: "text/event-stream" }, signal: ctl.signal });
    const reader = res.body!.getReader();
    let text = "";
    const read = async (want: string) => {
      while (!text.includes(want)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await read('"data":{"a":1}');
    await rest(portA, "sse.json", { method: "PATCH", body: JSON.stringify({ b: 2 }) });
    await read("event: patch");
    expect(text).toContain('"data":{"b":2}');
    ctl.abort();
  });
});

describe("security rules", () => {
  const RULES = {
    rules: {
      users: { $uid: { ".read": "auth != null && auth.uid === $uid", ".write": "auth != null && auth.uid === $uid", ".validate": "newData.hasChildren(['name'])" } },
      public: { ".read": true, ".write": "auth != null", ".indexOn": ["n"] },
    },
  };

  test("rules are set by an admin and enforced on REST and the SDK", async () => {
    expect((await rest(portA, ".settings/rules.json", { method: "PUT", body: JSON.stringify(RULES) })).status).toBe(401);
    expect((await rest(portA, ".settings/rules.json", { method: "PUT", body: JSON.stringify(RULES), headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status).toBe(200);
    // The other process picks the new rules up from the change notification.
    await until(async () => (await rest(portB, "users/alice.json")).status === 401);
    expect((await rest(portB, "users/alice.json?auth=user:alice")).status).toBe(200);
    expect((await rest(portB, "users/alice.json?auth=user:bob")).status).toBe(401);
    expect((await rest(portB, "users/alice.json?auth=user:alice", { method: "PUT", body: JSON.stringify({ age: 3 }) })).status).toBe(401);
    expect((await rest(portB, "users/alice.json?auth=user:alice", { method: "PUT", body: JSON.stringify({ name: "A" }) })).status).toBe(200);
    expect((await rest(portB, "public.json")).status).toBe(200);
    expect((await rest(portB, "public/x.json", { method: "PUT", body: "1" })).status).toBe(401);
    expect((await rest(portB, `public/x.json?auth=${ADMIN_TOKEN}`, { method: "PUT", body: "1" })).status).toBe(200);

    // The stored rules come back as text; admin credentials can act as a user (databaseAuthVariableOverride).
    const text = await (await rest(portB, ".settings/rules.json", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).text();
    expect(JSON.parse(text)).toEqual(RULES);
    const as = (override: unknown, path: string) => rest(portB, `${path}?auth=${ADMIN_TOKEN}&auth_variable_override=${encodeURIComponent(JSON.stringify(override))}`);
    expect((await as({ uid: "alice" }, "users/alice.json")).status).toBe(200);
    expect((await as({ uid: "bob" }, "users/alice.json")).status).toBe(401);
    expect((await as(null, "users/alice.json")).status).toBe(401);
    expect((await as(null, "public.json")).status).toBe(200);

    const d = client(portB);
    await expect(set(ref(d, "users/bob"), { name: "B" })).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(get(ref(d, "users/alice"))).rejects.toThrow();
    expect((await get(ref(d, "public/x"))).val()).toBe(1);
  });
});

describe("long polling (the browser SDK's fallback transport) and the upgrade to a WebSocket", () => {
  // What BrowserPollConnection sends: web-safe base64 with "." padding, in URL segments.
  const seg = (n: number, msg: unknown) => `&seg0=${n}&ts0=1&d0=${Buffer.from(JSON.stringify(msg)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, ".")}`;
  const packets = (body: string) => [...body.matchAll(/pRTLPCB9\((\d+),(\[.*?\])\);(?=w\.|\}\))/g)].map((m) => ({ n: Number(m[1]), msgs: JSON.parse(m[2]) }));
  // A connection per request, as a browser's script tags get: polls are held, so they must not queue on one socket.
  const lp = (q: string) =>
    new Promise<string>((resolve, reject) => {
      httpGet(`http://127.0.0.1:${portA}/.lp?ns=${NS}&${q}`, { agent: false }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(body));
      }).on("error", reject);
    });

  test("a session runs over polls, then switches to a WebSocket without losing a message", async () => {
    const open = JSON.stringify({ rules: { ".read": true, ".write": true } });
    expect((await rest(portA, ".settings/rules.json", { method: "PUT", body: open, headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status).toBe(200);
    await until(async () => (await rest(portA, "lp.json")).status === 200);
    await rest(portA, "lp.json", { method: "PUT", body: JSON.stringify({ v: 1 }) });
    const start = await lp("start=t&ser=1&cb=9&v=5");
    const [, id, pw] = start.match(/pLPCommand9\('start',"([^"]+)","([^"]+)"\)/)!;
    const hello = packets(start)[0];
    expect(hello.n).toBe(0);
    const sid = hello.msgs[0].d.d.s;
    expect(typeof sid).toBe("string");
    const auth = `id=${id}&pw=${pw}`;

    // One poll held open, a second carrying a get request: the answer comes back as packet 1.
    const held = lp(`${auth}&ser=1`);
    await new Promise((r) => setTimeout(r, 100));
    const answer = await lp(`${auth}&ser=2${seg(0, { t: "d", d: { r: 1, a: "g", b: { p: "/lp", q: {} } } })}`);
    const got = [...packets(await held), ...packets(answer)];
    expect(got.map((p) => p.n)).toEqual([1]);
    expect(got[0].msgs[0]).toEqual({ t: "d", d: { r: 1, b: { s: "ok", d: { v: 1 } } } });

    // The upgrade: the server offers the switch, answers pings, and ends the poll transport with "n".
    const ws = new WebSocket(`ws://127.0.0.1:${portA}/.ws?ns=${NS}&v=5&s=${sid}`);
    const inbox: any[] = [];
    ws.on("message", (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    await until(() => inbox.some((m) => m.t === "c" && m.d.t === "a"));
    ws.send(JSON.stringify({ t: "c", d: { t: "p", d: {} } }));
    await until(() => inbox.some((m) => m.t === "c" && m.d.t === "o"));
    const last = lp(`${auth}&ser=3`);
    ws.send(JSON.stringify({ t: "c", d: { t: "a", d: {} } }));
    // Sent on the WebSocket before the client's own "n" on the poll: processed after it.
    ws.send(JSON.stringify({ t: "d", d: { r: 2, a: "p", b: { p: "/lp/v", d: 2 } } }));
    const tail = await last;
    expect(packets(tail).flatMap((p) => p.msgs)).toEqual([{ t: "c", d: { t: "n", d: {} } }]);
    expect(tail).toContain("pLPCommand9('close',2)");
    await lp(`${auth}&ser=4${seg(1, { t: "c", d: { t: "n", d: {} } })}`);
    await until(() => inbox.some((m) => m.t === "d" && m.d.r === 2));
    expect(inbox.find((m) => m.t === "d" && m.d.r === 2).d.b.s).toBe("ok");
    expect(await (await rest(portB, "lp/v.json")).json()).toBe(2);
    ws.close();
  });

  test("an upgrade for a session this process does not have is reset", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${portB}/.ws?ns=${NS}&v=5&s=nope`);
    const first = await new Promise<any>((r) => ws.once("message", (d) => r(JSON.parse(d.toString()))));
    expect(first.d.t).toBe("r");
  });
});
