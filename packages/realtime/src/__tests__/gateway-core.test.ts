// Gateway on the real engine: core DocStore for writes (idempotency keys, ifVersion), core
// compileQuery / matches for reads and live queries, C's change feed and hub.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import * as core from "@cinderdb/core";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { ChangeFeed } from "../changefeed";
import { SubscriptionHub } from "../subscriptions";
import { createPgGatewayStore, startStandaloneGateway } from "../gateway";
import type { RealtimeEngine } from "../types";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: core.DocStore;
let feed: ChangeFeed;
let hub: SubscriptionHub;
let gw: Awaited<ReturnType<typeof startStandaloneGateway>>;
let writeCalls = 0;

const engine = { matches: core.matches, compareDocs: core.compareDocs, compileQuery: core.compileQuery } as unknown as RealtimeEngine;

async function waitFor(fn: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

class Client {
  msgs: any[] = [];
  private seq = 0;
  constructor(public ws: WebSocket) {
    ws.on("message", (d) => this.msgs.push(JSON.parse(d.toString())));
    ws.on("error", () => {});
  }
  static async open(): Promise<Client> {
    const ws = new WebSocket(gw.url);
    const c = new Client(ws);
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
  async reply(id: string): Promise<any> {
    let found: any;
    await waitFor(() => (found = this.msgs.find((x) => x.t === "res" && x.id === id)) !== undefined, 5000, `reply ${id}`);
    return found;
  }
  async req(m: any): Promise<any> {
    const id = `r${++this.seq}`;
    this.send({ ...m, id });
    return this.reply(id);
  }
  async hello(token = "user:alice") {
    this.send({ t: "hello", token });
    await waitFor(() => this.msgs.some((m) => m.t === "ready" || m.t === "error"), 3000, "ready");
  }
  close() {
    this.ws.terminate();
  }
}

beforeAll(async () => {
  db = await createTestDb();
  store = new core.DocStore(db.pool);
  await store.ensureSchema();
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine, debounceMs: 30 });
  gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({
      pool: db.pool,
      engine,
      commitWrites: (ops, meta) => {
        writeCalls++;
        return store.commitWireOps(ops as core.WriteOp[], meta ? { idempotency: meta } : {});
      },
    }),
    authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
    policy: { check: async (ctx) => !!ctx.uid },
    sessionTtlMs: 2000,
    heartbeatMs: 1000,
    onError: () => {},
  });
});

afterAll(async () => {
  await gw?.close();
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

const incOp = (path: string) => [{ op: "update", path, data: { n: { __fv: "increment", v: 1 } } }];

describe("write de-duplication by key", () => {
  test("a resent key (sequential and concurrent) is applied once and answered with the original version", async () => {
    await store.set("dd/a", { n: 0 });
    const c = await Client.open();
    await c.hello();
    const first = await c.req({ t: "write", key: "m1", ops: incOp("dd/a") });
    const again = await c.req({ t: "write", key: "m1", ops: incOp("dd/a") });
    expect(first.ok).toBe(true);
    expect(again).toMatchObject({ ok: true, version: first.version });
    // concurrent resends of a new key
    for (let i = 0; i < 4; i++) c.send({ t: "write", id: `c${i}`, key: "m2", ops: incOp("dd/a") });
    const rs = await Promise.all([0, 1, 2, 3].map((i) => c.reply(`c${i}`)));
    expect(new Set(rs.map((r) => r.version)).size).toBe(1);
    expect((await store.get("dd/a"))!.data.n).toBe(2);
    c.close();
  });

  test("a resend after reconnecting on a fresh session is still not applied again (same user)", async () => {
    await store.set("dd/b", { n: 0 });
    const a = await Client.open();
    await a.hello("user:bob");
    const r1 = await a.req({ t: "write", key: "lost-reply", ops: incOp("dd/b") });
    a.close();
    const b = await Client.open();
    await b.hello("user:bob");
    const calls = writeCalls;
    const r2 = await b.req({ t: "write", key: "lost-reply", ops: incOp("dd/b") });
    expect(writeCalls).toBe(calls + 1); // reached the store, which de-duplicated durably
    expect(r2).toMatchObject({ ok: true, version: r1.version });
    expect((await store.get("dd/b"))!.data.n).toBe(1);
    // another user with the same key is a different write
    const other = await Client.open();
    await other.hello("user:carol");
    await other.req({ t: "write", key: "lost-reply", ops: incOp("dd/b") });
    expect((await store.get("dd/b"))!.data.n).toBe(2);
    b.close();
    other.close();
  });

  test("a failed keyed write can be retried with the same key", async () => {
    const c = await Client.open();
    await c.hello();
    const fail = await c.req({ t: "write", key: "retry", ops: [{ op: "update", path: "dd/none", data: { a: 1 } }] });
    expect(fail).toMatchObject({ ok: false, code: "not-found" });
    await store.set("dd/none", { a: 0 });
    const ok = await c.req({ t: "write", key: "retry", ops: [{ op: "update", path: "dd/none", data: { a: 1 } }] });
    expect(ok.ok).toBe(true);
    expect((await store.get("dd/none"))!.data).toEqual({ a: 1 });
    c.close();
  });
});

describe("optimistic transactions (ifVersion)", () => {
  test("a stale ifVersion aborts the whole write", async () => {
    const c = await Client.open();
    await c.hello();
    await store.set("ot/a", { n: 1 });
    const got = await c.req({ t: "get", path: "ot/a" });
    const v = got.doc.version;
    const ok = await c.req({ t: "write", ops: [{ op: "set", path: "ot/a", data: { n: 2 }, ifVersion: v }, { op: "set", path: "ot/b", data: {}, ifVersion: 0 }] });
    expect(ok.ok).toBe(true);
    const stale = await c.req({ t: "write", ops: [{ op: "set", path: "ot/c", data: {} }, { op: "set", path: "ot/a", data: { n: 3 }, ifVersion: v }] });
    expect(stale).toMatchObject({ ok: false, code: "aborted" });
    expect(await store.get("ot/c")).toBeNull();
    expect((await store.get("ot/a"))!.data).toEqual({ n: 2 });
    const existsNow = await c.req({ t: "write", ops: [{ op: "create", path: "ot/b", data: {}, ifVersion: 0 }] });
    expect(existsNow).toMatchObject({ ok: false, code: "aborted" });
    c.close();
  });
});

describe("live query on the core engine", () => {
  test("query subscription sees a gateway write", async () => {
    const c = await Client.open();
    await c.hello();
    c.send({ t: "sub", id: "s1", kind: "query", spec: { parent: "lq", where: [{ field: "n", op: ">", value: 0 }], orderBy: [] } });
    await waitFor(() => c.msgs.some((m) => m.t === "snap" && m.id === "s1"), 3000, "initial snap");
    await c.req({ t: "write", key: "lq1", ops: [{ op: "set", path: "lq/x", data: { n: 5 } }] });
    await waitFor(() => c.msgs.filter((m) => m.t === "snap" && m.id === "s1").length >= 2, 3000, "change snap");
    const last = c.msgs.filter((m) => m.t === "snap" && m.id === "s1").pop();
    expect(last.changes.map((x: any) => [x.type, x.doc.path])).toEqual([["added", "lq/x"]]);
    c.close();
  });
});
