// cinder backup / cinder restore: documents out of and into Postgres in Firestore's managed export format, plus what
// that format leaves out.
//
// A backup reads one consistent snapshot (a REPEATABLE READ, READ ONLY transaction), so it is safe on a live database
// and never blocks writers. The folder it writes can be:
//   - restored into Cinder with runRestore() / `cinder restore`;
//   - loaded with `cinder-backfill load --export <dir>` and checked with `cinder-backfill verify --export <dir>`;
//   - imported into Cloud Firestore (`gcloud firestore import gs://bucket/<dir>`) or the Firestore emulator.
//
// The export holds every document and field with its type, timestamps to the microsecond. Next to it, in cinder/
// (extras.ts; Google's import ignores the folder), a backup also keeps each document's createTime and updateTime,
// the auth users (when the auth tables are in the database it reads, or in `authPool`), and with `storage` the
// metadata of every storage object. A restore puts all of it back. Storage bytes are not in a backup: copy the
// storage directory or bucket alongside it.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { cinderEnv, quoteIdent, schemaForDatabaseId, type Encoded } from "@cinderdb/core";
import { ExportSource } from "@cinderdb/backfill/export-reader";
import { runLoad, type LoadReport } from "@cinderdb/backfill/load";
import { runVerify, type VerifyReport } from "@cinderdb/backfill/verify";
import { makePool } from "@cinderdb/backfill/pg-util";
import type { Logger } from "@cinderdb/backfill/types";
import { ExportWriter, SUMMARY_FILE } from "./export-writer";
import {
  backupAuth,
  backupStorageMetadata,
  hasAuthTables,
  NdjsonWriter,
  readDocumentTimes,
  restoreAuth,
  restoreStorageMetadata,
  TIMES_FILE,
  TimedSource,
  type StorageMetadataAdapter,
  type StorageMetadataRestore,
} from "./extras";

type Log = (level: "debug" | "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

export interface BackupOptions {
  pool: Pool;
  /** Folder to write; must be new or empty. Its name becomes the export name. */
  out: string;
  /** Firestore database id to back up (default "(default)"); its schema follows schemaForDatabaseId. */
  databaseId?: string;
  /** Postgres schema, when it is not the one schemaForDatabaseId gives. */
  schema?: string;
  /** Only these collection ids, at any depth (as `gcloud firestore export --collection-ids`). Default: all. */
  collectionIds?: string[];
  /**
   * Firestore project id that reference values name (default env CINDER_PROJECT_ID, else "cinder"). Use the project
   * you will import into, if you import into Cloud Firestore.
   */
  projectId?: string;
  /**
   * Back up the auth users (default true): from `authPool` when given (auth in its own database,
   * CINDER_AUTH_DATABASE_URL), else from `pool` when its database has the auth tables, in the documents' snapshot.
   */
  auth?: boolean;
  authPool?: Pool;
  /** Also back up the metadata (not the bytes) of every object of this storage backend. */
  storage?: StorageMetadataAdapter;
  /** Rows per fetch (default 2000). */
  batch?: number;
  maxFileBytes?: number;
  log?: Log;
}

export interface BackupReport {
  dir: string;
  databaseId: string;
  schema: string;
  documents: number;
  collections: Record<string, number>;
  files: string[];
  bytes: number;
  /** Snapshot time, ISO. */
  snapshotTime: string;
  /** Highest docstore version included (every write up to it is in the backup). */
  version: number;
  /** Rows per auth table, when auth users were backed up. */
  auth?: Record<string, number>;
  /** Storage objects whose metadata was backed up. */
  storageObjects?: number;
  elapsedMs: number;
}

export async function runBackup(opts: BackupOptions): Promise<BackupReport> {
  const t0 = performance.now();
  const databaseId = opts.databaseId ?? "(default)";
  const schema = opts.schema ?? schemaForDatabaseId(databaseId);
  const S = quoteIdent(schema);
  const log = opts.log ?? (() => {});
  const writer = await ExportWriter.create(opts.out, { projectId: opts.projectId ?? (cinderEnv().DOCSTORE_PROJECT_ID || "cinder"), maxFileBytes: opts.maxFileBytes });
  const collections: Record<string, number> = {};
  const times = await NdjsonWriter.create(`${opts.out}/${TIMES_FILE}`);
  let auth: Record<string, number> | undefined;
  const c: PoolClient = await opts.pool.connect();
  let startMicros = 0;
  let version = 0;
  try {
    await c.query("begin isolation level repeatable read read only");
    const head = await c.query(
      `select (extract(epoch from clock_timestamp()) * 1000000)::bigint as us,
              (select coalesce(max(version), 0) from ${S}.docstore_docs) as v`
    );
    startMicros = Number(head.rows[0].us);
    version = Number(head.rows[0].v);
    const where = opts.collectionIds?.length ? "and coll_id = any($1::text[])" : "";
    await c.query(
      `declare cinder_backup no scroll cursor for
         select path, coll_id, data,
                (extract(epoch from create_time) * 1000000)::bigint::text as cre,
                (extract(epoch from update_time) * 1000000)::bigint::text as upd
           from ${S}.docstore_docs where not deleted ${where} order by path`,
      opts.collectionIds?.length ? [opts.collectionIds] : []
    );
    const batch = Math.max(1, opts.batch ?? 2000);
    let lastLog = Date.now();
    for (;;) {
      const r = await c.query(`fetch ${batch} from cinder_backup`);
      for (const row of r.rows) {
        await writer.add(row.path, row.data as Record<string, Encoded>);
        await times.write([row.path, Number(row.cre), Number(row.upd)]);
        collections[row.coll_id] = (collections[row.coll_id] ?? 0) + 1;
      }
      if (Date.now() - lastLog > 5000) {
        log("info", "backup.progress", { documents: writer.documents });
        lastLog = Date.now();
      }
      if (r.rows.length < batch) break;
    }
    // Auth users in the same database come from the same snapshot as the documents.
    if (opts.auth !== false && !opts.authPool && (await hasAuthTables(c))) auth = await backupAuth(c, opts.out);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
    await times.close();
  }
  if (opts.auth !== false && opts.authPool) {
    const a = await opts.authPool.connect();
    try {
      await a.query("begin isolation level repeatable read read only");
      if (await hasAuthTables(a)) auth = await backupAuth(a, opts.out);
      await a.query("commit");
    } catch (e) {
      await a.query("rollback").catch(() => {});
      throw e;
    } finally {
      a.release();
    }
  }
  const storageObjects = opts.storage ? await backupStorageMetadata(opts.storage, opts.out) : undefined;
  const endMicros = Math.max(startMicros, Date.now() * 1000);
  const snapshotTime = new Date(Math.floor(startMicros / 1000)).toISOString();
  const { files, bytes } = await writer.finish(startMicros, endMicros, {
    databaseId,
    schema,
    snapshotTime,
    version,
    collections,
    documentTimes: true,
    ...(auth ? { auth } : {}),
    ...(storageObjects !== undefined ? { storageObjects } : {}),
  });
  const report: BackupReport = {
    dir: opts.out,
    databaseId,
    schema,
    documents: writer.documents,
    collections,
    files,
    bytes,
    snapshotTime,
    version,
    ...(auth ? { auth } : {}),
    ...(storageObjects !== undefined ? { storageObjects } : {}),
    elapsedMs: Math.round(performance.now() - t0),
  };
  log("info", "backup.done", { ...report, collections: Object.keys(collections).length });
  return report;
}

export interface RestoreOptions {
  /** Postgres connection string of the target (a direct connection; the load uses COPY). */
  url: string;
  /** Backup folder (or any Firestore export folder). */
  from: string;
  databaseId?: string;
  schema?: string;
  /** Load job id, the resume checkpoint (default restore:<folder name>). Re-running with it resumes. */
  job?: string;
  /** Restore into a database that already has documents (rows are upserted; default false: refuse). */
  merge?: boolean;
  /** Compare every document of the backup with the database afterwards (default true). */
  verify?: boolean;
  /**
   * Restore the backup's auth users (default true), into `authUrl` when given (CINDER_AUTH_DATABASE_URL), else into
   * `url`. The auth tables must exist there (`cinder db migrate`).
   */
  auth?: boolean;
  authUrl?: string;
  /** Put the backup's storage object metadata back on the objects this backend already holds. */
  storage?: StorageMetadataAdapter;
  concurrency?: number;
  log?: Log;
}

export interface RestoreReport {
  load: LoadReport;
  verify?: VerifyReport;
  /** Whether documents got their backed-up createTime and updateTime (false for a plain Firestore export). */
  documentTimes: boolean;
  /** Rows restored per auth table. */
  auth?: Record<string, number>;
  storage?: StorageMetadataRestore;
  ok: boolean;
}

export async function runRestore(opts: RestoreOptions): Promise<RestoreReport> {
  const databaseId = opts.databaseId ?? "(default)";
  const schema = opts.schema ?? schemaForDatabaseId(databaseId);
  const log = opts.log ?? (() => {});
  if (!existsSync(opts.from)) throw new Error(`restore: ${opts.from} does not exist`);
  const summaryPath = join(opts.from, SUMMARY_FILE);
  const summary = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, "utf8")) : null;
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const pool = makePool(opts.url, concurrency + 2, schema);
  try {
    if (!opts.merge) {
      const t = await pool.query(`select to_regclass($1) as t`, [`${quoteIdent(schema)}.docstore_docs`]);
      if (t.rows[0].t) {
        const n = await pool.query(`select exists(select 1 from ${quoteIdent(schema)}.docstore_docs where not deleted) as any`);
        if (n.rows[0].any) throw new Error(`restore: ${schema}.docstore_docs already has documents; restore into an empty database, or pass merge`);
      }
    }
    const job = opts.job ?? `restore:${opts.from.replace(/\/+$/, "").split("/").pop()}`;
    const logger: Logger = {
      info: (m, f) => log("info", m, f),
      warn: (m, f) => log("warn", m, f),
    };
    // Auth first: it is one transaction and refuses a database that has users, before any document is written.
    let auth: Record<string, number> | undefined;
    if (opts.auth !== false) {
      const authPool = opts.authUrl ? makePool(opts.authUrl, 2) : pool;
      try {
        auth = await restoreAuth(authPool, opts.from, !!opts.merge);
      } finally {
        if (authPool !== pool) await authPool.end();
      }
      if (!Object.keys(auth).length) auth = undefined;
    }
    const times = await readDocumentTimes(opts.from);
    const source = times ? new TimedSource(new ExportSource(opts.from), times) : new ExportSource(opts.from);
    const load = await runLoad({
      pool,
      source,
      job,
      concurrency,
      conflict: "different",
      originLedger: false,
      allowEmpty: summary ? summary.documents === 0 : false,
      logger,
    });
    let verify: VerifyReport | undefined;
    if (opts.verify !== false) {
      verify = await runVerify({ pool, source: new ExportSource(opts.from), allowEmpty: load.docsRead === 0, logger });
    }
    const storage = opts.storage ? ((await restoreStorageMetadata(opts.storage, opts.from)) ?? undefined) : undefined;
    const ok = load.rejected === 0 && (verify ? verify.ok : true) && (!storage || (!storage.missing.length && !storage.sizeMismatch.length));
    log(ok ? "info" : "error", "restore.done", {
      job,
      docsRead: load.docsRead,
      docsWritten: load.docsWritten,
      rejected: load.rejected,
      verified: verify?.ok,
      documentTimes: !!times,
      auth,
      storage: storage && { ...storage, missing: storage.missing.length, sizeMismatch: storage.sizeMismatch.length },
    });
    return { load, verify, documentTimes: !!times, auth, storage, ok };
  } finally {
    await pool.end();
  }
}
