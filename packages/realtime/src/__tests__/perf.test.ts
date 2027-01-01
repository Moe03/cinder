// Performance smoke test: 200 WebSocket subscribers through the gateway, ~1000 writes/s for
// 5s from a separate writer pool. Reports write-to-delivery latency (write start -> snapshot
// parsed by the client), and checks that every subscriber received every matching write.

import { afterAll as _afterAll, beforeAll as _beforeAll, expect, test as _test } from "bun:test";
import { Pool } from "pg";
import WebSocket from "ws";
import { ChangeFeed } from "../changefeed";
import { SubscriptionHub } from "../subscriptions";
import { createPgGatewayStore, startStandaloneGateway } from "../gateway";
import { createTestDb, fallbackCommit, fallbackEngine, sleep, waitFor, writeDoc, type TestDb } from "./helpers";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, test: _test });

const SUBSCRIBERS = 200;
const COLLECTIONS = 20;
const RATE = 1000; // writes per second
const SECONDS = 5;

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;
let gw: Awaited<ReturnType<typeof startStandaloneGateway>>;
let writers: Pool;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  db = await createTestDb(20);
  writers = new Pool({ connectionString: db.url, max: 16 });
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine: fallbackEngine });
  gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
    authenticate: async () => ({ uid: "perf", claims: {} }),
    policy: { check: async () => true },
    onError: () => {},
    // Many sockets from one test process.
    maxConnectionsPerClient: 1000,
  });
});

afterAll(async () => {
  for (const s of sockets) s.terminate();
  await gw?.close();
  hub?.close();
  await feed?.stop();
  await writers?.end();
  await db?.drop();
});

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

test(`perf: ${SUBSCRIBERS} subscribers, ${RATE} writes/s for ${SECONDS}s`, async () => {
  const latencies: number[] = [];
  const received: Set<string>[] = [];
  let initials = 0;
  await Promise.all(
    Array.from({ length: SUBSCRIBERS }, async (_, i) => {
      const ws = new WebSocket(gw.url);
      sockets.push(ws);
      const got = new Set<string>();
      received.push(got);
      ws.on("error", () => {});
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.t !== "snap") return;
        if (m.initial) {
          initials++;
          return;
        }
        const now = performance.now();
        for (const ch of m.changes) {
          got.add(ch.doc.path);
          latencies.push(now - ch.doc.data.sentAt);
        }
      });
      await new Promise<void>((res, rej) => {
        const t = setTimeout(() => rej(new Error("connect timeout")), 5000);
        ws.once("open", () => (clearTimeout(t), res()));
      });
      ws.send(JSON.stringify({ t: "hello", token: "t" }));
      ws.send(
        JSON.stringify({
          t: "sub",
          id: "q",
          kind: "query",
          spec: { parent: `perf/c${i % COLLECTIONS}/items`, where: [{ field: "on", op: "==", value: true }], orderBy: [] },
        })
      );
    })
  );
  await waitFor(() => initials === SUBSCRIBERS, 10000, "all initial snapshots");

  const total = RATE * SECONDS;
  const tickMs = 10;
  const perTick = (RATE * tickMs) / 1000;
  const t0 = performance.now();
  let issued = 0;
  const inflight: Promise<unknown>[] = [];
  while (issued < total) {
    const due = Math.min(total, Math.floor(((performance.now() - t0) / 1000) * RATE) + perTick);
    while (issued < due) {
      const n = issued++;
      const path = `perf/c${n % COLLECTIONS}/items/d${n}`;
      inflight.push(writeDoc(writers, path, { on: true, n, sentAt: performance.now() }));
    }
    await sleep(tickMs);
  }
  await Promise.all(inflight);
  const writeSecs = (performance.now() - t0) / 1000;
  const expectedPerSub = total / COLLECTIONS;
  await waitFor(() => received.every((s) => s.size === expectedPerSub), 15000, "every subscriber got every write");

  const sorted = latencies.slice().sort((a, b) => a - b);
  const report = {
    subscribers: SUBSCRIBERS,
    writes: total,
    achievedWritesPerSec: Math.round(total / writeSecs),
    deliveries: latencies.length,
    p50ms: +pct(sorted, 50).toFixed(1),
    p95ms: +pct(sorted, 95).toFixed(1),
    p99ms: +pct(sorted, 99).toFixed(1),
    maxMs: +sorted[sorted.length - 1].toFixed(1),
    feed: feed.stats,
  };
  console.log("[realtime perf]", JSON.stringify(report));
  expect(latencies.length).toBe(total * (SUBSCRIBERS / COLLECTIONS));
  expect(report.p95ms).toBeLessThan(500);
}, 45000);
