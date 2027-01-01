// Reconcile: sample docstore paths, read the same documents from Firestore, compare, repair settled mismatches.
//
// Sample per run: `random` live kept rows (tablesample), `recent` paths applied in the last hour, and paths of
// the `largeGroups` collections changed in the last hour (name the collections whose documents get near 1 MiB:
// change events for documents that large may be dropped upstream).
// Compare: deleted flag, canonical encoded data (@cinderdb/backfill canonical.ts) and update time.
// A mismatch is "settled" when the Firestore side is older than `settleMs` (default 2 min); settled mismatches
// are repaired through applyEvents (same newer-wins rule, source "reconcile"), unsettled ones only counted.
// A document missing in Firestore but live in docstore is repaired with a tombstone at the read time.
// A row only the Postgres side ever wrote (ownership.ts: no matching origin ledger row) that Firestore does not
// have is "postgres_only": counted, never tombstoned, not a mismatch.
// Repairs run only when the target's mode is "apply". In "observe" and "off" a pass compares and records mismatches
// (repaired = false) and writes nothing to docstore or the ledger.
// Counts only in logs and tables; never document data.

import type pg from "pg";
import { canonicalJson } from "@cinderdb/backfill/canonical";
import type { SourceDoc } from "@cinderdb/backfill/types";
import { readModeFile, type CdcMode } from "./mode";
import { applyEvents, type ApplyCounts } from "./apply";
import type { CdcEvent } from "./event-decode";
import { COPY_ALL, Exclusions, type PathRules } from "./rules";
import { ensureCdcSchema } from "./schema";
import { firestoreOrigin } from "./ownership";

export type Fetcher = (paths: string[]) => Promise<Map<string, SourceDoc>>;

export interface ReconcileOptions {
  pool: pg.Pool;
  fetch: Fetcher;
  random?: number;
  recent?: number;
  largeGroups?: string[];
  settleMs?: number;
  repair?: boolean;
  /** Mode; repairs only run in "apply". Default: readModeFile(modeFile, defaultMode). */
  mode?: CdcMode;
  modeFile?: string;
  defaultMode?: CdcMode;
  /** The target's path rules (default: copy everything). */
  rules?: PathRules;
  /** Explicit paths (tests, cutover checks): replaces the sampling. */
  paths?: string[];
  nowMicros?: () => number;
  /** Firestore database the fetcher reads and repairs target (default "(default)"). */
  database?: string;
}

export interface ReconcileReport {
  sampled: number;
  equal: number;
  mismatched: number;
  unsettled: number;
  repaired: number;
  /** Rows Firestore does not have that only the Postgres side wrote: left alone. */
  postgresOnly: number;
  byKind: Record<string, number>;
  byGroup: Record<string, number>;
  applyCounts?: ApplyCounts;
  /** The mode this pass ran under: observe and off only report. */
  mode: CdcMode;
}



export async function samplePaths(pool: pg.Pool, o: { random: number; recent: number; largeGroups: string[] }): Promise<string[]> {
  const out = new Set<string>();
  if (o.random > 0) {
    const r = await pool.query(`select path from docstore_docs tablesample system (0.05) where not deleted limit $1`, [o.random]);
    for (const x of r.rows) out.add(x.path);
  }
  if (o.recent > 0) {
    const r = await pool.query(`select path from cdc_ledger where applied_at > now() - interval '1 hour' order by random() limit $1`, [o.recent]);
    for (const x of r.rows) out.add(x.path);
  }
  if (o.largeGroups.length) {
    const r = await pool.query(
      `select l.path from cdc_ledger l join docstore_docs d using (path)
       where l.applied_at > now() - interval '1 hour' and d.coll_id = any($1::text[]) limit 500`,
      [o.largeGroups]
    );
    for (const x of r.rows) out.add(x.path);
  }
  return [...out];
}

function groupOf(path: string): string {
  const s = path.split("/");
  return s[s.length - 2] ?? "";
}

export async function runReconcile(o: ReconcileOptions): Promise<ReconcileReport> {
  await ensureCdcSchema(o.pool);
  const now = o.nowMicros ?? (() => Date.now() * 1000);
  const settle = (o.settleMs ?? 120_000) * 1000;
  const rules = o.rules ?? COPY_ALL;
  const exclusions = await Exclusions.load(o.pool, rules);
  const candidates = o.paths ?? (await samplePaths(o.pool, { random: o.random ?? 300, recent: o.recent ?? 100, largeGroups: o.largeGroups ?? [] }));
  const paths = candidates.filter((p) => !exclusions.reason(p) && rules.decide(p).decision === "keep");
  const mode = o.mode ?? readModeFile(o.modeFile, o.defaultMode ?? "off");
  const repair = mode === "apply" && o.repair !== false;
  const rep: ReconcileReport = { mode, sampled: paths.length, equal: 0, mismatched: 0, unsettled: 0, repaired: 0, postgresOnly: 0, byKind: {}, byGroup: {} };
  if (!paths.length) return rep;

  const fs = new Map<string, SourceDoc>();
  for (let i = 0; i < paths.length; i += 250) {
    const got = await o.fetch(paths.slice(i, i + 250));
    for (const [k, v] of got) fs.set(k, v);
  }
  const readAt = now();
  const ds = await o.pool.query(
    `select path, data, deleted, ((extract(epoch from update_time) * 1000000)::bigint)::text u from docstore_docs where path = any($1::text[])`,
    [paths]
  );
  const dsMap = new Map<string, { data: unknown; deleted: boolean; u: number }>();
  for (const r of ds.rows) dsMap.set(r.path, { data: r.data, deleted: r.deleted, u: Number(r.u) });

  const goneInFs = paths.filter((p) => !fs.has(p) && dsMap.get(p) && !dsMap.get(p)!.deleted);
  const origin = await firestoreOrigin(o.pool, goneInFs);

  const repairs: CdcEvent[] = [];
  const mism: { path: string; kind: string; fsUs: number | null; dsUs: number | null; settled: boolean }[] = [];
  for (const p of paths) {
    const f = fs.get(p);
    const d = dsMap.get(p);
    let kind: string | null = null;
    if (f && (!d || d.deleted)) kind = d ? "deleted_flag" : "missing_in_docstore";
    else if (!f && d && !d.deleted) kind = "missing_in_firestore";
    else if (f && d && canonicalJson(f.data) !== canonicalJson(d.data)) kind = "data";
    if (!kind) {
      rep.equal++;
      continue;
    }
    if (kind === "missing_in_firestore" && !origin.has(p)) {
      rep.postgresOnly++;
      continue;
    }
    const fsUs = f?.updateMicros ?? null;
    const settled = f ? readAt - (fsUs ?? 0) > settle : readAt - (d?.u ?? 0) > settle;
    mism.push({ path: p, kind, fsUs, dsUs: d?.u ?? null, settled });
    if (!settled) {
      rep.unsettled++;
      continue;
    }
    rep.mismatched++;
    rep.byKind[kind] = (rep.byKind[kind] ?? 0) + 1;
    rep.byGroup[groupOf(p)] = (rep.byGroup[groupOf(p)] ?? 0) + 1;
    if (f) repairs.push({ id: `${p}@${fsUs}`, path: p, kind: "upsert", srcMicros: fsUs!, createMicros: f.createMicros, data: f.data, database: o.database ?? "(default)" });
    else repairs.push({ id: `${p}@del${readAt}`, path: p, kind: "delete", srcMicros: readAt, database: o.database ?? "(default)" });
  }

  if (repairs.length && repair) {
    const c = await o.pool.connect();
    try {
      const r = await applyEvents(c, repairs, { exclusions, rules, mode: "apply", source: "reconcile", database: o.database });
      rep.repaired = r.counts.applied;
      rep.applyCounts = r.counts;
    } finally {
      c.release();
    }
  }
  for (const m of mism) {
    if (!m.settled) continue;
    await o.pool.query(
      `insert into cdc_reconcile_mismatches (path, kind, firestore_us, docstore_us, repaired) values ($1, $2, $3, $4, $5)`,
      [m.path, m.kind, m.fsUs, m.dsUs, repair]
    );
  }
  await o.pool.query(
    `insert into cdc_reconcile_runs (sampled, equal, mismatched, unsettled, repaired, by_group) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [rep.sampled, rep.equal, rep.mismatched, rep.unsettled, rep.repaired, JSON.stringify(rep.byGroup)]
  );
  return rep;
}
