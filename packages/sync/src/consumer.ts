// The live copy's consumer, one per target: pull Firestore change events from Pub/Sub and apply them to Postgres.
//
// Loop: pull up to `batch` messages -> decode (bad ones go to cdc_dead_letters and are acked) -> applyEvents in
// one transaction -> per-minute stats -> acknowledge. If the apply transaction fails, every message of the batch
// is nacked (redelivered later; after 10 failed deliveries Pub/Sub moves it to the DLQ topic) and the loop
// backs off. Applying twice is a no-op (ledger), so redelivery is always safe.
//
// Mode (kill switch), re-read every 10 s from the target's mode file (mode.ts), else its defaultMode:
//   apply    pull from the apply subscription and write
//   observe  pull from the observe subscription, decide and count, write nothing, ack
//   off      pull nothing (Pub/Sub keeps the backlog, 7 days by default)
// Only one consumer per target runs at a time (session advisory lock in the target's schema).
//
// Logs counts only, never document data.

import pg from "pg";
import { applyEvents, emptyCounts, lockArgs, type ApplyCounts } from "./apply";
import { CdcDecodeError, decodeMessage, type CdcEvent } from "./event-decode";
import { PubsubRest, type ReceivedMessage } from "./pubsub-rest";
import { COPY_ALL, Exclusions, type PathRules } from "./rules";
import { ensureCdcSchema } from "./schema";
import { readModeFile, type CdcMode } from "./mode";

export type { CdcMode };

export interface ConsumerOptions {
  pool: pg.Pool;
  apply: PubsubRest;
  observe?: PubsubRest;
  batch?: number;
  modeFile?: string;
  defaultMode?: CdcMode;
  exclusionsRefreshMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Tests: stop after this many empty pulls in a row. */
  stopAfterIdlePulls?: number;
  /** Tests: override the mode reader. */
  readMode?: () => CdcMode;
  /** Firestore database this consumer copies (default "(default)"). Events of other databases are dead-lettered. */
  database?: string;
  /** Firestore project this consumer copies. When set, events of other projects are dead-lettered. */
  project?: string;
  /** The target's path rules (default: copy everything). */
  rules?: PathRules;
  /** Hours of cdc_received_events kept (default 72). */
  receivedRetentionHours?: number;
}

export interface ConsumerStatus {
  mode: CdcMode;
  startedAt: string;
  lastPullAt: string | null;
  lastAppliedSrcTime: string | null;
  lastBatchLagMs: { max: number; avg: number } | null;
  totals: ApplyCounts & { received: number; decodeErrors: number; failedBatches: number };
}

function minuteOf(us: number): string {
  return new Date(Math.floor(us / 60e6) * 60e3).toISOString();
}

export class CdcConsumer {
  status: ConsumerStatus;
  private stopped = false;
  private seen = new Map<string, number>(); // recent event ids (dedupe of the "received" counter only)
  private prunedAt = 0; // last prune of cdc_received_events
  private exclusions: Exclusions | null = null;
  private exclusionsAt = 0;
  private lockClient: pg.PoolClient | null = null;
  private log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private o: ConsumerOptions) {
    this.log = o.log ?? ((m, e) => console.log(`[cinder-sync] ${m}${e ? " " + JSON.stringify(e) : ""}`));
    this.status = {
      mode: "off",
      startedAt: new Date().toISOString(),
      lastPullAt: null,
      lastAppliedSrcTime: null,
      lastBatchLagMs: null,
      totals: { ...emptyCounts(), received: 0, decodeErrors: 0, failedBatches: 0 },
    };
  }

  readMode(): CdcMode {
    if (this.o.readMode) return this.o.readMode();
    return readModeFile(this.o.modeFile, this.o.defaultMode ?? "off");
  }

  stop() {
    this.stopped = true;
  }

  private async getExclusions(): Promise<Exclusions> {
    if (!this.exclusions || Date.now() - this.exclusionsAt > (this.o.exclusionsRefreshMs ?? 300_000)) {
      this.exclusions = await Exclusions.load(this.o.pool, this.o.rules ?? COPY_ALL);
      this.exclusionsAt = Date.now();
    }
    return this.exclusions;
  }

  async run(): Promise<void> {
    await ensureCdcSchema(this.o.pool);
    this.lockClient = await this.o.pool.connect();
    const got = await this.lockClient.query(`select pg_try_advisory_lock(${lockArgs(0)}) ok`);
    if (!got.rows[0].ok) {
      this.lockClient.release();
      throw new Error("another consumer of this target holds the lock");
    }
    let idle = 0;
    let backoff = 1000;
    let modeCheckedAt = 0;
    try {
      while (!this.stopped) {
        if (Date.now() - modeCheckedAt > 10_000 || this.o.readMode) {
          const m = this.readMode();
          if (m !== this.status.mode) this.log("mode", { from: this.status.mode, to: m });
          this.status.mode = m;
          modeCheckedAt = Date.now();
        }
        const mode = this.status.mode;
        if (mode === "off" || (mode === "observe" && !this.o.observe)) {
          await new Promise((r) => setTimeout(r, this.o.readMode ? 50 : 10_000));
          if (this.o.stopAfterIdlePulls && ++idle >= this.o.stopAfterIdlePulls) break;
          continue;
        }
        const sub = mode === "apply" ? this.o.apply : this.o.observe!;
        let msgs: ReceivedMessage[];
        try {
          msgs = await sub.pull(this.o.batch ?? 500);
          this.status.lastPullAt = new Date().toISOString();
        } catch (e) {
          this.log("pull failed", { error: String((e as Error).message).slice(0, 200) });
          await new Promise((r) => setTimeout(r, backoff));
          backoff = Math.min(backoff * 2, 60_000);
          continue;
        }
        if (!msgs.length) {
          await new Promise((r) => setTimeout(r, 200));
          if (this.o.stopAfterIdlePulls && ++idle >= this.o.stopAfterIdlePulls) break;
          continue;
        }
        idle = 0;
        try {
          await this.processBatch(sub, msgs, mode);
          backoff = 1000;
        } catch (e) {
          this.status.totals.failedBatches++;
          this.log("batch failed, nacking", { n: msgs.length, error: String((e as Error).message).slice(0, 200) });
          await sub.modifyAckDeadline(msgs.map((m) => m.ackId), 0).catch(() => {});
          await new Promise((r) => setTimeout(r, backoff));
          backoff = Math.min(backoff * 2, 60_000);
        }
      }
    } finally {
      await this.lockClient.query(`select pg_advisory_unlock(${lockArgs(0)})`).catch(() => {});
      this.lockClient.release();
    }
  }

  async processBatch(sub: PubsubRest, msgs: ReceivedMessage[], mode: "apply" | "observe"): Promise<void> {
    const events: CdcEvent[] = [];
    const deadRows: { eventId: string | null; path: string | null; reason: string; attrs: unknown; raw: Buffer | null; srcMicros: number | null }[] = [];
    for (const m of msgs) {
      try {
        events.push(decodeMessage(m.message, { project: this.o.project, database: this.o.database ?? "(default)" }));
      } catch (e) {
        const de = e as CdcDecodeError;
        this.status.totals.decodeErrors++;
        deadRows.push({
          eventId: m.message.attributes?.["ce-id"] ?? m.message.messageId ?? null,
          path: de.path ?? null,
          reason: `decode: ${de.message}`.slice(0, 300),
          attrs: m.message.attributes ?? {},
          raw: m.message.data ? Buffer.from(m.message.data, "base64") : null,
          srcMicros: null,
        });
      }
    }
    const exclusions = await this.getExclusions();
    const client = await this.o.pool.connect();
    try {
      const res = await applyEvents(client, events, { exclusions, rules: this.o.rules, mode, database: this.o.database });
      for (const d of res.dead) {
        const e = events[d.index];
        const m = msgs.find((x) => (x.message.attributes?.["ce-id"] ?? x.message.messageId) === e.id);
        deadRows.push({ eventId: e.id, path: e.path, reason: d.reason, attrs: m?.message.attributes ?? {}, raw: m?.message.data ? Buffer.from(m.message.data, "base64") : null, srcMicros: e.srcMicros });
      }
      // stats per source minute
      const now = Date.now() * 1000;
      const perMin = new Map<string, { received: number; upserts: number; deletes: number; applied: number; stale: number; skipped: number; held: number; dead: number; conflict: number; lagMax: number; lagSum: number }>();
      let lagMax = 0;
      let lagSum = 0;
      let newest = 0;
      events.forEach((e, i) => {
        const k = minuteOf(e.srcMicros);
        let s = perMin.get(k);
        if (!s) perMin.set(k, (s = { received: 0, upserts: 0, deletes: 0, applied: 0, stale: 0, skipped: 0, held: 0, dead: 0, conflict: 0, lagMax: 0, lagSum: 0 }));
        const first = !this.seen.has(e.id);
        if (first) {
          this.seen.set(e.id, Date.now());
          s.received++;
          if (e.kind === "upsert") s.upserts++;
          else s.deletes++;
        }
        const o = res.outcomes[i];
        if (o) s[o]++;
        const lag = Math.max(0, Math.round((now - e.srcMicros) / 1000));
        s.lagMax = Math.max(s.lagMax, lag);
        s.lagSum += lag;
        lagMax = Math.max(lagMax, lag);
        lagSum += lag;
        if (o === "applied") newest = Math.max(newest, e.srcMicros);
      });
      if (this.seen.size > 200_000) {
        const cut = Date.now() - 3_600_000;
        for (const [id, t] of this.seen) if (t < cut) this.seen.delete(id);
      }
      // Dead letters are stored only in apply (observe re-reads the same events later in apply). Minute stats are
      // written in both modes: completeness compares Firestore's write count with "received" per minute, and in
      // observe "applied" means "would apply".
      if (mode === "apply") {
        for (const d of deadRows) {
          await client.query(`insert into cdc_dead_letters (event_id, path, reason, attributes, raw) values ($1, $2, $3, $4::jsonb, $5)`, [
            d.eventId,
            d.path,
            d.reason,
            JSON.stringify(d.attrs),
            d.raw,
          ]);
        }
      }
      for (const [k, s] of perMin) {
        await client.query(
          `insert into cdc_minute_stats as m (minute, received, upserts, deletes, applied, stale, skipped, held, dead, conflict, lag_ms_max, lag_ms_sum)
           values ($1::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           on conflict (minute) do update set received = m.received + excluded.received, upserts = m.upserts + excluded.upserts,
             deletes = m.deletes + excluded.deletes, applied = m.applied + excluded.applied, stale = m.stale + excluded.stale,
             skipped = m.skipped + excluded.skipped, held = m.held + excluded.held, dead = m.dead + excluded.dead, conflict = m.conflict + excluded.conflict,
             lag_ms_max = greatest(m.lag_ms_max, excluded.lag_ms_max), lag_ms_sum = m.lag_ms_sum + excluded.lag_ms_sum`,
          [k, s.received, s.upserts, s.deletes, s.applied, s.stale, s.skipped, s.held, s.dead, s.conflict, s.lagMax, s.lagSum]
        );
      }
      // path-level received log (first delivery of an event id wins; redeliveries and restarts do not double count)
      const ids: string[] = [], paths: string[] = [], kinds: string[] = [], srcs: (string | null)[] = [], outs: (string | null)[] = [];
      events.forEach((e, i) => {
        ids.push(e.id);
        paths.push(e.path);
        kinds.push(e.kind);
        srcs.push(String(e.srcMicros));
        outs.push(res.outcomes[i] ?? null);
      });
      for (const d of deadRows) {
        if (!d.eventId || res.dead.some((x) => events[x.index]?.id === d.eventId)) continue; // decoded-but-dead rows are already in
        ids.push(d.eventId);
        paths.push(d.path ?? "");
        kinds.push("undecodable");
        srcs.push(null);
        outs.push("dead");
      }
      if (ids.length) {
        await client.query(
          `insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode)
           select * , $6::text from unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[])
           on conflict (event_id) do nothing`,
          [ids, paths, kinds, srcs, outs, mode]
        );
      }
      if (Date.now() - this.prunedAt > 3_600_000) {
        this.prunedAt = Date.now();
        const h = this.o.receivedRetentionHours ?? 72;
        await client.query(`delete from cdc_received_events where received_at < now() - $1::int * interval '1 hour'`, [h]);
      }
      const t = this.status.totals;
      t.received += events.length;
      for (const key of ["applied", "stale", "skipped", "held", "dead", "conflict", "upserts", "deletes"] as const) t[key] += res.counts[key];
      for (const [r, n] of Object.entries(res.counts.skipReasons)) t.skipReasons[r] = (t.skipReasons[r] ?? 0) + n;
      t.dead += deadRows.length - res.dead.length;
      if (events.length) this.status.lastBatchLagMs = { max: lagMax, avg: Math.round(lagSum / events.length) };
      if (newest) this.status.lastAppliedSrcTime = new Date(newest / 1000).toISOString();
    } finally {
      client.release();
    }
    await sub.ack(msgs.map((m) => m.ackId));
  }
}
