// Operational views: overview numbers, the live change feed, migration status per collection and the trigger
// runner's cursors and dead letters. Every table outside docstore_docs is optional: a view whose tables do not exist
// (no migration ran, no functions role) says so instead of failing.

import type { Pool, PoolClient } from "pg";
import { quoteIdent } from "@cinderdb/core";
import { ensureAuditTable, writeAudit, type AuditActor, type ConsoleAuditEvent } from "./audit";
import { ApiError, type DataApi } from "./data";

const VIEW_TIMEOUT_MS = 10_000;

async function withTimeout<T>(pool: Pool, ms: number, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin read only");
    await c.query(`set local statement_timeout = ${Math.floor(ms)}`);
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    if ((e as any)?.code === "57014") throw new ApiError(503, "deadline-exceeded", "the database took too long for this view; try again later");
    throw e;
  } finally {
    c.release();
  }
}

async function tableExists(q: Pool | PoolClient, schema: string, table: string): Promise<boolean> {
  const r = await q.query(`select to_regclass($1) is not null as ok`, [`${quoteIdent(schema)}.${quoteIdent(table)}`]);
  return !!r.rows[0].ok;
}

/** Whether a dead-letter table has the replay columns (added with the console's replay action; `cinder db migrate`). */
async function hasReplayColumns(q: Pool | PoolClient, schema: string, table: string): Promise<boolean> {
  const r = await q.query(
    `select exists (select 1 from pg_attribute where attrelid = to_regclass($1) and attname = 'replay_requested_at' and not attisdropped) as ok`,
    [`${quoteIdent(schema)}.${quoteIdent(table)}`]
  );
  return !!r.rows[0].ok;
}

const REPLAY_COLS = "replay_requested_at, replay_requested_by, replay_attempted_at, left(replay_error, 2000) as replay_error";
const NO_REPLAY_COLS = "null::timestamptz as replay_requested_at, null::text as replay_requested_by, null::timestamptz as replay_attempted_at, null::text as replay_error";

/** What a replay request covers: some dead letters by id, or every open one (optionally of one handler). */
export interface ReplaySelection {
  ids?: unknown;
  all?: unknown;
  handler?: unknown;
}

export interface ReplayResult {
  /** Dead letters now waiting for a functions host to replay them. */
  requested: number;
  ids: number[];
  /** Asked for but not marked: already replayed, already waiting, or no such id. */
  skipped: number;
}

const MAX_REPLAY_IDS = 500;
const MAX_REPLAY_ALL = 1000;

function parseSelection(sel: ReplaySelection): { ids: number[] | null; handler: string | null } {
  const hasIds = sel.ids !== undefined;
  if (hasIds === (sel.all === true)) throw new ApiError(400, "invalid-argument", "pass either ids (an array of dead letter ids) or all: true");
  if (sel.handler !== undefined && (typeof sel.handler !== "string" || !sel.handler)) throw new ApiError(400, "invalid-argument", "handler must be a handler name");
  if (!hasIds) return { ids: null, handler: (sel.handler as string | undefined) ?? null };
  if (!Array.isArray(sel.ids) || !sel.ids.length || sel.ids.length > MAX_REPLAY_IDS) throw new ApiError(400, "invalid-argument", `ids must list 1 to ${MAX_REPLAY_IDS} dead letter ids`);
  const ids = [...new Set(sel.ids)];
  if (!ids.every((x) => Number.isSafeInteger(x) && (x as number) > 0)) throw new ApiError(400, "invalid-argument", "ids must be positive integers");
  return { ids: ids as number[], handler: (sel.handler as string | undefined) ?? null };
}

/** Parses the Prometheus text format into name{labels} -> value (for the overview tiles). */
export function parsePrometheus(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const i = line.lastIndexOf(" ");
    if (i < 0) continue;
    const v = Number(line.slice(i + 1));
    if (!Number.isNaN(v)) out[line.slice(0, i)] = v;
  }
  return out;
}

function sumMetric(m: Record<string, number>, name: string): number {
  let n = 0;
  for (const [k, v] of Object.entries(m)) if (k === name || k.startsWith(name + "{")) n += v;
  return n;
}

export class OpsApi {
  private migrationCache = new Map<string, { at: number; value: unknown }>();

  constructor(
    private readonly pool: Pool,
    private readonly data: DataApi,
    private readonly schemaOf: (db: string) => string,
    private readonly metrics?: () => Promise<string>,
    /** Database of the cinder_events outbox (auth and storage events), default `pool`. Unqualified table names. */
    private readonly eventsPool: Pool = pool
  ) {}

  async overview(db: string, usersCount: (() => Promise<number>) | null) {
    const schema = this.schemaOf(db);
    const T = `${quoteIdent(schema)}.docstore_docs`;
    const [stats, top, version, users, metricsText] = await Promise.allSettled([
      this.pool.query(
        `select current_setting('server_version') as pg, pg_database_size(current_database()) as db_bytes,
                pg_total_relation_size($1::regclass) as table_bytes,
                (select reltuples::bigint from pg_class where oid = $1::regclass) as estimate`,
        [T]
      ),
      withTimeout(this.pool, 5000, (c) => c.query(`select coll_id, count(*)::bigint as n from ${T} where not deleted group by coll_id order by n desc limit 12`)),
      this.pool.query(`select coalesce(max(version), 0) as v from ${T}`),
      usersCount ? usersCount() : Promise.resolve(null),
      this.metrics ? this.metrics() : Promise.resolve(""),
    ]);
    const s = stats.status === "fulfilled" ? stats.value.rows[0] : null;
    let documents: number | null = s ? Math.max(0, Number(s.estimate)) : null;
    let exact = false;
    if (documents !== null && documents < 200_000) {
      const r = await this.pool.query(`select count(*)::bigint as n from ${T} where not deleted`);
      documents = Number(r.rows[0].n);
      exact = true;
    }
    const m = metricsText.status === "fulfilled" && metricsText.value ? parsePrometheus(metricsText.value) : {};
    return {
      database: db,
      schema,
      postgres: s ? { version: s.pg, databaseBytes: Number(s.db_bytes), tableBytes: Number(s.table_bytes) } : null,
      documents,
      documentsExact: exact,
      collections: top.status === "fulfilled" ? top.value.rows.map((r) => ({ id: r.coll_id as string, documents: Number(r.n) })) : [],
      headVersion: version.status === "fulfilled" ? Number(version.value.rows[0].v) : null,
      users: users.status === "fulfilled" ? users.value : null,
      live: Object.keys(m).length
        ? {
            connections: sumMetric(m, "cinder_gateway_connections"),
            subscriptions: sumMetric(m, "cinder_gateway_subscriptions"),
            sessions: sumMetric(m, "cinder_gateway_sessions"),
            messages: sumMetric(m, "cinder_gateway_messages_total"),
            writes: sumMetric(m, "cinder_gateway_writes_total") + sumMetric(m, "cinder_rest_requests_total"),
            denies: sumMetric(m, "cinder_policy_denies_total"),
            feedLagSeconds: sumMetric(m, "cinder_changefeed_lag_seconds"),
            rssBytes: sumMetric(m, "process_resident_memory_bytes"),
            startTime: sumMetric(m, "process_start_time_seconds"),
            cpuSeconds: sumMetric(m, "process_cpu_seconds_total"),
            pgPingSeconds: sumMetric(m, "cinder_pg_ping_seconds"),
          }
        : null,
    };
  }

  // ------------------------------------------------------------------ live change feed

  /**
   * Server-sent events of document changes in `db` (paths, kinds and versions; no document data), read up to the
   * change feed's safe watermark so a late commit is never skipped. Starts with the last `backlog` changes.
   */
  liveStream(db: string, prefix: string, signal: AbortSignal, backlog = 50): Response {
    const schema = this.schemaOf(db);
    const S = quoteIdent(schema);
    const T = `${S}.docstore_docs`;
    const safeFn = `${S}.docstore_rt_safe_version`;
    const pool = this.pool;
    const like = prefix ? prefix.replace(/[\\%_]/g, "\\$&") + "%" : null;
    const enc = new TextEncoder();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastBeat = Date.now();
    const kindOf = (r: any) => (r.deleted ? "deleted" : r.create_us === r.update_us ? "created" : "updated");
    const event = (r: any) => ({
      path: r.path as string,
      kind: kindOf(r),
      version: Number(r.version),
      at: new Date(Number(r.update_us) / 1000).toISOString(),
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (name: string, data: unknown) => controller.enqueue(enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
        let hasSafe = true;
        const safe = async (): Promise<number> => {
          if (hasSafe) {
            try {
              return Number((await pool.query(`select ${safeFn}() as s`)).rows[0].s);
            } catch {
              hasSafe = false;
            }
          }
          return Number((await pool.query(`select coalesce(max(version), 0) as s from ${T}`)).rows[0].s);
        };
        const cols = `path, version, deleted, (extract(epoch from create_time) * 1000000)::bigint as create_us, (extract(epoch from update_time) * 1000000)::bigint as update_us`;
        let last: number;
        try {
          const head = await safe();
          const r = await pool.query(
            `select ${cols} from ${T} where version <= $1 and ($2::text is null or path like $2) order by version desc limit $3`,
            [head, like, backlog]
          );
          send("backlog", r.rows.reverse().map(event));
          last = head;
        } catch (e) {
          send("error", { message: (e as Error).message });
          controller.close();
          return;
        }
        const tick = async () => {
          if (signal.aborted) return;
          try {
            const upto = await safe();
            if (upto > last) {
              const r = await pool.query(
                `select ${cols} from ${T} where version > $1 and version <= $2 and ($3::text is null or path like $3) order by version limit 500`,
                [last, upto, like]
              );
              last = r.rows.length === 500 ? Number(r.rows[r.rows.length - 1].version) : upto;
              if (r.rows.length) send("changes", r.rows.map(event));
            }
            if (Date.now() - lastBeat > 15_000) {
              controller.enqueue(enc.encode(": keep-alive\n\n"));
              lastBeat = Date.now();
            }
          } catch (e) {
            send("error", { message: (e as Error).message });
          }
          if (!signal.aborted) timer = setTimeout(tick, 700);
        };
        timer = setTimeout(tick, 700);
        signal.addEventListener("abort", () => {
          if (timer) clearTimeout(timer);
          try {
            controller.close();
          } catch {}
        });
      },
      cancel() {
        if (timer) clearTimeout(timer);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
  }

  // ------------------------------------------------------------------ migration status

  /**
   * Where each collection stands in a migration from Firestore: documents in Postgres, how many still hold the
   * state copied from Firestore (backfill or live copy) and how many the Postgres side wrote since, the write
   * authority, backfill jobs, the live copy's recent throughput and lag, open conflicts and dead letters.
   * Cached for 30 seconds: it reads the whole table.
   */
  async migration(db: string, refresh: boolean) {
    const schema = this.schemaOf(db);
    const hit = this.migrationCache.get(schema);
    if (hit && !refresh && Date.now() - hit.at < 30_000) return hit.value;
    const S = quoteIdent(schema);
    const value = await withTimeout(this.pool, VIEW_TIMEOUT_MS * 3, async (c) => {
      // One client runs one query at a time: the existence checks go in one statement, the reads below in turn.
      const names = ["cdc_ledger", "cdc_authority", "docstore_backfill_jobs", "cdc_minute_stats", "cdc_conflicts", "cdc_dead_letters", "cinder_mirror_failures"];
      const ex = await c.query(`select array_agg(to_regclass(format('%I.%I', $1::text, n)) is not null order by i) as ok from unnest($2::text[]) with ordinality as t(n, i)`, [schema, names]);
      const [ledger, authority, jobs, minutes, conflicts, cdcDead, mirrorFailures] = ex.rows[0].ok as boolean[];
      const collections = ledger
        ? (
            await c.query(
              `select d.coll_id as id, count(*)::bigint as docs,
                      count(*) filter (where d.version = 1 or l.row_version = d.version)::bigint as firestore_origin,
                      count(l.path)::bigint as ledger_rows,
                      max(l.applied_at) as last_copied
                 from ${S}.docstore_docs d left join ${S}.cdc_ledger l on l.path = d.path
                where not d.deleted group by d.coll_id order by docs desc limit 500`
            )
          ).rows
        : (await c.query(`select coll_id as id, count(*)::bigint as docs from ${S}.docstore_docs where not deleted group by coll_id order by docs desc limit 500`)).rows;
      const out: Record<string, unknown> = {
        schema,
        tracked: ledger,
        computedAt: new Date().toISOString(),
        collections: collections.map((r: any) => {
          const docs = Number(r.docs);
          const fs = r.firestore_origin === undefined ? null : Number(r.firestore_origin);
          return {
            id: r.id,
            documents: docs,
            firestoreOrigin: fs,
            postgresOnly: fs === null ? null : docs - fs,
            lastCopiedAt: r.last_copied ?? null,
          };
        }),
      };
      out.authority = authority ? ((await c.query(`select authority, cutover_version, set_at, note from ${S}.cdc_authority limit 1`)).rows[0] ?? null) : null;
      out.backfill = jobs
        ? (
            await c.query(
              `select j.job, j.source_kind, j.created_at, j.finished_at, jsonb_array_length(j.shards) as shards,
                      (select count(*) from ${S}.docstore_backfill_shards s where s.job = j.job and s.done)::int as shards_done,
                      (select coalesce(sum(docs), 0) from ${S}.docstore_backfill_shards s where s.job = j.job)::bigint as docs,
                      (select count(*) from ${S}.docstore_backfill_rejects r where r.job = j.job)::int as rejects
                 from ${S}.docstore_backfill_jobs j order by j.created_at desc limit 20`
            )
          ).rows.map((r: any) => ({ ...r, docs: Number(r.docs) }))
        : [];
      out.liveCopy = minutes
        ? (
            await c.query(
              `select minute, received, applied, stale, skipped, held, dead, conflict, lag_ms_max,
                      case when received > 0 then lag_ms_sum / received else 0 end as lag_ms_avg
                 from ${S}.cdc_minute_stats order by minute desc limit 60`
            )
          ).rows.map((r: any) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "minute" ? v : Number(v)])))
        : [];
      out.conflicts = conflicts ? Number((await c.query(`select count(*) as n from ${S}.cdc_conflicts where resolved_at is null`)).rows[0].n) : null;
      out.deadLetters = cdcDead ? Number((await c.query(`select count(*) as n from ${S}.cdc_dead_letters`)).rows[0].n) : null;
      out.mirrorFailures = mirrorFailures ? Number((await c.query(`select count(*) as n from ${S}.cinder_mirror_failures`)).rows[0].n) : null;
      return out;
    });
    this.migrationCache.set(schema, { at: Date.now(), value });
    return value;
  }

  // ------------------------------------------------------------------ functions (trigger runner)

  async functions(db: string) {
    const schema = this.schemaOf(db);
    const [triggers, events] = await Promise.all([this.triggerView(schema), this.eventView()]);
    return { installed: !!(triggers || events), triggers, events };
  }

  /** Document triggers and schedules (docstore_trigger_* tables of the database's schema), null when never installed. */
  private async triggerView(schema: string) {
    const S = quoteIdent(schema);
    if (!(await tableExists(this.pool, schema, "docstore_trigger_cursors"))) return null;
    return withTimeout(this.pool, VIEW_TIMEOUT_MS, async (c) => {
      // One client runs one query at a time, so these go in turn.
      const cursors = await c.query(
        `select handler, position, attempts, next_attempt_at, last_error, lease_owner, lease_until, updated_at,
                (select count(*) from (select 1 from ${S}.docstore_trigger_log l where l.version > cur.position limit 10001) x)::int as pending
           from ${S}.docstore_trigger_cursors cur order by handler`
      );
      const schedules = await c.query(`select name, last_slot, last_status, last_error, last_run_at, last_ms from ${S}.docstore_trigger_schedules order by name`);
      const deadTotal = await c.query(`select handler, count(*)::int as n, count(*) filter (where replayed_at is null)::int as open from ${S}.docstore_trigger_dead_letters group by handler`);
      const replayCols = (await hasReplayColumns(c, schema, "docstore_trigger_dead_letters")) ? REPLAY_COLS : NO_REPLAY_COLS;
      const dead = await c.query(
        `select id, handler, version, path, kind, attempts, left(error, 2000) as error, created_at, replayed_at, ${replayCols} from ${S}.docstore_trigger_dead_letters order by id desc limit 100`
      );
      const head = await c.query(`select coalesce(max(version), 0) as v from ${S}.docstore_trigger_log`);
      return {
        logHead: Number(head.rows[0].v),
        cursors: cursors.rows.map((r: any) => ({ ...r, position: Number(r.position) })),
        schedules: schedules.rows,
        deadLetterCounts: deadTotal.rows,
        deadLetters: dead.rows.map((r: any) => ({ ...r, id: Number(r.id), version: Number(r.version) })),
      };
    });
  }

  /**
   * Auth and storage event handlers of the functions host (cinder_event_* tables), null until a functions host has
   * registered a handler. The outbox tables alone do not count: `cinder db migrate` installs them for the auth and
   * storage roles too, before any functions host runs.
   */
  private async eventView() {
    const ok = await this.eventsPool.query(`select to_regclass('cinder_event_cursors') is not null and to_regclass('cinder_event_dead_letters') is not null as ok`);
    if (!ok.rows[0].ok) return null;
    const used = await this.eventsPool.query(`select exists (select 1 from cinder_event_cursors) or exists (select 1 from cinder_event_dead_letters) as used`);
    if (!used.rows[0].used) return null;
    return withTimeout(this.eventsPool, VIEW_TIMEOUT_MS, async (c) => {
      const cursors = await c.query(
        `select handler, position, attempts, next_attempt_at, last_error, lease_owner, lease_until, updated_at,
                (select count(*) from (select 1 from cinder_events e where e.id > cur.position limit 10001) x)::int as pending
           from cinder_event_cursors cur order by handler`
      );
      const deadTotal = await c.query(`select handler, count(*)::int as n, count(*) filter (where replayed_at is null)::int as open from cinder_event_dead_letters group by handler`);
      const replayCols = (await this.eventsHasReplay(c)) ? REPLAY_COLS : NO_REPLAY_COLS;
      const dead = await c.query(
        `select id, handler, event_id, kind, subject, attempts, left(error, 2000) as error, created_at, replayed_at, ${replayCols} from cinder_event_dead_letters order by id desc limit 100`
      );
      const head = await c.query(`select coalesce(max(id), 0) as v from cinder_events`);
      return {
        head: Number(head.rows[0].v),
        cursors: cursors.rows.map((r: any) => ({ ...r, position: Number(r.position) })),
        deadLetterCounts: deadTotal.rows,
        deadLetters: dead.rows.map((r: any) => ({ ...r, id: Number(r.id), event_id: Number(r.event_id) })),
      };
    });
  }

  /** Whether the outbox's dead-letter table (unqualified, on the search path) has the replay columns. */
  private async eventsHasReplay(q: Pool | PoolClient): Promise<boolean> {
    const r = await q.query(
      `select exists (select 1 from pg_attribute where attrelid = to_regclass('cinder_event_dead_letters') and attname = 'replay_requested_at' and not attisdropped) as ok`
    );
    return !!r.rows[0].ok;
  }

  /**
   * Asks for dead letters to be replayed: marks them (replay_requested_at, replay_requested_by = `actor`), and a
   * functions host that runs their handler re-delivers each once on its next poll (triggers/runner.ts and
   * event-runner.ts replayRequested), recording replayed_at or replay_error. Only open letters (not replayed, not
   * already waiting) are marked. `source` "trigger": document trigger dead letters of `db`; "event": the auth and
   * storage events outbox.
   */
  async requestReplay(source: "trigger" | "event", db: string, sel: ReplaySelection, who: AuditActor): Promise<ReplayResult & { audit: ConsoleAuditEvent }> {
    const { ids, handler } = parseSelection(sel);
    const pool = source === "trigger" ? this.pool : this.eventsPool;
    let table: string;
    let order: string;
    if (source === "trigger") {
      const schema = this.schemaOf(db);
      if (!(await tableExists(pool, schema, "docstore_trigger_dead_letters"))) throw new ApiError(404, "not-found", "no dead letters table");
      if (!(await hasReplayColumns(pool, schema, "docstore_trigger_dead_letters"))) {
        throw new ApiError(400, "failed-precondition", "the dead letters table predates replay; run `cinder db migrate` (or restart the functions host) first");
      }
      table = `${quoteIdent(schema)}.docstore_trigger_dead_letters`;
      order = "version";
    } else {
      const ok = await pool.query(`select to_regclass('cinder_event_dead_letters') is not null as ok`);
      if (!ok.rows[0].ok) throw new ApiError(404, "not-found", "no event dead letters table");
      if (!(await this.eventsHasReplay(pool))) {
        throw new ApiError(400, "failed-precondition", "the event dead letters table predates replay; run `cinder db migrate` (or restart the functions host) first");
      }
      table = "cinder_event_dead_letters";
      order = "event_id";
    }
    await ensureAuditTable(pool);
    const c = await pool.connect();
    try {
      await c.query("begin");
      const r = await c.query(
        `update ${table} set replay_requested_at = now(), replay_requested_by = $1, replay_error = null, replay_lease_until = null
          where id in (select id from ${table}
                        where replayed_at is null and replay_requested_at is null
                          and ($2::bigint[] is null or id = any($2::bigint[]))
                          and ($3::text is null or handler = $3)
                        order by ${order} limit $4
                        for update)
         returning id`,
        [who.actor, ids, handler, ids ? ids.length : MAX_REPLAY_ALL]
      );
      const marked = r.rows.map((x: any) => Number(x.id)).sort((a: number, b: number) => a - b);
      const result: ReplayResult = { requested: marked.length, ids: marked, skipped: ids ? ids.length - marked.length : 0 };
      const target = { source, ...(source === "trigger" ? { database: db || "(default)" } : {}), ...(ids ? { ids } : { all: true }), ...(handler ? { handler } : {}) };
      const audit = await writeAudit(c, who, "dead_letters.replay", target, result as unknown as Record<string, unknown>);
      await c.query("commit");
      return { ...result, audit };
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async eventDeadLetter(id: number) {
    const ok = await this.eventsPool.query(`select to_regclass('cinder_event_dead_letters') is not null as ok`);
    if (!ok.rows[0].ok) throw new ApiError(404, "not-found", "no event dead letters table");
    const r = await this.eventsPool.query(`select * from cinder_event_dead_letters where id = $1`, [id]);
    if (!r.rows[0]) throw new ApiError(404, "not-found", "no such dead letter");
    return { ...r.rows[0], id: Number(r.rows[0].id), event_id: Number(r.rows[0].event_id) };
  }

  async deadLetter(db: string, id: number) {
    const schema = this.schemaOf(db);
    if (!(await tableExists(this.pool, schema, "docstore_trigger_dead_letters"))) throw new ApiError(404, "not-found", "no dead letters table");
    const r = await this.pool.query(`select * from ${quoteIdent(schema)}.docstore_trigger_dead_letters where id = $1`, [id]);
    if (!r.rows[0]) throw new ApiError(404, "not-found", "no such dead letter");
    return { ...r.rows[0], id: Number(r.rows[0].id), version: Number(r.rows[0].version) };
  }
}
