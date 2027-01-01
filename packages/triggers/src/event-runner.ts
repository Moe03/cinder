// Event runner: delivers cinder_events outbox rows (events.ts) to handlers, with the same contract as the
// document trigger runner (runner.ts):
// - At least once, in event id order, one event at a time per handler. `event.id` is stable: use it to make
//   handlers idempotent.
// - A durable cursor per handler (cinder_event_cursors.position) moves past an event only after the handler
//   resolved, or after the event went to cinder_event_dead_letters. A crash re-delivers from the cursor: the
//   event that was in flight repeats, events whose handler already resolved do not.
// - Failures retry with exponential backoff (1s, 2s, ... capped at 5 min); after `maxAttempts` (default 8) the
//   event is dead-lettered and the handler moves on. Later events of that handler wait meanwhile.
// - Several processes may run the same handlers: a lease on the cursor row gives each handler to one at a time.
// - A new handler starts at the current safe head: it does not see events published before its first start.
//
// Wake-ups: LISTEN cinder_events (hint only) plus a safety poll. Reads stop at cinder_events_horizon().safe, so
// an id that commits late is never skipped.

import { randomBytes } from "node:crypto";
import { Client, type ClientConfig, type Pool } from "pg";
import { cinderEnv } from "@cinderdb/core/routing";
import { EVENTS_CHANNEL, installEventsSchema } from "./events";

/** One outbox event as a handler sees it. */
export interface CinderEvent<D = any> {
  /** The outbox id (decimal string), stable across retries. */
  id: string;
  kind: string;
  subject: string;
  data: D;
  /** When the event was published (ISO 8601). */
  time: string;
  /** 1 on first delivery, 2+ on retries. */
  attempt: number;
}

export interface EventTriggerOptions {
  /** Event kinds this handler receives, e.g. "auth.user.created". */
  kinds: string | string[];
  /** Name of the durable cursor. Defaults to the export name when collected from a module. */
  name?: string;
  /** Events for which this returns false are skipped (not delivered, cursor moves on). */
  filter?: (event: CinderEvent) => boolean;
  timeoutSeconds?: number;
  maxAttempts?: number;
  /** false: one attempt, then dead-letter. */
  retry?: boolean;
}

export interface EventTriggerDefinition {
  __docstoreTrigger: "event";
  name?: string;
  kinds: string[];
  filter?: (event: CinderEvent) => boolean;
  timeoutSeconds: number;
  maxAttempts: number;
  run(event: CinderEvent): unknown | Promise<unknown>;
}

export function onCinderEvent(opts: EventTriggerOptions, handler: (event: CinderEvent) => unknown | Promise<unknown>): EventTriggerDefinition {
  const kinds = (Array.isArray(opts.kinds) ? opts.kinds : [opts.kinds]).filter(Boolean);
  if (!kinds.length) throw new Error("onCinderEvent: at least one event kind is required");
  return {
    __docstoreTrigger: "event",
    name: opts.name,
    kinds,
    filter: opts.filter,
    timeoutSeconds: opts.timeoutSeconds ?? 60,
    maxAttempts: opts.retry === false ? 1 : opts.maxAttempts ?? 8,
    run: handler,
  };
}

/** Event definitions from a module's exports, each named by its export unless it sets `name`. */
export function collectEventDefinitions(mod: Record<string, unknown>): EventTriggerDefinition[] {
  const out: EventTriggerDefinition[] = [];
  for (const [exportName, v] of Object.entries(mod)) {
    if (v && (typeof v === "object" || typeof v === "function") && (v as any).__docstoreTrigger === "event") {
      const d = v as EventTriggerDefinition;
      out.push({ ...d, name: d.name ?? exportName });
    }
  }
  return out;
}

export interface EventRunnerOptions {
  pool: Pool;
  /** Direct (non-PgBouncer) connection for LISTEN. Default: the pool's own settings. */
  listen?: ClientConfig | string;
  definitions: EventTriggerDefinition[];
  pollIntervalMs?: number;
  batchSize?: number;
  leaseMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Events older than this and behind every live cursor are pruned. Default 24h. */
  retentionMs?: number;
  /** Install the outbox at start (default true). */
  install?: boolean;
  owner?: string;
  log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

interface Row {
  id: string;
  kind: string;
  subject: string;
  data: unknown;
  created_us: string;
}

interface HandlerState {
  def: EventTriggerDefinition;
  name: string;
  running: boolean;
  dirty: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

export interface EventRunnerStats {
  delivered: number;
  failed: number;
  deadLettered: number;
  skipped: number;
}

function errText(e: unknown): string {
  if (e instanceof Error) return (e.stack || `${e.name}: ${e.message}`).slice(0, 4000);
  return String(e).slice(0, 4000);
}

export class EventRunner {
  readonly owner: string;
  readonly stats: EventRunnerStats = { delivered: 0, failed: 0, deadLettered: 0, skipped: 0 };
  private readonly pool: Pool;
  private readonly handlers: HandlerState[] = [];
  private readonly o: Required<Pick<EventRunnerOptions, "pollIntervalMs" | "batchSize" | "leaseMs" | "backoffBaseMs" | "backoffMaxMs" | "retentionMs">>;
  private readonly log: NonNullable<EventRunnerOptions["log"]>;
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

  constructor(private readonly opts: EventRunnerOptions) {
    this.pool = opts.pool;
    this.owner = opts.owner ?? `${process.pid}-${randomBytes(4).toString("hex")}`;
    this.o = {
      pollIntervalMs: opts.pollIntervalMs ?? 2000,
      batchSize: opts.batchSize ?? 100,
      leaseMs: opts.leaseMs ?? 30_000,
      backoffBaseMs: opts.backoffBaseMs ?? 1000,
      backoffMaxMs: opts.backoffMaxMs ?? 300_000,
      retentionMs: opts.retentionMs ?? 24 * 3600_000,
    };
    this.log =
      opts.log ??
      ((level, msg, extra) => {
        try {
          process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level, svc: "cinder-events", msg, ...extra }) + "\n");
        } catch {
          /* ignore */
        }
      });
    const seen = new Set<string>();
    for (const d of opts.definitions) {
      if (d.__docstoreTrigger !== "event") continue;
      if (!d.name) throw new Error("event definition without a name (use collectEventDefinitions or pass { name })");
      if (seen.has(d.name)) throw new Error(`duplicate event handler name ${d.name}`);
      seen.add(d.name);
      this.handlers.push({ def: d, name: d.name, running: false, dirty: false, retryTimer: null });
    }
  }

  get handlerNames(): string[] {
    return this.handlers.map((h) => h.name);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!this.handlers.length) return;
    if (this.opts.install !== false) await installEventsSchema(this.pool as any);
    const kinds = [...new Set(this.handlers.flatMap((h) => h.def.kinds))];
    await this.pool.query(`insert into cinder_event_kinds (kind) select unnest($1::text[]) on conflict do nothing`, [kinds]);
    // Cursors start at the safe head; the kind rows above committed first, so every later event is stored.
    for (const h of this.handlers) {
      await this.pool.query(
        `insert into cinder_event_cursors (handler, position) values ($1, (select safe from cinder_events_horizon())) on conflict (handler) do nothing`,
        [h.name]
      );
    }
    await this.connectListener();
    this.pollTimer = setInterval(() => {
      this.tickAll();
      this.pollReplays();
    }, this.o.pollIntervalMs);
    this.pruneTimer = setInterval(() => void this.prune().catch((e) => this.log("warn", "prune_failed", { error: errText(e) })), 60_000);
    this.tickAll();
    this.pollReplays();
    this.log("info", "started", { owner: this.owner, handlers: this.handlerNames, kinds });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const h of this.handlers) if (h.retryTimer) clearTimeout(h.retryTimer);
    const lc = this.listenClient;
    this.listenClient = null;
    if (lc) await lc.end().catch(() => {});
    await Promise.allSettled([...this.inflight]);
    if (this.handlers.length) {
      await this.pool.query(`update cinder_event_cursors set lease_owner = null, lease_until = null where lease_owner = $1`, [this.owner]).catch(() => {});
    }
  }

  /** Resolves when every handler has caught up to the head seen now. */
  async drain(timeoutMs = 10_000): Promise<void> {
    if (!this.handlers.length) return;
    const head = Number((await this.pool.query(`select safe from cinder_events_horizon()`)).rows[0].safe);
    const t0 = Date.now();
    for (;;) {
      this.tickAll();
      const r = await this.pool.query(`select min(position) as p from cinder_event_cursors where handler = any($1::text[])`, [this.handlerNames]);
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
      await c.query(`listen ${EVENTS_CHANNEL}`);
      this.listenClient = c;
      this.reconnectDelay = 200;
      this.tickAll();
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
      `update cinder_event_cursors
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

  private toEvent(row: Row, attempt: number): CinderEvent {
    return {
      id: String(row.id),
      kind: row.kind,
      subject: row.subject,
      data: row.data,
      time: new Date(Number(BigInt(row.created_us) / 1000n)).toISOString(),
      attempt,
    };
  }

  private async process(h: HandlerState): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const cur = await this.claim(h);
      if (!cur) return;
      if (cur.waitMs > 0) return this.armRetry(h, cur.waitMs);
      const safe = Number((await this.pool.query(`select safe from cinder_events_horizon()`)).rows[0].safe);
      if (safe <= cur.position) return;
      const rows: Row[] = (
        await this.pool.query(
          `select id, kind, subject, data, (extract(epoch from created_at) * 1000000)::bigint as created_us
             from cinder_events
            where id > $1 and id <= $2 and kind = any($3::text[])
            order by id limit $4`,
          [cur.position, safe, h.def.kinds, this.o.batchSize]
        )
      ).rows;

      let position = cur.position;
      let attempts = cur.attempts;
      for (const row of rows) {
        const id = Number(row.id);
        const attempt = attempts + 1;
        const event = this.toEvent(row, attempt);
        let wanted = true;
        try {
          wanted = h.def.filter ? h.def.filter(event) : true;
        } catch (e) {
          this.log("warn", "filter_failed", { handler: h.name, id, error: errText(e).split("\n")[0] });
          wanted = false;
        }
        if (!wanted) {
          this.stats.skipped++;
          position = id;
          continue;
        }
        const outcome = await this.deliver(h, event);
        if (outcome === "ok") {
          this.stats.delivered++;
          attempts = 0;
          position = id;
          if (!(await this.saveCursor(h, position, 0, null, null))) return;
          continue;
        }
        this.stats.failed++;
        if (attempt >= h.def.maxAttempts) {
          if (!(await this.deadLetter(h, row, attempt, outcome.error))) return;
          this.stats.deadLettered++;
          attempts = 0;
          position = id;
          continue;
        }
        const delay = Math.min(this.o.backoffBaseMs * 2 ** (attempt - 1), this.o.backoffMaxMs);
        if (!(await this.saveCursor(h, position, attempt, delay, outcome.error))) return;
        this.log("warn", "delivery_failed", { handler: h.name, id, kind: row.kind, attempt, retryInMs: delay, error: outcome.error.split("\n")[0] });
        return this.armRetry(h, delay);
      }
      const end = rows.length === this.o.batchSize ? position : safe;
      if (end > cur.position || position > cur.position) {
        if (!(await this.saveCursor(h, Math.max(end, position), 0, null, null))) return;
      }
      if (rows.length < this.o.batchSize) return;
    }
  }

  private async saveCursor(h: HandlerState, position: number, attempts: number, retryInMs: number | null, error: string | null): Promise<boolean> {
    const r = await this.pool.query(
      `update cinder_event_cursors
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

  private async deadLetter(h: HandlerState, row: Row, attempts: number, error: string): Promise<boolean> {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const moved = await c.query(
        `update cinder_event_cursors set position = greatest(position, $3), attempts = 0, next_attempt_at = null, last_error = null, updated_at = now()
          where handler = $1 and lease_owner = $2`,
        [h.name, this.owner, Number(row.id)]
      );
      if (moved.rowCount) {
        await c.query(
          `insert into cinder_event_dead_letters (handler, event_id, kind, subject, attempts, error, event) values ($1, $2, $3, $4, $5, $6, $7)`,
          [h.name, Number(row.id), row.kind, row.subject, attempts, error, JSON.stringify(row)]
        );
      }
      await c.query("commit");
      if (!moved.rowCount) {
        this.log("warn", "lease_lost", { handler: h.name });
        return false;
      }
      this.log("error", "dead_lettered", { handler: h.name, id: Number(row.id), kind: row.kind, attempts, error: error.split("\n")[0] });
      return true;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  private async deliver(h: HandlerState, event: CinderEvent): Promise<"ok" | { error: string }> {
    if (this.skipDelivery) return "ok";
    const heartbeat = setInterval(() => {
      void this.pool
        .query(`update cinder_event_cursors set lease_until = now() + make_interval(secs => $3::double precision / 1000) where handler = $1 and lease_owner = $2`, [
          h.name,
          this.owner,
          this.o.leaseMs,
        ])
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
      `select id, event from cinder_event_dead_letters where handler = $1 and replayed_at is null order by event_id limit $2`,
      [handlerName, limit]
    );
    const outcomes = await Promise.allSettled(
      r.rows.map(async (dl) => {
        const out = await this.deliver(h, this.toEvent(dl.event as Row, 1));
        if (out !== "ok") throw new Error(out.error);
        await this.pool.query(`update cinder_event_dead_letters set replayed_at = now() where id = $1`, [dl.id]);
      })
    );
    return { replayed: outcomes.filter((o) => o.status === "fulfilled").length, failed: outcomes.filter((o) => o.status === "rejected").length };
  }

  /**
   * Replays the dead letters someone asked to replay (replay_requested_at, set by the console), for the handlers this
   * runner has: each once, in event order, under a lease (a crash mid-delivery lets another runner take it after
   * leaseMs). A success sets replayed_at, a failure replay_error; either way the request is done. Runs on every poll.
   */
  async replayRequested(): Promise<{ replayed: number; failed: number }> {
    const done = { replayed: 0, failed: 0 };
    if (this.replaying || this.stopped || !this.handlers.length) return done;
    this.replaying = true;
    try {
      for (;;) {
        const r = await this.pool.query(
          `update cinder_event_dead_letters
              set replay_lease_until = now() + make_interval(secs => $2::double precision / 1000), replay_attempted_at = now()
            where id in (select id from cinder_event_dead_letters
                          where handler = any($1::text[]) and replay_requested_at is not null and replayed_at is null
                            and (replay_lease_until is null or replay_lease_until < now())
                          order by event_id limit 20 for update skip locked)
          returning id, handler, event_id, event, replay_requested_by`,
          [this.handlerNames, this.o.leaseMs]
        );
        if (!r.rows.length) return done;
        r.rows.sort((a, b) => Number(a.event_id) - Number(b.event_id));
        for (const dl of r.rows) {
          if (this.stopped) return done;
          const h = this.handlers.find((x) => x.name === dl.handler)!;
          let error: string | null = null;
          try {
            const out = await this.deliver(h, this.toEvent(dl.event as Row, 1));
            if (out !== "ok") error = out.error;
          } catch (e) {
            error = errText(e);
          }
          await this.pool.query(
            `update cinder_event_dead_letters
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
            eventId: Number(dl.event_id),
            requestedBy: dl.replay_requested_by,
            ...(error === null ? {} : { error }),
          });
        }
      }
    } finally {
      this.replaying = false;
    }
  }

  private pollReplays() {
    if (this.stopped) return;
    void this.track(this.replayRequested().catch((e) => this.log("warn", "dead_letter_replay_poll_failed", { error: errText(e) })));
  }

  /** Deletes events older than the retention that every live cursor has passed. */
  async prune(): Promise<number> {
    const r = await this.pool.query(
      `delete from cinder_events
        where id <= (select coalesce(min(position), 0) from cinder_event_cursors where updated_at > now() - interval '7 days')
          and created_at < now() - make_interval(secs => $1::double precision / 1000)`,
      [this.o.retentionMs]
    );
    return r.rowCount ?? 0;
  }
}

/** Env shorthand used by the hosts: the events database defaults to the docstore database. */
export function eventsDatabaseUrl(): string | undefined {
  return process.env.CINDER_EVENTS_DATABASE_URL || cinderEnv().DOCSTORE_DATABASE_URL;
}
