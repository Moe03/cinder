// Completeness: per minute, Firestore's own write counts for the target database against the events the live copy received.
//
// The alert compares UPSERTS only: write_ops_count op CREATE + UPDATE (UPDATE_NOOP fires no trigger) against
// received upsert events. delete_ops_count is reported as information, never alerted on: it counts deletes of
// documents that do not exist, which succeed but emit no event (in practice: dozens of delete ops and no delete
// events in half an hour while every upsert arrived). Real deletes that go missing are caught by the existence
// check (existcheck.ts) instead.
// Received side: cdc_received_events, distinct event ids by the event's source minute, so consumer restarts and
// redeliveries never double count.
// Only minutes older than `settleMinutes` (default 5) are compared, so in-flight events are not a gap.
// gap = firestore upserts - received upserts; a lasting positive gap means dropped events.
//
// Edge slack: the metric's minute buckets do not line up with the events' source minutes. Writes near a minute
// boundary land in the neighbouring bucket (single minutes are off by a dozen or so either way, in +/- pairs
// that cancel; 40-minute totals agree within a few events). Inside a window this cancels, so only the two edge minutes can
// move counts across the window boundary. alert = gap > slack and gap% > 0.5, where
// slack = max(10, ceil(0.5 * (firestore[first minute] + firestore[last minute]))). The default window is 180 min so
// the slack stays small against the window's volume: sustained loss of ~0.5% and up alerts (at low volume the
// floor of 10 dominates; lengthen the window there).
//
// Coverage: only minutes after the received log began (first full minute after min(received_at)) are compared.
// Before that the log has no rows, which would read as a 100% gap (a 180-min window reaching back before the log
// started). An empty log compares nothing and never alerts.

import { firestoreMetricFilter } from "./config";
import type pg from "pg";
import { monitoringQuery } from "./pubsub-rest";
import { ensureCdcSchema } from "./schema";

export interface MinuteCounts {
  upserts: number;
  deletes: number;
}

export type MetricSource = (startIso: string, endIso: string) => Promise<Map<string, MinuteCounts>>;

/** Cloud Monitoring source (token: an access token with monitoring.read). */
export function monitoringSource(getToken: () => Promise<string>, project: string, database = "(default)"): MetricSource {
  return async (start, end) => {
    const token = await getToken();
    const out = new Map<string, MinuteCounts>();
    const add = (j: any, kind: keyof MinuteCounts, ops?: Set<string>) => {
      for (const ts of j.timeSeries ?? []) {
        if (ops && !ops.has(ts.metric?.labels?.op)) continue;
        for (const p of ts.points ?? []) {
          // point interval end = minute end; key by minute start
          const startMin = new Date(Date.parse(p.interval.endTime) - 60_000).toISOString().replace(/\.\d+Z$/, ".000Z");
          const c = out.get(startMin) ?? { upserts: 0, deletes: 0 };
          c[kind] += Number(p.value.int64Value ?? 0);
          out.set(startMin, c);
        }
      }
    };
    const base = { "interval.startTime": start, "interval.endTime": end, "aggregation.alignmentPeriod": "60s", "aggregation.perSeriesAligner": "ALIGN_SUM" };
    const w = await monitoringQuery(token, project, {
      ...base,
      filter: firestoreMetricFilter("write_ops_count", database),
      "aggregation.crossSeriesReducer": "REDUCE_SUM",
      "aggregation.groupByFields": "metric.label.op",
    });
    add(w, "upserts", new Set(["CREATE", "UPDATE"]));
    const d = await monitoringQuery(token, project, {
      ...base,
      filter: firestoreMetricFilter("delete_ops_count", database),
      "aggregation.crossSeriesReducer": "REDUCE_SUM",
    });
    add(d, "deletes");
    return out;
  };
}

export interface CompletenessReport {
  minutes: number;
  /** Firestore CREATE + UPDATE (the alert basis). */
  firestore: number;
  /** Received upsert events. */
  received: number;
  gap: number;
  gapPct: number;
  worst: { minute: string; firestore: number; received: number }[];
  /** Information only: Firestore delete ops (include no-op deletes) and received delete events. */
  deletes: { firestore: number; received: number };
  /** Tolerance for minute-bucket skew at the two window edges. */
  slack: number;
  /** gap > slack and gapPct > 0.5. */
  alert: boolean;
  /** First minute compared (window start clamped to the received log's coverage), null when the log is empty. */
  coverageStart: string | null;
}

export async function runCompleteness(
  pool: pg.Pool,
  source: MetricSource,
  o: { windowMinutes?: number; settleMinutes?: number; now?: Date; /** tests: override the log coverage start */ coverageStartMs?: number } = {}
): Promise<CompletenessReport> {
  await ensureCdcSchema(pool);
  const now = o.now ?? new Date();
  const endMin = Math.floor(now.getTime() / 60_000) - (o.settleMinutes ?? 5);
  let covMs = o.coverageStartMs;
  if (covMs === undefined) {
    const c = await pool.query(`select (extract(epoch from min(received_at)) * 1000)::bigint::text ms from cdc_received_events`);
    covMs = c.rows[0].ms === null ? Number.POSITIVE_INFINITY : Number(c.rows[0].ms);
  }
  const coverageMin = Number.isFinite(covMs) ? Math.ceil(covMs / 60_000) : Number.POSITIVE_INFINITY;
  const startMin = Math.max(endMin - (o.windowMinutes ?? 180), coverageMin);
  if (!(startMin < endMin)) {
    return { minutes: 0, firestore: 0, received: 0, gap: 0, gapPct: 0, worst: [], deletes: { firestore: 0, received: 0 }, slack: 0, alert: false, coverageStart: Number.isFinite(coverageMin) ? new Date(coverageMin * 60_000).toISOString() : null };
  }
  const startIso = new Date(startMin * 60_000).toISOString();
  const endIso = new Date(endMin * 60_000).toISOString();
  const fsCounts = await source(startIso, endIso);
  const r = await pool.query(
    `select (floor(src_us / 60000000) * 60)::bigint m, count(*) filter (where kind = 'upsert')::int u, count(*) filter (where kind = 'delete')::int d
     from cdc_received_events where src_us >= $1::bigint and src_us < $2::bigint group by 1`,
    [startMin * 60_000_000, endMin * 60_000_000]
  );
  const recv = new Map<string, MinuteCounts>();
  for (const x of r.rows) recv.set(new Date(Number(x.m) * 1000).toISOString(), { upserts: x.u, deletes: x.d });
  const rep: CompletenessReport = { minutes: 0, firestore: 0, received: 0, gap: 0, gapPct: 0, worst: [], deletes: { firestore: 0, received: 0 }, slack: 0, alert: false, coverageStart: new Date(startMin * 60_000).toISOString() };
  const rows: { minute: string; firestore: number; received: number }[] = [];
  for (let m = startMin; m < endMin; m++) {
    const k = new Date(m * 60_000).toISOString();
    const f = fsCounts.get(k) ?? { upserts: 0, deletes: 0 };
    const g = recv.get(k) ?? { upserts: 0, deletes: 0 };
    rep.minutes++;
    rep.firestore += f.upserts;
    rep.received += g.upserts;
    rep.deletes.firestore += f.deletes;
    rep.deletes.received += g.deletes;
    rows.push({ minute: k, firestore: f.upserts, received: g.upserts });
    await pool.query(
      `insert into cdc_completeness (minute, firestore, received, fs_deletes, recv_deletes) values ($1, $2, $3, $4, $5)
       on conflict (minute) do update set firestore = excluded.firestore, received = excluded.received,
         fs_deletes = excluded.fs_deletes, recv_deletes = excluded.recv_deletes, checked_at = now()`,
      [k, f.upserts, g.upserts, f.deletes, g.deletes]
    );
  }
  rep.gap = rep.firestore - rep.received;
  rep.gapPct = rep.firestore ? +((100 * rep.gap) / rep.firestore).toFixed(3) : 0;
  const edge = (rows[0]?.firestore ?? 0) + (rows[rows.length - 1]?.firestore ?? 0);
  rep.slack = Math.max(10, Math.ceil(0.5 * edge));
  rep.alert = rep.gap > rep.slack && rep.gapPct > 0.5;
  rep.worst = rows.sort((a, b) => b.firestore - b.received - (a.firestore - a.received)).slice(0, 5);
  return rep;
}
