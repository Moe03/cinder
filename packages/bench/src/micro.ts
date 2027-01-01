#!/usr/bin/env bun
// Micro-benchmarks for the cinder engine on a local Postgres. Each one runs against a fresh throwaway database
// (created and dropped here), first sequentially (one call at a time: latency) and then with N concurrent callers
// (throughput), for a fixed time.
//
//   bun run bench                                  all benchmarks, 5 s each, 16 concurrent callers
//   bun run bench --seconds 10 --concurrency 32 --only point-read,txn
//   bun run bench --admin-url postgres://user@localhost:5432/postgres --out micro.json --markdown
//
// Benchmarks:
//   point-read        DocStore.get of a random document out of --docs (default 10,000)
//   query-index       newest 20 of one collection, ordered by an indexed field
//   query-composite   equality filter + order, served by a composite index
//   batch-write-10    one atomic commit of 10 set operations
//   batch-write-100   one atomic commit of 100 set operations
//   txn               read-modify-write transaction (increment a counter) on one of 1,000 documents
//   txn-hot           the same on a single document: every caller contends for one row
//   fanout-hub-N      commit to one document -> N in-process listeners called (change feed + hub)
//   fanout-query-N    commit to one document -> N identical query listeners (newest 10) on its collection called
//   fanout-query-distinct-N  the same with N different queries (each its own filter), so nothing is shared
//   fanout-ws-N       commit over REST -> N WebSocket clients parse the snapshot (full server path)
//   fanout-wsq-N      commit over REST -> N WebSocket clients parse a query snapshot (newest 10 of the collection)

import { cpus, totalmem, platform, release } from "node:os";
import * as fs from "node:fs";
import pg from "pg";
import { DocStore, ensureDocstoreIndexes, singleFieldIndex } from "@cinderdb/core";
import { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";
import { Args } from "./lib/args";
import { DEFAULT_ADMIN_URL, assertLocalPostgres, createThrowawayDb } from "./lib/pg";
import { Hist, sleep, wallMs } from "./lib/stats";
import { GatewaySocket, RestClient } from "./lib/target";
import { startBenchServer } from "./server";

const a = new Args();
const SECONDS = a.num("seconds", 5);
const CONC = a.num("concurrency", 16);
const DOCS = a.num("docs", 10_000);
const ADMIN = a.str("admin-url", process.env.CINDER_BENCH_ADMIN_URL ?? DEFAULT_ADMIN_URL);
const ONLY = a.str("only")?.split(",");
assertLocalPostgres(ADMIN, a.flag("allow-remote-pg"));

interface Row {
  name: string;
  what: string;
  seqP50: number | null;
  seqP95: number | null;
  seqP99: number | null;
  seqOpsPerSec: number;
  concurrency: number;
  concOpsPerSec: number;
  concP50: number | null;
  concP95: number | null;
  concP99: number | null;
  errors: number;
  note?: string;
}

const round = (x: number | null) => (x == null ? null : Math.round(x * 100) / 100);
const pctOf = (h: Hist) => {
  const s = h.summary();
  return { p50: s.p50, p95: s.p95, p99: s.p99 };
};

/** Runs fn sequentially for `seconds`, then with `conc` callers for `seconds`. */
async function measure(name: string, what: string, fn: (worker: number) => Promise<void>, conc = CONC): Promise<Row> {
  for (let i = 0; i < 50; i++) await fn(0); // warm up connections and prepared statements
  const seq = new Hist();
  let end = performance.now() + SECONDS * 1000;
  let t0 = performance.now();
  while (performance.now() < end) {
    const t = performance.now();
    try {
      await fn(0);
      seq.add(performance.now() - t);
    } catch (e: any) {
      seq.fail(String(e?.code ?? e?.message ?? e));
    }
  }
  const seqSecs = (performance.now() - t0) / 1000;
  const par = new Hist();
  end = performance.now() + SECONDS * 1000;
  t0 = performance.now();
  await Promise.all(
    Array.from({ length: conc }, async (_, w) => {
      while (performance.now() < end) {
        const t = performance.now();
        try {
          await fn(w);
          par.add(performance.now() - t);
        } catch (e: any) {
          par.fail(String(e?.code ?? e?.message ?? e));
        }
      }
    })
  );
  const parSecs = (performance.now() - t0) / 1000;
  const s = pctOf(seq);
  const p = pctOf(par);
  const row: Row = {
    name,
    what,
    seqP50: s.p50,
    seqP95: s.p95,
    seqP99: s.p99,
    seqOpsPerSec: Math.round(seq.ok / seqSecs),
    concurrency: conc,
    concOpsPerSec: Math.round(par.ok / parSecs),
    concP50: p.p50,
    concP95: p.p95,
    concP99: p.p99,
    errors: seq.err + par.err,
  };
  if (row.errors) row.note = JSON.stringify({ ...seq.errs, ...par.errs }).slice(0, 200);
  console.error(`  ${name}: seq p50 ${row.seqP50} ms, ${row.seqOpsPerSec}/s; x${conc} ${row.concOpsPerSec}/s p95 ${row.concP95} ms${row.errors ? `, ${row.errors} errors` : ""}`);
  return row;
}

const want = (name: string) => !ONLY || ONLY.some((o) => name === o || name.startsWith(o + "-"));

async function withDb<T>(fn: (url: string, pool: pg.Pool, store: DocStore) => Promise<T>): Promise<T> {
  const db = await createThrowawayDb(ADMIN);
  const pool = new pg.Pool({ connectionString: db.url, max: CONC + 8 });
  pool.on("error", () => {});
  try {
    const store = new DocStore(pool);
    await store.ensureSchema();
    await installChangeFeed(pool);
    return await fn(db.url, pool, store);
  } finally {
    await pool.end().catch(() => {});
    await db.drop();
  }
}

async function seedDocs(store: DocStore, coll: string, n: number, data: (i: number) => Record<string, unknown>) {
  for (let i = 0; i < n; i += 500) {
    const ops = [];
    for (let k = i; k < Math.min(i + 500, n); k++) ops.push({ op: "set" as const, path: `${coll}/d${k}`, data: data(k) });
    await store.commit(ops);
  }
}

const rnd = (n: number) => Math.floor(Math.random() * n);

// ------------------------------------------------------------------ benchmarks

async function storeBenches(rows: Row[]) {
  await withDb(async (_url, pool, store) => {
    console.error(`seeding ${DOCS} documents...`);
    await seedDocs(store, "items", DOCS, (i) => ({ n: i, ts: i, status: i % 4 === 0 ? "open" : "closed", owner: `u${i % 100}`, title: `Item ${i}`, tags: ["a", "b"] }));
    await ensureDocstoreIndexes(
      pool,
      { indexes: [{ collectionGroup: "items", queryScope: "COLLECTION", fields: [{ fieldPath: "status", order: "ASCENDING" }, { fieldPath: "ts", order: "DESCENDING" }] }] },
      { concurrently: false, extraIndexes: [singleFieldIndex("items", "ts", "DESCENDING")] }
    );

    if (want("point-read")) {
      rows.push(await measure("point-read", "get one document by path", async () => {
        const d = await store.get(`items/d${rnd(DOCS)}`);
        if (!d) throw new Error("missing");
      }));
    }
    if (want("query-index")) {
      rows.push(await measure("query-index", "orderBy ts desc limit 20 (single-field index)", async () => {
        const r = await store.query({ parent: "items", where: [], orderBy: [{ field: "ts", dir: "desc" }], limit: 20 });
        if (r.length !== 20) throw new Error(`got ${r.length}`);
      }));
    }
    if (want("query-composite")) {
      rows.push(await measure("query-composite", "status == open, ts < x, orderBy ts desc limit 20 (composite index)", async () => {
        const r = await store.query({
          parent: "items",
          where: [{ field: "status", op: "==", value: "open" }, { field: "ts", op: "<", value: 200 + rnd(DOCS - 200) }],
          orderBy: [{ field: "ts", dir: "desc" }],
          limit: 20,
        });
        if (!r.length) throw new Error("empty");
      }));
    }
    let seq = 0;
    for (const size of [10, 100]) {
      const name = `batch-write-${size}`;
      if (!want(name)) continue;
      rows.push(await measure(name, `one atomic commit of ${size} sets (ops/s = commits/s)`, async (w) => {
        const base = ++seq * size;
        const ops = [];
        for (let i = 0; i < size; i++) ops.push({ op: "set" as const, path: `batch/w${w}-${(base + i) % 20000}`, data: { i, w, at: Date.now(), text: "batch write payload" } });
        await store.commit(ops);
      }));
    }
    if (want("txn")) {
      await seedDocs(store, "counters", 1000, () => ({ n: 0 }));
      rows.push(await measure("txn", "read-modify-write increment on 1 of 1,000 docs", async () => {
        const path = `counters/d${rnd(1000)}`;
        await store.runTransaction(async (tx) => {
          const d = await tx.get(path);
          tx.update(path, { n: Number((d?.data as any)?.n ?? 0) + 1 });
        });
      }));
    }
    if (want("txn-hot")) {
      await store.set("counters/hot", { n: 0 });
      let committed = 0;
      rows.push(await measure("txn-hot", "read-modify-write increment, all callers on one doc", async () => {
        await store.runTransaction(async (tx) => {
          const d = await tx.get("counters/hot");
          tx.update("counters/hot", { n: Number((d?.data as any)?.n ?? 0) + 1 });
        });
        committed++;
      }));
      const final = Number(((await store.get("counters/hot"))?.data as any)?.n);
      const row = rows[rows.length - 1];
      row.note = final === committed ? `no lost updates: counter ${final} = ${committed} commits` : `LOST UPDATES: counter ${final}, ${committed} commits`;
      if (final !== committed) row.errors += Math.abs(committed - final);
    }
  });
}

/** One writer commits to a doc every `gapMs`; every listener records commit-start -> callback. */
async function fanoutHub(rows: Row[], n: number, kind: "doc" | "query" | "query-distinct") {
  const name = `fanout-${kind === "doc" ? "hub" : kind}-${n}`;
  if (!want(name)) return;
  await withDb(async (url, pool, store) => {
    const engine = await loadCoreEngine();
    const feed = new ChangeFeed({ pool, listen: url, onError: () => {} });
    await feed.start();
    const hub = new SubscriptionHub({ feed, engine, debounceMs: 0, onError: () => {} });
    const path = "rooms/r1/messages/m1";
    await store.set(path, { lt: 0, ts: 0 });
    for (let i = 0; i < 20; i++) await store.set(`rooms/r1/messages/x${i}`, { lt: 0, ts: i });
    const h = new Hist();
    let initial = 0;
    const unsubs: (() => void)[] = [];
    for (let i = 0; i < n; i++) {
      const onLt = (lt: number) => {
        if (lt > 0) h.add(wallMs() - lt);
      };
      if (kind === "doc") {
        unsubs.push(hub.listenDoc(path, (s) => (s.initial ? initial++ : onLt(Number((s.doc?.data as any)?.lt)))));
      } else {
        // Distinct: a different (always true) range filter per listener, so no two listeners share a query.
        const where = kind === "query-distinct" ? [{ field: "ts", op: ">=" as const, value: -1 - i }] : [];
        const spec = { parent: "rooms/r1/messages", where, orderBy: [{ field: "ts", dir: "desc" as const }], limit: 10 };
        unsubs.push(hub.listenQuery(spec, (s) => {
          if (s.initial) return void initial++;
          for (const c of s.changes) onLt(Number((c.doc?.data as any)?.lt));
        }));
      }
    }
    const t0 = Date.now();
    while (initial < n && Date.now() - t0 < 30_000) await sleep(10);
    const commits = new Hist();
    const end = performance.now() + SECONDS * 1000;
    let k = 0;
    while (performance.now() < end) {
      const lt = wallMs();
      const t = performance.now();
      await store.set(path, { lt, ts: 1000 + ++k });
      commits.add(performance.now() - t);
      await sleep(20);
    }
    await sleep(500);
    for (const u of unsubs) u();
    hub.close();
    await feed.stop();
    const s = h.summary();
    const expected = k * n;
    rows.push({
      name,
      what: `commit -> ${n} in-process ${kind === "query-distinct" ? "distinct query" : kind} listener${n > 1 ? "s" : ""} called (one write every 20 ms)`,
      seqP50: s.p50,
      seqP95: s.p95,
      seqP99: s.p99,
      seqOpsPerSec: Math.round(h.ok / SECONDS),
      concurrency: n,
      concOpsPerSec: Math.round(h.ok / SECONDS),
      concP50: null,
      concP95: null,
      concP99: null,
      errors: Math.max(0, expected - h.ok),
      note: `${k} commits (commit p50 ${commits.summary().p50} ms), ${h.ok}/${expected} deliveries; ops/s = deliveries/s`,
    });
    console.error(`  ${name}: p50 ${s.p50} ms p99 ${s.p99} ms, ${h.ok}/${expected} delivered`);
  });
}

async function fanoutWs(rows: Row[], n: number, kind: "doc" | "query" = "doc") {
  const name = `fanout-${kind === "doc" ? "ws" : "wsq"}-${n}`;
  if (!want(name)) return;
  const db = await createThrowawayDb(ADMIN);
  try {
    const srv = await startBenchServer({ databaseUrl: db.url, port: 0, poolSize: 20 });
    const target = { url: srv.url, serverKey: srv.serverKey };
    const rest = new RestClient(target);
    const path = kind === "doc" ? "rooms/r1" : "rooms/r1/messages/m1";
    await rest.commit([{ op: "set", path, data: { lt: 0, ts: 0 } }]);
    if (kind === "query") {
      const seed = Array.from({ length: 20 }, (_, i) => ({ op: "set" as const, path: `rooms/r1/messages/x${i}`, data: { lt: 0, ts: i } }));
      await rest.commit(seed);
    }
    const spec = { parent: "rooms/r1/messages", where: [], orderBy: [{ field: "ts", dir: "desc" }], limit: 10 };
    const h = new Hist();
    let initial = 0;
    const socks: GatewaySocket[] = [];
    await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const s = new GatewaySocket(srv.url.replace("http", "ws") + "/docstore/ws", "(default)", undefined, {
          onSnap: (m) => {
            if (m.initial) return void initial++;
            const docs = kind === "doc" ? [m.doc] : (m.changes ?? []).map((c: any) => c.doc);
            for (const d of docs) {
              const lt = Number(d?.data?.lt);
              if (lt > 0) h.add(wallMs() - lt);
            }
          },
        });
        await s.open(`bench-user-${i}`);
        if (kind === "doc") s.subDoc("d", path);
        else s.subQuery("q", spec);
        socks.push(s);
      })
    );
    const t0 = Date.now();
    while (initial < n && Date.now() - t0 < 30_000) await sleep(10);
    let k = 0;
    const end = performance.now() + SECONDS * 1000;
    while (performance.now() < end) {
      await rest.commit([{ op: "set", path, data: { lt: wallMs(), k: ++k, ts: 1000 + k } }]);
      await sleep(20);
    }
    await sleep(500);
    for (const s of socks) s.close();
    await srv.close();
    const s = h.summary();
    const expected = k * n;
    rows.push({
      name,
      what: `REST commit -> ${n} WebSocket clients parse the ${kind} snapshot (one write every 20 ms)`,
      seqP50: s.p50,
      seqP95: s.p95,
      seqP99: s.p99,
      seqOpsPerSec: Math.round(h.ok / SECONDS),
      concurrency: n,
      concOpsPerSec: Math.round(h.ok / SECONDS),
      concP50: null,
      concP95: null,
      concP99: null,
      errors: Math.max(0, expected - h.ok),
      note: `${k} commits, ${h.ok}/${expected} deliveries; latency includes the REST round trip; ops/s = deliveries/s`,
    });
    console.error(`  ${name}: p50 ${s.p50} ms p99 ${s.p99} ms, ${h.ok}/${expected} delivered`);
  } finally {
    await db.drop();
  }
}

// ------------------------------------------------------------------ main

export function machine() {
  const c = cpus();
  return {
    cpu: c[0]?.model ?? "unknown",
    cores: c.length,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()}`,
    runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`,
  };
}

async function pgVersion(): Promise<string> {
  const c = new pg.Client({ connectionString: ADMIN });
  await c.connect();
  try {
    const r = await c.query("show server_version");
    const s = await c.query("show shared_buffers");
    const m = await c.query("show max_connections");
    return `${r.rows[0].server_version} (shared_buffers ${s.rows[0].shared_buffers}, max_connections ${m.rows[0].max_connections})`;
  } finally {
    await c.end();
  }
}

function markdown(rows: Row[]): string {
  const f = (x: number | null) => (x == null ? "-" : String(round(x)));
  const lines = [
    "| Benchmark | What | p50 ms | p95 ms | p99 ms | ops/s (1 caller) | callers | ops/s | p95 ms | errors |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const fan = r.name.startsWith("fanout");
    lines.push(
      `| ${r.name} | ${r.what} | ${f(r.seqP50)} | ${f(r.seqP95)} | ${f(r.seqP99)} | ${fan ? "-" : r.seqOpsPerSec} | ${r.concurrency} | ${r.concOpsPerSec} | ${f(r.concP95)} | ${r.errors} |`
    );
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const env = { ...machine(), postgres: await pgVersion(), seconds: SECONDS, concurrency: CONC, docs: DOCS };
  console.error(JSON.stringify(env));
  const rows: Row[] = [];
  const STORE = ["point-read", "query-index", "query-composite", "batch-write-10", "batch-write-100", "txn", "txn-hot"];
  if (STORE.some(want)) await storeBenches(rows);
  for (const n of [1, 100, 1000]) await fanoutHub(rows, n, "doc");
  for (const n of [10, 100, 1000]) await fanoutHub(rows, n, "query");
  for (const n of [100, 1000]) await fanoutHub(rows, n, "query-distinct");
  for (const n of [100, 1000]) await fanoutWs(rows, n);
  for (const n of [100, 1000]) await fanoutWs(rows, n, "query");
  const result = { at: new Date().toISOString(), env, rows };
  const out = a.str("out");
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 1));
  if (a.flag("markdown")) console.log(markdown(rows));
  else console.log(JSON.stringify(result, null, 1));
  process.exit(0);
}
