// Reads in dual mode: per-collection routing to docstore ("flipped" collections) and shadow reads.
//
// A flipped read still looks exactly like a firebase-admin read to the caller: we run the query on
// docstore and build REAL firebase-admin snapshot objects from the result (real DocumentReference with
// the caller's converter, real Timestamps, instanceof checks pass). If docstore fails or the query
// cannot be translated, the read falls back to Firestore and is logged.
//
// Transaction reads (t.get / t.getAll) always stay on Firestore while it is the write source of truth;
// they do not pass through these hooks.

import { realFirestore } from "../real/firestore";
import { realAdmin } from "../real/index";
import { docstoreFor, type DocstoreHandle } from "./docstore";
import { canonicalString, diffFields, exactData, exactFields, toTarget, toTargetAggregateField, toTargetFieldPath, toTargetTimestamp, type Target } from "./convert";
import { getConfig, readSourceFor, rootCollection } from "./config";
import { log, originals, stats } from "./state";

const OPS: Record<string, string> = {
  LESS_THAN: "<",
  LESS_THAN_OR_EQUAL: "<=",
  EQUAL: "==",
  NOT_EQUAL: "!=",
  GREATER_THAN: ">",
  GREATER_THAN_OR_EQUAL: ">=",
  ARRAY_CONTAINS: "array-contains",
  IN: "in",
  NOT_IN: "not-in",
  ARRAY_CONTAINS_ANY: "array-contains-any",
};

class Untranslatable extends Error {}

// ---------- routing keys ----------

export function queryCollectionKey(query: any): string {
  const o = query._queryOptions;
  if (o.allDescendants) return o.collectionId;
  const parent: string = o.parentPath.relativeName;
  return rootCollection(parent ? `${parent}/${o.collectionId}` : o.collectionId);
}

export function querySource(query: any): "firestore" | "postgres" {
  return readSourceFor(query.firestore.databaseId, queryCollectionKey(query));
}

export function refsSource(db: any, refs: any[]): "firestore" | "postgres" {
  const c = getConfig();
  if (refs.length === 0) return "firestore";
  return refs.every((r) => readSourceFor(db.databaseId, rootCollection(r.path), c) === "postgres") ? "postgres" : "firestore";
}

// ---------- real query -> docstore query ----------

function filterToTarget(f: any, h: DocstoreHandle): any {
  const F = h.mod.Filter;
  if (Array.isArray(f.filters)) {
    const subs = f.filters.map((x: any) => filterToTarget(x, h));
    return f.operator === "OR" ? F.or(...subs) : F.and(...subs);
  }
  const op = OPS[f.op];
  if (!op) throw new Untranslatable(`operator ${f.op}`);
  return F.where(toTargetFieldPath(f.field, h.mod), op, toTarget(f.value, h));
}

/** Translate a real firebase-admin Query into the same query on docstore. Throws Untranslatable. */
export function translateQuery(query: any, h: DocstoreHandle): any {
  const o = query._queryOptions;
  if (o.kindless) throw new Untranslatable("kindless query");
  const ser = query.firestore._serializer;
  const parent: string = o.parentPath.relativeName;
  let q: any;
  if (o.allDescendants) {
    if (parent) throw new Untranslatable("collection group scoped under a document");
    q = h.db.collectionGroup(o.collectionId);
  } else {
    q = h.db.collection(parent ? `${parent}/${o.collectionId}` : o.collectionId);
  }
  for (const f of o.filters ?? []) q = q.where(filterToTarget(f, h));
  for (const ord of o.fieldOrders ?? []) q = q.orderBy(toTargetFieldPath(ord.field, h.mod), ord.direction === "DESCENDING" ? "desc" : "asc");
  const cursor = (c: any) => c.values.map((v: any) => toTarget(ser.decodeValue(v), h));
  if (o.startAt) q = o.startAt.before ? q.startAt(...cursor(o.startAt)) : q.startAfter(...cursor(o.startAt));
  if (o.endAt) q = o.endAt.before ? q.endBefore(...cursor(o.endAt)) : q.endAt(...cursor(o.endAt));
  if (o.limit !== undefined) q = o.limitType === 1 ? q.limitToLast(o.limit) : q.limit(o.limit);
  if (o.offset !== undefined) q = q.offset(o.offset);
  if (o.projection?.fields) q = q.select(...o.projection.fields.map((f: any) => f.fieldPath));
  return q;
}

// ---------- docstore snapshot -> real snapshot ----------

function realTarget(realDb: any): Target {
  return { mod: realFirestore() as any, db: realDb };
}

export function toRealDocSnapshot(realRef: any, ds: any, asQueryDoc = false): any {
  const R: any = realFirestore();
  const t = realTarget(realRef.firestore);
  const readTime = ds.readTime ? toTargetTimestamp(ds.readTime, t.mod) : R.Timestamp.now();
  if (!ds.exists) return new R.DocumentSnapshot(realRef, undefined, readTime, undefined, undefined);
  const fields = realRef.firestore._serializer.encodeFields(toTarget(exactData(ds), t));
  const Cls = asQueryDoc ? R.QueryDocumentSnapshot : R.DocumentSnapshot;
  return new Cls(realRef, fields, readTime, toTargetTimestamp(ds.createTime, t.mod), toTargetTimestamp(ds.updateTime, t.mod));
}

function realRefFor(query: any, path: string): any {
  const ref = query.firestore.doc(path);
  const conv = query._queryOptions.converter;
  return conv ? ref.withConverter(conv) : ref;
}

/** DocumentChange is not exported by firebase-admin/firestore, only by the admin.firestore namespace. */
function documentChangeClass(): any {
  return (realFirestore() as any).DocumentChange ?? (realAdmin() as any).firestore.DocumentChange;
}

export function toRealQuerySnapshot(query: any, qs: any, changes?: any[]): any {
  const R: any = realFirestore();
  const DocumentChange = documentChangeClass();
  const t = realTarget(query.firestore);
  const docs = qs.docs.map((d: any) => toRealDocSnapshot(realRefFor(query, d.ref.path), d, true));
  const byPath = new Map<string, any>(docs.map((d: any) => [d.ref.path, d]));
  const readTime = qs.readTime ? toTargetTimestamp(qs.readTime, t.mod) : R.Timestamp.now();
  const realChanges = changes
    ? changes.map((c: any) => new DocumentChange(c.type, byPath.get(c.doc.ref.path) ?? toRealDocSnapshot(realRefFor(query, c.doc.ref.path), c.doc, true), c.oldIndex, c.newIndex))
    : docs.map((d: any, i: number) => new DocumentChange("added", d, -1, i));
  return new R.QuerySnapshot(query, readTime, docs.length, () => docs, () => realChanges);
}

// ---------- routed reads ----------

export async function routedGetAll(realDb: any, args: any[]): Promise<any[]> {
  const h = docstoreFor(realDb.databaseId);
  const refs = args.filter((a) => a && typeof a.path === "string" && typeof a.collection === "function");
  const opts = args.find((a) => a && !(typeof a.path === "string") && Array.isArray(a.fieldMask));
  const targetArgs: any[] = refs.map((r) => h.db.doc(r.path));
  if (opts) targetArgs.push({ fieldMask: opts.fieldMask.map((f: any) => (typeof f === "string" ? f : toTargetFieldPath(f, h.mod))) });
  const snaps = await h.db.getAll(...targetArgs);
  return snaps.map((s: any, i: number) => toRealDocSnapshot(refs[i], s));
}

export async function routedQueryGet(query: any): Promise<any> {
  const h = docstoreFor(query.firestore.databaseId);
  const qs = await translateQuery(query, h).get();
  return toRealQuerySnapshot(query, qs);
}

/**
 * firebase-admin does not export AggregateQuerySnapshot at runtime. Use the real class from the module
 * cache when it can be found next to the loaded Firestore SDK, else an equivalent object.
 */
class SwitchAggregateQuerySnapshot {
  constructor(
    private readonly _query: any,
    private readonly _readTime: any,
    private readonly _data: Record<string, any>
  ) {}
  get query() {
    return this._query;
  }
  get readTime() {
    return this._readTime;
  }
  data() {
    return { ...this._data };
  }
  isEqual(other: any) {
    return other === this || (!!other && this._query.isEqual?.(other.query) && JSON.stringify(this._data) === JSON.stringify(other.data?.()));
  }
}

let aggSnapCls: any = null;
function aggregateSnapshotClass(): any {
  if (aggSnapCls) return aggSnapCls;
  try {
    const cache = typeof require !== "undefined" ? (require as any).cache : null;
    if (cache) {
      for (const k of Object.keys(cache)) {
        if (k.endsWith("/@google-cloud/firestore/build/src/reference/aggregate-query-snapshot.js")) {
          const cls = cache[k]?.exports?.AggregateQuerySnapshot;
          if (typeof cls === "function") {
            aggSnapCls = cls;
            return cls;
          }
        }
      }
    }
  } catch {
    // fall through
  }
  aggSnapCls = SwitchAggregateQuerySnapshot;
  return aggSnapCls;
}

export async function routedAggregateGet(aggQuery: any): Promise<any> {
  const R: any = realFirestore();
  const h = docstoreFor(aggQuery._query.firestore.databaseId);
  const spec: Record<string, any> = {};
  for (const [alias, f] of Object.entries(aggQuery._aggregates)) spec[alias] = toTargetAggregateField(f, h.mod);
  const snap = await translateQuery(aggQuery._query, h).aggregate(spec).get();
  const readTime = snap.readTime ? toTargetTimestamp(snap.readTime, R) : R.Timestamp.now();
  const Cls = aggregateSnapshotClass();
  return new Cls(aggQuery, readTime, snap.data());
}

function observer(args: any[]): { next: (s: any) => void; error: (e: Error) => void } {
  const [a, b] = args;
  if (typeof a === "function") return { next: a, error: typeof b === "function" ? b : (e) => console.error(e) };
  if (a && typeof a.next === "function") return { next: (s) => a.next(s), error: (e) => (a.error ? a.error(e) : console.error(e)) };
  throw new Error("onSnapshot() requires an onNext callback");
}

export function routedDocOnSnapshot(realRef: any, args: any[]): () => void {
  const o = observer(args);
  const h = docstoreFor(realRef.firestore.databaseId);
  return h.db.doc(realRef.path).onSnapshot(
    (s: any) => o.next(toRealDocSnapshot(realRef, s)),
    (e: Error) => o.error(e)
  );
}

export function routedQueryOnSnapshot(query: any, args: any[]): () => void {
  const o = observer(args);
  const h = docstoreFor(query.firestore.databaseId);
  return translateQuery(query, h).onSnapshot(
    (qs: any) => o.next(toRealQuerySnapshot(query, qs, typeof qs.docChanges === "function" ? qs.docChanges() : undefined)),
    (e: Error) => o.error(e)
  );
}

/** Run a routed read; on any docstore error fall back to Firestore and log it. */
export async function withFallback<T>(kind: string, detail: Record<string, unknown>, routed: () => Promise<T>, firestore: () => Promise<T>): Promise<T> {
  stats.routedReads++;
  try {
    return await routed();
  } catch (e) {
    stats.routedReadFallbacks++;
    log("route", { msg: "docstore read failed, served from Firestore", kind, ...detail, error: (e as Error).message, untranslatable: e instanceof Untranslatable });
    return firestore();
  }
}

// ---------- shadow reads ----------

function sampled(): boolean {
  const r = getConfig().shadowReadRate;
  return r > 0 && Math.random() < r;
}

// A compared document: JSON [path, canonical data string or null when missing]. Compared as strings; parsed back
// only to describe a mismatch.
function key(path: string, data: any | undefined): string {
  return JSON.stringify([path, data === undefined ? null : canonicalString(data)]);
}

function docKey(s: any): string {
  return key(s.ref.path, s.exists ? exactData(s) : undefined);
}

/**
 * What a mismatch log line says about the documents that differ: paths and the names of the top-level fields that
 * differ, never values (documents hold emails, phone numbers, tokens). CINDER_SHADOW_LOG_VALUES=1 adds the
 * canonical documents of both sides, for debugging on a machine whose logs may hold them.
 */
export function describeMismatch(a: string[], b: string[]): Record<string, unknown> {
  const parse = (xs: string[]) => new Map(xs.map((x) => JSON.parse(x) as [string, string | null]));
  const fa = parse(a.filter((x) => !b.includes(x)));
  const fb = parse(b.filter((x) => !a.includes(x)));
  const paths = [...new Set([...fa.keys(), ...fb.keys()])].sort();
  const differences = paths.slice(0, 5).map((path) => {
    const x = fa.get(path);
    const y = fb.get(path);
    if (x === undefined || x === null) return { path, only: y === undefined || y === null ? "neither" : "docstore" };
    if (y === undefined || y === null) return { path, only: "firestore" };
    return { path, fields: diffFields(JSON.parse(x), JSON.parse(y)).slice(0, 20) };
  });
  const out: Record<string, unknown> = { differing: paths.length, differences };
  if (process.env.CINDER_SHADOW_LOG_VALUES === "1") {
    out.onlyFirestore = [...fa.entries()].slice(0, 5);
    out.onlyDocstore = [...fb.entries()].slice(0, 5);
  }
  return out;
}

// Summary line: shadow reads are silent when everything matches, so without it nobody can tell they ran.
// Logged after the first finished comparison, then at most every shadowSummaryMs while new comparisons
// finish, and once when the process exits (with the comparisons still in flight).
let lastSummaryAt = 0;
let lastSummaryCompared = -1;
let exitHooked = false;
const shadowInflight = new Set<Promise<void>>();

export function shadowSummary(): Record<string, unknown> {
  return {
    msg: "summary",
    rate: getConfig().shadowReadRate,
    sampled: stats.shadowReads,
    compared: stats.shadowCompared,
    mismatches: stats.shadowMismatches,
    failed: stats.shadowFailures,
    pending: shadowInflight.size,
  };
}

function logSummary(): void {
  lastSummaryAt = Date.now();
  lastSummaryCompared = stats.shadowCompared + stats.shadowFailures;
  log("shadow", shadowSummary());
}

function maybeSummary(): void {
  const every = getConfig().shadowSummaryMs;
  if (!every) return;
  const done = stats.shadowCompared + stats.shadowFailures;
  if (done === lastSummaryCompared) return;
  if (lastSummaryCompared < 0 || Date.now() - lastSummaryAt >= every) logSummary();
}

function hookExit(): void {
  if (exitHooked || typeof process === "undefined" || typeof process.on !== "function") return;
  exitHooked = true;
  process.on("exit", () => {
    const done = stats.shadowCompared + stats.shadowFailures;
    if (getConfig().shadowSummaryMs && stats.shadowReads > 0 && (done !== lastSummaryCompared || shadowInflight.size > 0)) logSummary();
  });
}

/** Reset the summary state (tests). */
export function resetShadowSummary(): void {
  lastSummaryAt = 0;
  lastSummaryCompared = -1;
}

/** Wait until every shadow comparison started so far has finished (tests, graceful shutdown). */
export async function flushShadowReads(): Promise<void> {
  while (shadowInflight.size) await Promise.allSettled([...shadowInflight]);
}

function compareTwice(kind: string, detail: Record<string, unknown>, real: () => Promise<string[]>, doc: () => Promise<string[]>, first: string[]): void {
  stats.shadowReads++;
  hookExit();
  const p = compareOnce(kind, detail, real, doc, first).finally(() => {
    shadowInflight.delete(p);
    maybeSummary();
  });
  shadowInflight.add(p);
}

async function compareOnce(kind: string, detail: Record<string, unknown>, real: () => Promise<string[]>, doc: () => Promise<string[]>, first: string[]): Promise<void> {
  try {
    let a = first;
    let b = await doc();
    if (a.join("\n") === b.join("\n")) {
      stats.shadowCompared++;
      return;
    }
    // A concurrent write may be mid-mirror: look once more before reporting.
    await new Promise((r) => setTimeout(r, 300));
    [a, b] = await Promise.all([real(), doc()]);
    stats.shadowCompared++;
    if (a.join("\n") === b.join("\n")) return;
    stats.shadowMismatches++;
    log("shadow", { msg: "mismatch", kind, ...detail, firestoreCount: a.length, docstoreCount: b.length, ...describeMismatch(a, b) });
  } catch (e) {
    stats.shadowFailures++;
    log("shadow", { msg: "shadow read failed", kind, ...detail, error: (e as Error).message });
  }
}

/** After a Firestore getAll/doc get, maybe compare with docstore in the background. */
export function maybeShadowGetAll(realDb: any, args: any[], result: any[]): void {
  if (!sampled()) return;
  const refs = args.filter((a) => a && typeof a.path === "string" && typeof a.collection === "function");
  const plain = refs.map((r) => realDb.doc(r.path));
  const real = async () => ((await originals.getAll!.apply(realDb, plain)) as any[]).map(docKey);
  const doc = async () => {
    const h = docstoreFor(realDb.databaseId);
    const snaps = await h.db.getAll(...plain.map((r) => h.db.doc(r.path)));
    return snaps.map(docKey);
  };
  let first: string[];
  try {
    first = result.map((s: any) => key(s.ref.path, s.exists ? plainData(s) : undefined));
  } catch {
    return;
  }
  compareTwice("get", { databaseId: realDb.databaseId, paths: refs.slice(0, 5).map((r) => r.path) }, real, doc, first);
}

/** The stored fields of a real snapshot, ignoring any converter (which may reshape data()). */
function plainData(s: any): any {
  const fields = s._fieldsProto;
  if (!fields) return s.data();
  const ser = s.ref.firestore._serializer;
  const out: Record<string, any> = {};
  for (const k of Object.keys(fields)) out[k] = ser.decodeValue(fields[k]);
  return exactFields(out, fields);
}

export function maybeShadowQuery(query: any, result: any): void {
  if (!sampled()) return;
  const plainQuery = query._queryOptions.converter ? query.withConverter(null) : query;
  const real = async () => ((await originals.queryGet!.call(plainQuery)) as any).docs.map(docKey);
  const doc = async () => {
    const h = docstoreFor(query.firestore.databaseId);
    return ((await translateQuery(query, h).get()) as any).docs.map(docKey);
  };
  let first: string[];
  try {
    first = result.docs.map((d: any) => key(d.ref.path, plainData(d)));
  } catch {
    return;
  }
  compareTwice("query", { databaseId: query.firestore.databaseId, collection: queryCollectionKey(query) }, real, doc, first);
}
