// Trigger runner: runs Firestore-trigger-style handlers (onDocumentCreated / Updated / Deleted /
// Written) off the docstore change feed, plus onSchedule cron jobs.
//
// Delivery contract (per handler):
// - At least once, in docstore version order, one event at a time. Make handlers idempotent with
//   `event.id` (the write's docstore version), exactly as with Cloud Functions retries.
// - A durable cursor per handler (docstore_trigger_cursors.position). It only moves past an event
//   after the handler resolved, or after the event was written to docstore_trigger_dead_letters.
//   A crash anywhere re-delivers from the cursor: nothing is lost, the in-flight event may repeat.
// - A failing event is retried with exponential backoff (1s, 2s, 4s, ... capped at 5 min). The
//   attempt count lives in the cursor row, so it survives restarts. After `maxAttempts` (default 8)
//   the event goes to the dead-letter table and the handler moves on. Head-of-line: later events
//   of the same handler wait while one is retrying, so per-handler order holds. Handlers do not
//   wait on each other.
// - Several runner processes may run the same handlers: a lease on the cursor row (renewed while
//   a handler runs) gives each handler to one process at a time.
// - A new handler starts at the current head (like deploying a new Cloud Function): it does not
//   see writes made before its first start.
//
// Wake-ups: LISTEN on the realtime channel `docstore_changes` (a NOTIFY is only a hint), plus a
// safety poll. Reads go through docstore_rt_horizon() so a lower version that commits after a
// higher one is never skipped (see schema.ts and realtime/changefeed.ts).
//
// Schedules: onSchedule definitions run by default; pass `enableSchedules: false` (or set
// CINDER_TRIGGERS_SCHEDULES=off) on processes that should only run document triggers. One runner
// per slot (docstore_trigger_schedules); missed slots are not replayed, as with Cloud Scheduler.

import { randomBytes } from "node:crypto";
import { Client, type ClientConfig, type Pool } from "pg";
import { CHANNEL } from "@cinderdb/realtime/changefeed";
import { cinderEnv } from "@cinderdb/core/routing";
import { createFirestore, DocumentSnapshot, QueryDocumentSnapshot, Timestamp, type Firestore } from "@cinderdb/admin";
import { parseCron, type CronSpec } from "./cron";
import { Change, type DocumentTriggerDefinition, type FirestoreEvent, type ScheduleDefinition, type TriggerDefinition, type TriggerKind } from "./functions";
import { compilePattern, type CompiledPattern } from "./paths";
import { installTriggerSchema } from "./schema";

export interface TriggerRunnerOptions {
  pool: Pool;
  /** Direct (non-PgBouncer) connection for LISTEN. Default: the pool's own connection settings. */
  listen?: ClientConfig | string;
  definitions: TriggerDefinition[];
  /** Admin Firestore used to build snapshots (so `snap.ref.update()` works). Default: one over `pool`. */
  firestore?: Firestore;
  /** Only definitions for this Firestore databaseId run here. Default "(default)". */
  databaseId?: string;
  project?: string;
  location?: string;
  pollIntervalMs?: number;
  batchSize?: number;
  leaseMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Log rows older than this and behind every live cursor are pruned. Default 24h. */
  logRetentionMs?: number;
  /** Run onSchedule definitions. Default true, unless CINDER_TRIGGERS_SCHEDULES=off. */
  enableSchedules?: boolean;
  /** Install tables and triggers at start (default true). */
  install?: boolean;
  owner?: string;
  log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

interface LogRow {
  version: string;
  path: string;
  coll_id: string;
  before_data: Record<string, unknown> | null;
  after_data: Record<string, unknown> | null;
  before_create_us: string | null;
  before_update_us: string | null;
  after_create_us: string | null;
  after_update_us: string | null;
  logged_us: string;
}

interface HandlerState {
  def: DocumentTriggerDefinition;
  name: string;
  pattern: CompiledPattern;
  running: boolean;
  dirty: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

interface ScheduleState {
  def: ScheduleDefinition;
  name: string;
  cron: CronSpec;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
}

export interface RunnerStats {
  delivered: number;
  failed: number;
  deadLettered: number;
  scheduleRuns: number;
}

const EVENT_TYPES: Record<Exclude<TriggerKind, "written">, string> = {
  created: "google.cloud.firestore.document.v1.created",
  updated: "google.cloud.firestore.document.v1.updated",
  deleted: "google.cloud.firestore.document.v1.deleted",
};

function usToTime(us: string | number | null): { seconds: number; nanos: number } {
  const n = BigInt(us ?? 0);
  return { seconds: Number(n / 1_000_000n), nanos: Number(n % 1_000_000n) * 1000 };
}

function classify(row: LogRow): Exclude<TriggerKind, "written"> {
  if (!row.before_data) return "created";
  if (!row.after_data) return "deleted";
  return "updated";
}

function wants(kind: TriggerKind, actual: Exclude<TriggerKind, "written">): boolean {
  return kind === "written" || kind === actual;
}

function errText(e: unknown): string {
  if (e instanceof Error) return (e.stack || `${e.name}: ${e.message}`).slice(0, 4000);
  return String(e).slice(0, 4000);
}

export class TriggerRunner {
  readonly owner: string;
  readonly stats: RunnerStats = { delivered: 0, failed: 0, deadLettered: 0, scheduleRuns: 0 };
  private readonly pool: Pool;
  private readonly fs: Firestore;
  private readonly handlers: HandlerState[] = [];
  private readonly schedules: ScheduleState[] = [];
  private readonly o: Required<
    Pick<TriggerRunnerOptions, "pollIntervalMs" | "batchSize" | "leaseMs" | "backoffBaseMs" | "backoffMaxMs" | "logRetentionMs" | "databaseId" | "project" | "location">
  >;
  private readonly log: NonNullable<TriggerRunnerOptions["log"]>;
  private listenClient: Client | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 200;
  private started = false;
  private stopped = false;
  private inflight = new Set<Promise<unknown>>();
  private replaying = false;
  /**
   * While true, events are consumed and marked done without running any handler: the emulators'
   * disableBackgroundTriggers (development only). Events committed meanwhile are never delivered.
   */
  skipDelivery = false;

  constructor(private readonly opts: TriggerRunnerOptions) {
    this.pool = opts.pool;
    this.fs = opts.firestore ?? createFirestore({ pool: opts.pool, databaseId: opts.databaseId });
    this.owner = opts.owner ?? `${process.pid}-${randomBytes(4).toString("hex")}`;
    this.o = {
      pollIntervalMs: opts.pollIntervalMs ?? 2000,
      batchSize: opts.batchSize ?? 100,
      leaseMs: opts.leaseMs ?? 30_000,
      backoffBaseMs: opts.backoffBaseMs ?? 1000,
      backoffMaxMs: opts.backoffMaxMs ?? 300_000,
      logRetentionMs: opts.logRetentionMs ?? 24 * 3600_000,
      databaseId: opts.databaseId ?? "(default)",
      project: opts.project ?? cinderEnv().DOCSTORE_PROJECT_ID ?? "cinder",
      location: opts.location ?? "local",
    };
    this.log =
      opts.log ??
      ((level, msg, extra) => {
        try {
          process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level, svc: "docstore-triggers", msg, ...extra }) + "\n");
        } catch {
          /* ignore */
        }
      });

    const seen = new Set<string>();
    for (const d of opts.definitions) {
      // Other definition kinds (event, https, callable, ...) are run by other runners of the same module.
      if (d.__docstoreTrigger !== "document" && d.__docstoreTrigger !== "schedule") continue;
      if (!d.name) throw new Error(`trigger definition without a name (use collectDefinitions or pass { name })`);
      if (seen.has(d.name)) throw new Error(`duplicate trigger name ${d.name}`);
      seen.add(d.name);
      if (d.__docstoreTrigger === "document") {
        if (d.database !== this.o.databaseId) continue;
        this.handlers.push({ def: d, name: d.name, pattern: compilePattern(d.document), running: false, dirty: false, retryTimer: null });
      } else {
        this.schedules.push({ def: d, name: d.name, cron: parseCron(d.schedule, d.timeZone), timer: null, running: false });
      }
    }
  }

  get handlerNames(): string[] {
    return this.handlers.map((h) => h.name);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!this.handlers.length && !this.schedules.length) return;
    if (this.opts.install !== false) await installTriggerSchema(this.pool);

    const collIds = [...new Set(this.handlers.flatMap((h) => h.pattern.collIds))];
    if (collIds.length) {
      await this.pool.query(`insert into docstore_trigger_collections (coll_id) select unnest($1::text[]) on conflict do nothing`, [collIds]);
    }
    // New cursors start at the current safe head; the collection rows above committed first,
    // so every later write to those collections is logged.
    for (const h of this.handlers) {
      await this.pool.query(
        `insert into docstore_trigger_cursors (handler, position) values ($1, (select safe from docstore_rt_horizon())) on conflict (handler) do nothing`,
        [h.name]
      );
    }

    if (this.handlers.length) {
      await this.connectListener();
      this.pollTimer = setInterval(() => {
        this.tickAll();
        this.pollReplays();
      }, this.o.pollIntervalMs);
      this.pruneTimer = setInterval(() => void this.prune().catch((e) => this.log("warn", "prune_failed", { error: errText(e) })), 60_000);
      this.tickAll();
      this.pollReplays();
    }

    const enableSchedules = this.opts.enableSchedules ?? cinderEnv().DOCSTORE_TRIGGERS_SCHEDULES !== "off";
    if (this.schedules.length) {
      if (enableSchedules) for (const s of this.schedules) this.armSchedule(s);
      else this.log("info", "schedules_disabled", { schedules: this.schedules.map((s) => s.name), hint: "enableSchedules" });
    }
    this.log("info", "started", { owner: this.owner, handlers: this.handlerNames, schedules: enableSchedules ? this.schedules.map((s) => s.name) : [] });
  }

  /** Stops wake-ups, waits for in-flight deliveries and releases leases. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const h of this.handlers) if (h.retryTimer) clearTimeout(h.retryTimer);
    for (const s of this.schedules) if (s.timer) clearTimeout(s.timer);
    const lc = this.listenClient;
    this.listenClient = null;
    if (lc) await lc.end().catch(() => {});
    await Promise.allSettled([...this.inflight]);
    await this.pool
      .query(`update docstore_trigger_cursors set lease_owner = null, lease_until = null where lease_owner = $1`, [this.owner])
      .catch(() => {});
  }

  /** Resolves when every handler has caught up to the head seen now (tests, graceful drains). */
  async drain(timeoutMs = 10_000): Promise<void> {
    if (!this.handlers.length) return;
    const head = Number((await this.pool.query(`select safe from docstore_rt_horizon()`)).rows[0].safe);
    const t0 = Date.now();
    for (;;) {
      this.tickAll();
      const r = await this.pool.query(`select min(position) as p from docstore_trigger_cursors where handler = any($1::text[])`, [this.handlerNames]);
      if (r.rows[0].p == null || Number(r.rows[0].p) >= head) return;
      if (Date.now() - t0 > timeoutMs) throw new Error(`drain timed out at ${r.rows[0].p} < ${head}`);
      await new Promise((res) => setTimeout(res, 20));
    }
  }

  // ---------------- wake-ups ----------------

  private async connectListener(): Promise<void> {
    if (this.stopped) return;
    const cfg: ClientConfig | string = this.opts.listen ?? ((this.pool as any).options as ClientConfig);
    const c = new Client(typeof cfg === "string" ? { connectionString: cfg } : { ...cfg });
    c.on("notification", () => this.tickAll());
    c.on("error", (e) => {
      this.log("warn", "listen_error", { error: errText(e) });
      this.scheduleReconnect(c);
    });
    c.on("end", () => this.scheduleReconnect(c));
    try {
      await c.connect();
      await c.query(`listen ${CHANNEL}`);
      this.listenClient = c;
      this.reconnectDelay = 200;
      this.tickAll(); // anything committed while we were not listening
    } catch (e) {
      this.log("warn", "listen_connect_failed", { error: errText(e) });
      await c.end().catch(() => {});
      this.scheduleReconnect(c);
    }
  }

  private scheduleReconnect(c: Client) {
    if (this.stopped || this.reconnectTimer) return;
    if (this.listenClient && this.listenClient !== c) return;
    this.listenClient = null;
    c.end().catch(() => {});
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectListener();
    }, delay);
  }

  private pollReplays() {
    if (this.stopped) return;
    void this.track(this.replayRequested().catch((e) => this.log("warn", "dead_letter_replay_poll_failed", { error: errText(e) })));
  }

  private tickAll() {
    if (this.stopped) return;
    for (const h of this.handlers) this.tick(h);
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p);
    p.finally(() => this.inflight.delete(p)).catch(() => {});
    return p;
  }

  private tick(h: HandlerState) {
    if (this.stopped) return;
    if (h.running) {
      h.dirty = true;
      return;
    }
    h.running = true;
    h.dirty = false;
    void this.track(
      this.process(h)
        .catch((e) => this.log("error", "handler_loop_failed", { handler: h.name, error: errText(e) }))
        .finally(() => {
          h.running = false;
          if (h.dirty && !this.stopped) this.tick(h);
        })
    );
  }

  // ---------------- delivery ----------------

  private async claim(h: HandlerState): Promise<{ position: number; attempts: number; waitMs: number } | null> {
    const r = await this.pool.query(
      `update docstore_trigger_cursors
          set lease_owner = $2, lease_until = now() + make_interval(secs => $3::double precision / 1000), updated_at = now()
        where handler = $1 and (lease_owner is null or lease_owner = $2 or lease_until < now())
        returning position, attempts,
                  greatest(0, coalesce(extract(epoch from (next_attempt_at - now())) * 1000, 0))::bigint as wait_ms`,
      [h.name, this.owner, this.o.leaseMs]
    );
    if (!r.rows.length) return null;
    return { position: Number(r.rows[0].position), attempts: Number(r.rows[0].attempts), waitMs: Number(r.rows[0].wait_ms) };
  }

  private armRetry(h: HandlerState, ms: number) {
    if (h.retryTimer) clearTimeout(h.retryTimer);
    h.retryTimer = setTimeout(() => {
      h.retryTimer = null;
      this.tick(h);
    }, Math.max(1, ms));
  }

  private async process(h: HandlerState): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const cur = await this.claim(h);
      if (!cur) return; // another runner holds this handler
      if (cur.waitMs > 0) return this.armRetry(h, cur.waitMs);

      const safe = Number((await this.pool.query(`select safe from docstore_rt_horizon()`)).rows[0].safe);
      if (safe <= cur.position) return;
      const any = h.pattern.collIds.includes("*");
      const rows: LogRow[] = (
        await this.pool.query(
          `select version, path, coll_id, before_data, after_data, before_create_us, before_update_us,
                  after_create_us, after_update_us, (extract(epoch from logged_at) * 1000000)::bigint as logged_us
             from docstore_trigger_log
            where version > $1 and version <= $2 and ($3::boolean or coll_id = any($4::text[]))
            order by version limit $5`,
          [cur.position, safe, any, h.pattern.collIds, this.o.batchSize]
        )
      ).rows;

      let position = cur.position;
      let attempts = cur.attempts;
      for (const row of rows) {
        const version = Number(row.version);
        const params = h.pattern.match(row.path);
        const kind = classify(row);
        if (!params || !wants(h.def.kind, kind)) {
          position = version; // not ours; persisted with the next delivery or at the end
          continue;
        }
        const attempt = attempts + 1;
        const outcome = await this.deliver(h, row, params, kind, attempt);
        if (outcome === "ok") {
          this.stats.delivered++;
          attempts = 0;
          position = version;
          if (!(await this.saveCursor(h, position, 0, null, null))) return;
          continue;
        }
        this.stats.failed++;
        if (attempt >= h.def.maxAttempts) {
          if (!(await this.deadLetter(h, row, kind, attempt, outcome.error))) return;
          this.stats.deadLettered++;
          attempts = 0;
          position = version;
          continue;
        }
        const delay = Math.min(this.o.backoffBaseMs * 2 ** (attempt - 1), this.o.backoffMaxMs);
        // `position` is the last event done; `attempt` counts failures of the event after it.
        if (!(await this.saveCursor(h, position, attempt, delay, outcome.error))) return;
        this.log("warn", "delivery_failed", { handler: h.name, version, path: row.path, attempt, retryInMs: delay, error: outcome.error.split("\n")[0] });
        return this.armRetry(h, delay);
      }

      // Everything up to `safe` (or the end of this page) was considered.
      const end = rows.length === this.o.batchSize ? position : safe;
      if (end > cur.position || position > cur.position) {
        if (!(await this.saveCursor(h, Math.max(end, position), 0, null, null))) return;
      }
      if (rows.length < this.o.batchSize) return;
    }
  }

  /** Moves the cursor (only while we hold the lease). Returns false if the lease was lost. */
  private async saveCursor(h: HandlerState, position: number, attempts: number, retryInMs: number | null, error: string | null): Promise<boolean> {
    const r = await this.pool.query(
      `update docstore_trigger_cursors
          set position = greatest(position, $3), attempts = $4,
              next_attempt_at = case when $5::bigint is null then null else now() + make_interval(secs => $5::double precision / 1000) end,
              last_error = coalesce($6, case when $4 = 0 then null else last_error end),
              lease_until = now() + make_interval(secs => $7::double precision / 1000), updated_at = now()
        where handler = $1 and lease_owner = $2`,
      [h.name, this.owner, position, attempts, retryInMs, error, this.o.leaseMs]
    );
    if (!r.rowCount) this.log("warn", "lease_lost", { handler: h.name });
    return !!r.rowCount;
  }

  /** Moves the event to the dead-letter table and the cursor past it, atomically. False if the lease was lost. */
  private async deadLetter(h: HandlerState, row: LogRow, kind: string, attempts: number, error: string): Promise<boolean> {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const moved = await c.query(
        `update docstore_trigger_cursors set position = greatest(position, $3), attempts = 0, next_attempt_at = null, last_error = null, updated_at = now()
          where handler = $1 and lease_owner = $2`,
        [h.name, this.owner, Number(row.version)]
      );
      if (moved.rowCount) {
        await c.query(
          `insert into docstore_trigger_dead_letters (handler, version, path, kind, attempts, error, event) values ($1, $2, $3, $4, $5, $6, $7)`,
          [h.name, Number(row.version), row.path, kind, attempts, error, JSON.stringify(row)]
        );
      }
      await c.query("commit");
      if (!moved.rowCount) {
        this.log("warn", "lease_lost", { handler: h.name });
        return false;
      }
      this.log("error", "dead_lettered", { handler: h.name, version: Number(row.version), path: row.path, attempts, error: error.split("\n")[0] });
      return true;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  private buildEvent(h: HandlerState, row: LogRow, params: Record<string, string>, kind: Exclude<TriggerKind, "written">, attempt: number) {
    const ref = this.fs.doc(row.path);
    const readTime = new Timestamp(usToTime(row.logged_us).seconds, usToTime(row.logged_us).nanos);
    const version = Number(row.version);
    const before = row.before_data
      ? new QueryDocumentSnapshot(
          ref,
          { path: row.path, data: row.before_data as any, version: 0, createTime: usToTime(row.before_create_us), updateTime: usToTime(row.before_update_us) },
          readTime
        )
      : new DocumentSnapshot(ref, null, readTime);
    const after = row.after_data
      ? new QueryDocumentSnapshot(
          ref,
          { path: row.path, data: row.after_data as any, version, createTime: usToTime(row.after_create_us), updateTime: usToTime(row.after_update_us) },
          readTime
        )
      : new DocumentSnapshot(ref, null, readTime);

    let data: unknown;
    if (h.def.kind === "created") data = after;
    else if (h.def.kind === "deleted") data = before;
    else data = new Change(before, after);

    const db = this.o.databaseId;
    const event: FirestoreEvent<unknown, Record<string, string>> = {
      id: String(version),
      time: new Date(Number(BigInt(row.logged_us) / 1000n)).toISOString(),
      type: h.def.kind === "written" ? "google.cloud.firestore.document.v1.written" : EVENT_TYPES[kind],
      specversion: "1.0",
      source: `//firestore.googleapis.com/projects/${this.o.project}/databases/${db}`,
      subject: `documents/${row.path}`,
      document: row.path,
      database: db,
      namespace: "(default)",
      location: this.o.location,
      project: this.o.project,
      params,
      data,
      version,
      attempt,
    };
    return event;
  }

  private async deliver(
    h: HandlerState,
    row: LogRow,
    params: Record<string, string>,
    kind: Exclude<TriggerKind, "written">,
    attempt: number
  ): Promise<"ok" | { error: string }> {
    if (this.skipDelivery) return "ok";
    const event = this.buildEvent(h, row, params, kind, attempt);
    // Keep the lease alive while the handler runs.
    const heartbeat = setInterval(() => {
      void this.pool
        .query(
          `update docstore_trigger_cursors set lease_until = now() + make_interval(secs => $3::double precision / 1000) where handler = $1 and lease_owner = $2`,
          [h.name, this.owner, this.o.leaseMs]
        )
        .catch(() => {});
    }, Math.max(500, Math.floor(this.o.leaseMs / 3)));
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => h.def.run(event)),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`deadline-exceeded: handler ran longer than ${h.def.timeoutSeconds}s`)), h.def.timeoutSeconds * 1000);
        }),
      ]);
      return "ok";
    } catch (e) {
      return { error: errText(e) };
    } finally {
      clearInterval(heartbeat);
      if (timer) clearTimeout(timer);
    }
  }

  /** Re-runs dead-lettered events of one handler (once each); marks the ones that now succeed. */
  async replayDeadLetters(handlerName: string, limit = 100): Promise<{ replayed: number; failed: number }> {
    const h = this.handlers.find((x) => x.name === handlerName);
    if (!h) throw new Error(`unknown handler ${handlerName}`);
    const r = await this.pool.query(
      `select id, event from docstore_trigger_dead_letters where handler = $1 and replayed_at is null order by version limit $2`,
      [handlerName, limit]
    );
    const outcomes = await Promise.allSettled(
      r.rows.map(async (dl) => {
        await this.replayOne(h, dl.event as LogRow);
        await this.pool.query(`update docstore_trigger_dead_letters set replayed_at = now() where id = $1`, [dl.id]);
      })
    );
    return { replayed: outcomes.filter((o) => o.status === "fulfilled").length, failed: outcomes.filter((o) => o.status === "rejected").length };
  }

  private async replayOne(h: HandlerState, row: LogRow): Promise<void> {
    const params = h.pattern.match(row.path);
    if (!params) throw new Error(`path no longer matches ${h.pattern.pattern}`);
    const out = await this.deliver(h, row, params, classify(row), 1);
    if (out !== "ok") throw new Error(out.error);
  }

  /**
   * Replays the dead letters someone asked to replay (replay_requested_at, set by the console), for the handlers this
   * runner has: each once, in version order, under a lease (a crash mid-delivery lets another runner take it after
   * leaseMs). A success sets replayed_at, a failure replay_error; either way the request is done. Runs on every poll.
   */
  async replayRequested(): Promise<{ replayed: number; failed: number }> {
    const done = { replayed: 0, failed: 0 };
    if (this.replaying || this.stopped || !this.handlers.length) return done;
    this.replaying = true;
    try {
      for (;;) {
        const r = await this.pool.query(
          `update docstore_trigger_dead_letters
              set replay_lease_until = now() + make_interval(secs => $2::double precision / 1000), replay_attempted_at = now()
            where id in (select id from docstore_trigger_dead_letters
                          where handler = any($1::text[]) and replay_requested_at is not null and replayed_at is null
                            and (replay_lease_until is null or replay_lease_until < now())
                          order by version limit 20 for update skip locked)
          returning id, handler, version, event, replay_requested_by`,
          [this.handlerNames, this.o.leaseMs]
        );
        if (!r.rows.length) return done;
        r.rows.sort((a, b) => Number(a.version) - Number(b.version));
        for (const dl of r.rows) {
          if (this.stopped) return done;
          const h = this.handlers.find((x) => x.name === dl.handler)!;
          let error: string | null = null;
          try {
            await this.replayOne(h, dl.event as LogRow);
          } catch (e) {
            error = errText(e);
          }
          await this.pool.query(
            `update docstore_trigger_dead_letters
                set replayed_at = case when $2::text is null then now() else replayed_at end, replay_error = $2,
                    replay_requested_at = null, replay_lease_until = null
              where id = $1`,
            [dl.id, error]
          );
          if (error === null) done.replayed++;
          else done.failed++;
          this.log(error === null ? "info" : "warn", error === null ? "dead_letter_replayed" : "dead_letter_replay_failed", {
            handler: dl.handler,
            id: Number(dl.id),
            version: Number(dl.version),
            requestedBy: dl.replay_requested_by,
            ...(error === null ? {} : { error }),
          });
        }
      }
    } finally {
      this.replaying = false;
    }
  }

  // ---------------- pruning ----------------

  async prune(): Promise<number> {
    const r = await this.pool.query(
      `delete from docstore_trigger_log
        where version <= (select coalesce(min(position), 0) from docstore_trigger_cursors where updated_at > now() - interval '7 days')
          and logged_at < now() - make_interval(secs => $1::double precision / 1000)`,
      [this.o.logRetentionMs]
    );
    return r.rowCount ?? 0;
  }

  // ---------------- schedules ----------------

  private armSchedule(s: ScheduleState) {
    if (this.stopped) return;
    const now = new Date();
    const at = s.cron.next(now);
    const delay = Math.min(at.getTime() - now.getTime(), 60_000);
    s.timer = setTimeout(() => {
      s.timer = null;
      if (Date.now() + 5 < at.getTime()) return this.armSchedule(s); // long waits are re-armed each minute
      void this.track(this.fireSchedule(s, at)).finally(() => this.armSchedule(s));
    }, Math.max(1, delay));
  }

  /** Runs one slot if no other runner claimed it. Exposed for tests and manual runs. */
  async fireSchedule(s: ScheduleState | string, slot: Date): Promise<"ran" | "skipped" | "failed"> {
    const st = typeof s === "string" ? this.schedules.find((x) => x.name === s) : s;
    if (!st) throw new Error(`unknown schedule ${String(s)}`);
    const claimed = await this.pool.query(
      `insert into docstore_trigger_schedules (name, last_slot) values ($1, $2)
       on conflict (name) do update set last_slot = excluded.last_slot
        where docstore_trigger_schedules.last_slot is null or docstore_trigger_schedules.last_slot < excluded.last_slot
       returning name`,
      [st.name, slot]
    );
    if (!claimed.rowCount) return "skipped";
    const t0 = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => st.def.run({ jobName: st.name, scheduleTime: slot.toISOString() })),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`deadline-exceeded after ${st.def.timeoutSeconds}s`)), st.def.timeoutSeconds * 1000);
        }),
      ]);
      this.stats.scheduleRuns++;
      await this.pool.query(`update docstore_trigger_schedules set last_status = 'ok', last_error = null, last_run_at = now(), last_ms = $2 where name = $1`, [
        st.name,
        Date.now() - t0,
      ]);
      return "ran";
    } catch (e) {
      this.log("error", "schedule_failed", { schedule: st.name, slot: slot.toISOString(), error: errText(e).split("\n")[0] });
      await this.pool
        .query(`update docstore_trigger_schedules set last_status = 'error', last_error = $2, last_run_at = now(), last_ms = $3 where name = $1`, [
          st.name,
          errText(e),
          Date.now() - t0,
        ])
        .catch(() => {});
      return "failed";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
