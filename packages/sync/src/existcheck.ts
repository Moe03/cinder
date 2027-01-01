// Existence check: catches a real Firestore delete that Eventarc never delivered (the case completeness cannot see,
// because Firestore's delete counter also counts no-op deletes of missing documents).
//
// Read-only on Firestore (batchGet with a field mask that matches nothing: names only, no document data).
// Two phases, so it is exact in observe mode too (where docstore is not updated by the live copy):
//   1. Sample docstore rows (not deleted, not excluded, rules keep) into a watch set, weighted toward the
//      collections that actually get deletes, and confirm each exists in Firestore now ("last seen").
//   2. Every run re-checks the watch set. A watched document that is gone was deleted between "last seen" and
//      "gone seen". If cdc_received_events has a delete event for the path in that interval, it was delivered.
//      If not, once the settle time has passed and the received log has events newer than "gone seen", it is a
//      missed delete: reported, and repaired (tombstone at the time it was seen gone) only in apply mode.
// A sampled row that is already gone at its first check has no baseline: in apply mode it is treated like a
// watched one (docstore must be current, so it is a missed delete unless its event arrives within the settle
// time); in observe mode it is only counted ("unbaselined"), because the delete may predate the received log.
//
// Only rows with Firestore origin (ownership.ts) are sampled or repaired: a row only the Postgres side ever wrote is
// not in Firestore by design and must never be tombstoned. A watched row the Postgres side rewrote after sampling is
// resolved as "gone_postgres" instead of a missed delete.
// Bounded: at most `maxWatch` watched paths, `newPerRun` new samples per run, Firestore reads at `ratePerSec`.
// Watch entries expire after `ttlHours` so the sample keeps rotating. Paths and counts only, never data.

import type pg from "pg";
import { applyEvents } from "./apply";
import type { CdcEvent } from "./event-decode";
import { readModeFile, type CdcMode } from "./mode";
import { COPY_ALL, Exclusions, type PathRules } from "./rules";
import type { FirestoreRest } from "./firestore-rest";
import { ensureCdcSchema } from "./schema";
import { firestoreOrigin } from "./ownership";

/** Returns the subset of `paths` that exist in Firestore now. */
export type ExistsFn = (paths: string[]) => Promise<Set<string>>;

export interface ExistCheckOptions {
  pool: pg.Pool;
  exists: ExistsFn;
  /** Default: readModeFile(modeFile, defaultMode). */
  mode?: CdcMode;
  modeFile?: string;
  defaultMode?: CdcMode;
  /** The target's path rules (default: copy everything). */
  rules?: PathRules;
  nowMicros?: () => number;
  newPerRun?: number;
  maxWatch?: number;
  ttlHours?: number;
  settleMs?: number;
  /** Firestore document reads per second (batchGet of 100 names takes 100 tokens). */
  ratePerSec?: number;
  /** Share of new samples drawn uniformly from all of docstore (the rest goes to delete-prone collections). */
  uniformShare?: number;
  /** Extra collection weights, e.g. { sessions: 20 } (collections with a TTL policy, known churners). */
  extraWeights?: Record<string, number>;
  random?: () => number;
  /** Firestore database `exists` reads (default "(default)"). */
  database?: string;
}

export interface ExistCheckReport {
  mode: CdcMode;
  watching: number;
  sampledNew: number;
  checked: number;
  stillExist: number;
  goneDelivered: number;
  goneMissed: number;
  gonePending: number;
  unbaselined: number;
  repaired: number;
  expired: number;
  weights: Record<string, number>;
  missedByColl: Record<string, number>;
  missedIds: string[];
}


const collOf = (path: string) => {
  const s = path.split("/");
  return s[s.length - 2] ?? "";
};

export function parseWeights(env: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (env ?? "").split(",")) {
    const [k, v] = part.split(":");
    if (k?.trim() && Number(v) > 0) out[k.trim()] = Number(v);
  }
  return out;
}

/** Collection weights from what actually gets deleted: received delete events (72 h) and CDC tombstones (7 d). */
export async function deleteWeights(pool: pg.Pool, extra: Record<string, number>): Promise<Record<string, number>> {
  const w: Record<string, number> = { ...extra };
  const r = await pool.query(
    `select coll, sum(n)::int n from (
       select (string_to_array(path, '/'))[array_length(string_to_array(path, '/'), 1) - 1] coll, count(*) n
       from cdc_received_events where kind = 'delete' and received_at > now() - interval '72 hours' group by 1
       union all
       select (string_to_array(path, '/'))[array_length(string_to_array(path, '/'), 1) - 1], count(*)
       from cdc_ledger where deleted and applied_at > now() - interval '7 days' group by 1
     ) s where coll is not null group by coll`
  );
  for (const x of r.rows) w[x.coll] = (w[x.coll] ?? 0) + x.n;
  return w;
}

async function sampleColl(pool: pg.Pool, coll: string, k: number): Promise<string[]> {
  if (k <= 0) return [];
  const size = (await pool.query(`select count(*)::int n from (select 1 from docstore_docs where coll_id = $1 and not deleted limit 20001) s`, [coll])).rows[0].n;
  if (!size) return [];
  const r =
    size <= 20000
      ? await pool.query(`select path from docstore_docs where coll_id = $1 and not deleted order by random() limit $2`, [coll, k])
      : await pool.query(`select path from docstore_docs tablesample system (0.2) where coll_id = $1 and not deleted limit $2`, [coll, k]);
  return r.rows.map((x) => x.path);
}

async function sampleNew(pool: pg.Pool, k: number, weights: Record<string, number>, uniformShare: number, random: () => number): Promise<string[]> {
  const out = new Set<string>();
  const colls = Object.entries(weights).filter(([, w]) => w > 0);
  const total = colls.reduce((a, [, w]) => a + w, 0);
  const weighted = total > 0 ? Math.round(k * (1 - uniformShare)) : 0;
  for (const [c, w] of colls) {
    const n = Math.max(1, Math.round((weighted * w) / total));
    for (const p of await sampleColl(pool, c, n)) out.add(p);
  }
  const rest = Math.max(0, k - out.size);
  if (rest > 0) {
    const r = await pool.query(`select path from docstore_docs tablesample system (0.02) where not deleted limit $1`, [rest * 2]);
    const rows = r.rows.map((x) => x.path as string).sort(() => random() - 0.5);
    for (const p of rows.slice(0, rest)) out.add(p);
  }
  // shuffle before the cut, so the per-run limit keeps the weighted proportions instead of the query order
  return [...out].sort(() => random() - 0.5).slice(0, k);
}

export async function runExistCheck(o: ExistCheckOptions): Promise<ExistCheckReport> {
  await ensureCdcSchema(o.pool);
  const now = o.nowMicros ?? (() => Date.now() * 1000);
  const mode = o.mode ?? readModeFile(o.modeFile, o.defaultMode ?? "off");
  const rules = o.rules ?? COPY_ALL;
  const settleUs = (o.settleMs ?? 120_000) * 1000;
  const maxWatch = o.maxWatch ?? 2000;
  const rate = o.ratePerSec ?? 20;
  const random = o.random ?? Math.random;
  const exclusions = await Exclusions.load(o.pool, rules);
  const rep: ExistCheckReport = {
    mode,
    watching: 0,
    sampledNew: 0,
    checked: 0,
    stillExist: 0,
    goneDelivered: 0,
    goneMissed: 0,
    gonePending: 0,
    unbaselined: 0,
    repaired: 0,
    expired: 0,
    weights: {},
    missedByColl: {},
    missedIds: [],
  };

  // expire old watch entries (rotation) and drop resolved rows after 7 days
  const ttl = (o.ttlHours ?? 24) * 3_600_000_000;
  rep.expired =
    (await o.pool.query(`update cdc_exist_watch set status = 'expired', resolved_us = $1 where status = 'watching' and added_us < $2`, [now(), now() - ttl])).rowCount ?? 0;
  await o.pool.query(`delete from cdc_exist_watch where status <> 'watching' and status <> 'gone_pending' and resolved_us < $1`, [now() - 7 * 86_400_000_000]);

  // new samples, up to the watch cap
  const watching = (await o.pool.query(`select count(*)::int n from cdc_exist_watch where status in ('watching', 'gone_pending')`)).rows[0].n;
  const room = Math.max(0, Math.min(o.newPerRun ?? 200, maxWatch - watching));
  rep.weights = await deleteWeights(o.pool, o.extraWeights ?? {});
  const fresh: string[] = [];
  if (room > 0) {
    const cand = await sampleNew(o.pool, room * 2, rep.weights, o.uniformShare ?? 0.25, random);
    const known = new Set((await o.pool.query(`select path from cdc_exist_watch where path = any($1::text[])`, [cand])).rows.map((x) => x.path));
    const origin = await firestoreOrigin(o.pool, cand);
    for (const p of cand) {
      if (fresh.length >= room) break;
      if (known.has(p) || !origin.has(p) || exclusions.reason(p) || rules.decide(p).decision !== "keep") continue;
      fresh.push(p);
    }
  }
  rep.sampledNew = fresh.length;

  // check existence: the watch set and the new samples, rate-bounded
  const watched = (await o.pool.query(`select path from cdc_exist_watch where status = 'watching'`)).rows.map((x) => x.path as string);
  const toCheck = [...watched, ...fresh];
  const exist = new Set<string>();
  let budgetStart = Date.now();
  let used = 0;
  for (let i = 0; i < toCheck.length; i += 100) {
    const chunk = toCheck.slice(i, i + 100);
    if (Number.isFinite(rate) && rate > 0) {
      used += chunk.length;
      const wait = (used / rate) * 1000 - (Date.now() - budgetStart);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    for (const p of await o.exists(chunk)) exist.add(p);
  }
  rep.checked = toCheck.length;
  const t = now();
  const freshSet = new Set(fresh);
  for (const p of toCheck) {
    const isFresh = freshSet.has(p);
    if (exist.has(p)) {
      rep.stillExist++;
      await o.pool.query(
        `insert into cdc_exist_watch (path, coll, added_us, last_seen_us, checks, status) values ($1, $2, $3, $3, 1, 'watching')
         on conflict (path) do update set last_seen_us = excluded.last_seen_us, checks = cdc_exist_watch.checks + 1`,
        [p, collOf(p), t]
      );
    } else {
      await o.pool.query(
        `insert into cdc_exist_watch (path, coll, added_us, last_seen_us, checks, status, gone_seen_us) values ($1, $2, $3, null, 1, 'gone_pending', $3)
         on conflict (path) do update set status = 'gone_pending', gone_seen_us = $3, checks = cdc_exist_watch.checks + 1`,
        [p, collOf(p), t]
      );
      if (isFresh) rep.unbaselined++;
    }
  }

  // classify gone documents
  const logHead = Number((await o.pool.query(`select coalesce(max(src_us), 0)::text h from cdc_received_events`)).rows[0].h);
  const pending = await o.pool.query(`select path, coll, last_seen_us::text ls, gone_seen_us::text gs from cdc_exist_watch where status = 'gone_pending'`);
  const missed: { path: string; goneUs: number }[] = [];
  const pendingOrigin = await firestoreOrigin(o.pool, pending.rows.map((r) => r.path as string));
  for (const r of pending.rows) {
    if (!pendingOrigin.has(r.path)) {
      // the Postgres side rewrote (or never had a Firestore copy of) this row since it was sampled: not CDC's to delete
      await o.pool.query(`update cdc_exist_watch set status = 'gone_postgres', resolved_us = $2 where path = $1`, [r.path, t]);
      continue;
    }
    const ls = r.ls === null ? null : Number(r.ls);
    const gs = Number(r.gs);
    const ev = await o.pool.query(
      `select 1 from cdc_received_events where path = $1 and kind = 'delete' and ($2::bigint is null or src_us >= $2::bigint - 1000000) and src_us <= $3::bigint + $4::bigint limit 1`,
      [r.path, ls, gs, settleUs]
    );
    if (ev.rowCount) {
      await o.pool.query(`update cdc_exist_watch set status = 'gone_delivered', resolved_us = $2 where path = $1`, [r.path, t]);
      rep.goneDelivered++;
      continue;
    }
    if (ls === null && mode !== "apply") {
      // no baseline and docstore is not kept current in observe: cannot attribute, only counted above
      await o.pool.query(`update cdc_exist_watch set status = 'unbaselined', resolved_us = $2 where path = $1`, [r.path, t]);
      continue;
    }
    if (t - gs < settleUs || logHead <= gs) {
      rep.gonePending++;
      continue;
    }
    await o.pool.query(`update cdc_exist_watch set status = 'gone_missed', resolved_us = $2 where path = $1`, [r.path, t]);
    rep.goneMissed++;
    rep.missedByColl[r.coll] = (rep.missedByColl[r.coll] ?? 0) + 1;
    if (rep.missedIds.length < 50) rep.missedIds.push(r.path);
    missed.push({ path: r.path, goneUs: gs });
  }

  if (missed.length && mode === "apply") {
    const events: CdcEvent[] = missed.map((m) => ({ id: `${m.path}@gone${m.goneUs}`, path: m.path, kind: "delete", srcMicros: m.goneUs, database: o.database ?? "(default)" }));
    const c = await o.pool.connect();
    try {
      const r = await applyEvents(c, events, { exclusions, rules, mode: "apply", source: "existcheck", database: o.database });
      rep.repaired = r.counts.applied;
      await o.pool.query(`update cdc_exist_watch set repaired = true where path = any($1::text[])`, [missed.map((m) => m.path)]);
    } finally {
      c.release();
    }
  }

  rep.watching = (await o.pool.query(`select count(*)::int n from cdc_exist_watch where status in ('watching', 'gone_pending')`)).rows[0].n;
  await o.pool.query(
    `insert into cdc_exist_runs (mode, sampled_new, checked, still_exist, gone_delivered, gone_missed, gone_pending, unbaselined, repaired, expired, missed_by_coll, weights)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb)`,
    [mode, rep.sampledNew, rep.checked, rep.stillExist, rep.goneDelivered, rep.goneMissed, rep.gonePending, rep.unbaselined, rep.repaired, rep.expired, JSON.stringify(rep.missedByColl), JSON.stringify(rep.weights)]
  );
  return rep;
}

/** Firestore existence via batchGet with a mask that matches no field: names only, no document data. */
export function firestoreExists(fs: FirestoreRest): ExistsFn {
  return (paths) => fs.exists(paths);
}
