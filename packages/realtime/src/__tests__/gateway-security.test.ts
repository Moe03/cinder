// Hardening of the browser gateway: re-authentication, batch checks, request bounds, origins, connection caps.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import { ChangeFeed } from "../changefeed";
import { SubscriptionHub } from "../subscriptions";
import { createPgGatewayStore, startStandaloneGateway, type GatewayOptions } from "../gateway";
import type { PolicyContext } from "@cinderdb/policy";
import { createTestDb, fallbackCommit, fallbackEngine, sleep, waitFor, writeDoc, type TestDb } from "./helpers";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;
const gateways: Awaited<ReturnType<typeof startStandaloneGateway>>[] = [];

/** Test tokens: "user:<uid>[:<expiresAtMs>][:<claim>]". Tokens in `revoked` fail authentication. */
const revoked = new Set<string>();
async function authenticate(token: string | undefined) {
  if (!token?.startsWith("user:") || revoked.has(token)) return null;
  const [, uid, exp, role] = token.split(":");
  return { uid: uid!, claims: role ? { role } : {}, ...(exp ? { expiresAt: Number(exp) } : {}) };
}
/** Read access to `private/*` needs the `staff` claim; `members/*` needs a member doc; the rest is open to users. */
const policy = {
  async check(ctx: PolicyContext, access: string, target: any) {
    if (!ctx.uid) return false;
    const p: string = typeof target === "string" ? target : target.parent;
    if (p.startsWith("private")) return ctx.claims.role === "staff";
    if (p.startsWith("club")) {
      const r = await db.pool.query("select 1 from docstore_docs where path = $1 and not deleted", [`clubMembers/${ctx.uid}`]);
      return r.rows.length > 0;
    }
    return true;
  },
};

async function gateway(extra: Partial<GatewayOptions> = {}) {
  const gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
    authenticate,
    policy,
    onError: () => {},
    ...extra,
  } as GatewayOptions);
  gateways.push(gw);
  return gw;
}

beforeAll(async () => {
  db = await createTestDb(20);
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine: fallbackEngine, debounceMs: 20 });
});

afterAll(async () => {
  for (const g of gateways) await g.close();
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

class Client {
  msgs: any[] = [];
  closed: { code: number } | null = null;
  private seq = 0;
  constructor(public ws: WebSocket) {
    ws.on("message", (d) => this.msgs.push(JSON.parse(d.toString())));
    ws.on("close", (code) => (this.closed = { code }));
    ws.on("error", () => {});
  }
  static async open(url: string, headers: Record<string, string> = {}): Promise<Client> {
    const c = new Client(new WebSocket(url, { headers }));
    await new Promise<void>((res, rej) => (c.ws.once("open", () => res()), c.ws.once("error", rej)));
    return c;
  }
  send(m: any) {
    this.ws.send(JSON.stringify(m));
  }
  async next(pred: (m: any) => boolean, ms = 3000, what = "message") {
    let found: any;
    await waitFor(() => (found = this.msgs.find(pred)) !== undefined, ms, what);
    return found;
  }
  async req(m: any) {
    const id = `r${++this.seq}`;
    this.send({ ...m, id });
    return this.next((x) => x.t === "res" && x.id === id, 3000, `reply to ${m.t}`);
  }
  async hello(token: string) {
    this.send({ t: "hello", token });
    return this.next((m) => m.t === "ready" || m.t === "error", 3000, "ready");
  }
  async closedWith(ms = 3000) {
    await waitFor(() => this.closed !== null, ms, "close");
    return this.closed!.code;
  }
}

const spec = (parent: string, extra: any = {}) => ({ parent, where: [], orderBy: [], ...extra });

describe("re-authentication", () => {
  test("an expired token is refused at hello, and a session closes with 4401 when its token expires", async () => {
    const gw = await gateway({ authGraceMs: 100 });
    const stale = await Client.open(gw.url);
    expect(await stale.hello(`user:alice:${Date.now() - 10_000}`)).toMatchObject({ t: "error", code: "unauthenticated" });
    expect(await stale.closedWith()).toBe(4401);

    const c = await Client.open(gw.url);
    await c.hello(`user:alice:${Date.now() + 300}`);
    await c.next((m) => m.t === "reauth", 2000, "reauth request");
    expect(await c.closedWith(3000)).toBe(4401);
  });

  test("{t:auth} with a fresh token keeps the session open past the old expiry", async () => {
    const gw = await gateway({ authGraceMs: 100 });
    const c = await Client.open(gw.url);
    await c.hello(`user:bob:${Date.now() + 300}`);
    c.send({ t: "auth", id: "a1", token: `user:bob:${Date.now() + 60_000}` });
    expect(await c.next((m) => m.t === "auth" && m.id === "a1")).toMatchObject({ ok: true, uid: "bob" });
    await sleep(700);
    expect(c.closed).toBeNull();
    expect((await c.req({ t: "get", path: "open/x" })).ok).toBe(true);
    // Another user's token is refused (a new connection is needed), a rejected token closes the socket.
    c.send({ t: "auth", id: "a2", token: "user:mallory" });
    expect(await c.next((m) => m.t === "auth" && m.id === "a2")).toMatchObject({ ok: false, code: "failed-precondition" });
    c.send({ t: "auth", id: "a3", token: "garbage" });
    expect(await c.closedWith()).toBe(4401);
  });

  test("periodic re-authentication closes a revoked session", async () => {
    const gw = await gateway({ reauthIntervalMs: 200 });
    const token = "user:carol:" + (Date.now() + 60_000);
    const c = await Client.open(gw.url);
    await c.hello(token);
    await sleep(350);
    expect(c.closed).toBeNull();
    revoked.add(token);
    expect(await c.closedWith(2000)).toBe(4401);
  });

  test("live subscriptions are re-checked when the claims change and periodically", async () => {
    const gw = await gateway({ reauthIntervalMs: 200 });
    await writeDoc(db.pool, "private/p1", { v: 1 });
    await writeDoc(db.pool, "club/c1", { v: 1 });
    await writeDoc(db.pool, "clubMembers/dave", { since: 1 });
    const c = await Client.open(gw.url);
    await c.hello("user:dave::staff");
    c.send({ t: "sub", id: "s1", kind: "doc", path: "private/p1" });
    c.send({ t: "sub", id: "s2", kind: "doc", path: "club/c1" });
    await c.next((m) => m.t === "snap" && m.id === "s1");
    await c.next((m) => m.t === "snap" && m.id === "s2");
    // Same user, claims without "staff": the private sub is dropped at once.
    c.send({ t: "auth", id: "a", token: "user:dave" });
    expect(await c.next((m) => m.t === "res" && m.id === "s1")).toMatchObject({ ok: false, code: "permission-denied" });
    // Membership removed: the periodic re-check drops the club sub.
    await db.pool.query("update docstore_docs set deleted = true where path = 'clubMembers/dave'");
    expect(await c.next((m) => m.t === "res" && m.id === "s2", 2000)).toMatchObject({ ok: false, code: "permission-denied" });
    expect(c.closed).toBeNull();
  });
});

describe("writes", () => {
  test("an op-by-op policy cannot see two ops on one document together, so such a batch is refused", async () => {
    const gw = await gateway();
    const c = await Client.open(gw.url);
    await c.hello("user:erin");
    const inc = { op: "update", path: "polls/p1", data: { votes: { __fv: "increment", v: 1 } } };
    await writeDoc(db.pool, "polls/p1", { votes: 0 });
    expect(await c.req({ t: "write", ops: [inc, inc] })).toMatchObject({ ok: false, code: "invalid-argument" });
    expect((await c.req({ t: "write", ops: [inc] })).ok).toBe(true);
  });

  test("a policy with checkWrites judges the batch at once and its reads bind the commit", async () => {
    const seen: any[] = [];
    let attempts = 0;
    const expectSeen: any[] = [];
    const gw = await gateway({
      policy: {
        check: async () => true,
        async checkWrites(_ctx, ops, opts) {
          seen.push(ops.length);
          opts?.reads?.set("teams/t1", 7);
          return true;
        },
      },
      store: {
        get: async () => null,
        query: async () => ({ docs: [], version: 0 }),
        count: async () => 0,
        async write(_ops, _meta, expect) {
          expectSeen.push(expect);
          if (++attempts === 1) throw Object.assign(new Error("changed"), { code: "aborted" });
          return { version: 1 };
        },
      },
    });
    const c = await Client.open(gw.url);
    await c.hello("user:frank");
    const r = await c.req({ t: "write", ops: [{ op: "set", path: "a/1", data: {} }, { op: "update", path: "a/1", data: { x: 1 } }] });
    expect(r.ok).toBe(true);
    // Checked as one batch, retried after the aborted commit, each time bound to the versions read.
    expect(seen).toEqual([2, 2]);
    expect(expectSeen).toEqual([{ "teams/t1": 7 }, { "teams/t1": 7 }]);
  });
});

describe("bounds", () => {
  test("query size, result size and value lists are capped", async () => {
    const gw = await gateway({ maxQueryResults: 5, maxFilters: 3, maxFilterValues: 2 });
    for (let i = 0; i < 8; i++) await writeDoc(db.pool, `big/d${i}`, { n: i });
    const c = await Client.open(gw.url);
    await c.hello("user:gina");
    expect(await c.req({ t: "query", spec: spec("big") })).toMatchObject({ ok: false, code: "resource-exhausted" });
    expect((await c.req({ t: "query", spec: spec("big", { limit: 5 }) })).docs).toHaveLength(5);
    expect(await c.req({ t: "query", spec: spec("big", { limit: 6 }) })).toMatchObject({ ok: false, code: "invalid-argument" });
    const f = { field: "n", op: ">=", value: 0 };
    expect(await c.req({ t: "query", spec: spec("big", { limit: 1, where: [f, f, f, f] }) })).toMatchObject({ ok: false, code: "invalid-argument" });
    expect(await c.req({ t: "query", spec: spec("big", { limit: 1, where: [{ field: "n", op: "in", value: [1, 2, 3] }] }) })).toMatchObject({ ok: false, code: "invalid-argument" });
    // An unbounded listener whose result grows past the cap ends with resource-exhausted.
    c.send({ t: "sub", id: "q", kind: "query", spec: spec("big") });
    expect(await c.next((m) => m.t === "res" && m.id === "q")).toMatchObject({ ok: false, code: "resource-exhausted" });
  });

  test("requests past the queue bound are refused, not queued", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const gw = await gateway({
      maxInflightPerConnection: 1,
      maxQueuedPerConnection: 1,
      store: { get: async () => (await gate, null), query: async () => ({ docs: [], version: 0 }), count: async () => 0, write: async () => ({ version: 1 }) },
    });
    const c = await Client.open(gw.url);
    await c.hello("user:hal");
    for (let i = 0; i < 4; i++) c.send({ t: "get", id: `g${i}`, path: "open/x" });
    const refused = await c.next((m) => m.t === "res" && m.code === "resource-exhausted");
    expect(["g2", "g3"]).toContain(refused.id);
    release();
    await c.next((m) => m.t === "res" && m.id === "g1" && m.ok);
  });

  test("message rate and connections per client are capped", async () => {
    const gw = await gateway({ maxMessagesPerSecond: 20, maxConnectionsPerClient: 2 });
    const a = await Client.open(gw.url);
    await a.hello("user:ivy");
    for (let i = 0; i < 100; i++) a.send({ t: "ping", ts: i });
    expect(await a.closedWith()).toBe(1008);
    const b = await Client.open(gw.url);
    const c = await Client.open(gw.url);
    await expect(Client.open(gw.url)).rejects.toThrow(/429/);
    b.ws.close();
    c.ws.close();
  });

  test("allowedOrigins refuses other browser origins", async () => {
    const gw = await gateway({ allowedOrigins: ["https://app.example.com"] });
    await expect(Client.open(gw.url, { origin: "https://evil.example.net" })).rejects.toThrow(/403/);
    const ok = await Client.open(gw.url, { origin: "https://app.example.com" });
    expect((await ok.hello("user:jay")).t).toBe("ready");
    // Not a browser (no Origin header): allowed.
    const server = await Client.open(gw.url);
    expect((await server.hello("user:jay")).t).toBe("ready");
  });
});

describe("review round 2", () => {
  test("a filter that is half field filter, half composite is refused (N3)", async () => {
    const gw = await gateway();
    await writeDoc(db.pool, "shape/a", { n: 1 });
    const c = await Client.open(gw.url);
    await c.hello("user:kim");
    const bad = [
      { field: "n", op: ">=", value: 0, filters: [] },
      { op: ">=", filters: [{ field: "n", op: "==", value: 1 }] },
      { op: "or", field: "n", filters: [{ field: "n", op: "==", value: 1 }] },
      { op: "and" },
      { op: "or", filters: "x" },
      { op: "==", value: 1 },
    ];
    for (const f of bad) {
      expect(await c.req({ t: "query", spec: spec("shape", { where: [f] }) })).toMatchObject({ ok: false, code: "invalid-argument" });
      expect(await c.req({ t: "count", spec: spec("shape", { where: [{ op: "or", filters: [f] }] }) })).toMatchObject({ ok: false, code: "invalid-argument" });
    }
    const or = { op: "or", filters: [{ field: "n", op: "==", value: 1 }, { field: "n", op: "==", value: 2 }] };
    expect((await c.req({ t: "query", spec: spec("shape", { where: [or] }) })).ok).toBe(true);
  });

  test("offset and count are capped (N9)", async () => {
    const gw = await gateway({ maxQueryResults: 5, maxCountResults: 6 });
    for (let i = 0; i < 8; i++) await writeDoc(db.pool, `cnt/d${i}`, { n: i });
    const c = await Client.open(gw.url);
    await c.hello("user:lee");
    expect(await c.req({ t: "query", spec: spec("cnt", { limit: 1, offset: 6 }) })).toMatchObject({ ok: false, code: "invalid-argument" });
    expect(await c.req({ t: "query", spec: spec("cnt", { limit: 1, offset: 2000000000 }) })).toMatchObject({ ok: false, code: "invalid-argument" });
    expect((await c.req({ t: "query", spec: spec("cnt", { limit: 1, offset: 5 }) })).ok).toBe(true);
    expect(await c.req({ t: "count", spec: spec("cnt") })).toMatchObject({ ok: false, code: "resource-exhausted" });
    expect(await c.req({ t: "count", spec: spec("cnt", { limit: 3 }) })).toMatchObject({ ok: true, count: 3 });
    await db.pool.query("update docstore_docs set deleted = true where path in ('cnt/d6', 'cnt/d7')");
    expect(await c.req({ t: "count", spec: spec("cnt") })).toMatchObject({ ok: true, count: 6 });
  });

  test("behind trusted proxies the socket cap is per client, from a right-most X-Forwarded-For walk (N4)", async () => {
    const gw = await gateway({ maxConnectionsPerClient: 2, trustedProxies: ["10.0.0.0/8"] });
    const from = (xff: string) => Client.open(gw.url, { "x-forwarded-for": xff });
    const a1 = await from("203.0.113.1");
    // A client prepending a fake hop still lands on its own address.
    const a2 = await from("198.51.100.7, 203.0.113.1");
    await expect(from("203.0.113.1, 10.1.2.3")).rejects.toThrow(/429/);
    const b = await from("203.0.113.2");
    expect((await b.hello("user:mo")).t).toBe("ready");
    // A malformed hop after the client's own proxies is refused, not given a shared bucket.
    await expect(from("not-an-ip")).rejects.toThrow(/400/);
    for (const x of [a1, a2, b]) x.ws.close();
  });

  test("without trusted proxies X-Forwarded-For is ignored, CINDER_TRUSTED_PROXIES enables the walk, and a loopback-only gateway warns (N4)", async () => {
    const warnings: string[] = [];
    const plain = await gateway({ maxConnectionsPerClient: 2, onWarning: (m) => warnings.push(m) });
    const p1 = await Client.open(plain.url, { "x-forwarded-for": "203.0.113.1" });
    const p2 = await Client.open(plain.url, { "x-forwarded-for": "203.0.113.2" });
    await expect(Client.open(plain.url, { "x-forwarded-for": "203.0.113.3" })).rejects.toThrow(/429/);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("trustedProxies");
    p1.ws.close();
    p2.ws.close();

    const saved = process.env.CINDER_TRUSTED_PROXIES;
    process.env.CINDER_TRUSTED_PROXIES = "10.0.0.0/8";
    try {
      const viaEnv = await gateway({ maxConnectionsPerClient: 1, onWarning: (m) => warnings.push(m) });
      const e1 = await Client.open(viaEnv.url, { "x-forwarded-for": "203.0.113.1" });
      const e2 = await Client.open(viaEnv.url, { "x-forwarded-for": "203.0.113.2" });
      await expect(Client.open(viaEnv.url, { "x-forwarded-for": "203.0.113.2" })).rejects.toThrow(/429/);
      expect(warnings.length).toBe(1);
      e1.ws.close();
      e2.ws.close();
    } finally {
      if (saved === undefined) delete process.env.CINDER_TRUSTED_PROXIES;
      else process.env.CINDER_TRUSTED_PROXIES = saved;
    }
  });

  test("resume re-checks access before replaying what was buffered while parked (N10)", async () => {
    const gw = await gateway({ sessionTtlMs: 5000 });
    await writeDoc(db.pool, "club/c9", { v: 1 });
    await writeDoc(db.pool, "clubMembers/nia", { since: 1 });
    const c = await Client.open(gw.url);
    const ready = await c.hello("user:nia");
    c.send({ t: "sub", id: "club", kind: "doc", path: "club/c9" });
    c.send({ t: "sub", id: "open", kind: "doc", path: "open/n9" });
    const first = await c.next((m) => m.t === "snap" && m.id === "club" && m.initial);
    const firstOpen = await c.next((m) => m.t === "snap" && m.id === "open" && m.initial);
    c.ws.close();
    await c.closedWith();
    // While parked: membership removed, then the club doc changes (a snapshot is buffered for the parked session).
    await db.pool.query("update docstore_docs set deleted = true where path = 'clubMembers/nia'");
    await writeDoc(db.pool, "club/c9", { v: 2, secret: "after removal" });
    await writeDoc(db.pool, "open/n9", { v: 2 });
    await sleep(300);
    const r = await Client.open(gw.url);
    r.send({ t: "hello", token: "user:nia", sessionId: ready.sessionId, resume: { club: first.version, open: firstOpen.version } });
    const again = await r.next((m) => m.t === "ready", 3000, "ready");
    expect(again.sessionId).toBe(ready.sessionId);
    expect(again.resumed).toEqual(["open"]);
    await r.next((m) => m.t === "snap" && m.id === "open" && m.doc?.data?.v === 2, 3000, "open replay");
    await sleep(200);
    expect(r.msgs.some((m) => m.t === "snap" && m.id === "club")).toBe(false);
    expect(JSON.stringify(r.msgs)).not.toContain("after removal");
    r.ws.close();
  });
});
