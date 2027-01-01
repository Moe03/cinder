// Path-level delivery check without audit logs (read-only on Firestore).
//
// Lists the documents of one collection whose numeric time field (epoch ms, e.g. users.lastModified; or epoch
// seconds with unit "s") falls in [from, to), selecting only that field (no document data is read or printed).
// Every such document whose Firestore updateTime is also in the window was written in the window, so its last
// write must be in cdc_received_events with the same path and src_us = updateTime (microseconds). Reports counts
// and the paths of documents with no matching event.
//
//   cinder-sync sweep --target main --coll users --field lastModified --from 2026-01-08T15:40:00Z --to 2026-01-08T16:10:00Z
//   cinder-sync sweep --coll messages --field ts --unit s --parents-file parents.txt --from .. --to ..
//     (subcollections: one collection-scope query per parent document path listed in the file, e.g. rooms/<id>)
//
// Run it at least a few minutes after --to so in-flight events have arrived. The received log must have been
// running for the whole window. Writes that do not touch the field are not seen (the sweep only measures
// delivery for the writes it finds), and deletes cannot be swept.

import type pg from "pg";
import { rfc3339Micros } from "./event-decode";
import { refPath, type FirestoreRest } from "./firestore-rest";
export interface SweepDoc {
  path: string;
  updateMicros: number;
}

export interface SweepReport {
  coll: string;
  field: string;
  from: string;
  to: string;
  listed: number; // field in window
  writtenInWindow: number; // and updateTime in window
  matched: number; // an event with the same path and src_us
  newerEventOnly: number; // events for the path, none with this src_us (should be 0)
  missing: number; // no event for the path in the window at all
  eventsForColl: number; // received events for top-level docs of this collection with src in the window
  missingIds: { path: string; updateTime: string }[];
}

/**
 * Compare listed documents with the received log. Separate from the Firestore read so it can be tested.
 * `coll` is the collection path: "users" or "rooms/<id>/messages" (eventsForColl counts its direct docs).
 */
export async function compareWithReceived(pool: pg.Pool, coll: string, fromUs: number, toUs: number, docs: SweepDoc[]): Promise<Omit<SweepReport, "field" | "from" | "to" | "listed">> {
  const inWin = docs.filter((d) => d.updateMicros >= fromUs && d.updateMicros < toUs);
  const paths = inWin.map((d) => d.path);
  const ev = await pool.query(
    `select path, src_us::text s from cdc_received_events where path = any($1::text[]) and src_us >= $2::bigint and src_us < $3::bigint + 600000000`,
    [paths, fromUs, toUs]
  );
  const byPath = new Map<string, Set<number>>();
  for (const r of ev.rows) {
    let s = byPath.get(r.path);
    if (!s) byPath.set(r.path, (s = new Set()));
    s.add(Number(r.s));
  }
  const rep = { coll, writtenInWindow: inWin.length, matched: 0, newerEventOnly: 0, missing: 0, eventsForColl: 0, missingIds: [] as { path: string; updateTime: string }[] };
  for (const d of inWin) {
    const s = byPath.get(d.path);
    if (s?.has(d.updateMicros)) rep.matched++;
    else if (s?.size) rep.newerEventOnly++;
    else {
      rep.missing++;
      rep.missingIds.push({ path: d.path, updateTime: new Date(d.updateMicros / 1000).toISOString() });
    }
  }
  const c = await pool.query(
    `select count(*)::int n from cdc_received_events where path like $1 and path not like $2 and src_us >= $3::bigint and src_us < $4::bigint`,
    [`${coll}/%`, `${coll}/%/%`, fromUs, toUs]
  );
  rep.eventsForColl = c.rows[0].n;
  return rep;
}

export async function listByField(fs: FirestoreRest, parent: string | null, coll: string, field: string, fromMs: number, toMs: number, unit: "ms" | "s"): Promise<SweepDoc[]> {
  // seconds fields: [floor(from), ceil(to)) in seconds; the updateTime check below keeps the exact window
  const lo = unit === "s" ? Math.floor(fromMs / 1000) : fromMs;
  const hi = unit === "s" ? Math.ceil(toMs / 1000) : toMs;
  const out: SweepDoc[] = [];
  let cursor: any[] | null = null;
  for (;;) {
    const q: any = {
      from: [{ collectionId: coll }],
      select: { fields: [{ fieldPath: field }] },
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: field }, op: "GREATER_THAN_OR_EQUAL", value: { integerValue: String(lo) } } },
            { fieldFilter: { field: { fieldPath: field }, op: "LESS_THAN", value: { integerValue: String(hi) } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: field }, direction: "ASCENDING" }, { field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
      limit: 500,
    };
    if (cursor) q.startAt = { values: cursor, before: false };
    const docs = await fs.runQuery(parent, q);
    for (const d of docs) out.push({ path: refPath(d.name), updateMicros: rfc3339Micros(d.updateTime) });
    if (docs.length < 500) break;
    const last = docs[docs.length - 1];
    cursor = [last.fields[field], { referenceValue: last.name }];
  }
  return out;
}

export interface SweepOptions {
  pool: pg.Pool;
  fs: FirestoreRest;
  coll: string;
  field: string;
  /** ISO times. */
  from: string;
  to: string;
  unit?: "ms" | "s";
  /** Parent document paths for a subcollection (default: the top-level collection). */
  parents?: string[];
  /** Refuse windows that ended less than this long ago (default 2 minutes). */
  settleMs?: number;
}

export async function runSweep(o: SweepOptions): Promise<SweepReport & { parents: number }> {
  const unit = o.unit ?? "ms";
  if (unit !== "ms" && unit !== "s") throw new Error("unit must be ms or s");
  const fromMs = Date.parse(o.from);
  const toMs = Date.parse(o.to);
  if (!(toMs > fromMs)) throw new Error("bad window: --to must be after --from");
  if (Date.now() < toMs + (o.settleMs ?? 120_000)) throw new Error("window not settled: run at least 2 minutes after --to");
  const parents: (string | null)[] = o.parents?.length ? o.parents : [null];
  const total = { listed: 0, writtenInWindow: 0, matched: 0, newerEventOnly: 0, missing: 0, eventsForColl: 0, missingIds: [] as SweepReport["missingIds"] };
  for (const parent of parents) {
    const docs = await listByField(o.fs, parent, o.coll, o.field, fromMs, toMs, unit);
    const r = await compareWithReceived(o.pool, parent ? `${parent}/${o.coll}` : o.coll, fromMs * 1000, toMs * 1000, docs);
    total.listed += docs.length;
    for (const k of ["writtenInWindow", "matched", "newerEventOnly", "missing", "eventsForColl"] as const) total[k] += r[k];
    total.missingIds.push(...r.missingIds);
  }
  return { coll: o.coll, field: o.field, from: o.from, to: o.to, parents: parents.length, ...total };
}
