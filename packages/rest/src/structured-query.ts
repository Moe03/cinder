// Translator from a Firestore REST `runQuery` body (`structuredQuery` + parent) to the wire QuerySpec.
// Rejects whatever Firestore rejects (unknown operators, bad values, bad parents) with
// invalid-argument, so edge call sites that relied on Firestore errors get the same outcome.

import type { Filter, FieldOp, QuerySpec } from "./types";
import { DocstoreError } from "./types";
import { fieldPathToContract, fromTypedValue, pathFromName } from "./firestore-json";

function invalid(message: string): never {
  throw new DocstoreError("invalid-argument", message);
}

const FIELD_OPS: Record<string, FieldOp> = {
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

const ARRAY_OPS = new Set<FieldOp>(["in", "not-in", "array-contains-any"]);
const NAN = { __t: "num", v: "NaN" };
const STRUCTURED_QUERY_KEYS = new Set(["select", "from", "where", "orderBy", "startAt", "endAt", "offset", "limit", "findNearest"]);

function fieldOf(ref: unknown): string {
  if (!ref || typeof ref !== "object") invalid("Missing field reference");
  return fieldPathToContract((ref as any).fieldPath);
}

function translateFilter(f: any): Filter {
  if (!f || typeof f !== "object") invalid("Invalid filter");
  const kinds = ["fieldFilter", "compositeFilter", "unaryFilter"].filter((k) => f[k] !== undefined);
  if (kinds.length !== 1) invalid("Filter must have exactly one of fieldFilter, compositeFilter, unaryFilter");
  if (f.fieldFilter) {
    const ff = f.fieldFilter;
    const op = FIELD_OPS[ff.op];
    if (!op) invalid(`Invalid field filter operator ${JSON.stringify(ff.op)}`);
    const field = fieldOf(ff.field);
    let value = fromTypedValue(ff.value);
    if (ARRAY_OPS.has(op)) {
      if (!Array.isArray(value)) invalid(`Operator ${ff.op} requires an array value`);
      if (value.length === 0) invalid(`Operator ${ff.op} requires a non-empty array`);
    }
    if (field === "__name__" && !ARRAY_OPS.has(op)) {
      const v = value as any;
      if (!v || v.__t !== "ref") invalid("__name__ filters must use referenceValue");
    }
    if (op !== "==" && op !== "!=" && !ARRAY_OPS.has(op) && op !== "array-contains") {
      if (value === null || (value as any)?.__t === "num" && (value as any).v === "NaN") {
        invalid("Range filters on null or NaN are not allowed");
      }
    }
    return { field, op, value };
  }
  if (f.compositeFilter) {
    const cf = f.compositeFilter;
    if (cf.op !== "AND" && cf.op !== "OR") invalid(`Invalid composite filter operator ${JSON.stringify(cf.op)}`);
    if (!Array.isArray(cf.filters) || cf.filters.length === 0) invalid("Composite filter needs filters");
    return { op: cf.op === "AND" ? "and" : "or", filters: cf.filters.map(translateFilter) };
  }
  const uf = f.unaryFilter;
  const field = fieldOf(uf.field);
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

function intOf(v: unknown, what: string): number {
  const n = typeof v === "object" && v !== null ? (v as any).value : v;
  const x = typeof n === "string" && /^-?\d+$/.test(n) ? Number(n) : n;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 0) invalid(`Invalid ${what}`);
  return x;
}

function cursorValues(c: any): unknown[] {
  if (!c || !Array.isArray(c.values) || c.values.length === 0) invalid("Cursor needs values");
  return c.values.map((v: unknown) => {
    const x = fromTypedValue(v);
    return x;
  });
}

/** Normalises a runQuery parent (full resource name or path) to a document path or ''. */
export function normaliseParent(parent: unknown): string {
  if (parent === undefined || parent === null) return "";
  if (typeof parent !== "string") invalid("parent must be a string");
  const p = pathFromName(parent).replace(/^\/+/, "");
  if (p === "") return "";
  const segs = p.split("/");
  if (segs.some((s) => s === "") || segs.length % 2 !== 0) invalid(`Document parent name "${parent}" is not a document`);
  return p;
}

export function structuredQueryToSpec(parentIn: unknown, sq: any): QuerySpec {
  if (!sq || typeof sq !== "object" || Array.isArray(sq)) invalid("structuredQuery must be an object");
  for (const k of Object.keys(sq)) if (!STRUCTURED_QUERY_KEYS.has(k)) invalid(`Unknown structuredQuery field ${k}`);
  if (sq.findNearest !== undefined) invalid("findNearest is not supported by docstore REST");
  const parent = normaliseParent(parentIn);
  if (!Array.isArray(sq.from) || sq.from.length !== 1) invalid("Query must have exactly one from clause");
  const from = sq.from[0] || {};
  const allDescendants = from.allDescendants === true;
  const collectionId = from.collectionId;
  if (collectionId !== undefined && (typeof collectionId !== "string" || collectionId === "" || collectionId.includes("/"))) {
    invalid(`Invalid collectionId ${JSON.stringify(collectionId)}`);
  }
  if (!allDescendants && !collectionId) invalid("collectionId is required unless allDescendants is set");

  const spec: QuerySpec = {
    parent: allDescendants ? parent : parent ? `${parent}/${collectionId}` : collectionId,
    where: [],
    orderBy: [],
  };
  if (allDescendants) {
    spec.allDescendants = true;
    if (collectionId) spec.collectionId = collectionId;
  }
  if (sq.where !== undefined) spec.where = [translateFilter(sq.where)];
  if (sq.orderBy !== undefined) {
    if (!Array.isArray(sq.orderBy)) invalid("orderBy must be a list");
    spec.orderBy = sq.orderBy.map((o: any) => {
      const dir = o?.direction;
      if (dir !== undefined && dir !== "ASCENDING" && dir !== "DESCENDING" && dir !== "DIRECTION_UNSPECIFIED") {
        invalid(`Invalid orderBy direction ${JSON.stringify(dir)}`);
      }
      return { field: fieldOf(o?.field), dir: dir === "DESCENDING" ? "desc" : "asc" };
    });
  }
  if (sq.startAt !== undefined) {
    if (sq.startAt.before === false || sq.startAt.before === undefined) spec.startAfter = cursorValues(sq.startAt);
    else spec.startAt = cursorValues(sq.startAt);
  }
  if (sq.endAt !== undefined) {
    if (sq.endAt.before === true) spec.endBefore = cursorValues(sq.endAt);
    else spec.endAt = cursorValues(sq.endAt);
  }
  if (sq.offset !== undefined) spec.offset = intOf(sq.offset, "offset");
  if (sq.limit !== undefined) spec.limit = intOf(sq.limit, "limit");
  if (sq.select !== undefined) {
    const fields = sq.select?.fields ?? [];
    if (!Array.isArray(fields)) invalid("select.fields must be a list");
    spec.select = fields.map((f: any) => fieldOf(f));
  }
  return spec;
}
