// Bulk loader: streams documents from a DocSource (export files or the Firestore API) into
// docstore_docs with COPY, in large batches, idempotently and resumably.
//
// Per batch, in one transaction on one connection:
//   COPY into a temp stage table -> INSERT ... ON CONFLICT (path) DO UPDATE -> advance the shard checkpoint.
// So a crash loses at most the batches in flight, and a re-run continues from the last committed cursor.
//
// Conflict modes:
//   "newer"     (default) overwrite an existing row only if the incoming update_time is later. Rows the
//               dual-write shim wrote (or deleted) after the export snapshot are kept. Re-running the
//               same load is a no-op.
//   "different" overwrite whenever content, deleted flag or update_time differ (repair runs).
//
// Export documents carry no times, so they get create_time = update_time = the export snapshot time.
//
// Parallelism: `concurrency` workers, each owns one shard at a time (an export file range or an API
// partition) and its own connection; reading the next batch overlaps with committing the previous one.
//
// Origin ledger: every written row is also recorded in cdc_ledger (pg-util.ts ORIGIN_LEDGER_SQL), in the same
// statement, so a later live copy (@cinderdb/sync) knows the row holds Firestore's state.
//
// Usage (on the target server):
//   cinder-backfill load --export /data/exports/2026-01-15 --pg postgres://... --job first-load
//
// Every written row fires the realtime change-feed trigger when @cinderdb/realtime is installed. For the very
// first load into an empty table consider `deferIndexes` and loading before the trigger is attached.

import { segmentSortKey } from "@cinderdb/core/paths";
import type pg from "pg";
import { DocFilter, type FilterConfig } from "./filters";
import { copyEscape, copyFrom, ensureSchema, jsonHasNul, microsToPg, SECONDARY_INDEXES } from "./pg-util";
import { consoleLogger, type DocSource, type Logger, type ShardDescriptor, type SourceDoc } from "./types";

export type ConflictMode = "newer" | "different";

export interface LoadOptions {
  pool: pg.Pool;
  source: DocSource;
  /** Job id: names the checkpoint. Re-running with the same id resumes. */
  job: string;
  filter?: FilterConfig;
  /** Shards loaded in parallel (default 8; the pool needs at least this many connections). */
  concurrency?: number;
  /** Max documents per batch (default 5000). */
  batchDocs?: number;
  /** Max JSON bytes per batch (default 32 MiB). */
  batchBytes?: number;
  conflict?: ConflictMode;
  /**
   * Drop the secondary indexes while loading and rebuild them at the end. Only for the first load
   * into a table nobody reads yet; much faster for millions of rows.
   */
  deferIndexes?: boolean;
  /** Forget the checkpoint and start over (rows already loaded stay; the upsert makes this safe). */
  restart?: boolean;
  /**
   * Record every written row in the origin ledger (cdc_ledger) as a copy of Firestore's state, so @cinderdb/sync
   * can tell loaded rows from rows your app writes later. Default true; turn it off only if you never run sync.
   */
  originLedger?: boolean;
  /**
   * Accept a source without a single document. Default false: a load that read nothing (over all runs of the job)
   * throws EmptySourceError and forgets the job, because it almost always means the wrong project, database,
   * emulator or export folder.
   */
  allowEmpty?: boolean;
  logIntervalMs?: number;
  logger?: Logger;
}

export interface LoadReport {
  job: string;
  resumed: boolean;
  snapshotMicros: number | null;
  shards: number;
  shardsDone: number;
  docsRead: number;
  docsWritten: number;
  docsUnchanged: number;
  skipped: { excluded: number; notIncluded: number; tooOld: number };
  rejected: number;
  elapsedMs: number;
  docsPerSec: number;
}

const STAGE_SQL = `create temp table if not exists docstore_backfill_stage (
  path text, parent text, coll_id text, doc_id text, data jsonb, create_time timestamptz, update_time timestamptz
) on commit delete rows`;

function conflictWhere(mode: ConflictMode): string {
  return mode === "newer"
    ? "d.update_time < excluded.update_time"
    : "(d.deleted or d.data is distinct from excluded.data or d.update_time is distinct from excluded.update_time)";
}

function upsertSql(mode: ConflictMode, origin: boolean): string {
  const upsert = `insert into docstore_docs as d (path, parent, coll_id, doc_id, data, create_time, update_time)
select path, parent, coll_id, doc_id, data, create_time, update_time from docstore_backfill_stage
on conflict (path) do update set
  doc_id = excluded.doc_id,
  data = excluded.data,
  deleted = false,
  create_time = case when d.deleted then excluded.create_time else least(d.create_time, excluded.create_time) end,
  update_time = excluded.update_time,
  version = nextval('docstore_version_seq')
where ${conflictWhere(mode)}`;
  if (!origin) return upsert;
  // Record every written row in the origin ledger (pg-util.ts ORIGIN_LEDGER_SQL) in the same statement.
  return `with up as (${upsert}
returning d.path, d.version, d.update_time)
insert into cdc_ledger (path, src_us, deleted, event_id, row_version)
select path, (extract(epoch from update_time) * 1000000)::bigint, false, $1, version from up
on conflict (path) do update set src_us = excluded.src_us, deleted = false, event_id = excluded.event_id,
  row_version = excluded.row_version, applied_at = now()`;
}

export interface PreparedBatch {
  payload: Uint8Array[];
  count: number;
  rejected: { path: string; reason: string }[];
}

const enc = new TextEncoder();

export interface BatchItem {
  doc: SourceDoc;
  /** JSON.stringify(doc.data), if already computed. */
  json?: string;
}

/** Build the COPY payload for a batch (deduplicated by path, last wins). */
export function prepareBatch(items: (SourceDoc | BatchItem)[], defaultMicros: number | null): PreparedBatch {
  const byPath = new Map<string, BatchItem>();
  for (const it of items) {
    const bi: BatchItem = "doc" in it ? it : { doc: it };
    byPath.set(bi.doc.path, bi);
  }
  const rejected: { path: string; reason: string }[] = [];
  const lines: string[] = [];
  for (const { doc: d, json: preJson } of byPath.values()) {
    const segs = d.path.split("/");
    if (segs.length < 2 || segs.length % 2 !== 0 || segs.some((s) => !s)) {
      rejected.push({ path: d.path, reason: "not a document path" });
      continue;
    }
    const json = preJson ?? JSON.stringify(d.data);
    if (jsonHasNul(json)) {
      rejected.push({ path: d.path, reason: "contains U+0000, which Postgres jsonb cannot store" });
      continue;
    }
    const upd = d.updateMicros ?? defaultMicros;
    const cre = d.createMicros ?? upd;
    if (upd === null || upd === undefined) throw new Error(`no update time for ${d.path} and no snapshot time`);
    lines.push(
      [
        copyEscape(d.path),
        copyEscape(segs.slice(0, -1).join("/")),
        copyEscape(segs[segs.length - 2]),
        copyEscape(segmentSortKey(segs[segs.length - 1])),
        copyEscape(json),
        microsToPg(cre!),
        microsToPg(upd),
      ].join("\t")
    );
  }
  return { payload: lines.length ? [enc.encode(lines.join("\n") + "\n")] : [], count: lines.length, rejected };
}

/**
 * Stage + upsert one prepared batch on a connection inside the caller's transaction. Returns rows written.
 * `origin` (for example "backfill:<job>") also records the written rows in the origin ledger; null skips it.
 */
export async function upsertPrepared(client: pg.ClientBase, batch: PreparedBatch, mode: ConflictMode, origin: string | null = null): Promise<number> {
  if (!batch.count) return 0;
  await copyFrom(client, "copy docstore_backfill_stage (path, parent, coll_id, doc_id, data, create_time, update_time) from stdin", batch.payload);
  const res = origin ? await client.query(upsertSql(mode, true), [origin]) : await client.query(upsertSql(mode, false));
  return res.rowCount ?? 0;
}

export async function prepareConnection(client: pg.ClientBase): Promise<void> {
  await client.query(STAGE_SQL);
  await client.query("set synchronous_commit = off"); // batches are re-loadable from the checkpoint
}

async function recordRejects(client: pg.ClientBase, job: string, rejected: { path: string; reason: string }[]): Promise<void> {
  if (!rejected.length) return;
  await client.query(
    `insert into docstore_backfill_rejects (job, path, reason)
     select $1, p, r from unnest($2::text[], $3::text[]) as t(p, r)
     on conflict (job, path) do update set reason = excluded.reason, at = now()`,
    [job, rejected.map((r) => r.path), rejected.map((r) => r.reason)]
  );
}

function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec)) return "?";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}h${String(m).padStart(2, "0")}m` : m ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** The load read no document at all (see LoadOptions.allowEmpty). */
export class EmptySourceError extends Error {
  constructor(source: string) {
    super(
      `the ${source} source has no documents. Check the project, --database, the emulator host or the export folder; pass allowEmpty (--allow-empty) if an empty source is expected`
    );
    this.name = "EmptySourceError";
  }
}

export async function runLoad(opts: LoadOptions): Promise<LoadReport> {
  const log = opts.logger ?? consoleLogger;
  const mode = opts.conflict ?? "newer";
  const concurrency = Math.max(1, opts.concurrency ?? 8);
  const batchDocs = opts.batchDocs ?? 5000;
  const batchBytes = opts.batchBytes ?? 32 * 1024 * 1024;
  const filter = new DocFilter(opts.filter);
  const started = Date.now();
  const { pool, source, job } = opts;

  await ensureSchema(pool);

  // ---- job + shard list (stable across resumes) ----
  if (opts.restart) {
    await pool.query("delete from docstore_backfill_shards where job = $1", [job]);
    await pool.query("delete from docstore_backfill_jobs where job = $1", [job]);
  }
  let resumed = false;
  let shards: ShardDescriptor[];
  let snapshotMicros: number | null;
  const existing = await pool.query("select shards, snapshot_micros::text as snap, source_kind from docstore_backfill_jobs where job = $1", [job]);
  if (existing.rowCount) {
    if (existing.rows[0].source_kind !== source.kind) throw new Error(`job ${job} was started with a ${existing.rows[0].source_kind} source`);
    resumed = true;
    shards = existing.rows[0].shards;
    snapshotMicros = existing.rows[0].snap === null ? null : Number(existing.rows[0].snap);
  } else {
    shards = await source.listShards();
    snapshotMicros = (await source.snapshotMicros?.()) ?? null;
    if (source.kind === "export" && snapshotMicros === null) throw new Error("export snapshot time unknown: pass snapshotTime");
    await pool.query(
      "insert into docstore_backfill_jobs (job, source_kind, snapshot_micros, shards, config) values ($1, $2, $3, $4, $5)",
      [job, source.kind, snapshotMicros, JSON.stringify(shards), JSON.stringify({ filter: opts.filter ?? {}, conflict: mode })]
    );
    await pool.query(
      "insert into docstore_backfill_shards (job, shard) select $1, unnest($2::text[]) on conflict do nothing",
      [job, shards.map((s) => s.id)]
    );
  }
  const state = await pool.query("select shard, cursor, done, docs::text as docs from docstore_backfill_shards where job = $1", [job]);
  const stateById = new Map<string, { cursor: string | null; done: boolean; docs: number }>();
  for (const r of state.rows) stateById.set(r.shard, { cursor: r.cursor, done: r.done, docs: Number(r.docs) });
  const pending = shards.filter((s) => !stateById.get(s.id)?.done);

  // ---- progress (bytes for export ranges, documents otherwise) ----
  const byteMode = shards.every((s) => typeof s.size === "number" && typeof s.start === "number");
  const totalBytes = byteMode ? shards.reduce((a, s) => a + Number(s.size), 0) : 0;
  const shardBytesDone = new Map<string, number>();
  for (const s of shards) {
    const st = stateById.get(s.id);
    if (!byteMode) continue;
    shardBytesDone.set(s.id, st?.done ? Number(s.size) : st?.cursor ? Number(st.cursor) - Number(s.start) : 0);
  }
  const bytesAtStart = [...shardBytesDone.values()].reduce((a, b) => a + b, 0);
  let docsRead = 0;
  let docsWritten = 0;
  let docsUnchanged = 0;
  let rejectedCount = 0;
  let shardsDone = shards.length - pending.length;

  const logProgress = (final = false) => {
    const secs = (Date.now() - started) / 1000;
    const rate = docsRead / Math.max(secs, 0.001);
    const extra: Record<string, unknown> = {
      docsRead,
      docsWritten,
      docsUnchanged,
      rejected: rejectedCount,
      skipped: filter.skipped,
      shards: `${shardsDone}/${shards.length}`,
      docsPerSec: Math.round(rate),
    };
    if (byteMode && totalBytes) {
      const done = [...shardBytesDone.values()].reduce((a, b) => a + b, 0);
      const frac = done / totalBytes;
      const bytesRate = (done - bytesAtStart) / Math.max(secs, 0.001);
      extra.progress = `${(frac * 100).toFixed(1)}%`;
      extra.eta = fmtDuration((totalBytes - done) / Math.max(bytesRate, 1));
    }
    log.info(final ? `load ${job} finished` : `load ${job}`, extra);
  };
  const timer = setInterval(() => logProgress(), opts.logIntervalMs ?? 10000);

  // ---- optional index deferral ----
  if (opts.deferIndexes) {
    log.warn("dropping secondary indexes for the load; they are rebuilt at the end", { indexes: Object.keys(SECONDARY_INDEXES) });
    for (const name of Object.keys(SECONDARY_INDEXES)) await pool.query(`drop index if exists ${name}`);
  }

  // ---- workers ----
  let next = 0;
  let failed: Error | null = null;
  const worker = async () => {
    const client = await pool.connect();
    try {
      await prepareConnection(client);
      while (!failed && next < pending.length) {
        const shard = pending[next++];
        const st = stateById.get(shard.id);
        let inFlight: Promise<void> | null = null;
        let batch: BatchItem[] = [];
        let bytes = 0;
        let cursor: string | null = st?.cursor ?? null;
        let readSinceCommit = 0;

        const commit = async (docs: BatchItem[], cur: string | null, done: boolean, read: number) => {
          const prepared = prepareBatch(docs, snapshotMicros);
          await client.query("begin");
          try {
            const written = await upsertPrepared(client, prepared, mode, opts.originLedger === false ? null : `backfill:${job}`);
            await recordRejects(client, job, prepared.rejected);
            await client.query(
              "update docstore_backfill_shards set cursor = $3, done = $4, docs = docs + $5, updated_at = now() where job = $1 and shard = $2",
              [job, shard.id, cur, done, read]
            );
            await client.query("commit");
            docsWritten += written;
            docsUnchanged += prepared.count - written;
            rejectedCount += prepared.rejected.length;
            if (byteMode) shardBytesDone.set(shard.id, done ? Number(shard.size) : cur ? Number(cur) - Number(shard.start) : 0);
            if (done) shardsDone++;
          } catch (e) {
            await client.query("rollback").catch(() => {});
            throw e;
          }
        };
        const flush = async (done: boolean) => {
          if (inFlight) await inFlight;
          const docs = batch;
          const read = readSinceCommit;
          batch = [];
          bytes = 0;
          readSinceCommit = 0;
          inFlight = commit(docs, cursor, done, read);
          // Mark handled now; the error still surfaces at the next await of inFlight.
          inFlight.catch(() => {});
          if (done) {
            await inFlight;
            inFlight = null;
          }
        };

        try {
          for await (const item of source.readShard(shard, cursor)) {
            if (failed) break;
            docsRead++;
            readSinceCommit++;
            cursor = item.cursor;
            if (!filter.accept(item.doc)) continue;
            const json = JSON.stringify(item.doc.data);
            batch.push({ doc: item.doc, json });
            bytes += json.length + item.doc.path.length;
            if (batch.length >= batchDocs || bytes >= batchBytes) await flush(false);
          }
          if (failed) {
            if (inFlight) await inFlight;
            break;
          }
          await flush(true);
        } catch (e) {
          if (inFlight) await (inFlight as Promise<void>).catch(() => {});
          throw new Error(`shard ${shard.id}: ${(e as Error).message}`);
        }
      }
    } finally {
      client.release();
    }
  };

  const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, () => worker().catch((e) => {
    failed = failed ?? e;
    throw e;
  })));
  clearInterval(timer);
  const firstErr = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;

  if (opts.deferIndexes) {
    log.info("rebuilding secondary indexes");
    const c = await pool.connect();
    try {
      await c.query("set maintenance_work_mem = '1GB'");
      for (const sql of Object.values(SECONDARY_INDEXES)) await c.query(sql);
    } finally {
      c.release();
    }
  }
  if (firstErr) throw firstErr.reason;

  if (!opts.allowEmpty) {
    const total = await pool.query("select coalesce(sum(docs), 0)::text as n from docstore_backfill_shards where job = $1", [job]);
    if (Number(total.rows[0].n) === 0) {
      // Nothing was loaded; forget the job so the next run starts from a fresh shard list.
      await pool.query("delete from docstore_backfill_shards where job = $1", [job]);
      await pool.query("delete from docstore_backfill_jobs where job = $1", [job]);
      throw new EmptySourceError(source.kind);
    }
  }
  await pool.query("update docstore_backfill_jobs set finished_at = now() where job = $1", [job]);
  logProgress(true);
  const elapsedMs = Date.now() - started;
  return {
    job,
    resumed,
    snapshotMicros,
    shards: shards.length,
    shardsDone,
    docsRead,
    docsWritten,
    docsUnchanged,
    skipped: { ...filter.skipped },
    rejected: rejectedCount,
    elapsedMs,
    docsPerSec: Math.round(docsRead / Math.max(elapsedMs / 1000, 0.001)),
  };
}
