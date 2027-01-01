// Catch-up ("tail") for the dual-write period: copies Firestore documents changed since a time into
// docstore_docs, so the final cutover gap is one short pass.
//
// Firestore cannot query by a document's updateTime, so there are two strategies per collection id:
//
//   field  The collection keeps an indexed "updated at" field (e.g. `updatedAt`). Query
//          collectionGroup(id).where(field, ">=", since) and copy every hit. Cost: one read per changed
//          document. A pass takes seconds. Field values may be Timestamps, epoch millis or ISO strings
//          (`fieldType`).
//
//   scan   No such field. Page through collectionGroup(id).select() ordered by __name__ (names and
//          updateTime only, so it is light on bandwidth), compare each updateTime with `since` and with
//          the target row's update_time, then getAll() the changed documents. Cost: one read per
//          document in the group plus one per changed document. Partitioned for parallelism.
//          With `detectDeletes`, live target rows of the group that the scan did not see and that are
//          older than the scan start are soft-deleted (deleted = true, data = '{}').
//
// Writes use the loader's upsert in "newer" mode with the real Firestore create/update times, so rows
// that the dual-write shim wrote later are never overwritten.

import type { DocumentReference, DocumentSnapshot, Firestore, Query } from "firebase-admin/firestore";
import { FieldPath, Timestamp } from "firebase-admin/firestore";
import type pg from "pg";
import { partitionGroup, snapshotToSourceDoc, timestampMicros, TokenBucket } from "./api-reader";
import { DocFilter, type FilterConfig } from "./filters";
import { prepareBatch, prepareConnection, upsertPrepared } from "./load";
import { rowUpdateTimeSql } from "@cinderdb/core";
import { copyEscape, copyFrom, ensureSchema, microsSql } from "./pg-util";
import { consoleLogger, type Logger, type SourceDoc } from "./types";

export interface TailCollection {
  collectionId: string;
  /** Indexed "updated at" field: enables the field strategy. */
  updatedField?: string;
  fieldType?: "timestamp" | "millis" | "iso";
}

export interface TailOptions {
  pool: pg.Pool;
  db: Firestore;
  /** Copy documents whose updateTime is after this (microseconds since the epoch). */
  sinceMicros: number;
  collections: TailCollection[];
  filter?: FilterConfig;
  /** Scan strategy only: soft-delete target rows missing in Firestore. Default false. */
  detectDeletes?: boolean;
  /** Partitions per scanned collection group (default 8). */
  partitionsPerGroup?: number;
  pageSize?: number;
  concurrency?: number;
  maxDocsPerSecond?: number;
  logger?: Logger;
}

export interface TailGroupReport {
  collectionId: string;
  strategy: "field" | "scan";
  scanned: number;
  changed: number;
  written: number;
  deleted: number;
}

export interface TailReport {
  sinceMicros: number;
  /** Start of this pass: use it (minus a safety margin) as `sinceMicros` for the next pass. */
  passStartMicros: number;
  elapsedMs: number;
  groups: TailGroupReport[];
  totals: { scanned: number; changed: number; written: number; deleted: number };
}

interface Unit {
  group: TailGroupReport;
  coll: TailCollection;
  start: string | null;
  end: string | null;
  seenTable?: string;
}

function sinceValue(coll: TailCollection, sinceMicros: number): unknown {
  switch (coll.fieldType ?? "timestamp") {
    case "millis":
      return Math.floor(sinceMicros / 1000);
    case "iso":
      return new Date(Math.floor(sinceMicros / 1000)).toISOString();
    default:
      return new Timestamp(Math.floor(sinceMicros / 1e6), (sinceMicros % 1e6) * 1000);
  }
}

export async function runTail(opts: TailOptions): Promise<TailReport> {
  const log = opts.logger ?? consoleLogger;
  const { pool, db } = opts;
  const pageSize = opts.pageSize ?? 1000;
  const filter = new DocFilter(opts.filter);
  const bucket = new TokenBucket(opts.maxDocsPerSecond ?? Infinity);
  const started = Date.now();
  const passStartMicros = started * 1000;
  await ensureSchema(pool);

  // ---- units of work ----
  const units: Unit[] = [];
  const groups: TailGroupReport[] = [];
  const scratchTables: string[] = [];
  for (const coll of opts.collections) {
    const strategy = coll.updatedField ? "field" : "scan";
    const group: TailGroupReport = { collectionId: coll.collectionId, strategy, scanned: 0, changed: 0, written: 0, deleted: 0 };
    groups.push(group);
    if (strategy === "field") {
      units.push({ group, coll, start: null, end: null });
      continue;
    }
    let seenTable: string | undefined;
    if (opts.detectDeletes) {
      seenTable = `docstore_tail_seen_${Date.now().toString(36)}_${scratchTables.length}`;
      await pool.query(`create unlogged table ${seenTable} (path text not null)`);
      scratchTables.push(seenTable);
    }
    for (const r of await partitionGroup(db, coll.collectionId, opts.partitionsPerGroup ?? 8)) {
      units.push({ group, coll, start: r.start, end: r.end, seenTable });
    }
  }

  const writeDocs = async (client: pg.PoolClient, docs: SourceDoc[], group: TailGroupReport) => {
    const accepted = docs.filter((d) => filter.accept(d));
    if (!accepted.length) return;
    const prepared = prepareBatch(accepted, null);
    for (const r of prepared.rejected) log.warn("tail: rejected document", r);
    await client.query("begin");
    try {
      group.written += await upsertPrepared(client, prepared, "newer", "backfill:tail");
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
  };

  const runField = async (client: pg.PoolClient, u: Unit) => {
    const field = u.coll.updatedField!;
    let q: Query = db.collectionGroup(u.coll.collectionId).where(field, ">=", sinceValue(u.coll, opts.sinceMicros)).orderBy(field).orderBy(FieldPath.documentId());
    let last: DocumentSnapshot | null = null;
    for (;;) {
      await bucket.take(pageSize);
      const snap = await (last ? q.startAfter(last) : q).limit(pageSize).get();
      u.group.scanned += snap.size;
      const changed = snap.docs.filter((d) => (timestampMicros(d.updateTime) ?? 0) > opts.sinceMicros);
      u.group.changed += changed.length;
      await writeDocs(client, changed.map((d) => snapshotToSourceDoc(d)), u.group);
      if (snap.size < pageSize) return;
      last = snap.docs[snap.docs.length - 1];
    }
  };

  const runScan = async (client: pg.PoolClient, u: Unit) => {
    let base: Query = db.collectionGroup(u.coll.collectionId).select().orderBy(FieldPath.documentId());
    if (u.end) base = base.endBefore(db.doc(u.end));
    let after: string | null = null;
    let first = true;
    for (;;) {
      let q = base;
      if (after) q = q.startAfter(db.doc(after));
      else if (first && u.start) q = q.startAt(db.doc(u.start));
      first = false;
      await bucket.take(pageSize);
      const snap = await q.limit(pageSize).get();
      u.group.scanned += snap.size;
      if (!snap.size) return;
      const paths = snap.docs.map((d) => d.ref.path);
      if (u.seenTable) {
        await copyFrom(client, `copy ${u.seenTable} (path) from stdin`, [new TextEncoder().encode(paths.map(copyEscape).join("\n") + "\n")]);
      }
      const res = await client.query(`select path, deleted, ${microsSql("update_time")} as upd from docstore_docs where path = any($1::text[])`, [paths]);
      const target = new Map<string, number>();
      for (const r of res.rows) target.set(r.path, r.deleted ? -Infinity : Number(r.upd));
      const stale: DocumentReference[] = [];
      for (const d of snap.docs) {
        const upd = timestampMicros(d.updateTime) ?? 0;
        if (upd <= opts.sinceMicros) continue;
        const t = target.get(d.ref.path);
        if (t === undefined || t < upd) stale.push(d.ref);
      }
      u.group.changed += stale.length;
      for (let i = 0; i < stale.length; i += 300) {
        const chunk = stale.slice(i, i + 300);
        await bucket.take(chunk.length);
        const full = await db.getAll(...chunk);
        await writeDocs(client, full.filter((s) => s.exists).map((s) => snapshotToSourceDoc(s)), u.group);
      }
      if (snap.size < pageSize) return;
      after = paths[paths.length - 1];
    }
  };

  // ---- run ----
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    const client = await pool.connect();
    try {
      await prepareConnection(client);
      while (!failed && next < units.length) {
        const u = units[next++];
        if (u.group.strategy === "field") await runField(client, u);
        else await runScan(client, u);
      }
    } finally {
      client.release();
    }
  };
  try {
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(opts.concurrency ?? 8, Math.max(1, units.length)) }, () =>
        worker().catch((e) => {
          failed ??= e;
          throw e;
        })
      )
    );
    const err = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (err) throw err.reason;

    // ---- deletes (scan strategy) ----
    if (opts.detectDeletes) {
      const seenByGroup = new Map<string, string>();
      for (const u of units) if (u.seenTable) seenByGroup.set(u.coll.collectionId, u.seenTable);
      for (const [collId, table] of seenByGroup) {
        const group = groups.find((g) => g.collectionId === collId)!;
        const cand = await pool.query(
          `select d.path from docstore_docs d
           where d.coll_id = $1 and not d.deleted and d.update_time < to_timestamp($2::double precision / 1e6)
             and not exists (select 1 from ${table} s where s.path = d.path)`,
          [collId, passStartMicros]
        );
        const paths = cand.rows.map((r) => r.path as string).filter((p) => filter.pathAllowed(p));
        for (let i = 0; i < paths.length; i += 5000) {
          const chunk = paths.slice(i, i + 5000);
          // Tombstone and record the delete in the origin ledger (pg-util.ts ORIGIN_LEDGER_SQL) in one statement.
          const res = await pool.query(
            `with del as (
               update docstore_docs t set deleted = true, data = '{}'::jsonb, version = nextval('docstore_version_seq'), update_time = ${rowUpdateTimeSql("c.ts")}
               from (select docstore_commit_ts() as ts) c
               where t.path = any($1::text[]) and not t.deleted and t.update_time < to_timestamp($2::double precision / 1e6)
               returning t.path, t.version, t.update_time)
             insert into cdc_ledger (path, src_us, deleted, event_id, row_version)
             select path, (extract(epoch from update_time) * 1000000)::bigint, true, 'backfill:tail', version from del
             on conflict (path) do update set src_us = excluded.src_us, deleted = true, event_id = excluded.event_id,
               row_version = excluded.row_version, applied_at = now()`,
            [chunk, passStartMicros]
          );
          group.deleted += res.rowCount ?? 0;
        }
      }
    }
  } finally {
    for (const t of scratchTables) await pool.query(`drop table if exists ${t}`).catch(() => {});
  }

  const totals = { scanned: 0, changed: 0, written: 0, deleted: 0 };
  for (const g of groups) {
    totals.scanned += g.scanned;
    totals.changed += g.changed;
    totals.written += g.written;
    totals.deleted += g.deleted;
  }
  const report: TailReport = { sinceMicros: opts.sinceMicros, passStartMicros, elapsedMs: Date.now() - started, groups, totals };
  log.info("tail pass finished", { ...totals, elapsedMs: report.elapsedMs });
  return report;
}

/**
 * Repeated passes until `stop()` returns true: each pass starts from the previous pass start minus
 * `marginMs` (clock skew and in-flight commits). Returns the last report.
 */
export async function runTailLoop(
  opts: TailOptions & { intervalMs?: number; marginMs?: number; stop: (r: TailReport) => boolean | Promise<boolean> }
): Promise<TailReport> {
  let since = opts.sinceMicros;
  for (;;) {
    const r = await runTail({ ...opts, sinceMicros: since });
    if (await opts.stop(r)) return r;
    since = r.passStartMicros - (opts.marginMs ?? 5000) * 1000;
    await new Promise((res) => setTimeout(res, opts.intervalMs ?? 5000));
  }
}
