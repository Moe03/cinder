import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import { connect, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { ChangeFeed } from "../changefeed";
import { SubscriptionHub } from "../subscriptions";
import { createPgGatewayStore, startStandaloneGateway, type GatewayAuditEvent } from "../gateway";
import type { PolicyContext } from "@cinderdb/policy";
import { createTestDb, fallbackCommit, fallbackEngine, sleep, waitFor, writeDoc, type TestDb } from "./helpers";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;
let gw: Awaited<ReturnType<typeof startStandaloneGateway>>;
const policyCalls: string[] = [];
const auditEvents: GatewayAuditEvent[] = [];

beforeAll(async () => {
  db = await createTestDb(30);
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine: fallbackEngine, debounceMs: 50 });
  gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
    authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
    policy: {
      async check(ctx: PolicyContext, access, target) {
        const p = typeof target === "string" ? target : target.parent;
        policyCalls.push(`${access}:${p}`);
        return !!ctx.uid && !p.startsWith("secret");
      },
    },
    maxSubsPerConnection: 3,
    sessionTtlMs: 2000,
    heartbeatMs: 1000,
    onError: () => {},
    onAudit: (e) => auditEvents.push(e),
  });
});

afterAll(async () => {
  await gw?.close();
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

/** Minimal client over node:net so the test can stop reading from the socket. */
async function rawWsClient(port: number, msgs: unknown[]): Promise<Socket> {
  const sock = connect(port, "127.0.0.1");
  await new Promise<void>((res, rej) => (sock.once("connect", () => res()), sock.once("error", rej)));
  sock.write(
    `GET /docstore/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );
  await new Promise<void>((res) => sock.once("data", () => res()));
  for (const m of msgs) {
    const payload = Buffer.from(JSON.stringify(m));
    const mask = randomBytes(4);
    const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 255]);
    const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
    for (const part of [head, mask, body]) sock.write(new Uint8Array(part));
  }
  sock.on("error", () => {});
  return sock;
}

class TestClient {
  msgs: any[] = [];
  closed: { code: number; reason: string } | null = null;
  private seq = 0;
  constructor(public ws: WebSocket) {
    ws.on("message", (d) => this.msgs.push(JSON.parse(d.toString())));
    ws.on("close", (code, reason) => (this.closed = { code, reason: reason.toString() }));
    ws.on("error", () => {});
  }
  static async open(url = gw.url): Promise<TestClient> {
    const ws = new WebSocket(url);
    const c = new TestClient(ws);
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("connect timeout")), 3000);
      ws.once("open", () => (clearTimeout(t), res()));
      ws.once("error", (e) => (clearTimeout(t), rej(e)));
    });
    return c;
  }
  send(m: any) {
    this.ws.send(JSON.stringify(m));
  }
  async next(pred: (m: any) => boolean, timeoutMs = 3000, what = "message"): Promise<any> {
    let found: any;
    await waitFor(() => (found = this.msgs.find(pred)) !== undefined, timeoutMs, what);
    return found;
  }
  async req(m: any): Promise<any> {
    const id = `r${++this.seq}`;
    this.send({ ...m, id });
    return this.next((x) => x.t === "res" && x.id === id, 3000, `reply to ${m.t}`);
  }
  async hello(token = "user:alice", extra: any = {}) {
    this.send({ t: "hello", token, ...extra });
    return this.next((m) => m.t === "ready" || m.t === "error", 3000, "ready");
  }
  snaps(id: string) {
    return this.msgs.filter((m) => m.t === "snap" && m.id === id);
  }
  close() {
    this.ws.terminate();
  }
}

describe("gateway", () => {
  test("rejects a bad token and requires hello first", async () => {
    const a = await TestClient.open();
    expect(await a.hello("nope")).toMatchObject({ t: "error", code: "unauthenticated" });
    await waitFor(() => a.closed !== null, 2000, "close");
    expect(a.closed!.code).toBe(4401);
    const b = await TestClient.open();
    b.send({ t: "get", id: 1, path: "a/b" });
    await waitFor(() => b.closed !== null, 2000, "close");
    expect(b.closed!.code).toBe(4401);
  });

  test("a gateway without a policy refuses to start", async () => {
    await expect(
      startStandaloneGateway({
        hub,
        store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
        authenticate: async () => null,
      } as any)
    ).rejects.toThrow(/policy/);
  });

  test("no token: an anonymous session (uid null) where the policy decides per request; ready carries uid", async () => {
    const a = await TestClient.open();
    a.send({ t: "hello" });
    const r = await a.next((m) => m.t === "ready" || m.t === "error", 3000, "ready");
    expect(r).toMatchObject({ t: "ready", uid: null, resumed: [] });
    const g = await a.req({ t: "get", path: "anon/x" });
    expect(g).toMatchObject({ ok: false, code: "permission-denied" });
    a.send({ t: "sub", id: "s", kind: "doc", path: "anon/x" });
    expect(await a.next((m) => m.t === "res" && m.id === "s", 3000, "sub denied")).toMatchObject({ ok: false, code: "permission-denied" });
    await sleep(100);
    expect(a.closed).toBeNull(); // the socket stays up: no reconnect loop for signed-out pages
    const b = await TestClient.open();
    expect(await b.hello("user:zed")).toMatchObject({ t: "ready", uid: "zed" });
    a.close();
    b.close();
    // Opting out restores the old behaviour.
    const strict = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
      authenticate: async () => null,
      allowAnonymous: false,
      policy: { check: async () => false },
      onError: () => {},
    });
    try {
      const c = await TestClient.open(strict.url);
      expect(await c.hello("")).toMatchObject({ t: "error", code: "unauthenticated" });
      await waitFor(() => c.closed !== null, 2000, "close");
      expect(c.closed!.code).toBe(4401);
    } finally {
      await strict.close();
    }
  });

  test("get, query, count and atomic writes with transforms, all policy-checked", async () => {
    const c = await TestClient.open();
    expect(await c.hello()).toMatchObject({ t: "ready" });
    policyCalls.length = 0;
    const w = await c.req({
      t: "write",
      ops: [
        { op: "set", path: "notes/n1", data: { title: "a", count: 1, tags: ["x"] } },
        { op: "create", path: "notes/n2", data: { title: "b", count: 5 } },
      ],
    });
    expect(w).toMatchObject({ ok: true });
    const upd = await c.req({
      t: "write",
      ops: [{ op: "update", path: "notes/n1", data: { count: { __fv: "increment", v: 2 }, tags: { __fv: "arrayUnion", v: ["y"] }, title: { __fv: "delete" } } }],
    });
    expect(upd.ok).toBe(true);
    const g = await c.req({ t: "get", path: "notes/n1" });
    expect(g.doc.data).toEqual({ count: 3, tags: ["x", "y"] });
    expect(g.doc.updateTime.__t).toBe("ts");
    const qr = await c.req({ t: "query", spec: { parent: "notes", where: [{ field: "count", op: ">", value: 2 }], orderBy: [{ field: "count", dir: "asc" }] } });
    expect(qr.docs.map((d: any) => d.path)).toEqual(["notes/n1", "notes/n2"]);
    expect(qr.version).toBeGreaterThan(0);
    const cnt = await c.req({ t: "count", spec: { parent: "notes", where: [], orderBy: [] } });
    expect(cnt.count).toBe(2);
    const dup = await c.req({ t: "write", ops: [{ op: "create", path: "notes/n2", data: {} }] });
    expect(dup).toMatchObject({ ok: false, code: "already-exists" });
    const missing = await c.req({ t: "write", ops: [{ op: "update", path: "notes/zz", data: { a: 1 } }] });
    expect(missing).toMatchObject({ ok: false, code: "not-found" });
    // Atomic: one denied op blocks the whole write.
    const denied = await c.req({ t: "write", ops: [{ op: "set", path: "notes/n3", data: {} }, { op: "set", path: "secret/s", data: {} }] });
    expect(denied).toMatchObject({ ok: false, code: "permission-denied" });
    expect((await c.req({ t: "get", path: "notes/n3" })).doc).toBeNull();
    expect((await c.req({ t: "get", path: "secret/s" })).code).toBe("permission-denied");
    expect((await c.req({ t: "query", spec: { parent: "secret", where: [], orderBy: [] } })).code).toBe("permission-denied");
    expect((await c.req({ t: "get", path: "notes" })).code).toBe("invalid-argument");
    expect(policyCalls).toContain("write:notes/n1");
    expect(policyCalls).toContain("read:notes/n1");
    expect(policyCalls).toContain("list:notes");
    c.close();
  });

  test("onAudit: committed and failed writes, every denial and rejected tokens, with uid and paths, never data", async () => {
    auditEvents.length = 0;
    const bad = await TestClient.open();
    await bad.hello("nope");
    const c = await TestClient.open();
    expect(await c.hello("user:auditor")).toMatchObject({ t: "ready" });
    expect((await c.req({ t: "write", ops: [{ op: "set", path: "notes/a1", data: { secret: "s" } }] })).ok).toBe(true);
    await c.req({ t: "write", ops: [{ op: "create", path: "notes/a1", data: {} }] }); // already-exists
    await c.req({ t: "write", ops: [{ op: "set", path: "notes/a2", data: {} }, { op: "set", path: "secret/x", data: {} }] });
    await c.req({ t: "get", path: "secret/x" });
    await c.req({ t: "query", spec: { parent: "secret", where: [], orderBy: [] } });
    c.send({ t: "sub", id: "as", kind: "doc", path: "secret/y" });
    await c.next((m) => m.t === "res" && m.id === "as", 3000, "sub denied");
    const brief = auditEvents.map((e) => `${e.kind}:${e.access ?? ""}:${e.uid}:${e.paths.join(",")}`);
    expect(brief).toEqual([
      "unauthenticated::null:",
      "write:write:auditor:notes/a1",
      "write_failed:write:auditor:notes/a1",
      "denied:write:auditor:secret/x",
      "denied:read:auditor:secret/x",
      "denied:list:auditor:secret",
      "denied:read:auditor:secret/y",
    ]);
    expect(auditEvents[2].code).toBe("already-exists");
    expect(auditEvents[3].ops).toEqual([{ op: "set", path: "notes/a2" }, { op: "set", path: "secret/x" }]);
    expect(JSON.stringify(auditEvents.map(({ req, ...e }) => e))).not.toContain('"s"');
    expect(auditEvents.every((e) => !!e.req?.headers)).toBe(true);
    bad.close();
    c.close();
  });

  test("writes from one client apply in the order sent", async () => {
    const c = await TestClient.open();
    await c.hello();
    for (let i = 0; i < 30; i++) c.send({ t: "write", id: `w${i}`, ops: [{ op: "set", path: "seq/x", data: { last: i } }] });
    await waitFor(() => c.msgs.filter((m) => m.t === "res" && String(m.id).startsWith("w")).length === 30, 5000, "30 writes");
    const g = await c.req({ t: "get", path: "seq/x" });
    expect(g.doc.data.last).toBe(29);
    c.close();
  });

  test("doc and query subscriptions stream snapshots; unsub stops them; limits enforced", async () => {
    const c = await TestClient.open();
    await c.hello();
    c.send({ t: "sub", id: "d", kind: "doc", path: "live/a" });
    c.send({ t: "sub", id: "q", kind: "query", spec: { parent: "live", where: [], orderBy: [{ field: "n", dir: "asc" }] } });
    await c.next((m) => m.t === "snap" && m.id === "d" && m.initial, 3000, "doc initial");
    await c.next((m) => m.t === "snap" && m.id === "q" && m.initial, 3000, "query initial");
    expect(c.snaps("d")[0].doc).toBeNull();
    await c.req({ t: "write", ops: [{ op: "set", path: "live/a", data: { n: 2 } }, { op: "set", path: "live/b", data: { n: 1 } }] });
    await c.next((m) => m.t === "snap" && m.id === "d" && !m.initial, 3000, "doc change");
    await waitFor(() => c.snaps("q").length >= 2, 3000, "query change");
    const qs = c.snaps("q").slice(1).flatMap((s) => s.changes);
    expect(qs.map((x: any) => [x.type, x.doc.path, x.newIndex])).toEqual([
      ["added", "live/b", 0],
      ["added", "live/a", 1],
    ]);
    expect(c.snaps("d")[1].doc.data).toEqual({ n: 2 });
    // Subscription limit (3 per connection).
    c.send({ t: "sub", id: "x1", kind: "doc", path: "live/x1" });
    c.send({ t: "sub", id: "x2", kind: "doc", path: "live/x2" });
    const over = await c.next((m) => m.t === "res" && m.id === "x2", 3000, "limit error");
    expect(over).toMatchObject({ ok: false, code: "resource-exhausted" });
    // Denied subscription (free a slot first).
    c.send({ t: "unsub", id: "x1" });
    c.send({ t: "sub", id: "s", kind: "doc", path: "secret/a" });
    expect(await c.next((m) => m.t === "res" && m.id === "s")).toMatchObject({ ok: false, code: "permission-denied" });
    // Unsub.
    c.send({ t: "unsub", id: "d" });
    await sleep(50);
    const n = c.snaps("d").length;
    await c.req({ t: "write", ops: [{ op: "set", path: "live/a", data: { n: 3 } }] });
    await waitFor(() => c.snaps("q").length >= 3, 3000, "query still live");
    expect(c.snaps("d").length).toBe(n);
    c.close();
  });

  test("resume after reconnect replays exactly what was missed", async () => {
    const c1 = await TestClient.open();
    const ready = await c1.hello("user:bob");
    c1.send({ t: "sub", id: "q", kind: "query", spec: { parent: "res", where: [], orderBy: [] } });
    const init = await c1.next((m) => m.t === "snap" && m.id === "q" && m.initial, 3000, "initial");
    await writeDoc(db.pool, "res/one", { n: 1 });
    const s1 = await c1.next((m) => m.t === "snap" && m.id === "q" && !m.initial, 3000, "first change");
    const lastVersion = s1.version;
    expect(lastVersion).toBeGreaterThan(init.version);
    c1.close();
    await waitFor(() => gw.gateway.stats.parkedSessions >= 1, 2000, "session parked");
    await writeDoc(db.pool, "res/two", { n: 2 });
    await writeDoc(db.pool, "res/one", { n: 11 });
    await sleep(150);
    const c2 = await TestClient.open();
    const r2 = await c2.hello("user:bob", { sessionId: ready.sessionId, resume: { q: lastVersion } });
    expect(r2).toMatchObject({ t: "ready", sessionId: ready.sessionId, resumed: ["q"] });
    await waitFor(() => c2.snaps("q").length >= 1, 3000, "replayed changes");
    await sleep(100);
    const replayed = c2.snaps("q");
    expect(replayed.every((s) => !s.initial && s.version > lastVersion)).toBe(true);
    const changes = replayed.flatMap((s) => s.changes.map((x: any) => `${x.type}:${x.doc.path}`));
    expect(changes).toEqual(["added:res/two", "modified:res/one"]);
    // Live again after resume.
    await writeDoc(db.pool, "res/three", { n: 3 });
    await waitFor(() => c2.snaps("q").some((s) => s.changes.some((x: any) => x.doc.path === "res/three")), 3000, "live after resume");
    // Another user cannot take the session over.
    const c3 = await TestClient.open();
    const r3 = await c3.hello("user:mallory", { sessionId: ready.sessionId, resume: { q: 0 } });
    expect(r3.sessionId).not.toBe(ready.sessionId);
    expect(r3.resumed).toEqual([]);
    c2.close();
    c3.close();
  });

  test("snapshots lost in flight before the drop are replayed on resume", async () => {
    const c1 = await TestClient.open();
    const ready = await c1.hello("user:dave");
    c1.send({ t: "sub", id: "q", kind: "query", spec: { parent: "flight", where: [], orderBy: [] } });
    await c1.next((m) => m.t === "snap" && m.id === "q" && m.initial, 3000, "initial");
    await writeDoc(db.pool, "flight/a", { n: 1 });
    const s1 = await c1.next((m) => m.t === "snap" && m.id === "q" && !m.initial, 3000, "first change");
    await writeDoc(db.pool, "flight/b", { n: 2 });
    await c1.next((m) => m.t === "snap" && m.id === "q" && m.changes.some((x: any) => x.doc.path === "flight/b"), 3000, "second change");
    // The client never saw the second snapshot (the link died with it in flight).
    c1.close();
    await waitFor(() => gw.gateway.stats.parkedSessions >= 1, 2000, "session parked");
    const c2 = await TestClient.open();
    const r2 = await c2.hello("user:dave", { sessionId: ready.sessionId, resume: { q: s1.version } });
    expect(r2.resumed).toEqual(["q"]);
    await waitFor(() => c2.snaps("q").length >= 1, 3000, "replayed");
    await sleep(100);
    const changes = c2.snaps("q").flatMap((s) => s.changes.map((x: any) => `${x.type}:${x.doc.path}`));
    expect(changes).toEqual(["added:flight/b"]);
    expect(c2.snaps("q").every((s) => s.version > s1.version && !s.initial)).toBe(true);
    c2.close();
  });

  test("a sub whose missed snapshots left the replay window is not resumed (client re-subscribes)", async () => {
    const small = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
      authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
      policy: { check: async (ctx) => !!ctx.uid },
      sessionTtlMs: 2000,
      replayMaxEntries: 2,
      onError: () => {},
    });
    try {
      const c1 = await TestClient.open(small.url);
      const ready = await c1.hello("user:erin");
      c1.send({ t: "sub", id: "q", kind: "query", spec: { parent: "win", where: [], orderBy: [] } });
      c1.send({ t: "sub", id: "d", kind: "doc", path: "other/x" });
      const init = await c1.next((m) => m.t === "snap" && m.id === "q" && m.initial, 3000, "initial");
      await c1.next((m) => m.t === "snap" && m.id === "d" && m.initial, 3000, "doc initial");
      for (let i = 0; i < 4; i++) {
        await writeDoc(db.pool, `win/d${i}`, { i });
        await c1.next((m) => m.t === "snap" && m.id === "q" && m.changes.some((x: any) => x.doc.path === `win/d${i}`), 3000, `change ${i}`);
      }
      const d = c1.snaps("d")[0];
      c1.close();
      await waitFor(() => small.gateway.stats.parkedSessions >= 1, 2000, "parked");
      const c2 = await TestClient.open(small.url);
      // q resumes from its initial version: the changes after it were trimmed, so q is dropped.
      const r2 = await c2.hello("user:erin", { sessionId: ready.sessionId, resume: { q: init.version, d: d.version } });
      expect(r2.sessionId).toBe(ready.sessionId);
      expect(r2.resumed).toEqual(["d"]);
      await sleep(150);
      expect(c2.snaps("q")).toEqual([]);
      c2.send({ t: "sub", id: "q", kind: "query", spec: { parent: "win", where: [], orderBy: [] } });
      const fresh = await c2.next((m) => m.t === "snap" && m.id === "q" && m.initial, 3000, "fresh initial");
      expect(fresh.changes.map((x: any) => x.doc.path)).toEqual(["win/d0", "win/d1", "win/d2", "win/d3"]);
      c2.close();
    } finally {
      await small.close();
    }
  });

  test("expired sessions resync with resumed: []", async () => {
    const c1 = await TestClient.open();
    const ready = await c1.hello("user:carol");
    c1.send({ t: "sub", id: "d", kind: "doc", path: "exp/a" });
    await c1.next((m) => m.t === "snap" && m.id === "d");
    c1.close();
    await sleep(2300); // sessionTtlMs = 2000
    const c2 = await TestClient.open();
    const r = await c2.hello("user:carol", { sessionId: ready.sessionId, resume: { d: 1 } });
    expect(r.resumed).toEqual([]);
    expect(r.sessionId).not.toBe(ready.sessionId);
    c2.close();
  }, 10000);

  test("app-level ping and backpressure close", async () => {
    const small = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
      authenticate: async () => ({ uid: "u", claims: {} }),
      policy: { check: async () => true },
      softBufferBytes: 0,
      hardBufferBytes: 256 * 1024,
      onError: () => {},
    });
    try {
      const c = await TestClient.open(small.url);
      await c.hello();
      c.send({ t: "ping", ts: 42 });
      expect(await c.next((m) => m.t === "pong")).toMatchObject({ ts: 42 });
      c.close();
      // A raw TCP client that subscribes and then stops reading, so the server buffer grows.
      const sock = await rawWsClient(small.port, [
        { t: "hello", token: "x" },
        { t: "sub", id: "q", kind: "query", spec: { parent: "bp", where: [], orderBy: [] } },
      ]);
      await waitFor(() => small.gateway.stats.subs === 1, 3000, "raw client subscribed");
      sock.pause();
      const big = "x".repeat(64 * 1024);
      for (let i = 0; i < 400 && small.gateway.stats.subs > 0; i++) await writeDoc(db.pool, `bp/d${i}`, { big, i });
      await waitFor(() => small.gateway.stats.subs === 0, 5000, "slow consumer dropped");
      sock.destroy();
    } finally {
      await small.close();
    }
  }, 15000);
});

describe("gateway heartbeat", () => {
  async function withGateway(skipPingWhenActive: boolean, fn: (g: Awaited<ReturnType<typeof startStandaloneGateway>>) => Promise<void>) {
    const g = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
      authenticate: async () => ({ uid: "u", claims: {} }),
      policy: { check: async () => true },
      heartbeatMs: 100,
      skipPingWhenActive,
      onError: () => {},
    });
    try {
      await fn(g);
    } finally {
      await g.close();
    }
  }

  for (const skip of [false, true]) {
    test(`skipPingWhenActive=${skip}: busy sockets ${skip ? "get no" : "still get"} protocol pings; quiet ones are pinged and kept; dead ones are terminated`, async () => {
      await withGateway(skip, async (g) => {
        const busy = await TestClient.open(g.url);
        const quiet = await TestClient.open(g.url);
        await busy.hello();
        await quiet.hello();
        let busyPings = 0;
        let quietPings = 0;
        busy.ws.on("ping", () => busyPings++);
        quiet.ws.on("ping", () => quietPings++);
        // A raw client that never answers protocol pings (a dead link the kernel has not noticed).
        const dead = await rawWsClient(g.port, [{ t: "hello", token: "x" }]);
        await waitFor(() => g.gateway.stats.connections === 3, 2000, "three sockets");
        const appPing = setInterval(() => busy.send({ t: "ping", ts: Date.now() }), 40);
        await sleep(700);
        clearInterval(appPing);
        if (skip) expect(busyPings).toBe(0);
        else expect(busyPings).toBeGreaterThanOrEqual(3);
        expect(quietPings).toBeGreaterThanOrEqual(3);
        expect(busy.closed).toBeNull();
        expect(quiet.closed).toBeNull();
        expect(g.gateway.stats.connections).toBe(2); // the dead one is gone
        // A busy socket that goes silent is pinged again (and kept, since it answers).
        await sleep(350);
        expect(busyPings).toBeGreaterThanOrEqual(skip ? 1 : 4);
        expect(busy.closed).toBeNull();
        busy.close();
        quiet.close();
        dead.destroy();
      });
    });
  }
});
