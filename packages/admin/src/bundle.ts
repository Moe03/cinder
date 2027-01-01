// Firestore data bundles in firebase-admin's exact format: length-prefixed proto3 JSON elements (metadata first,
// then named queries, then document metadata and documents), proto fields in field-number order, int64 as strings,
// timestamps as {seconds, nanos} with zero parts left out. Loaded by the web SDK's loadBundle (Cinder's and Google's).

import { parseRfc3339, toTypedValue, type ResourceContext } from "@cinderdb/rest/firestore-json";

export interface BundleTime {
  seconds: number;
  nanoseconds: number;
}

/** A core filter (field filter or and/or composite) with values in the core encoding. */
export type BundleFilter = { field: string; op: string; value: unknown } | { op: "and" | "or"; filters: BundleFilter[] };

export interface BundleQueryState {
  parent: string;
  collectionId?: string;
  allDescendants: boolean;
  where: BundleFilter[];
  orderBy: { field: string; dir: "asc" | "desc" }[];
  limit?: number;
  limitToLast?: number;
  offset?: number;
  startAt?: unknown[];
  startAfter?: unknown[];
  endAt?: unknown[];
  endBefore?: unknown[];
  select?: string[];
}

export interface BundleDocument {
  path: string;
  readTime: BundleTime;
  /** null: the document does not exist. */
  rec: { data: Record<string, unknown>; createTime: BundleTime; updateTime: BundleTime } | null;
  queries: string[];
}

export interface BundleNamedQuery {
  name: string;
  state: BundleQueryState;
  readTime: BundleTime;
}

const OPS: Record<string, string> = {
  "<": "LESS_THAN",
  "<=": "LESS_THAN_OR_EQUAL",
  ">": "GREATER_THAN",
  ">=": "GREATER_THAN_OR_EQUAL",
  "==": "EQUAL",
  "!=": "NOT_EQUAL",
  "array-contains": "ARRAY_CONTAINS",
  in: "IN",
  "array-contains-any": "ARRAY_CONTAINS_ANY",
  "not-in": "NOT_IN",
};

/** Timestamp.toProto() of firebase-admin: zero parts are left out. */
export function protoTime(t: BundleTime): { seconds?: string; nanos?: number } {
  const o: { seconds?: string; nanos?: number } = {};
  if (t.seconds) o.seconds = String(t.seconds);
  if (t.nanoseconds) o.nanos = t.nanoseconds;
  return o;
}

/** REST typed JSON (what @cinderdb/rest produces) to proto3 JSON: null and timestamp values differ. */
function toProtoValue(tv: any): any {
  if ("nullValue" in tv) return { nullValue: "NULL_VALUE" };
  if ("timestampValue" in tv) {
    const ts = parseRfc3339(tv.timestampValue);
    // Values keep both parts, zeros included (verified against firebase-admin); only read times drop them.
    return { timestampValue: { seconds: String(ts.seconds), nanos: ts.nanos } };
  }
  if ("arrayValue" in tv) return tv.arrayValue.values ? { arrayValue: { values: tv.arrayValue.values.map(toProtoValue) } } : { arrayValue: {} };
  if ("mapValue" in tv) {
    if (!tv.mapValue.fields) return { mapValue: {} };
    const fields: Record<string, unknown> = {};
    for (const k of Object.keys(tv.mapValue.fields)) fields[k] = toProtoValue(tv.mapValue.fields[k]);
    return { mapValue: { fields } };
  }
  return tv;
}

export function bundleValue(v: unknown, ctx: ResourceContext): unknown {
  return toProtoValue(toTypedValue(v, ctx));
}

const isNaNValue = (v: unknown) => (typeof v === "number" && Number.isNaN(v)) || (v !== null && typeof v === "object" && (v as any).__t === "num" && (v as any).v === "NaN");

function filterProto(f: BundleFilter, ctx: ResourceContext): unknown {
  if ("filters" in f) {
    if (f.filters.length === 1) return filterProto(f.filters[0], ctx);
    return { compositeFilter: { op: f.op === "or" ? "OR" : "AND", filters: f.filters.map((x) => filterProto(x, ctx)) } };
  }
  const field = { fieldPath: f.field };
  if ((f.op === "==" || f.op === "!=") && isNaNValue(f.value)) return { unaryFilter: { op: f.op === "==" ? "IS_NAN" : "IS_NOT_NAN", field } };
  if ((f.op === "==" || f.op === "!=") && f.value === null) return { unaryFilter: { op: f.op === "==" ? "IS_NULL" : "IS_NOT_NULL", field } };
  return { fieldFilter: { field, op: OPS[f.op] ?? f.op, value: bundleValue(f.value, ctx) } };
}

function documentsPath(ctx: ResourceContext, path: string): string {
  const root = `projects/${ctx.projectId}/databases/${ctx.database}/documents`;
  return path ? `${root}/${path}` : root;
}

/** firebase-admin's Query._toBundledQuery(). */
export function bundledQuery(s: BundleQueryState, ctx: ResourceContext): Record<string, unknown> {
  const sq: Record<string, unknown> = {};
  if (s.select) sq.select = { fields: (s.select.length ? s.select : ["__name__"]).map((fieldPath) => ({ fieldPath })) };
  const from: Record<string, unknown> = {};
  from.collectionId = s.allDescendants ? s.collectionId : s.parent.slice(s.parent.lastIndexOf("/") + 1);
  if (s.allDescendants) from.allDescendants = true;
  sq.from = [from];
  if (s.where.length) sq.where = filterProto(s.where.length === 1 ? s.where[0] : { op: "and", filters: s.where }, ctx);
  if (s.orderBy.length) sq.orderBy = s.orderBy.map((o) => ({ field: { fieldPath: o.field }, direction: o.dir === "desc" ? "DESCENDING" : "ASCENDING" }));
  const lim = s.limitToLast ?? s.limit;
  if (lim) sq.limit = { value: lim };
  if (s.offset !== undefined) sq.offset = s.offset;
  const cursor = (values: unknown[], before: boolean) => (before ? { values: values.map((v) => bundleValue(v, ctx)), before: true } : { values: values.map((v) => bundleValue(v, ctx)) });
  if (s.startAt) sq.startAt = cursor(s.startAt, true);
  else if (s.startAfter) sq.startAt = cursor(s.startAfter, false);
  if (s.endAt) sq.endAt = cursor(s.endAt, false);
  else if (s.endBefore) sq.endAt = cursor(s.endBefore, true);
  const out: Record<string, unknown> = { parent: documentsPath(ctx, s.allDescendants ? s.parent : parentOf(s)), structuredQuery: sq };
  if (s.limitToLast !== undefined) out.limitType = "LAST";
  else if (s.limit !== undefined) out.limitType = "FIRST";
  return out;
}

/** The parent document of a collection query (the state's parent is the collection path). */
function parentOf(s: BundleQueryState): string {
  const i = s.parent.lastIndexOf("/");
  return i < 0 ? "" : s.parent.slice(0, i);
}

/** The document fields in proto3 JSON, as firebase-admin's DocumentSnapshot.toDocumentProto(). */
function documentProto(path: string, rec: NonNullable<BundleDocument["rec"]>, ctx: ResourceContext): Record<string, unknown> {
  const out: Record<string, unknown> = { name: documentsPath(ctx, path) };
  const tv = bundleValue(rec.data, ctx) as { mapValue: { fields?: Record<string, unknown> } };
  if (tv.mapValue.fields) out.fields = tv.mapValue.fields;
  out.createTime = protoTime(rec.createTime);
  out.updateTime = protoTime(rec.updateTime);
  return out;
}

const encoder = new TextEncoder();

function element(e: unknown): Uint8Array {
  const body = encoder.encode(JSON.stringify(e));
  const head = encoder.encode(String(body.length));
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const later = (a: BundleTime, b: BundleTime) => a.seconds > b.seconds || (a.seconds === b.seconds && a.nanoseconds > b.nanoseconds);

/** The bundle bytes, exactly as firebase-admin's BundleBuilder.build() lays them out. */
export function encodeBundle(id: string, queries: BundleNamedQuery[], documents: BundleDocument[], ctx: ResourceContext): Uint8Array {
  let latest: BundleTime = { seconds: 0, nanoseconds: 0 };
  const parts: Uint8Array[] = [];
  for (const q of queries) {
    if (later(q.readTime, latest)) latest = q.readTime;
    parts.push(element({ namedQuery: { name: q.name, bundledQuery: bundledQuery(q.state, ctx), readTime: protoTime(q.readTime) } }));
  }
  for (const d of documents) {
    if (later(d.readTime, latest)) latest = d.readTime;
    const meta: Record<string, unknown> = { name: documentsPath(ctx, d.path), readTime: protoTime(d.readTime), exists: !!d.rec };
    if (d.queries.length) meta.queries = d.queries;
    parts.push(element({ documentMetadata: meta }));
    if (d.rec) parts.push(element({ document: documentProto(d.path, d.rec, ctx) }));
  }
  const body = concat(parts);
  const metadata = { id, createTime: protoTime(latest), version: 1, totalDocuments: documents.length, totalBytes: String(body.length) };
  return concat([element({ metadata }), body]);
}

