// Throughput benchmark on synthetic conversation-like documents (default 100k, BACKFILL_BENCH_DOCS to change).
// Measures: export parse only, load (indexes live), load (deferred indexes), full verify.
// Run alone: bun test src/__tests__/bench.test.ts --timeout 900000

import { afterAll, beforeAll, expect, test } from "bun:test";
import { statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Firestore } from "firebase-admin/firestore";
import { clearEmulator, createTempDb, ensureEmulator, exportEmulator, getDb, type TempDb } from "./helpers";
import { benchDoc, rng } from "./seed";
import { ExportSource } from "../export-reader";
import { runLoad } from "../load";
import { runVerify } from "../verify";
import { silentLogger } from "../types";

const N = Number(process.env.BACKFILL_BENCH_DOCS ?? 100_000);
let db: Firestore;
let exportDir: string;
const dbs: TempDb[] = [];

function dirBytes(d: string): number {
  let n = 0;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    n += e.isDirectory() ? dirBytes(p) : statSync(p).size;
  }
  return n;
}

beforeAll(async () => {
  await ensureEmulator();
  await clearEmulator();
  db = await getDb("bench");
  const rand = rng(42);
  const t0 = Date.now();
  const bw = db.bulkWriter();
  bw.onWriteError(() => true);
  for (let i = 0; i < N; i++) {
    const agent = `agent-${i % 50}`;
    void bw.set(db.doc(`agents/${agent}/convos/c${String(i).padStart(7, "0")}`), benchDoc(rand, i));
  }
  await bw.close();
  console.log(`[bench] seeded ${N} docs into the emulator in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  exportDir = await exportEmulator();
}, 900_000);

afterAll(async () => {
  await Promise.allSettled(dbs.map((d) => d.drop()));
  await db?.terminate();
});

test(`throughput on ${N} synthetic documents`, async () => {
  const bytes = dirBytes(exportDir);
  const results: Record<string, unknown> = { docs: N, exportMiB: +(bytes / 1048576).toFixed(1) };

  // 1. parse only
  {
    const src = new ExportSource(exportDir, { splitBytes: 8 * 1024 * 1024 });
    const t0 = performance.now();
    let n = 0;
    for (const s of await src.listShards()) for await (const _ of src.readShard(s, null)) n++;
    const secs = (performance.now() - t0) / 1000;
    expect(n).toBe(N);
    results.parseDocsPerSec = Math.round(n / secs);
    results.parseMiBPerSec = +(bytes / 1048576 / secs).toFixed(1);
  }

  // 2. load into a table with all contract indexes live
  const live = await createTempDb();
  dbs.push(live);
  {
    const r = await runLoad({ pool: live.pool, source: new ExportSource(exportDir, { splitBytes: 4 * 1024 * 1024 }), job: "bench", concurrency: 8, logger: silentLogger });
    expect(r.docsWritten).toBe(N);
    results.loadIndexedDocsPerSec = r.docsPerSec;
    results.loadIndexedSecs = +(r.elapsedMs / 1000).toFixed(1);
  }

  // 3. load with deferred secondary indexes (first load into an empty table)
  const deferred = await createTempDb();
  dbs.push(deferred);
  {
    const t0 = performance.now();
    const r = await runLoad({ pool: deferred.pool, source: new ExportSource(exportDir, { splitBytes: 4 * 1024 * 1024 }), job: "bench", concurrency: 8, deferIndexes: true, logger: silentLogger });
    const secs = (performance.now() - t0) / 1000; // includes the index rebuild
    expect(r.docsWritten).toBe(N);
    results.loadDeferredDocsPerSec = Math.round(N / secs);
    results.loadDeferredSecs = +secs.toFixed(1);
  }

  // 4. full verify (every document hashed on both sides + extras anti-join)
  {
    const v = await runVerify({ pool: live.pool, source: new ExportSource(exportDir, { splitBytes: 4 * 1024 * 1024 }), concurrency: 8, logger: silentLogger });
    expect(v.ok).toBe(true);
    expect(v.totals.compared).toBe(N);
    results.verifyDocsPerSec = Math.round(N / (v.elapsedMs / 1000));
  }

  const tableBytes = Number((await live.pool.query("select pg_total_relation_size('docstore_docs') as n")).rows[0].n);
  results.pgMiB = +(tableBytes / 1048576).toFixed(1);
  console.log("[bench] " + JSON.stringify(results));
}, 900_000);
