// Verifier: compares a source (export files or the Firestore API) with docstore_docs, per collection id.
//
// For every source document (after the same filters the load used): look up the target row by path and
// compare content hashes of the canonical JSON (canonical.ts). Full mode also records every source path
// in a scratch table and anti-joins it against docstore_docs to find extra target documents.
// Sample mode (sampleRate < 1) compares a deterministic subset chosen by path hash and skips extras.
//
// During dual-write the target legitimately moves ahead of an export: pass `ignoreNewerThanMicros`
// (usually the export snapshot time) so rows changed after it count as `newerInTarget`, not as
// differences.
//
// Output: a JSON report (see VerifyReport), optionally written to `reportFile`. `ok` is true when no
// document is missing, mismatched or extra.

import { writeFile } from "node:fs/promises";
import type pg from "pg";
import { contentHash, sampledPath } from "./canonical";
import { DocFilter, type FilterConfig } from "./filters";
import { copyEscape, copyFrom, microsSql } from "./pg-util";
import { consoleLogger, type DocSource, type Logger, type ShardDescriptor, type SourceDoc } from "./types";

export interface VerifyOptions {
  pool: pg.Pool;
  source: DocSource;
  filter?: FilterConfig;
  /** Fraction of documents to compare, chosen by path hash (default 1 = all). */
  sampleRate?: number;
  /** Target rows with update_time after this are reported as newerInTarget, not as differences. */
  ignoreNewerThanMicros?: number;
  concurrency?: number;
  batchDocs?: number;
  /** Example paths kept per collection and kind (default 20). */
  maxExamples?: number;
  reportFile?: string;
  /** Accept a source without documents (default false: zero source documents makes `ok` false). */
  allowEmpty?: boolean;
  logger?: Logger;
}

export interface CollectionReport {
  sourceDocs: number;
  targetDocs: number | null;
  compared: number;
  matched: number;
  missing: number;
  mismatched: number;
  extra: number;
  newerInTarget: number;
  examples: { missing: string[]; mismatched: { path: string; sourceHash: string; targetHash: string }[]; extra: string[] };
}

export interface VerifyReport {
  ok: boolean;
  mode: "full" | "sample";
  sampleRate: number;
  sourceKind: string;
  startedAt: string;
  elapsedMs: number;
  totals: { sourceDocs: number; compared: number; matched: number; missing: number; mismatched: number; extra: number; newerInTarget: number; skippedByFilter: number };
  /** Why `ok` is false beyond differences (for example an empty source). */
  problems?: string[];
  collections: Record<string, CollectionReport>;
}

function collOf(path: string): string {
  const segs = path.split("/");
  return segs[segs.length - 2] ?? "";
}

export async function runVerify(opts: VerifyOptions): Promise<VerifyReport> {
  const log = opts.logger ?? consoleLogger;
  const rate = opts.sampleRate ?? 1;
  const full = rate >= 1;
  const batchDocs = opts.batchDocs ?? 2000;
  const maxEx = opts.maxExamples ?? 20;
  const filter = new DocFilter(opts.filter);
  const started = Date.now();
  const { pool, source } = opts;
  const newerLimit = opts.ignoreNewerThanMicros;

  const colls: Record<string, CollectionReport> = Object.create(null);
  const coll = (id: string): CollectionReport =>
    (colls[id] ??= {
      sourceDocs: 0,
      targetDocs: null,
      compared: 0,
      matched: 0,
      missing: 0,
      mismatched: 0,
      extra: 0,
      newerInTarget: 0,
      examples: { missing: [], mismatched: [], extra: [] },
    });

  const scratch = `docstore_verify_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
  if (full) await pool.query(`create unlogged table ${scratch} (path text not null)`);

  try {
    const shards = await source.listShards();
    let next = 0;
    let failed: unknown = null;
    const worker = async () => {
      const client = await pool.connect();
      try {
        while (!failed && next < shards.length) {
          const shard: ShardDescriptor = shards[next++];
          let batch: SourceDoc[] = [];
          const check = async (docs: SourceDoc[]) => {
            if (!docs.length) return;
            if (full) {
              const payload = new TextEncoder().encode(docs.map((d) => copyEscape(d.path)).join("\n") + "\n");
              await copyFrom(client, `copy ${scratch} (path) from stdin`, [payload]);
            }
            const sample = full ? docs : docs.filter((d) => sampledPath(d.path, rate));
            if (!sample.length) return;
            const res = await client.query(
              `select path, data, deleted, ${microsSql("update_time")} as upd from docstore_docs where path = any($1::text[])`,
              [sample.map((d) => d.path)]
            );
            const rows = new Map<string, { data: unknown; deleted: boolean; upd: number }>();
            for (const r of res.rows) rows.set(r.path, { data: r.data, deleted: r.deleted, upd: Number(r.upd) });
            for (const d of sample) {
              const c = coll(collOf(d.path));
              c.compared++;
              const row = rows.get(d.path);
              if (row && newerLimit !== undefined && row.upd > newerLimit) {
                c.newerInTarget++;
                continue;
              }
              if (!row || row.deleted) {
                c.missing++;
                if (c.examples.missing.length < maxEx) c.examples.missing.push(d.path);
                continue;
              }
              const hs = contentHash(d.data);
              const ht = contentHash(row.data);
              if (hs === ht) c.matched++;
              else {
                c.mismatched++;
                if (c.examples.mismatched.length < maxEx) c.examples.mismatched.push({ path: d.path, sourceHash: hs, targetHash: ht });
              }
            }
          };
          for await (const item of source.readShard(shard, null)) {
            if (failed) return;
            if (!filter.accept(item.doc)) continue;
            coll(collOf(item.doc.path)).sourceDocs++;
            batch.push(item.doc);
            if (batch.length >= batchDocs) {
              const b = batch;
              batch = [];
              await check(b);
            }
          }
          await check(batch);
        }
      } finally {
        client.release();
      }
    };
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(opts.concurrency ?? 8, Math.max(1, shards.length)) }, () =>
        worker().catch((e) => {
          failed ??= e;
          throw e;
        })
      )
    );
    const err = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (err) throw err.reason;

    if (full) {
      // Extra target documents: live rows whose path was not in the source.
      const client = await pool.connect();
      try {
        await client.query(`analyze ${scratch}`);
        await client.query("begin");
        await client.query(
          `declare extras no scroll cursor for
           select d.path, d.coll_id, ${microsSql("d.update_time")} as upd from docstore_docs d
           where not d.deleted and not exists (select 1 from ${scratch} s where s.path = d.path)`
        );
        for (;;) {
          const res = await client.query("fetch 10000 from extras");
          if (!res.rowCount) break;
          for (const r of res.rows) {
            if (!filter.pathAllowed(r.path)) continue;
            const c = coll(r.coll_id);
            if (newerLimit !== undefined && Number(r.upd) > newerLimit) {
              c.newerInTarget++;
              continue;
            }
            c.extra++;
            if (c.examples.extra.length < maxEx) c.examples.extra.push(r.path);
          }
        }
        await client.query("commit");
      } finally {
        client.release();
      }
      for (const c of Object.values(colls)) c.targetDocs = c.compared - c.missing + c.extra;
    } else {
      const res = await pool.query("select coll_id, count(*)::text as n from docstore_docs where not deleted group by coll_id");
      for (const r of res.rows) if (colls[r.coll_id]) colls[r.coll_id].targetDocs = Number(r.n);
    }
  } finally {
    if (full) await pool.query(`drop table if exists ${scratch}`);
  }

  const totals = { sourceDocs: 0, compared: 0, matched: 0, missing: 0, mismatched: 0, extra: 0, newerInTarget: 0, skippedByFilter: 0 };
  for (const c of Object.values(colls)) {
    totals.sourceDocs += c.sourceDocs;
    totals.compared += c.compared;
    totals.matched += c.matched;
    totals.missing += c.missing;
    totals.mismatched += c.mismatched;
    totals.extra += c.extra;
    totals.newerInTarget += c.newerInTarget;
  }
  totals.skippedByFilter = filter.skipped.excluded + filter.skipped.notIncluded + filter.skipped.tooOld;
  const sorted: Record<string, CollectionReport> = {};
  for (const k of Object.keys(colls).sort()) sorted[k] = colls[k];
  const problems: string[] = [];
  if (totals.sourceDocs === 0 && !opts.allowEmpty) {
    problems.push(
      "the source has no documents: check the project, --database, the emulator host or the export folder (pass allowEmpty / --allow-empty if an empty source is expected)"
    );
  }
  const report: VerifyReport = {
    ok: totals.missing === 0 && totals.mismatched === 0 && totals.extra === 0 && problems.length === 0,
    mode: full ? "full" : "sample",
    sampleRate: rate,
    sourceKind: source.kind,
    startedAt: new Date(started).toISOString(),
    elapsedMs: Date.now() - started,
    totals,
    ...(problems.length ? { problems } : {}),
    collections: sorted,
  };
  if (opts.reportFile) await writeFile(opts.reportFile, JSON.stringify(report, null, 2));
  log.info(`verify ${report.ok ? "OK" : problems.length ? "FAILED" : "FOUND DIFFERENCES"}`, problems.length ? { ...totals, problems } : totals);
  return report;
}
