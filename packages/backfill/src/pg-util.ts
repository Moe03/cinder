// Postgres helpers for the backfill: the engine schema (from @cinderdb/core), checkpoint tables, the origin
// ledger, COPY FROM STDIN without extra dependencies, and timestamp conversion.

import pg from "pg";
import { ensureSchema as ensureCoreSchema } from "@cinderdb/core";

/** Secondary indexes that `deferIndexes` drops during an initial load and rebuilds at the end. */
export const SECONDARY_INDEXES: Record<string, string> = {
  docstore_docs_parent_idx: "create index if not exists docstore_docs_parent_idx on docstore_docs (parent, doc_id) where not deleted",
  docstore_docs_coll_idx: "create index if not exists docstore_docs_coll_idx on docstore_docs (coll_id) where not deleted",
  docstore_docs_version_idx: "create index if not exists docstore_docs_version_idx on docstore_docs (version)",
  docstore_docs_data_gin: "create index if not exists docstore_docs_data_gin on docstore_docs using gin (data jsonb_path_ops)",
};

/**
 * Origin ledger: one row per document path that holds Firestore's state, written by whoever copied it from
 * Firestore (this backfill, and the @cinderdb/sync live copy). `row_version` is the docstore row version that
 * copy produced; a row whose version differs was written by someone else since (your app on Postgres).
 * @cinderdb/sync uses it to know which rows came from Firestore (safe to repair from Firestore) and which ones your
 * app wrote (never overwritten without a copy, never deleted by its checks), and `src_us` as the baseline that
 * makes older or repeated Firestore events no-ops. The table is shared: both packages create it if missing.
 */
export const ORIGIN_LEDGER_SQL = `
create table if not exists cdc_ledger (
  path        text collate "C" primary key,
  src_us      bigint not null,          -- Firestore time of the copied state (update_time, delete time, or export snapshot)
  deleted     boolean not null,
  event_id    text not null,            -- who copied it: a sync event id, or backfill:<job>
  applied_at  timestamptz not null default now()
);
alter table cdc_ledger add column if not exists row_version bigint;
`;

export const BACKFILL_SCHEMA_SQL = `
create table if not exists docstore_backfill_jobs (
  job             text primary key,
  source_kind     text not null,
  snapshot_micros bigint,
  shards          jsonb not null,
  config          jsonb not null default '{}',
  created_at      timestamptz not null default now(),
  finished_at     timestamptz
);
create table if not exists docstore_backfill_shards (
  job     text not null,
  shard   text not null,
  cursor  text,
  done    boolean not null default false,
  docs    bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (job, shard)
);
create table if not exists docstore_backfill_rejects (
  job    text not null,
  path   text not null,
  reason text not null,
  at     timestamptz not null default now(),
  primary key (job, path)
);
`;

/**
 * The schema the backfill writes: the first entry of the connection's search_path (makePool sets it for a named
 * Firestore database), or public. Read from search_path, not current_schema(), because the schema may not exist yet.
 */
export async function targetSchema(db: pg.Pool | pg.Client): Promise<string> {
  const r = await db.query("show search_path");
  const first = String(r.rows[0].search_path ?? "").split(",")[0].trim().replace(/^"|"$/g, "");
  return !first || first === "$user" ? "public" : first;
}

export async function ensureSchema(db: pg.Pool | pg.Client): Promise<void> {
  // The engine's own schema first (table, sequence, indexes, helper functions; idempotent and locked itself).
  await ensureCoreSchema(db, { schema: await targetSchema(db) });
  // Serialise concurrent first runs (create ... if not exists can race on the same name).
  const c = db instanceof pg.Pool ? await db.connect() : db;
  try {
    await c.query("select pg_advisory_lock(727274001)");
    try {
      await c.query(BACKFILL_SCHEMA_SQL);
      await c.query(ORIGIN_LEDGER_SQL);
    } finally {
      await c.query("select pg_advisory_unlock(727274001)");
    }
  } finally {
    if (db instanceof pg.Pool) (c as pg.PoolClient).release();
  }
}

/** COPY ... FROM STDIN with one in-memory payload, as a pg "submittable" (no pg-copy-streams needed). */
class CopyFromQuery {
  callback?: (err: Error | null) => void;
  private error: Error | null = null;
  readonly done: Promise<void>;
  private resolve!: () => void;
  private reject!: (e: Error) => void;

  constructor(
    readonly text: string,
    private readonly payload: Uint8Array[]
  ) {
    this.done = new Promise((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
  submit(connection: any): void {
    connection.query(this.text);
  }
  handleCopyInResponse(connection: any): void {
    for (const chunk of this.payload) {
      // CopyData messages are limited to 1 GiB; keep them well under.
      for (let i = 0; i < chunk.length; i += 1 << 20) connection.sendCopyFromChunk(Buffer.from(chunk.buffer, chunk.byteOffset + i, Math.min(1 << 20, chunk.length - i)));
    }
    connection.endCopyFrom();
  }
  handleCommandComplete(): void {}
  handleReadyForQuery(): void {
    if (this.error) this.reject(this.error);
    else this.resolve();
    this.callback?.(this.error);
  }
  handleError(err: Error): void {
    // pg clears the active query before this call, so handleReadyForQuery will not follow.
    // The backend drops any CopyData we already queued after its ErrorResponse.
    this.error = err;
    this.reject(err);
    this.callback?.(err);
  }
  handleRowDescription(): void {}
  handleDataRow(): void {}
  handleEmptyQuery(): void {}
  handlePortalSuspended(): void {}
  handleCopyData(): void {}
}

export async function copyFrom(client: pg.ClientBase, sql: string, payload: Uint8Array[]): Promise<void> {
  const q = new CopyFromQuery(sql, payload);
  client.query(q as any);
  await q.done;
}

/** Escape one field for COPY text format. */
export function copyEscape(s: string): string {
  if (!/[\\\n\r\t]/.test(s)) return s;
  return s.replace(/[\\\n\r\t]/g, (c) => (c === "\\" ? "\\\\" : c === "\n" ? "\\n" : c === "\r" ? "\\r" : "\\t"));
}

/** Microseconds since the epoch -> timestamptz literal with full microsecond precision. */
export function microsToPg(us: number): string {
  const ms = Math.floor(us / 1000);
  const rem = us - ms * 1000;
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, -1)}${String(Math.round(rem)).padStart(3, "0")}Z`;
}

/** SQL expression giving a timestamptz column as integer microseconds (text, to avoid float loss). */
export function microsSql(col: string): string {
  return `((extract(epoch from ${col}) * 1000000)::bigint)::text`;
}

/** True if a JSON text contains a \u0000 escape, which jsonb cannot store. */
export function jsonHasNul(json: string): boolean {
  if (!json.includes("\\u0000")) return false;
  return /(?:^|[^\\])(?:\\\\)*\\u0000/.test(json);
}

/**
 * A pool for the backfill. `schema`: load into this Postgres schema instead of public, the way @cinderdb/admin
 * stores a named Firestore database (schemaForDatabaseId from @cinderdb/core gives the name for a database id).
 */
export function makePool(connectionString: string, max = 16, schema?: string): pg.Pool {
  if (schema && schema !== "public") {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`unsupported schema name ${JSON.stringify(schema)}`);
    return new pg.Pool({ connectionString, max, options: `-c search_path=${schema},public` });
  }
  return new pg.Pool({ connectionString, max });
}
