// Which docstore rows came from Firestore, and which only the Postgres side ever wrote.
//
// A row has Firestore origin when its origin ledger row matches it (cdc_ledger.row_version = version: the last
// write was @cinderdb/backfill's load or this live copy), or it has version 1 (a bulk load without the realtime
// triggers). Every other row was last written by the Postgres side (your app through @cinderdb/admin, a script,
// test data).
//
// Why it matters in apply mode:
// - reconcile and existcheck sample docstore rows and compare them with Firestore. A row Firestore never had looks
//   like "missing in Firestore" / "gone", and a repair would tombstone it. Both checks therefore only repair rows
//   with Firestore origin; the rest are counted as postgres_only and left alone.
// - Live-copy events still win over a Postgres-side edit of a mirrored path (Firestore is the authority until the fence), but
//   apply.ts first copies the overwritten Postgres-side row into cdc_overwritten, so nothing the Postgres side wrote is lost.
//
// audit(): the pre-switch report of what apply would touch. Paths and counts only, never document data.

import type pg from "pg";
import type { ExistsFn } from "./existcheck";
import { COPY_ALL, Exclusions, type PathRules } from "./rules";

/** SQL predicate: row `d` (docstore_docs) has Firestore origin; `l` is the left-joined cdc_ledger row. */
export const FIRESTORE_ORIGIN = (d = "d", l = "l") => `(${d}.version = 1 or coalesce(${l}.row_version = ${d}.version, false))`;

/** The subset of `paths` whose docstore row has Firestore origin (missing rows are not included). */
export async function firestoreOrigin(q: pg.Pool | pg.PoolClient, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const r = await q.query(
    `select d.path from docstore_docs d left join cdc_ledger l on l.path = d.path where d.path = any($1::text[]) and ${FIRESTORE_ORIGIN()}`,
    [paths]
  );
  return new Set(r.rows.map((x) => x.path as string));
}

export type PostgresRowClass =
  /** The live copy never writes it (protected paths, cdc_protected_paths). */
  | "excluded"
  /** Rules drop or hold it, the live copy never writes it. */
  | "not_mirrored"
  /** Firestore has the document: the next event or reconcile repair replaces the row (copied to cdc_overwritten first). */
  | "mirrored_will_be_replaced"
  /** Firestore does not have it: no event ever targets it, reconcile and existcheck leave it alone. */
  | "postgres_only";

export interface AuditReport {
  rows: number;
  byClass: Record<PostgresRowClass, number>;
  byClassRoot: Record<string, number>;
  /** Up to `samplePerClass` paths per class (paths only). */
  samples: Partial<Record<PostgresRowClass, string[]>>;
  firestoreChecked: number;
}

/**
 * Classify every row without Firestore origin. `exists` (names-only Firestore batchGet) is called only for rows
 * the live copy could write (not excluded, rules keep), at most 100 paths per call.
 */
export async function audit(pool: pg.Pool, exists: ExistsFn, o: { samplePerClass?: number; rules?: PathRules } = {}): Promise<AuditReport> {
  const rules = o.rules ?? COPY_ALL;
  const ex = await Exclusions.load(pool, rules);
  const r = await pool.query(`select d.path from docstore_docs d left join cdc_ledger l on l.path = d.path where not ${FIRESTORE_ORIGIN()} order by d.path`);
  const rep: AuditReport = {
    rows: r.rowCount ?? 0,
    byClass: { excluded: 0, not_mirrored: 0, mirrored_will_be_replaced: 0, postgres_only: 0 },
    byClassRoot: {},
    samples: {},
    firestoreChecked: 0,
  };
  const k = o.samplePerClass ?? 5;
  const add = (path: string, c: PostgresRowClass) => {
    rep.byClass[c]++;
    const key = `${c}:${path.split("/")[0]}`;
    rep.byClassRoot[key] = (rep.byClassRoot[key] ?? 0) + 1;
    const s = (rep.samples[c] ??= []);
    if (s.length < k) s.push(path);
  };
  const toCheck: string[] = [];
  for (const { path } of r.rows as { path: string }[]) {
    if (ex.reason(path)) add(path, "excluded");
    else if (rules.decide(path).decision !== "keep") add(path, "not_mirrored");
    else toCheck.push(path);
  }
  for (let i = 0; i < toCheck.length; i += 100) {
    const chunk = toCheck.slice(i, i + 100);
    const found = await exists(chunk);
    rep.firestoreChecked += chunk.length;
    for (const p of chunk) add(p, found.has(p) ? "mirrored_will_be_replaced" : "postgres_only");
  }
  return rep;
}
