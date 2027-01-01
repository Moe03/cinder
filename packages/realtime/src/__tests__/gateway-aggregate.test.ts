// The gateway's `aggregate` message (count / sum / average in one statement) and the two opt-in flags
// allowCollectionGroupList and allowAnonymousWrites, against the real core engine and @cinderdb/policy.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import { DocStore, commitWireOps } from "@cinderdb/core";
import { pgGate } from "@cinderdb/core/testing";
import { createPolicy, type Rule } from "@cinderdb/policy";
import { ChangeFeed } from "../changefeed";
import { loadCoreEngine } from "../engine";
import { createPgGatewayStore, startStandaloneGateway, type GatewayAuditEvent } from "../gateway";
import { SubscriptionHub } from "../subscriptions";
import { createTestDb, type TestDb } from "./helpers";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;
let store: DocStore;
const gateways: Awaited<ReturnType<typeof startStandaloneGateway>>[] = [];
const audits: GatewayAuditEvent[] = [];

const rules: Rule[] = [
  { name: "items", pattern: "items/{id}", read: (r) => !!r.v.uid, list: (r) => !!r.v.uid, secretFields: ["cost"], hidden: () => ["cost"] },
  { name: "guestbook", pattern: "guestbook/{id}", read: () => true, create: (_r, after) => typeof after.text === "string" },
  {
    name: "messages",
    pattern: "**",
    read: (r) => !!r.v.uid,
    listGroup: (r) => r.spec.collectionId === "messages" && r.spec.where.some((f) => "field" in f && f.field === "to" && f.value === r.v.uid),
  },
];

async function gateway(flags: { allowCollectionGroupList?: boolean; allowAnonymousWrites?: boolean } = {}) {
  const engine = await loadCoreEngine();
  const policy = createPolicy({ rules, data: { getDoc: async (p) => (await store.get(p))?.data ?? null }, allowAnonymousWrites: true });
  const gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({ pool: db.pool, engine, commitWrites: (ops, meta) => commitWireOps(store, ops as any, meta ? { idempotency: meta } : {}) }),
    authenticate: async (token) => (token ? { uid: token, claims: {} } : null),
    policy,
    maxCountResults: 50,
    onError: () => {},
    onAudit: (e) => audits.push(e),
    ...flags,
  });
  gateways.push(gw);
  return gw;
}

class Client {
  private seq = 0;
  private msgs: any[] = [];
  private waiters: (() => void)[] = [];
  constructor(private ws: WebSocket) {
    ws.on("message", (d) => {
      this.msgs.push(JSON.parse(d.toString()));
      for (const w of this.waiters.splice(0)) w();
    });
  }
  static async open(url: string, token?: string): Promise<Client> {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => (ws.once("open", res), ws.once("error", rej)));
    const c = new Client(ws);
    ws.send(JSON.stringify({ t: "hello", token }));
    await c.next((m) => m.t === "ready");
    return c;
  }
  async next(pred: (m: any) => boolean): Promise<any> {
    for (let i = 0; i < 200; i++) {
      const hit = this.msgs.find(pred);
      if (hit) {
        this.msgs.splice(this.msgs.indexOf(hit), 1);
        return hit;
      }
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 25);
      });
    }
    throw new Error("timeout waiting for a message");
  }
  send(m: Record<string, unknown>) {
    this.ws.send(JSON.stringify(m));
  }
  req(m: Record<string, unknown>): Promise<any> {
    const id = `r${++this.seq}`;
    this.ws.send(JSON.stringify({ ...m, id }));
    return this.next((x) => x.t === "res" && x.id === id);
  }
  close() {
    this.ws.close();
  }
}

beforeAll(async () => {
  db = await createTestDb(20);
  store = new DocStore(db.pool);
  await store.ensureSchema();
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine: await loadCoreEngine(), debounceMs: 5 });
  await store.commit([
    { op: "set", path: "items/a", data: { n: 1, f: 0.1, cost: 100 } },
    { op: "set", path: "items/b", data: { n: 2, f: 0.2, cost: 200 } },
    { op: "set", path: "items/c", data: { n: "x" } },
    { op: "set", path: "items/d", data: { n: { __t: "num", v: "NaN" } } },
    { op: "set", path: "items/e", data: { other: true } },
    { op: "set", path: "rooms/r1/messages/m1", data: { to: "alice", n: 1 } },
    { op: "set", path: "rooms/r2/messages/m2", data: { to: "bob", n: 2 } },
    { op: "set", path: "rooms/r2/messages/m3", data: { to: "alice", n: 3 } },
  ]);
});

afterAll(async () => {
  for (const g of gateways) await g.close();
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

const spec = (parent: string, where: unknown[] = [], extra: Record<string, unknown> = {}) => ({ parent, where, orderBy: [], ...extra });
const group = (collectionId: string, where: unknown[] = []) => ({ parent: "", collectionId, allDescendants: true, where, orderBy: [] });

describe("gateway aggregate", () => {
  test("count, sum and average in one request, NaN in the value encoding", async () => {
    const gw = await gateway();
    const c = await Client.open(gw.url, "alice");
    const r = await c.req({ t: "aggregate", spec: spec("items", [{ field: "n", op: "in", value: [1, 2] }]), aggs: [{ alias: "s", op: "sum", field: "n" }, { alias: "a", op: "avg", field: "f" }, { alias: "c", op: "count" }] });
    expect(r).toMatchObject({ ok: true, result: { s: 3, a: 0.15000000000000002, c: 2 } });
    const all = await c.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "s", op: "sum", field: "n" }, { alias: "c", op: "count" }] });
    expect(all.result).toEqual({ s: { __t: "num", v: "NaN" }, c: 4 });
    const none = await c.req({ t: "aggregate", spec: spec("items", [{ field: "n", op: "==", value: 99 }]), aggs: [{ alias: "a", op: "avg", field: "n" }] });
    expect(none.result).toEqual({ a: null });
    c.close();
  });

  test("bad requests: no aggs, six aggs, malformed aggregation, __name__", async () => {
    const gw = await gateway();
    const c = await Client.open(gw.url, "alice");
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: [] })).toMatchObject({ ok: false, code: "invalid-argument" });
    const six = Array.from({ length: 6 }, (_, i) => ({ alias: `c${i}`, op: "count" }));
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: six })).toMatchObject({ ok: false, code: "invalid-argument" });
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "x", op: "max", field: "n" }] })).toMatchObject({ ok: false, code: "invalid-argument" });
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "x", op: "sum", field: "__name__" }] })).toMatchObject({ ok: false, code: "invalid-argument" });
    c.close();
  });

  test("the policy judges the aggregated fields too: a secret field can never be summed", async () => {
    const gw = await gateway();
    const c = await Client.open(gw.url, "alice");
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "s", op: "sum", field: "cost" }] })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "a", op: "avg", field: "cost" }, { alias: "c", op: "count" }] })).toMatchObject({ ok: false, code: "permission-denied" });
    const anon = await Client.open(gw.url);
    expect(await anon.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "c", op: "count" }] })).toMatchObject({ ok: false, code: "permission-denied" });
    c.close();
    anon.close();
  });

  test("an aggregation over more documents than maxCountResults is refused", async () => {
    await store.commit(Array.from({ length: 60 }, (_, i) => ({ op: "set" as const, path: `items/many${i}`, data: { n: i } })));
    const gw = await gateway();
    const c = await Client.open(gw.url, "alice");
    expect(await c.req({ t: "aggregate", spec: spec("items"), aggs: [{ alias: "s", op: "sum", field: "n" }] })).toMatchObject({ ok: false, code: "resource-exhausted" });
    // A limit bounds it.
    const lim = await c.req({ t: "aggregate", spec: spec("items", [{ field: "n", op: "<", value: 1000 }], { orderBy: [{ field: "n", dir: "desc" }], limit: 3 }), aggs: [{ alias: "s", op: "sum", field: "n" }] });
    expect(lim.result).toEqual({ s: 59 + 58 + 57 });
    await store.commit(Array.from({ length: 60 }, (_, i) => ({ op: "delete" as const, path: `items/many${i}` })));
    c.close();
  });
});

describe("allowCollectionGroupList", () => {
  const proven = [{ field: "to", op: "==", value: "alice" }];

  test("off (default): collection-group query, count, aggregate and listener are refused before the policy", async () => {
    const gw = await gateway();
    const c = await Client.open(gw.url, "alice");
    audits.length = 0;
    expect(await c.req({ t: "query", spec: group("messages", proven) })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await c.req({ t: "count", spec: group("messages", proven) })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await c.req({ t: "aggregate", spec: group("messages", proven), aggs: [{ alias: "c", op: "count" }] })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await c.req({ t: "sub", kind: "query", spec: group("messages", proven) })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(audits.filter((a) => a.kind === "denied").length).toBeGreaterThanOrEqual(3);
    c.close();
  });

  test("on: a policy-allowed collection-group query succeeds, one the policy cannot prove is denied", async () => {
    const gw = await gateway({ allowCollectionGroupList: true });
    const c = await Client.open(gw.url, "alice");
    const q = await c.req({ t: "query", spec: group("messages", proven) });
    expect(q.ok).toBe(true);
    expect(q.docs.map((d: any) => d.path).sort()).toEqual(["rooms/r1/messages/m1", "rooms/r2/messages/m3"]);
    const a = await c.req({ t: "aggregate", spec: group("messages", proven), aggs: [{ alias: "s", op: "sum", field: "n" }, { alias: "c", op: "count" }] });
    expect(a.result).toEqual({ s: 4, c: 2 });
    expect(await c.req({ t: "query", spec: group("messages") })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await c.req({ t: "query", spec: group("messages", [{ field: "to", op: "==", value: "bob" }]) })).toMatchObject({ ok: false, code: "permission-denied" });
    c.send({ t: "sub", id: "s1", kind: "query", spec: group("messages", proven) });
    const snap = await c.next((m) => m.id === "s1");
    expect(snap).toMatchObject({ t: "snap", initial: true });
    c.close();
  });
});

describe("allowAnonymousWrites", () => {
  const write = { t: "write", ops: [{ op: "create", path: "guestbook/g1", data: { text: "hello" } }] };

  test("off (default): a signed-out write is refused even when the policy would allow it", async () => {
    const gw = await gateway();
    const c = await Client.open(gw.url);
    audits.length = 0;
    expect(await c.req(write)).toMatchObject({ ok: false, code: "permission-denied" });
    expect(audits.some((a) => a.kind === "denied" && a.access === "write" && a.uid === null)).toBe(true);
    expect(await store.get("guestbook/g1")).toBeNull();
    c.close();
  });

  test("on: the policy decides signed-out writes", async () => {
    const gw = await gateway({ allowAnonymousWrites: true });
    const c = await Client.open(gw.url);
    expect(await c.req(write)).toMatchObject({ ok: true });
    expect((await store.get("guestbook/g1"))?.data).toEqual({ text: "hello" });
    expect(await c.req({ t: "write", ops: [{ op: "create", path: "guestbook/g2", data: { text: 5 } }] })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await c.req({ t: "write", ops: [{ op: "set", path: "items/z", data: { n: 1 } }] })).toMatchObject({ ok: false, code: "permission-denied" });
    c.close();
  });
});

describe("TTL sweeps reach listeners", () => {
  test("a document deleted by the TTL sweeper leaves a live query", async () => {
    const { startTtlSweeper } = await import("@cinderdb/core");
    const gw = await gateway();
    const c = await Client.open(gw.url, "alice");
    const ms = Date.now() + 150;
    await store.commit([
      { op: "set", path: "items/ttl1", data: { exp: { __t: "ts", s: Math.floor(ms / 1000), n: (ms % 1000) * 1e6 } } },
      { op: "set", path: "items/ttl2", data: { exp: { __t: "ts", s: 4102444800, n: 0 } } },
    ]);
    c.send({ t: "sub", id: "ttl", kind: "query", spec: spec("items", [{ field: "exp", op: ">", value: { __t: "ts", s: 0, n: 0 } }]) });
    const first = await c.next((m) => m.id === "ttl" && m.t === "snap");
    expect(first.changes.map((x: any) => x.doc.path).sort()).toEqual(["items/ttl1", "items/ttl2"]);
    const sweeper = startTtlSweeper(store, [{ collectionGroup: "items", fieldPath: "exp" }], { intervalMs: 50 });
    const next = await c.next((m) => m.id === "ttl" && m.t === "snap" && (m.changes ?? []).some((x: any) => x.type === "removed"));
    expect(next.changes.filter((x: any) => x.type === "removed").map((x: any) => x.doc.path)).toEqual(["items/ttl1"]);
    await sweeper.stop();
    c.close();
  });
});
