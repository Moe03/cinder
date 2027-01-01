// Query state, the wire QuerySpec (docs/PROTOCOL.md "Query model") and an in-memory matcher
// with Firestore semantics. The matcher drives latency compensation: local writes are
// shown in live queries before the server answers.

import { invalidArgument } from "./errors";
import {
  DocData,
  canonicalField,
  compareValues,
  comparePaths,
  encodeValue,
  getField,
  isRefLike,
  parseCanonicalField,
  decodeValue,
  typeOrder,
  valuesEqual,
} from "./values";

export type FilterOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not-in"
  | "array-contains"
  | "array-contains-any";

export const KEY_FIELD = "__name__";

export type LFieldFilter = { kind: "field"; field: string[]; op: FilterOp; value: unknown };
export type LCompositeFilter = { kind: "composite"; op: "and" | "or"; filters: LFilter[] };
export type LFilter = LFieldFilter | LCompositeFilter;

export interface OrderSpec {
  field: string[];
  dir: "asc" | "desc";
}

export interface Bound {
  values: unknown[];
  inclusive: boolean;
}

export interface QueryState {
  path: string; // collection path, or '' / a prefix for collectionGroup
  collectionGroup?: string;
  filters: LFilter[];
  orderBy: OrderSpec[];
  limit?: number;
  limitType: "F" | "L";
  start?: Bound;
  end?: Bound;
}

// Wire types from the contract.
export type WireFieldFilter = { field: string; op: FilterOp; value: unknown };
export type WireCompositeFilter = { op: "and" | "or"; filters: WireFilter[] };
export type WireFilter = WireFieldFilter | WireCompositeFilter;
export interface QuerySpec {
  parent: string;
  collectionId?: string;
  allDescendants?: boolean;
  where: WireFilter[];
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

const INEQUALITY: ReadonlySet<FilterOp> = new Set<FilterOp>(["<", "<=", ">", ">=", "!=", "not-in"]);

export function isKey(field: string[]): boolean {
  return field.length === 1 && field[0] === KEY_FIELD;
}

function flatten(filters: LFilter[], out: LFieldFilter[] = []): LFieldFilter[] {
  for (const f of filters) {
    if (f.kind === "field") out.push(f);
    else flatten(f.filters, out);
  }
  return out;
}

/** Explicit orderBy plus the implicit ones Firestore adds (inequality fields, then __name__). */
export function normalizedOrderBy(q: QueryState): OrderSpec[] {
  const result = [...q.orderBy];
  const seen = new Set(result.map((o) => canonicalField(o.field)));
  const lastDir = result.length > 0 ? result[result.length - 1].dir : "asc";
  const ineq = new Map<string, string[]>();
  for (const f of flatten(q.filters)) {
    if (INEQUALITY.has(f.op)) ineq.set(canonicalField(f.field), f.field);
  }
  const ineqSorted = [...ineq.values()].sort((a, b) => compareFieldPaths(a, b));
  for (const f of ineqSorted) {
    const c = canonicalField(f);
    if (!seen.has(c) && !isKey(f)) {
      result.push({ field: f, dir: lastDir });
      seen.add(c);
    }
  }
  if (!seen.has(KEY_FIELD)) result.push({ field: [KEY_FIELD], dir: lastDir });
  return result;
}

function compareFieldPaths(a: string[], b: string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

// ---------------------------------------------------------------------------
// Wire spec
// ---------------------------------------------------------------------------

const ENC = { fn: "where", allowSentinels: false, allowDelete: false, ignoreUndefined: false };

function filterToWire(f: LFilter): WireFilter {
  if (f.kind === "composite") return { op: f.op, filters: f.filters.map(filterToWire) };
  return { field: canonicalField(f.field), op: f.op, value: encodeValue(f.value, ENC) };
}

/**
 * An orderBy direction other than "asc" / "desc", or null. Firebase's web SDK accepts any direction in orderBy()
 * and query() (no error there), but a query carrying one never settles; Cinder rejects it when it runs instead.
 */
export function unknownDirection(q: QueryState): string | null {
  for (const o of q.orderBy) if (o.dir !== "asc" && o.dir !== "desc") return String(o.dir);
  return null;
}

export function toWireSpec(q: QueryState, validate = true): QuerySpec {
  if (validate) {
    const bad = unknownDirection(q);
    if (bad !== null) throw invalidArgument(`Function orderBy() has unknown direction '${bad}'. Expected 'asc' or 'desc'.`);
  }
  const spec: QuerySpec = { parent: q.path, where: q.filters.map(filterToWire), orderBy: [] };
  if (q.collectionGroup !== undefined) {
    spec.collectionId = q.collectionGroup;
    spec.allDescendants = true;
  }
  spec.orderBy = normalizedOrderBy(q).map((o) => ({ field: canonicalField(o.field), dir: o.dir }));
  if (q.limit !== undefined) {
    if (q.limitType === "L") spec.limitToLast = q.limit;
    else spec.limit = q.limit;
  }
  const encBound = (b: Bound) => b.values.map((v) => encodeValue(v, { ...ENC, fn: "startAt" }));
  if (q.start) spec[q.start.inclusive ? "startAt" : "startAfter"] = encBound(q.start);
  if (q.end) spec[q.end.inclusive ? "endAt" : "endBefore"] = encBound(q.end);
  return spec;
}

export function canonicalId(q: QueryState): string {
  return JSON.stringify(toWireSpec(q, false));
}

/** Rebuilds a QueryState from a wire spec (used by the mock gateway and tests). */
export function specToState(spec: QuerySpec, makeRef: (path: string) => unknown): QueryState {
  const conv = (f: WireFilter): LFilter =>
    "field" in f
      ? { kind: "field", field: parseCanonicalField(f.field), op: f.op, value: decodeValue(f.value, makeRef) }
      : { kind: "composite", op: f.op, filters: f.filters.map(conv) };
  const q: QueryState = {
    path: spec.parent,
    collectionGroup: spec.allDescendants ? spec.collectionId : undefined,
    filters: (spec.where ?? []).map(conv),
    orderBy: (spec.orderBy ?? []).map((o) => ({ field: parseCanonicalField(o.field), dir: o.dir })),
    limitType: spec.limitToLast !== undefined ? "L" : "F",
    limit: spec.limitToLast ?? spec.limit,
  };
  const dec = (vals: unknown[]) => vals.map((v) => decodeValue(v, makeRef));
  if (spec.startAt) q.start = { values: dec(spec.startAt), inclusive: true };
  if (spec.startAfter) q.start = { values: dec(spec.startAfter), inclusive: false };
  if (spec.endAt) q.end = { values: dec(spec.endAt), inclusive: true };
  if (spec.endBefore) q.end = { values: dec(spec.endBefore), inclusive: false };
  return q;
}

// ---------------------------------------------------------------------------
// Matching and ordering
// ---------------------------------------------------------------------------

export interface MatchDoc {
  path: string;
  data: DocData;
}

export function inCollection(q: QueryState, path: string): boolean {
  const segs = path.split("/");
  if (segs.length % 2 !== 0) return false;
  if (q.collectionGroup !== undefined) {
    if (segs[segs.length - 2] !== q.collectionGroup) return false;
    return q.path === "" || path.startsWith(q.path + "/");
  }
  return segs.slice(0, -1).join("/") === q.path;
}

function fieldValue(doc: MatchDoc, field: string[], keyRef: (p: string) => unknown): unknown {
  return isKey(field) ? keyRef(doc.path) : getField(doc.data, field);
}

const pathRef = (p: string) => ({ type: "document" as const, path: p, firestore: null });

function matchesFilter(f: LFilter, doc: MatchDoc): boolean {
  if (f.kind === "composite") {
    return f.op === "and" ? f.filters.every((x) => matchesFilter(x, doc)) : f.filters.some((x) => matchesFilter(x, doc));
  }
  const v = fieldValue(doc, f.field, pathRef);
  const target = f.value;
  switch (f.op) {
    case "==":
      return v !== undefined && valuesEqual(v, target);
    case "!=":
      return v !== undefined && !valuesEqual(v, target);
    case "<":
    case "<=":
    case ">":
    case ">=": {
      if (v === undefined || typeOrder(v) !== typeOrder(target)) return false;
      const c = compareValues(v, target);
      return f.op === "<" ? c < 0 : f.op === "<=" ? c <= 0 : f.op === ">" ? c > 0 : c >= 0;
    }
    case "in":
      return v !== undefined && (target as unknown[]).some((t) => valuesEqual(v, t));
    case "not-in":
      if ((target as unknown[]).some((t) => t === null)) return false;
      return v !== undefined && !(target as unknown[]).some((t) => valuesEqual(v, t));
    case "array-contains":
      return Array.isArray(v) && v.some((x) => valuesEqual(x, target));
    case "array-contains-any":
      return Array.isArray(v) && v.some((x) => (target as unknown[]).some((t) => valuesEqual(x, t)));
  }
}

function boundCompare(bound: Bound, order: OrderSpec[], doc: MatchDoc): number {
  for (let i = 0; i < bound.values.length && i < order.length; i++) {
    const o = order[i];
    const bv = bound.values[i];
    let c: number;
    if (isKey(o.field)) {
      const bp = isRefLike(bv) ? bv.path : String(bv);
      c = comparePaths(bp, doc.path);
    } else {
      c = compareValues(bv, getField(doc.data, o.field));
    }
    if (o.dir === "desc") c = -c;
    if (c !== 0) return c;
  }
  return 0;
}

export function matchesQuery(q: QueryState, doc: MatchDoc): boolean {
  if (!inCollection(q, doc.path)) return false;
  for (const f of q.filters) if (!matchesFilter(f, doc)) return false;
  const order = normalizedOrderBy(q);
  for (const o of order) {
    if (!isKey(o.field) && getField(doc.data, o.field) === undefined) return false;
  }
  if (q.start) {
    const c = boundCompare(q.start, order, doc);
    if (q.start.inclusive ? c > 0 : c >= 0) return false;
  }
  if (q.end) {
    const c = boundCompare(q.end, order, doc);
    if (q.end.inclusive ? c < 0 : c <= 0) return false;
  }
  return true;
}

export function docComparator(q: QueryState): (a: MatchDoc, b: MatchDoc) => number {
  const order = normalizedOrderBy(q);
  return (a, b) => {
    for (const o of order) {
      const c = isKey(o.field) ? comparePaths(a.path, b.path) : compareValues(getField(a.data, o.field), getField(b.data, o.field));
      if (c !== 0) return o.dir === "desc" ? -c : c;
    }
    return 0;
  };
}

/** Filters, sorts and limits a candidate set exactly like the server would. */
export function runQuery(q: QueryState, docs: Iterable<MatchDoc>): MatchDoc[] {
  const out: MatchDoc[] = [];
  for (const d of docs) if (matchesQuery(q, d)) out.push(d);
  out.sort(docComparator(q));
  if (q.limit !== undefined) {
    return q.limitType === "L" ? out.slice(Math.max(0, out.length - q.limit)) : out.slice(0, q.limit);
  }
  return out;
}

export function validateFilter(op: FilterOp, value: unknown, fn = "where"): void {
  const ops: FilterOp[] = ["==", "!=", "<", "<=", ">", ">=", "in", "not-in", "array-contains", "array-contains-any"];
  if (!ops.includes(op)) throw invalidArgument(`Invalid query. Invalid operator '${op}'.`);
  if (op === "in" || op === "not-in" || op === "array-contains-any") {
    if (!Array.isArray(value) || value.length === 0) {
      throw invalidArgument(`Invalid Query. A non-empty array is required for '${op}' filters.`);
    }
    if (value.length > 30) {
      throw invalidArgument(`Invalid Query. '${op}' filters support a maximum of 30 elements in the value array.`);
    }
  }
  if (value === undefined) {
    throw invalidArgument(`Function ${fn}() called with invalid data. Unsupported field value: undefined`);
  }
}
