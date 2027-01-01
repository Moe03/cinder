// Change feed: turns committed writes to docstore_docs into one ordered stream per process.
//
// Pieces:
// - A BEFORE trigger (re)assigns `version` and an AFTER trigger sends
//   pg_notify('docstore_changes', parent || '|' || version) (docs/PROTOCOL.md "Database schema"),
//   but only from one writing transaction at a time (see "Wake-ups" below).
// - One dedicated LISTEN connection per process. Notifications are only a wake-up signal.
// - A catch-up loop reads every row with version > lastSeen, in version order, tombstones
//   included. It runs on every notification, after every listener reconnect, and on a 2s
//   safety poll, so a dropped NOTIFY or a dead listener only delays delivery, never loses it.
//
// The gap race and how it is solved
// ---------------------------------
// A transaction can take version 5, then another can take 6 and commit first. A reader that
// sees 6 and advances lastSeen to 6 would skip 5 forever. A settle window (wait N ms before
// trusting a version) only makes this unlikely, and transaction-id visibility checks
// (pg_snapshot_xip) stall on any long transaction in the database, even unrelated ones.
//
// We use an exact "safe watermark" built from transaction-scoped advisory locks:
// 1. Before a transaction takes its FIRST version, the BEFORE trigger reads the sequence's
//    last_value L and takes pg_advisory_xact_lock_shared(MAGIC, L mod 2^32). The lock lives
//    until commit or rollback and is visible in pg_locks immediately (no MVCC). Then the
//    trigger sets NEW.version := nextval(seq), which is > L (sequence CACHE must be 1).
// 2. The feed function docstore_rt_fetch(lastSeen) does, in this order and in separate
//    statements: read the sequence's last_value L0; read all in-flight lock keys K from
//    pg_locks; safe := least(L0, min(K) - 1); then (new snapshot) select rows with
//    lastSeen < version <= safe.
// Proof sketch: take any version u <= safe that some transaction T will commit. u <= L0 means
// T took u before L0 was read, and T took its lock (key < u) before that. If T was still
// running when the locks were read, min(K) <= key < u, so u > safe: contradiction. So T had
// already finished before the row select took its snapshot, and its row is visible there.
// Every version <= safe is therefore either visible in this fetch or will never exist, and
// lastSeen can move to safe without skipping anything. Only transactions that actually wrote
// docstore_docs can hold the watermark back. Shared advisory locks never block writers.
//
// Wake-ups
// ---------
// A transaction that ran NOTIFY takes one database-wide lock at commit and holds it through its
// WAL flush, so notifying writers commit one at a time. With a notify from every write that capped
// docstore at a few hundred commits per second (in a load test commits queued on
// "Lock object" 1262/0 and PgBouncer ran out of server connections). Now the AFTER trigger only
// notifies when pg_try_advisory_xact_lock(notify key) succeeds, so at most one notifying
// transaction is in flight. A writer S that skips the notify did so while a notifier N held the
// key; S already holds its watermark lock (the BEFORE trigger runs first), so the fetch that N's
// commit wakes either sees S's row or sees S in flight (safe < head) and retries until S is done.
// The notify key is a single bigint lock (objsubid 1), which the horizon's objsubid = 2 filter ignores.
//
// Snapshot alignment for listeners: `snapshot(fn)` runs fn inside a REPEATABLE READ
// transaction between feed batches and also returns the set of versions above the current
// watermark that are already visible in that snapshot ("skip"). A listener built from that
// snapshot applies exactly the later events whose version is not in skip.
//
// Read times
// ----------
// Each batch and snapshot also carries a read time R for its feed position P: every write delivered after it (a
// version above P) has an update time later than R. Firestore clients rely on this: they drop a document update that
// is not newer than what they hold, and a document target that is current without the document holds "missing at
// R". Update times come from core's docstore_commit_ts() (core store.ts "Update times"), which takes a shared
// advisory lock keyed by the clock in milliseconds (namespace commitTimeLockNamespace) and then reads the clock for
// the transaction's commit time u, so the key is a lower bound of u that pg_locks shows while the transaction runs.
// docstore_rt_horizon() reads the clock C0 before it reads pg_locks and returns R0 = least(C0, lowest in-flight key)
// - 1us; docstore_rt_fetch() then lowers R0 below the update time of every committed row above P (a separate
// statement, so a snapshot taken after the locks were read). Proof sketch: take a write w with version > P and
// update time u that commits. If its transaction held its time lock when pg_locks was read, R < key <= u. If it took
// the lock after that, it read u after C0, so u > C0 > R. Otherwise it had committed before the row scan, which saw
// it (its row, or a later version of the same row that replaces it in the feed), so R < u. Version order and time
// order may differ (a transaction can take a lower version and a later time), which is why committed rows above P
// are scanned; they are few unless an in-flight writer holds the watermark, and the scan is skipped while P does not
// move. A read time for P stays valid for any later position, so the feed keeps the highest one it computed, and a
// batch cut short by batchSize (its position is below P) keeps the previous one. The feed's own read time is as old as
// its last fetch; readTimeAt() computes a fresh one for a position, for a client that may have seen a later one from
// another process (the SDKs do not raise a snapshot that is older than the last one). The bound only covers writes whose
// update time comes from docstore_commit_ts().

import { Client, type ClientConfig, type Pool, type PoolClient } from "pg";
import { commitTimeLockNamespace } from "@cinderdb/core/schema";
import { DOC_COLUMNS, microsToTs, rowToRawDoc } from "./engine";
import type { RawDoc, TsJson } from "./types";

export const CHANNEL = "docstore_changes";
/** Advisory lock namespace (first int4 key). "DOCS" in ASCII. */
export const LOCK_NAMESPACE = 0x444f4353;

/**
 * Names the change feed uses for one docstore schema. The default schema ("public", the "(default)" database)
 * keeps the historical unqualified names, channel and lock namespace, so its install SQL and marker never change.
 * Any other schema (e.g. docstore_eu_data for the "eu-data" database) gets schema-qualified objects, its own NOTIFY
 * channel, its own advisory lock namespace and its own "locked" setting: two feeds in one Postgres database never
 * see each other's events, and a transaction that writes both schemas takes a watermark lock in each.
 */
export interface RealtimeNames {
  schema: string;
  channel: string;
  lockNamespace: number;
  /** Namespace of core's commit-time lock for this schema (header, "Read times"). */
  timeLockNamespace: number;
  lockedGuc: string;
  /** Sequence and table, qualified unless public. */
  seq: string;
  docs: string;
  /** SQL expression for the schema name in catalog lookups. */
  schemaExpr: string;
  fn(name: string): string;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,45}$/;

/** FNV-1a of the schema name, as a positive int4 that differs from the default namespace and from CDC's. */
function schemaLockNamespace(schema: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < schema.length; i++) h = Math.imul(h ^ schema.charCodeAt(i), 16777619) >>> 0;
  let ns = h & 0x7fffffff;
  if (ns === LOCK_NAMESPACE || ns === 0x43444331 || ns === 0) ns = (ns + 1) & 0x7fffffff;
  return ns;
}

export function realtimeNames(schema: string = "public"): RealtimeNames {
  if (!schema || schema === "public") {
    return {
      schema: "public",
      channel: CHANNEL,
      lockNamespace: LOCK_NAMESPACE,
      timeLockNamespace: commitTimeLockNamespace("public"),
      lockedGuc: "docstore.rt_locked",
      seq: "docstore_version_seq",
      docs: "docstore_docs",
      schemaExpr: "current_schema()",
      fn: (name) => name,
    };
  }
  if (!SCHEMA_RE.test(schema)) throw new Error(`docstore/realtime: unsupported schema name ${JSON.stringify(schema)}`);
  return {
    schema,
    channel: `${CHANNEL}_${schema}`,
    lockNamespace: schemaLockNamespace(schema),
    timeLockNamespace: commitTimeLockNamespace(schema),
    lockedGuc: `docstore.rt_locked_${schema}`,
    seq: `${schema}.docstore_version_seq`,
    docs: `${schema}.docstore_docs`,
    schemaExpr: `'${schema}'`,
    fn: (name) => `${schema}.${name}`,
  };
}

/** Single-bigint advisory key that admits one notifying writer at a time (header, "Wake-ups"). */
export function notifyLockKey(n: RealtimeNames): string {
  return (BigInt(n.lockNamespace) * BigInt(4294967296) + BigInt(0x4e54)).toString();
}

/** Trigger and feed-function SQL for one schema (see realtimeNames). */
export function installSql(schema: string = "public"): string {
  const n = realtimeNames(schema);
  return `
do $$
declare cache bigint;
begin
  select cache_size into cache from pg_sequences
   where sequencename = 'docstore_version_seq' and schemaname = ${n.schemaExpr};
  if cache is null then raise exception 'docstore_version_seq is missing (core schema not installed)'; end if;
  if cache <> 1 then raise exception 'docstore_version_seq must have CACHE 1 for realtime ordering (has %)', cache; end if;
end $$;

create or replace function ${n.fn("docstore_rt_before_write")}() returns trigger
language plpgsql as $fn$
declare lv bigint; k bigint;
begin
  -- A rewrite of the stored form only (@cinderdb/core upgrade.ts): not a change of the document.
  if tg_op = 'UPDATE' and current_setting('docstore.upgrading', true) = 'on' then return new; end if;
  if coalesce(current_setting('${n.lockedGuc}', true), '') <> 'on' then
    select last_value into lv from ${n.seq};
    k := lv % 4294967296;
    if k >= 2147483648 then k := k - 4294967296; end if;
    perform pg_advisory_xact_lock_shared(${n.lockNamespace}, k::int4);
    perform set_config('${n.lockedGuc}', 'on', true);
  end if;
  new.version := nextval('${n.seq}');
  return new;
end $fn$;

create or replace function ${n.fn("docstore_rt_notify")}() returns trigger
language plpgsql as $fn$
begin
  if current_setting('docstore.upgrading', true) = 'on' then return null; end if;
  -- One notifying transaction at a time (header, "Wake-ups"); re-entrant within a transaction.
  if pg_try_advisory_xact_lock(${notifyLockKey(n)}::bigint) then
    perform pg_notify('${n.channel}', new.parent || '|' || new.version);
  end if;
  return null;
end $fn$;

drop function if exists ${n.fn("docstore_rt_safe_version")}();
drop function if exists ${n.fn("docstore_rt_horizon")}();

-- Triggers only when missing: dropping one takes ACCESS EXCLUSIVE on the table, and replacing a trigger function
-- (above) needs no trigger change.
do $$
begin
  if not exists (select 1 from pg_trigger where tgrelid = to_regclass('${n.docs}') and tgname = 'docstore_rt_version') then
    create trigger docstore_rt_version before insert or update on ${n.docs}
      for each row execute function ${n.fn("docstore_rt_before_write")}();
  end if;
  if not exists (select 1 from pg_trigger where tgrelid = to_regclass('${n.docs}') and tgname = 'docstore_rt_notify') then
    create trigger docstore_rt_notify after insert or update on ${n.docs}
      for each row execute function ${n.fn("docstore_rt_notify")}();
  end if;
end $$;

create or replace function ${n.fn("docstore_rt_horizon")}(out head bigint, out safe bigint, out read_us bigint)
language plpgsql volatile as $fn$
declare called boolean; min_key bigint; c0 timestamptz; now_ms bigint; min_ms bigint;
begin
  -- Order matters: the clock and the sequence head first, then in-flight locks (see header comment).
  c0 := clock_timestamp();
  select last_value, is_called into head, called from ${n.seq};
  if not called then head := head - 1; end if;
  now_ms := floor(extract(epoch from c0) * 1000)::bigint;
  -- Time keys are milliseconds mod 2^32; a key up to 2^31 ms ahead of c0 was taken after it and bounds nothing.
  select min(head - (((head - objid::bigint) % 4294967296) + 4294967296) % 4294967296)
           filter (where classid = ${n.lockNamespace}),
         min(now_ms - (case when x.back > 2147483648 then 0 else x.back end))
           filter (where classid = ${n.timeLockNamespace})
    into min_key, min_ms
    from pg_locks, lateral (select (((now_ms - objid::bigint) % 4294967296) + 4294967296) % 4294967296 as back) x
   where locktype = 'advisory' and classid in (${n.lockNamespace}, ${n.timeLockNamespace}) and objsubid = 2
     and database = (select oid from pg_database where datname = current_database());
  safe := head;
  if min_key is not null and min_key - 1 < head then safe := min_key - 1; end if;
  read_us := (extract(epoch from c0) * 1000000)::bigint - 1;
  if min_ms is not null and min_ms * 1000 - 1 < read_us then read_us := min_ms * 1000 - 1; end if;
end $fn$;

-- A read time for feed position p, computed now, in microseconds (header, "Read times"). Two statements, so the rows
-- are read from a snapshot taken after the locks.
create or replace function ${n.fn("docstore_rt_read_us")}(p bigint) returns bigint
language plpgsql volatile as $fn$
declare r bigint; mu bigint;
begin
  select x.read_us into r from ${n.fn("docstore_rt_horizon")}() x;
  select (extract(epoch from min(d.update_time)) * 1000000)::bigint into mu from ${n.docs} d where d.version > p;
  if mu is not null and mu - 1 < r then r := mu - 1; end if;
  return r;
end $fn$;

create or replace function ${n.fn("docstore_rt_safe_version")}() returns bigint
language sql volatile as $fn$ select safe from ${n.fn("docstore_rt_horizon")}() $fn$;

-- First row is a sentinel carrying the horizon (safe, the sequence head in "version", and the read time for safe in
-- "update_us", or null when it was not computed). The row selects run as separate statements, so they get snapshots
-- taken after the horizon.
create or replace function ${n.fn("docstore_rt_fetch")}(p_last bigint, p_limit int)
returns table (safe bigint, path text, parent text, coll_id text, doc_id text, data jsonb,
               version bigint, deleted boolean, create_us bigint, update_us bigint)
language plpgsql volatile as $fn$
declare h bigint; s bigint; r bigint; mu bigint;
begin
  select x.head, x.safe, x.read_us into h, s, r from ${n.fn("docstore_rt_horizon")}() x;
  -- Read time for s (header, "Read times"): also below every committed row above s. Skipped while an in-flight
  -- writer holds s where it was, so a held watermark does not rescan the rows piling up above it.
  if s > p_last or s = h then
    select (extract(epoch from min(d.update_time)) * 1000000)::bigint into mu from ${n.docs} d where d.version > s;
    if mu is not null and mu - 1 < r then r := mu - 1; end if;
  else
    r := null;
  end if;
  return query select s, null::text, null::text, null::text, null::text, null::jsonb,
                      h, null::boolean, null::bigint, r;
  if p_limit > 0 and s > p_last then
    return query
      select s, d.path, d.parent, d.coll_id, d.doc_id, d.data, d.version, d.deleted,
             (extract(epoch from d.create_time) * 1000000)::bigint,
             (extract(epoch from d.update_time) * 1000000)::bigint
        from ${n.docs} d
       where d.version > p_last and d.version <= s
       order by d.version
       limit p_limit;
  end if;
end $fn$;
`;
}

function markOf(sql: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < sql.length; i++) h = Math.imul(h ^ sql.charCodeAt(i), 16777619) >>> 0;
  return `docstore-rt:${h.toString(36)}:${sql.length}`;
}

/** Version marker of installSql(schema), stored as the comment of docstore_rt_fetch once the install committed. */
export function installMark(schema: string = "public"): string {
  return markOf(installSql(schema));
}

export const INSTALL_SQL = installSql();

/** Version marker of INSTALL_SQL, stored as the comment of docstore_rt_fetch once the install committed. */
export const INSTALL_MARK = installMark();

/**
 * Installs triggers and feed functions. Idempotent; serialised with an advisory lock.
 * When this exact INSTALL_SQL is already installed (marker comment + both triggers) it does nothing: the install
 * drops and recreates triggers, which takes an ACCESS EXCLUSIVE lock on docstore_docs. Every process that opens a
 * feed (each server process on its first admin onSnapshot) would otherwise block all reads and writes for a moment
 * and deadlock with CREATE INDEX CONCURRENTLY.
 */
export async function installChangeFeed(pool: Pool, schema: string = "public"): Promise<void> {
  const n = realtimeNames(schema);
  const sql = installSql(n.schema);
  const mark = installMark(n.schema);
  const c = await pool.connect();
  try {
    const cur = await c.query(
      `select obj_description(to_regprocedure('${n.fn("docstore_rt_fetch")}(bigint,integer)'), 'pg_proc') as mark,
              (select count(*)::int from pg_trigger t join pg_class r on r.oid = t.tgrelid
                where r.oid = to_regclass('${n.docs}') and t.tgname in ('docstore_rt_version', 'docstore_rt_notify')) as triggers`
    );
    if (cur.rows[0]?.mark === mark && cur.rows[0]?.triggers === 2) return;
    await c.query("begin");
    await c.query(`select pg_advisory_xact_lock(${n.lockNamespace}, -1)`);
    await c.query(sql);
    await c.query(`comment on function ${n.fn("docstore_rt_fetch")}(bigint, integer) is '${mark}'`);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** `readTime`: every later event has a later update time (header, "Read times"). */
export type ChangeBatchListener = (events: RawDoc[], watermark: number, readTime: TsJson) => void;

export interface SnapshotResult<T> {
  result: T;
  /** Feed watermark when the snapshot was taken: every event <= base is already reflected. */
  base: number;
  /** Read time for base: every event after base has a later update time (header, "Read times"). */
  readTime: TsJson;
  /** Versions > base already visible in the snapshot; events with these versions are reflected. */
  skip: Set<number>;
}

interface SnapshotRequest {
  fn: (client: PoolClient) => Promise<unknown>;
  done: (err: unknown, res?: SnapshotResult<unknown>) => void;
}

export interface ChangeFeedOptions {
  /** Pool for catch-up reads and listener snapshots. */
  pool: Pool;
  /** Connection for the dedicated LISTEN client. Must be a direct connection, not PgBouncer transaction mode. */
  listen: ClientConfig | string;
  pollIntervalMs?: number;
  batchSize?: number;
  /** Resume position. Default: the current safe watermark at start. */
  startFrom?: number;
  /** Install triggers/functions at start (default true). */
  install?: boolean;
  /** Docstore schema to follow (default "public", the "(default)" database). See realtimeNames(). */
  schema?: string;
  onError?: (err: unknown) => void;
}

export class ChangeFeed {
  private readonly pool: Pool;
  private readonly listenConfig: ClientConfig | string;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly onError: (err: unknown) => void;
  private listeners = new Set<ChangeBatchListener>();
  private pending: SnapshotRequest[] = [];
  private listenClient: Client | null = null;
  private listenPid: number | null = null;
  private lastSeen = -1;
  /** Read time for lastSeen, in microseconds (header, "Read times"). */
  private readUs = 0;
  private ticking = false;
  private dirty = false;
  private started = false;
  private stopped = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heldBackoffMs = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 100;
  /** Test hook: when true, notifications are ignored (simulates NOTIFY loss). */
  ignoreNotifications = false;
  readonly stats = { ticks: 0, fetches: 0, events: 0, notifications: 0, reconnects: 0, heldTicks: 0 };

  readonly names: RealtimeNames;

  constructor(private readonly opts: ChangeFeedOptions) {
    this.names = realtimeNames(opts.schema);
    this.pool = opts.pool;
    this.listenConfig = opts.listen;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.batchSize = opts.batchSize ?? 1000;
    this.onError = opts.onError ?? ((e) => console.error("[docstore/realtime] change feed:", e));
  }

  /** The docstore schema this feed follows. */
  get schema(): string {
    return this.names.schema;
  }

  get watermark(): number {
    return this.lastSeen;
  }

  /** Read time for the watermark: every event after it has a later update time (header, "Read times"). */
  get readTime(): TsJson {
    return microsToTs(BigInt(this.readUs));
  }

  /**
   * A read time for `position` computed now: every write after it has a later update time. The cached `readTime` is
   * as old as this process's last fetch, so it can be earlier than one another process already gave to a client; a
   * freshly computed one never is: at the time of the other computation, every write after its position had a later
   * time than its result, and so do the in-flight writers and later rows this one is bounded by.
   */
  async readTimeAt(position: number): Promise<TsJson> {
    const r = await this.pool.query(`select ${this.names.fn("docstore_rt_read_us")}($1) as us`, [position]);
    return microsToTs(BigInt(r.rows[0].us));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.opts.install !== false) await installChangeFeed(this.pool, this.names.schema);
    this.lastSeen = this.opts.startFrom ?? Number((await this.pool.query(`select ${this.names.fn("docstore_rt_safe_version")}() as s`)).rows[0].s);
    const r = await this.pool.query(`select ${this.names.fn("docstore_rt_read_us")}($1) as us`, [this.lastSeen]);
    this.readUs = Number(r.rows[0].us);
    await this.connectListener();
    this.pollTimer = setInterval(() => this.requestTick(), this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.requestTick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const c = this.listenClient;
    this.listenClient = null;
    if (c) await c.end().catch(() => {});
    for (const r of this.pending.splice(0)) r.done(new Error("change feed stopped"));
    // Let an in-flight tick finish so callers can safely end the pool afterwards.
    for (let i = 0; this.ticking && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
  }

  onChanges(listener: ChangeBatchListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Runs fn in a REPEATABLE READ snapshot aligned with the feed. `done` is called
   * synchronously before any later batch is emitted, so the caller can install its
   * state without racing the stream.
   */
  snapshot<T>(fn: (client: PoolClient) => Promise<T>, done: (err: unknown, res?: SnapshotResult<T>) => void): void {
    if (this.stopped) {
      done(new Error("change feed stopped"));
      return;
    }
    this.pending.push({ fn, done: done as SnapshotRequest["done"] });
    this.requestTick();
  }

  /** Promise form of snapshot(); resolution is not ordered with batches (use for one-off reads). */
  snapshotAsync<T>(fn: (client: PoolClient) => Promise<T>): Promise<SnapshotResult<T>> {
    return new Promise((resolve, reject) => this.snapshot(fn, (e, r) => (e ? reject(e) : resolve(r!))));
  }

  /** Test hook: kill the LISTEN backend from another connection (the listener reconnects). */
  async killListener(): Promise<void> {
    if (this.listenPid != null) await this.pool.query("select pg_terminate_backend($1)", [this.listenPid]);
  }

  requestTick(): void {
    if (this.stopped || !this.started) return;
    if (this.ticking) {
      this.dirty = true;
      return;
    }
    void this.runTicks();
  }

  private async connectListener(): Promise<void> {
    if (this.stopped) return;
    const client = new Client(typeof this.listenConfig === "string" ? { connectionString: this.listenConfig } : this.listenConfig);
    const lost = (err?: unknown) => {
      if (this.listenClient !== client) return;
      this.listenClient = null;
      this.listenPid = null;
      client.end().catch(() => {});
      if (err) this.onError(err);
      this.scheduleReconnect();
    };
    client.on("error", lost);
    client.on("end", () => lost());
    client.on("notification", (msg) => {
      if (msg.channel !== this.names.channel || this.ignoreNotifications) return;
      this.stats.notifications++;
      const v = Number(msg.payload?.slice(msg.payload.lastIndexOf("|") + 1));
      if (Number.isFinite(v) && v <= this.lastSeen) return;
      this.requestTick();
    });
    try {
      await client.connect();
      const r = await client.query(`listen ${this.names.channel}; select pg_backend_pid() as pid`);
      const rows = Array.isArray(r) ? r[r.length - 1].rows : (r as any).rows;
      this.listenPid = Number(rows[0].pid);
      this.listenClient = client;
      this.reconnectDelayMs = 100;
      // Anything committed while we were not listening is picked up by this catch-up.
      this.requestTick();
    } catch (e) {
      client.end().catch(() => {});
      this.onError(e);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.stats.reconnects++;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectListener();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async runTicks(): Promise<void> {
    this.ticking = true;
    try {
      do {
        this.dirty = false;
        this.stats.ticks++;
        await this.serveSnapshots();
        const more = await this.fetchOnce();
        if (more) this.dirty = true;
      } while (this.dirty && !this.stopped);
    } catch (e) {
      if (!this.stopped) {
        this.onError(e);
        this.scheduleRetry(200);
      }
    } finally {
      this.ticking = false;
    }
  }

  private scheduleRetry(ms: number): void {
    if (this.retryTimer || this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.requestTick();
    }, ms);
    this.retryTimer.unref?.();
  }

  private async serveSnapshots(): Promise<void> {
    if (!this.pending.length) return;
    const reqs = this.pending.splice(0);
    const base = this.lastSeen;
    const readTime = this.readTime;
    const results = await Promise.allSettled(
      reqs.map(async (req) => {
        const client = await this.pool.connect();
        try {
          await client.query("begin isolation level repeatable read read only");
          const skipRows = await client.query(`select version from ${this.names.docs} where version > $1`, [base]);
          const result = await req.fn(client);
          await client.query("commit");
          return { result, base, readTime, skip: new Set<number>(skipRows.rows.map((r) => Number(r.version))) };
        } catch (e) {
          await client.query("rollback").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      })
    );
    results.forEach((r, i) => {
      try {
        if (r.status === "fulfilled") reqs[i].done(null, r.value);
        else reqs[i].done(r.reason);
      } catch (e) {
        this.onError(e);
      }
    });
  }

  /** One catch-up step. Returns true when there is more to read right away. */
  private async fetchOnce(): Promise<boolean> {
    this.stats.fetches++;
    const res = await this.pool.query(`select * from ${this.names.fn("docstore_rt_fetch")}($1, $2)`, [this.lastSeen, this.batchSize]);
    const safe = Number(res.rows[0].safe);
    const head = Number(res.rows[0].version);
    const rows = res.rows.slice(1);
    const events = rows.map(rowToRawDoc);
    const full = rows.length >= this.batchSize;
    const prev = this.lastSeen;
    const next = full ? events[events.length - 1].version : Math.max(this.lastSeen, safe);
    this.lastSeen = next;
    // A batch cut short keeps the previous read time, which is valid for any later position (header, "Read times").
    const readUs = res.rows[0].update_us;
    if (!full && readUs != null && Number(readUs) > this.readUs) this.readUs = Number(readUs);
    const readTime = this.readTime;
    if (events.length) {
      this.stats.events += events.length;
      for (const l of [...this.listeners]) {
        try {
          l(events, next, readTime);
        } catch (e) {
          this.onError(e);
        }
      }
    } else if (next !== prev) {
      for (const l of [...this.listeners]) {
        try {
          l([], next, readTime);
        } catch (e) {
          this.onError(e);
        }
      }
    }
    if (!full) {
      // A writer still in flight holds the watermark below the sequence head. Its commit
      // usually notifies us, but a rollback does not, so poll briefly until it clears.
      if (safe < head) {
        this.stats.heldTicks++;
        // Writers that skipped the wake-up (header, "Wake-ups") are picked up by these retries: keep them short.
        this.heldBackoffMs = Math.min(Math.max(this.heldBackoffMs * 2, 2), 25);
        this.scheduleRetry(this.heldBackoffMs);
      } else {
        this.heldBackoffMs = 0;
      }
    }
    return full;
  }
}

/** Reads one document row (including tombstones) with the realtime column set. */
export async function readDocRow(client: { query: PoolClient["query"] }, path: string, schema: string = "public"): Promise<RawDoc | null> {
  const r = await client.query(`select ${DOC_COLUMNS} from ${realtimeNames(schema).docs} where path = $1`, [path]);
  return r.rows.length ? rowToRawDoc(r.rows[0]) : null;
}
