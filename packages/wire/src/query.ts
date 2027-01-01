// StructuredQuery / StructuredAggregationQuery (proto3 JSON) -> cinder QuerySpec and AggregateSpec.
// Rejects what Firestore rejects on the server with INVALID_ARGUMENT.

import type { QuerySpec } from "@cinderdb/core";
import { WireError } from "./errors";
import { canonicalFieldPath, fromValue, type DbRef } from "./values";

function invalid(message: string): never {
  throw new WireError("invalid-argument", message);
}

type Op = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains" | "array-contains-any";

const FIELD_OPS: Record<string, Op> = {
  EQUAL: "==",
  NOT_EQUAL: "!=",
  LESS_THAN: "<",
  LESS_THAN_OR_EQUAL: "<=",
  GREATER_THAN: ">",
  GREATER_THAN_OR_EQUAL: ">=",
  ARRAY_CONTAINS: "array-contains",
  IN: "in",
  ARRAY_CONTAINS_ANY: "array-contains-any",
  NOT_IN: "not-in",
};

const LIST_OPS = new Set<Op>(["in", "not-in", "array-contains-any"]);
const NAN = { __t: "num", v: "NaN" };
const KEYS = new Set(["select", "from", "where", "orderBy", "startAt", "endAt", "offset", "limit", "findNearest"]);

export interface VectorQuery {
  field: string;
  queryVector: number[];
  limit: number;
  distanceMeasure: "EUCLIDEAN" | "COSINE" | "DOT_PRODUCT";
  distanceThreshold?: number;
  distanceResultField?: string;
}

export interface TranslatedQuery {
  spec: QuerySpec;
  findNearest?: VectorQuery;
}

function translateFilter(f: any, db: DbRef): any {
  if (!f || typeof f !== "object") invalid("Invalid filter");
  const kinds = ["fieldFilter", "compositeFilter", "unaryFilter"].filter((k) => f[k] !== undefined);
  if (kinds.length !== 1) invalid("Filter must have exactly one of fieldFilter, compositeFilter, unaryFilter");
  if (f.fieldFilter) {
    const ff = f.fieldFilter;
    const op = FIELD_OPS[ff.op];
    if (!op) invalid(`Invalid field filter operator ${JSON.stringify(ff.op)}`);
    const field = canonicalFieldPath(ff.field?.fieldPath);
    if (ff.value === undefined) invalid("Field filter needs a value");
    const value = fromValue(ff.value, db, false, LIST_OPS.has(op));
    if (LIST_OPS.has(op)) {
      if (!Array.isArray(value)) invalid(`'${ff.op}' requires an ArrayValue.`);
      if (value.length === 0) invalid(`'${ff.op}' requires a non-empty ArrayValue.`);
    }
    if (field === "__name__") {
      const ok = (x: any) => x && typeof x === "object" && x.__t === "ref";
      if (LIST_OPS.has(op) ? !(value as unknown[]).every(ok) : !ok(value)) invalid("__key__ filter value must be a Key");
    }
    if (["<", "<=", ">", ">="].includes(op) && (value === null || (value as any)?.__t === "num" && (value as any).v === "NaN")) {
      invalid("Inequality filters on null or NaN are not allowed; use IS_NOT_NULL / IS_NOT_NAN");
    }
    return { field, op, value };
  }
  if (f.compositeFilter) {
    const cf = f.compositeFilter;
    if (cf.op !== "AND" && cf.op !== "OR") invalid(`Invalid composite filter operator ${JSON.stringify(cf.op)}`);
    const filters = cf.filters ?? [];
    if (!Array.isArray(filters) || filters.length === 0) invalid("Composite filter must have at least one filter");
    if (filters.length === 1) return translateFilter(filters[0], db);
    return { op: cf.op === "AND" ? "and" : "or", filters: filters.map((x: any) => translateFilter(x, db)) };
  }
  const uf = f.unaryFilter;
  const field = canonicalFieldPath(uf.field?.fieldPath);
  switch (uf.op) {
    case "IS_NULL":
      return { field, op: "==", value: null };
    case "IS_NOT_NULL":
      return { field, op: "!=", value: null };
    case "IS_NAN":
      return { field, op: "==", value: NAN };
    case "IS_NOT_NAN":
      return { field, op: "!=", value: NAN };
  }
  invalid(`Invalid unary filter operator ${JSON.stringify(uf.op)}`);
}

function int32(v: unknown, what: string): number {
  const n = typeof v === "object" && v !== null ? (v as any).value : v;
  const x = typeof n === "string" && /^-?\d+$/.test(n) ? Number(n) : n;
  if (typeof x !== "number" || !Number.isInteger(x)) invalid(`Invalid ${what}`);
  if (x < 0) invalid(`${what} must be non-negative`);
  return x;
}

function cursor(c: any, db: DbRef): unknown[] {
  const values = c?.values ?? [];
  if (!Array.isArray(values) || values.length === 0) invalid("Cursor must have at least one value");
  return values.map((v: unknown) => fromValue(v, db));
}

/** `parentPath` is '' (root) or a document path. */
export function translateQuery(parentPath: string, sq: any, db: DbRef): TranslatedQuery {
  if (!sq || typeof sq !== "object" || Array.isArray(sq)) invalid("structuredQuery must be an object");
  for (const k of Object.keys(sq)) if (!KEYS.has(k)) invalid(`Unknown structuredQuery field ${k}`);
  const from = Array.isArray(sq.from) ? sq.from : [];
  if (from.length !== 1) invalid("Query must have exactly one from clause");
  const sel = from[0] ?? {};
  const allDescendants = sel.allDescendants === true;
  const collectionId = sel.collectionId;
  if (collectionId !== undefined && (typeof collectionId !== "string" || collectionId.includes("/"))) {
    invalid(`Invalid collectionId ${JSON.stringify(collectionId)}`);
  }
  // Ids of the form __.*__ are reserved, for queries and aggregations alike.
  if (typeof collectionId === "string" && /^__.*__$/.test(collectionId)) invalid(`Collection id "${collectionId}" is invalid because it is reserved.`);
  if (!allDescendants && !collectionId) invalid("A collection id is required unless allDescendants is set");
  const spec: QuerySpec = {
    parent: allDescendants ? parentPath : parentPath ? `${parentPath}/${collectionId}` : collectionId,
    where: [],
    orderBy: [],
  } as QuerySpec;
  if (allDescendants) {
    (spec as any).allDescendants = true;
    // No collectionId: a kindless query over every collection under the parent (core checks it uses only __name__).
    (spec as any).collectionId = collectionId || "";
  }
  if (sq.where !== undefined) spec.where = [translateFilter(sq.where, db)];
  if (sq.orderBy !== undefined) {
    if (!Array.isArray(sq.orderBy)) invalid("orderBy must be a list");
    spec.orderBy = sq.orderBy.map((o: any) => {
      const dir = o?.direction;
      if (dir !== undefined && !["ASCENDING", "DESCENDING", "DIRECTION_UNSPECIFIED"].includes(dir)) invalid(`Invalid direction ${JSON.stringify(dir)}`);
      return { field: canonicalFieldPath(o?.field?.fieldPath), dir: dir === "DESCENDING" ? "desc" : "asc" };
    });
  }
  if (sq.startAt !== undefined) {
    if (sq.startAt.before === true) (spec as any).startAt = cursor(sq.startAt, db);
    else (spec as any).startAfter = cursor(sq.startAt, db);
  }
  if (sq.endAt !== undefined) {
    if (sq.endAt.before === true) (spec as any).endBefore = cursor(sq.endAt, db);
    else (spec as any).endAt = cursor(sq.endAt, db);
  }
  if (sq.offset !== undefined) (spec as any).offset = int32(sq.offset, "offset");
  if (sq.limit !== undefined) (spec as any).limit = int32(sq.limit, "limit");
  if (sq.select !== undefined) {
    const fields = sq.select?.fields ?? [];
    if (!Array.isArray(fields)) invalid("select.fields must be a list");
    (spec as any).select = fields.map((f: any) => canonicalFieldPath(f?.fieldPath));
  }
  const out: TranslatedQuery = { spec };
  if (sq.findNearest !== undefined) {
    const fn = sq.findNearest;
    const qv = fromValue(fn.queryVector, db) as any;
    if (!qv || qv.__t !== "vec") invalid("findNearest.queryVector must be a vector value");
    const limit = int32(fn.limit, "findNearest.limit");
    if (limit < 1 || limit > 1000) invalid("findNearest.limit must be between 1 and 1000");
    const dm = fn.distanceMeasure;
    if (!["EUCLIDEAN", "COSINE", "DOT_PRODUCT"].includes(dm)) invalid(`Invalid distance measure ${JSON.stringify(dm)}`);
    out.findNearest = {
      field: canonicalFieldPath(fn.vectorField?.fieldPath),
      queryVector: qv.v,
      limit,
      distanceMeasure: dm,
      ...(fn.distanceThreshold !== undefined ? { distanceThreshold: Number(fn.distanceThreshold?.value ?? fn.distanceThreshold) } : {}),
      ...(fn.distanceResultField ? { distanceResultField: canonicalFieldPath(fn.distanceResultField) } : {}),
    };
  }
  return out;
}

export interface AggregationSpec {
  alias: string;
  op: "count" | "sum" | "avg";
  field?: string;
  upTo?: number;
}

export function translateAggregations(aggs: unknown): AggregationSpec[] {
  if (!Array.isArray(aggs) || aggs.length === 0) invalid("Aggregations can not be empty");
  if (aggs.length > 5) invalid(`The maximum number of aggregations allowed in an aggregation query is 5. Received: ${aggs.length}`);
  const seen = new Set<string>();
  return aggs.map((a: any, i: number) => {
    const alias = typeof a?.alias === "string" && a.alias ? a.alias : `field_${i + 1}`;
    if (seen.has(alias)) invalid(`Aggregation aliases contain duplicate alias ${alias}`);
    seen.add(alias);
    if (a?.count !== undefined) {
      const upTo = a.count?.upTo;
      const n = upTo === undefined ? undefined : int32(upTo, "count.up_to");
      if (n !== undefined && n < 1) invalid("count.up_to must be greater than 0");
      return { alias, op: "count", ...(n !== undefined ? { upTo: n } : {}) } as AggregationSpec;
    }
    if (a?.sum !== undefined) return { alias, op: "sum", field: canonicalFieldPath(a.sum?.field?.fieldPath) } as AggregationSpec;
    if (a?.avg !== undefined) return { alias, op: "avg", field: canonicalFieldPath(a.avg?.field?.fieldPath) } as AggregationSpec;
    invalid("Aggregation must be one of count, sum, avg");
  });
}
