import { expect, test } from "bun:test";
import { Hist, Metrics } from "../lib/stats";
import { runAtRate } from "../lib/rate";
import { assertSafeTarget, wsUrlOf } from "../lib/target";
import { assertLocalPostgres } from "../lib/pg";
import { PROFILES, mergeResults, scaleProfile, type LoadResult } from "../load";

test("histogram percentiles and errors", () => {
  const h = new Hist();
  for (let i = 1; i <= 100; i++) h.add(i);
  h.fail("boom");
  const s = h.summary();
  expect(s.p50).toBe(51);
  expect(s.p99).toBe(100);
  expect(s.max).toBe(100);
  expect(s.err).toBe(1);
  expect(s.errs).toEqual({ boom: 1 });
});

test("only loopback targets unless allowed", () => {
  expect(() => assertSafeTarget("http://127.0.0.1:8787", false)).not.toThrow();
  expect(() => assertSafeTarget("http://localhost:1", false)).not.toThrow();
  expect(() => assertSafeTarget("https://db.example.com", false)).toThrow(/refusing/);
  expect(() => assertSafeTarget("https://db.example.com", true)).not.toThrow();
  expect(() => assertLocalPostgres("postgres://localhost:5432/postgres")).not.toThrow();
  expect(() => assertLocalPostgres("postgres://10.0.0.5:5432/postgres")).toThrow(/refusing/);
});

test("ws url derives from the base url", () => {
  expect(wsUrlOf({ url: "http://127.0.0.1:8787" })).toBe("ws://127.0.0.1:8787/docstore/ws");
  expect(wsUrlOf({ url: "https://x.localhost/" })).toBe("wss://x.localhost/docstore/ws");
});

test("scale multiplies connections and rates", () => {
  const p = scaleProfile(PROFILES.reference, 0.5);
  expect(p.connections).toBe(3135);
  expect(p.writeDocsPerSec).toBe(455);
  expect(p.durationSeconds).toBe(PROFILES.reference.durationSeconds);
});

test("open-loop driver keeps its rate and counts drops at the cap", async () => {
  const m = new Metrics();
  let stop = false;
  let calls = 0;
  setTimeout(() => (stop = true), 500);
  await runAtRate({ rate: 200, maxInflight: 5, until: () => stop, metrics: m, label: "t" }, async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 100));
  });
  // 5 in flight for 100 ms each is at most ~50/s accepted; the rest are dropped, not delayed.
  expect(calls).toBeLessThan(40);
  expect(m.hists._dropped.err).toBeGreaterThan(40);
});

test("merge sums counts and keeps the worst percentile", () => {
  const r = (ok: number, p95: number): LoadResult =>
    ({
      startedAt: "a", endedAt: "b", seconds: 10, shard: "0/2", config: {} as any,
      realtime: { connections: 10, open: 10, subscriptions: 15, closedEarly: 0 },
      docReadsPerSec: 5, docWritesPerSec: 1,
      ops: { x: { ok, err: 1, errRate: 0, p50: 1, p95, p99: p95, max: p95, errs: { e: 1 } } },
    }) as LoadResult;
  const m = mergeResults([r(10, 5), r(20, 9)]);
  expect(m.realtime.connections).toBe(20);
  expect(m.ops.x.ok).toBe(30);
  expect(m.ops.x.p95).toBe(9);
  expect(m.ops.x.errs.e).toBe(2);
  expect(m.docReadsPerSec).toBe(10);
});
