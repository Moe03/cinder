// Final drain proof for one target before the cutover fence. Read-only: Cloud Monitoring with the target's key,
// Postgres selects, the consumer's /status. Reports counts and times only.
//
//   cinder-sync drain-check --target main --stop 2026-01-10T13:05:00Z [--quiet-minutes 5]
//
// --stop: the moment the last writer stopped going to Firestore (the last app instance switched, background jobs off).
// DRAINED only when all hold:
//   1. Firestore: write_ops_count + delete_ops_count = 0 in every whole minute after --stop, for at least
//      --quiet-minutes (default 5) whole minutes, ending 5 min ago (the newest minutes of the metric are partial for
//      2-4 min, and a minute with no writes has no point at all, so a late minute could look quiet).
//      And no event the live copy received has a source time after --stop (the real-time view of the same thing).
//   2. Pub/Sub: num_undelivered_messages = 0 on the target's apply subscription, and on its trigger and dead-letter
//      subscriptions when configured (pubsub.triggerSubscription, pubsub.deadLetterSubscription), in their latest
//      point (at most 5 min old).
//   3. The newest event received (cdc_received_events) is at or after the start of the last minute with a
//      Firestore write, and cdc_ledger's newest source time is reported next to --stop.
//   4. cdc_held = 0 and no dead letter after --stop.

import pg from "pg";
import { firestoreMetricFilter, schemaPoolOptions, type SyncTarget } from "./config";
import { GoogleAuth, monitoringQuery } from "./pubsub-rest";

const METRIC_DELAY_MS = 5 * 60_000;
const minuteIso = (ms: number) => new Date(Math.floor(ms / 60_000) * 60_000).toISOString();

/** Per-minute sum of a metric (key = minute start ISO). */
async function perMinute(project: string, token: string, filter: string, startMs: number, endMs: number, groupBy?: string): Promise<Map<string, number>> {
  const j = await monitoringQuery(token, project, {
    filter,
    "interval.startTime": new Date(startMs).toISOString(),
    "interval.endTime": new Date(endMs).toISOString(),
    "aggregation.alignmentPeriod": "60s",
    "aggregation.perSeriesAligner": "ALIGN_SUM",
    "aggregation.crossSeriesReducer": "REDUCE_SUM",
    ...(groupBy ? { "aggregation.groupByFields": groupBy } : {}),
  });
  const out = new Map<string, number>();
  for (const ts of j.timeSeries ?? []) {
    for (const p of ts.points ?? []) {
      const k = minuteIso(Date.parse(p.interval.endTime) - 60_000);
      out.set(k, (out.get(k) ?? 0) + Number(p.value.int64Value ?? 0));
    }
  }
  return out;
}

/** Latest point of a Pub/Sub subscription gauge; subscription filter may use starts_with. */
async function latestGauge(project: string, token: string, metric: string, subFilter: string): Promise<{ at: string; value: number; subscription: string } | null> {
  const now = Date.now();
  const j = await monitoringQuery(token, project, {
    filter: `metric.type="pubsub.googleapis.com/subscription/${metric}" AND ${subFilter}`,
    "interval.startTime": new Date(now - 10 * 60_000).toISOString(),
    "interval.endTime": new Date(now).toISOString(),
  });
  let best: { at: string; value: number; subscription: string } | null = null;
  for (const ts of j.timeSeries ?? []) {
    const p = ts.points?.[0];
    if (!p) continue;
    const at = p.interval.endTime;
    if (!best || at > best.at) best = { at, value: Number(p.value.int64Value ?? 0), subscription: ts.resource?.labels?.subscription_id };
  }
  return best;
}

export interface DrainCheckOptions {
  /** ms since epoch: when the last writer stopped going to Firestore. */
  stop: number;
  quietMinutes?: number;
  /** Access token with monitoring.read (default: from the target's keyFile). */
  token?: string;
}

export interface DrainReport {
  target: string;
  database: string;
  stop: string;
  verdict: "DRAINED" | "NOT DRAINED";
  reasons: string[];
  [k: string]: unknown;
}

const subId = (s: string) => s.split("/").pop()!;

export async function runDrainCheck(cfg: SyncTarget, o: DrainCheckOptions): Promise<DrainReport> {
  const STOP = o.stop;
  const QUIET = o.quietMinutes ?? 5;
  if (!Number.isFinite(STOP)) throw new Error("drain check: --stop must be an ISO time");
  if (!cfg.subscription) throw new Error(`target ${cfg.name}: pubsub.subscription is required for the drain check`);
  if (!cfg.pgUrl) throw new Error(`target ${cfg.name}: postgres url is required for the drain check`);
  let token = o.token;
  if (!token) {
    if (!cfg.keyFile) throw new Error(`target ${cfg.name}: credentials.keyFile is required for the drain check`);
    token = await new GoogleAuth(cfg.keyFile).accessToken();
  }
  const project = cfg.project;
  const now = Date.now();
  const firstQuiet = Math.floor(STOP / 60_000) * 60_000 + 60_000; // first whole minute after --stop
  const lastComplete = Math.floor((now - METRIC_DELAY_MS) / 60_000) * 60_000; // start of the last minute the metric covers
  const fsFrom = STOP - 30 * 60_000;

  const [writes, deletes] = await Promise.all([
    perMinute(project, token, firestoreMetricFilter("write_ops_count", cfg.database), fsFrom, now),
    perMinute(project, token, firestoreMetricFilter("delete_ops_count", cfg.database), fsFrom, now),
  ]);
  const fsMinutes = new Map<string, number>();
  for (const m of [writes, deletes]) for (const [k, n] of m) fsMinutes.set(k, (fsMinutes.get(k) ?? 0) + n);
  const nonzero = [...fsMinutes].filter(([, n]) => n > 0).map(([k]) => k).sort();
  const lastWriteMinute = nonzero.at(-1) ?? null;
  const afterStop = [...fsMinutes].filter(([k, n]) => Date.parse(k) >= firstQuiet && n > 0).sort();
  const quietMinutes = Math.max(0, (lastComplete - firstQuiet) / 60_000 + 1);

  const subs: Record<string, string> = { pull: `resource.label.subscription_id="${subId(cfg.subscription)}"` };
  if (cfg.triggerSubscription) subs.trigger = `resource.label.subscription_id="${subId(cfg.triggerSubscription)}"`;
  if (cfg.deadLetterSubscription) subs.dlq = `resource.label.subscription_id="${subId(cfg.deadLetterSubscription)}"`;
  const pubsub: Record<string, { backlog: Awaited<ReturnType<typeof latestGauge>>; oldestAgeS: Awaited<ReturnType<typeof latestGauge>> }> = {};
  await Promise.all(
    Object.entries(subs).map(async ([name, f]) => {
      const [backlog, oldestAgeS] = await Promise.all([
        latestGauge(project, token!, "num_undelivered_messages", f),
        latestGauge(project, token!, "oldest_unacked_message_age", f),
      ]);
      pubsub[name] = { backlog, oldestAgeS };
    })
  );

  const pool = new pg.Pool({ connectionString: cfg.pgUrl, max: 2, application_name: "cinder-sync-drain-check", ...schemaPoolOptions(cfg) });
  let db: Record<string, any>;
  try {
    const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];
    const [ledger, received, held, dead, conflicts, authority] = await Promise.all([
      q(`select to_timestamp(max(src_us) / 1e6) last_src, max(applied_at) last_applied_at, count(*)::bigint n from cdc_ledger`),
      q(`select to_timestamp(max(src_us) / 1e6) last_src, max(received_at) last_received_at, count(*) filter (where src_us > $1 and mode = 'apply')::int after_stop from cdc_received_events`, [STOP * 1000]),
      q(`select count(*)::int n from cdc_held`),
      q(`select count(*)::int n, count(*) filter (where at > $1)::int after_stop from cdc_dead_letters`, [new Date(STOP)]),
      q(`select count(*)::int n, count(*) filter (where resolved_at is null)::int open, max(at) last from cdc_conflicts`),
      q(`select authority, cutover_version::text, set_at from cdc_authority where id`),
    ]);
    db = { ledger, received, held, dead, conflicts, authority: authority ?? { authority: "firestore" } };
  } finally {
    await pool.end().catch(() => {});
  }
  let consumer: unknown = null;
  if (cfg.statusPort) {
    try {
      const r = await fetch(`http://127.0.0.1:${cfg.statusPort}/status`, { signal: AbortSignal.timeout(5000) });
      consumer = ((await r.json()) as any).consumer;
    } catch {
      consumer = "status endpoint unreachable";
    }
  }

  const fresh = (g: { at: string } | null) => !!g && now - Date.parse(g.at) < 5 * 60_000;
  const lastReceivedMs = db.received.last_src ? new Date(db.received.last_src).getTime() : 0;
  const reasons: string[] = [];
  if (quietMinutes < QUIET) reasons.push(`only ${quietMinutes} whole metric minute(s) after --stop so far, need ${QUIET} (metric lags ~5 min)`);
  if (afterStop.length) reasons.push(`Firestore writes after --stop in ${afterStop.length} minute(s): ${afterStop.map(([k, n]) => `${k}=${n}`).join(", ")}`);
  for (const [name, g] of Object.entries(pubsub)) {
    if (name === "dlq" && !g.backlog) continue; // a DLQ that never held a message has no time series
    if (!fresh(g.backlog)) reasons.push(`${name}: no backlog point in the last 5 min`);
    else if (g.backlog!.value !== 0) reasons.push(`${name}: ${g.backlog!.value} undelivered`);
  }
  if (lastWriteMinute && lastReceivedMs < Date.parse(lastWriteMinute)) reasons.push(`newest received event ${db.received.last_src} is before the last Firestore write minute ${lastWriteMinute}`);
  if (db.received.after_stop > 0) reasons.push(`${db.received.after_stop} event(s) received with a Firestore source time after --stop: a writer still writes to Firestore`);
  if (db.held.n > 0) reasons.push(`${db.held.n} held event(s) in cdc_held`);
  if (db.dead.after_stop > 0) reasons.push(`${db.dead.after_stop} dead letter(s) after --stop`);

  return {
    target: cfg.name,
    database: cfg.database,
    stop: new Date(STOP).toISOString(),
    firestore: { lastWriteMinute, writesAfterStop: Object.fromEntries(afterStop), quietWholeMinutes: quietMinutes, metricCoveredUntil: new Date(lastComplete + 60_000).toISOString() },
    pubsub,
    lastAppliedSrc: db.ledger.last_src,
    lastReceivedSrc: db.received.last_src,
    receivedAfterStop: db.received.after_stop,
    lastAppliedMinusStopS: db.ledger.last_src ? Math.round((new Date(db.ledger.last_src).getTime() - STOP) / 1000) : null,
    held: db.held.n,
    deadLetters: db.dead,
    conflicts: db.conflicts,
    authority: db.authority,
    consumer,
    verdict: reasons.length ? "NOT DRAINED" : "DRAINED",
    reasons,
  };
}
