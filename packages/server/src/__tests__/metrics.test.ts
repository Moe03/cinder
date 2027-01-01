// Prometheus metrics: the registry's exposition format, and the server's counters moving under real browser
// (WebSocket) and server (REST) traffic. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test, test as _test } from "bun:test";
import WebSocket from "ws";
import { createPolicy } from "@cinderdb/policy";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { blogRules } from "../../../policy/examples/blog-policy";
import { createServerMetrics, peekRequest, type ServerMetrics } from "../instrument";
import { Metrics } from "../metrics";
import { createCinderServer, migrate, type CinderServer } from "../server";
import { parseExposition, value } from "./exposition";

describe_registry();

function describe_registry() {
  _describe("metrics registry", () => {
    test("renders valid exposition with escaping, labels and histograms", async () => {
      const m = new Metrics();
      const c = m.counter("demo_events_total", 'Events with a "quote" and a \\ backslash\nnewline.', ["kind"]);
      c.inc({ kind: "a" });
      c.inc({ kind: 'we"ird\\\n' }, 2);
      const g = m.gauge("demo_level", "A level.");
      g.set({}, -3.5);
      const h = m.histogram("demo_seconds", "Latency.", ["route"], [0.1, 1]);
      h.observe({ route: "/x" }, 0.05);
      h.observe({ route: "/x" }, 0.5);
      h.observe({ route: "/x" }, 5);
      const fams = parseExposition(await m.render());
      expect(value(fams, "demo_events_total", { kind: "a" })).toBe(1);
      expect(value(fams, "demo_events_total", { kind: 'we"ird\\\n' })).toBe(2);
      expect(value(fams, "demo_level")).toBe(-3.5);
      expect(value(fams, "demo_seconds_bucket", { le: "0.1" })).toBe(1);
      expect(value(fams, "demo_seconds_bucket", { le: "1" })).toBe(2);
      expect(value(fams, "demo_seconds_bucket", { le: "+Inf" })).toBe(3);
      expect(value(fams, "demo_seconds_count")).toBe(3);
      expect(value(fams, "demo_seconds_sum")).toBeCloseTo(5.55);
    });

    test("refuses bad names, unknown labels and counters without _total", () => {
      const m = new Metrics();
      expect(() => m.counter("bad-name_total", "x")).toThrow();
      expect(() => m.counter("demo", "x")).toThrow(/_total/);
      const c = m.counter("demo_total", "x", ["a"]);
      expect(() => c.inc({ b: "1" } as any)).toThrow();
      expect(() => m.gauge("demo_total", "x")).toThrow(/already/);
    });

    test("counters never go down", async () => {
      const m = new Metrics();
      const c = m.counter("demo_total", "x");
      c.setTotal({}, 10);
      c.setTotal({}, 4);
      expect(value(parseExposition(await m.render()), "demo_total")).toBe(10);
      expect(() => c.inc({}, -1)).toThrow();
    });

    test("a failing collector does not break the scrape", async () => {
      const m = new Metrics();
      m.gauge("demo_ok", "x").set({}, 1);
      m.onCollect(() => {
        throw new Error("source down");
      });
      expect(value(parseExposition(await m.render()), "demo_ok")).toBe(1);
    });

    test("peeks request type and id without parsing large bodies", () => {
      expect(peekRequest('{"t":"sub","id":"s1","kind":"doc"}')).toEqual({ t: "sub", id: "s1" });
      expect(peekRequest('{"t":"write","ops":[],"id":"w9"}')).toEqual({ t: "write", id: "w9" });
      expect(peekRequest("not json")).toBeNull();
    });
  });
}

// ------------------------------------------------------------------ server

const { afterAll, beforeAll, describe, test: pgTest } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const KEY = "k".repeat(40);
const METRICS_TOKEN = "m".repeat(40);
let db: TestDb;
let srv: CinderServer;
let metrics: ServerMetrics;
let base = "";
const quiet = () => {};

beforeAll(async () => {
  db = await createTestDb();
  await migrate(db.pool, { log: quiet });
  metrics = createServerMetrics({ version: "test" });
  metrics.setRoles(["gateway"]);
  srv = await createCinderServer({
    pool: db.pool,
    listen: db.url,
    serverKey: KEY,
    policy: (data) => createPolicy({ rules: blogRules, data }),
    authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
    metrics,
    metricsToken: METRICS_TOKEN,
    log: quiet,
  });
  base = (await srv.listen(0)).url;
});

afterAll(async () => {
  await srv?.close();
  await db?.drop();
});

async function scrape() {
  const r = await fetch(base + "/metrics", { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
  return parseExposition(await r.text());
}

function open(): Promise<{ ws: WebSocket; req: (m: any) => Promise<any>; next: (p: (m: any) => boolean) => Promise<any> }> {
  const ws = new WebSocket(base.replace("http", "ws") + "/docstore/ws");
  const msgs: any[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (d) => {
    msgs.push(JSON.parse(d.toString()));
    for (const w of waiters.splice(0)) w();
  });
  const next = async (p: (m: any) => boolean) => {
    const t0 = Date.now();
    for (;;) {
      const i = msgs.findIndex(p);
      if (i >= 0) return msgs.splice(i, 1)[0];
      if (Date.now() - t0 > 4000) throw new Error("timeout");
      await new Promise<void>((r) => (waiters.push(r), setTimeout(r, 50)));
    }
  };
  let n = 0;
  const req = (m: any) => {
    const id = `r${++n}`;
    ws.send(JSON.stringify({ ...m, id }));
    return next((x) => x.id === id && (x.t === "res" || x.t === "snap"));
  };
  return new Promise((res, rej) => (ws.once("open", () => res({ ws, req, next })), ws.once("error", rej)));
}

describe("server metrics", () => {
  pgTest("/metrics requires its token", async () => {
    expect((await fetch(base + "/metrics")).status).toBe(401);
    expect((await fetch(base + "/metrics", { headers: { authorization: "Bearer " + "x".repeat(40) } })).status).toBe(401);
  });

  pgTest("connections, messages, latency, writes and denies move with traffic", async () => {
    const before = await scrape();
    expect(value(before, "cinder_build_info", { version: "test" })).toBe(1);
    expect(value(before, "cinder_role_enabled", { role: "gateway" })).toBe(1);
    expect(value(before, "cinder_pg_up")).toBe(1);

    const rest = await fetch(base + "/docstore/v1/commit", {
      method: "POST",
      headers: { "content-type": "application/json", "x-docstore-key": KEY },
      body: JSON.stringify({ ops: [{ op: "set", path: "posts/p1", data: { authorId: "alice", published: true, title: "Hi" } }] }),
    });
    expect(rest.status).toBe(200);

    const alice = await open();
    alice.ws.send(JSON.stringify({ t: "hello", token: "user:alice" }));
    await alice.next((m) => m.t === "hello" || m.t === "welcome" || m.t === "ready");
    const snap = await alice.req({ t: "sub", kind: "doc", path: "posts/p1" });
    expect(snap.t).toBe("snap");
    expect(await alice.req({ t: "write", ops: [{ op: "update", path: "posts/p1", data: { title: "Edited" } }] })).toMatchObject({ ok: true });
    expect(await alice.req({ t: "write", ops: [{ op: "set", path: "users/bob", data: { name: "x" } }] })).toMatchObject({ ok: false });

    const after = await scrape();
    expect(value(after, "cinder_gateway_connections")).toBe(1);
    expect(value(after, "cinder_gateway_subscriptions")).toBeGreaterThanOrEqual(1);
    expect(value(after, "cinder_gateway_messages_total", { type: "sub" })).toBe(1);
    expect(value(after, "cinder_gateway_messages_total", { type: "write" })).toBe(2);
    expect(value(after, "cinder_gateway_request_duration_seconds_count", { type: "sub", outcome: "ok" })).toBe(1);
    expect(value(after, "cinder_gateway_request_duration_seconds_count", { type: "write", outcome: "ok" })).toBe(1);
    expect(value(after, "cinder_gateway_request_duration_seconds_count", { type: "write", outcome: "error" })).toBe(1);
    expect(value(after, "cinder_gateway_writes_total", { outcome: "committed" })).toBe(1);
    expect(value(after, "cinder_gateway_writes_total", { outcome: "denied" })).toBe(1);
    expect(value(after, "cinder_gateway_write_ops_total", { op: "update" })).toBe(1);
    expect(value(after, "cinder_policy_denies_total")).toBeGreaterThanOrEqual(1);
    expect(value(after, "cinder_rest_requests_total", { status: "2xx" })).toBeGreaterThanOrEqual(1);
    expect(value(after, "cinder_rest_write_ops_total", { op: "set" })).toBe(1);
    expect(value(after, "cinder_changefeed_watermark")).toBeGreaterThan(0);
    expect(value(after, "cinder_changefeed_lag_versions")).toBeGreaterThanOrEqual(0);
    expect(value(after, "cinder_pg_pool_connections", { pool: "main", state: "total" })).toBeGreaterThan(0);
    expect(value(after, "process_resident_memory_bytes")).toBeGreaterThan(0);

    alice.ws.close();
    const t0 = Date.now();
    while (value(await scrape(), "cinder_gateway_connections") !== 0) {
      if (Date.now() - t0 > 3000) throw new Error("connection gauge did not drop");
      await new Promise((r) => setTimeout(r, 50));
    }
  });
});
