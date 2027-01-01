// Query model (docs/PROTOCOL.md "Query model"): SQL compiler, in-memory matcher and comparator with
// identical Firestore semantics. SQL compares values through docstore_key() (see schema.ts), the
// in-memory side through compareValues(); both implement Firestore's total value order.

import { DocstoreError } from "./errors";
import {
  DOCUMENT_ID,
  INT64_MAX,
  INT64_MIN,
  canonicalFieldPath,
  compareFieldPaths,
  comparePaths,
  isDocumentIdField,
  isMalformedNumericId,
  malformedNumericIdMessage,
  parseFieldPath,
  segmentSortKey,
  splitPath,
} from "./paths";
import { DEFAULT_SCHEMA, fieldKeyExpr, nameKeyExpr, quoteIdent, quoteLiteral, textArrayLiteral } from "./schema";
import { REF_PATH, isRefLike } from "./types";
import { Encoded, compareValues, encodeValue, getField, int64Of, isNaNValue, isTagged, storedSegments, typeOf } from "./values";

export type FieldFilterOp =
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

export type FieldFilter = { field: string; op: FieldFilterOp; value: unknown };
export type CompositeFilter = { op: "and" | "or"; filters: Filter[] };
export type Filter = FieldFilter | CompositeFilter;
export type OrderBy = { field: string; dir: "asc" | "desc" };

export type QuerySpec = {
  parent: string;
  collectionId?: string;
  allDescendants?: boolean;
  where: Filter[];
  orderBy: OrderBy[];
  limit?: number;
  limitToLast?: number;
  offset?: number;
  startAt?: unknown[];
  startAfter?: unknown[];
  endAt?: unknown[];
  endBefore?: unknown[];
  select?: string[];
};

export function isCompositeFilter(f: Filter): f is CompositeFilter {
  return (f as CompositeFilter).filters !== undefined && ((f as any).op === "and" || (f as any).op === "or");
}

const OPS = new Set<FieldFilterOp>(["==", "!=", "<", "<=", ">", ">=", "in", "not-in", "array-contains", "array-contains-any"]);
const INEQUALITY = new Set<FieldFilterOp>(["<", "<=", ">", ">=", "!=", "not-in"]);
const RANGE = new Set<FieldFilterOp>(["<", "<=", ">", ">="]);
const LIST_OPS = new Set<FieldFilterOp>(["in", "not-in", "array-contains-any"]);
const MAX_DISJUNCTION = 30;

// ---------- normalisation ----------

interface NField {
  /** Stored (escaped) segments, used to read data. */
  segs: string[];
  isName: boolean;
  canonical: string;
}

interface NFieldFilter {
  kind: "field";
  field: NField;
  op: FieldFilterOp;
  /** Encoded operand; for list ops an array of encoded values; for __name__ document paths. */
  value: Encoded;
  list?: Encoded[];
  names?: string[];
}

interface NComposite {
  kind: "and" | "or";
  filters: NFilter[];
}

type NFilter = NFieldFilter | NComposite;

interface NBound {
  values: (Encoded | string)[];
  inclusive: boolean;
}

export interface NormalizedQuery {
  spec: QuerySpec;
  parent: string;
  parentSegs: string[];
  collectionId: string;
  group: boolean;
  filter: NComposite;
  orderBy: { field: NField; dir: "asc" | "desc" }[];
  start?: NBound;
  end?: NBound;
  limit?: number;
  limitToLast?: number;
  offset?: number;
  select?: string[][];
}

function nfield(field: string): NField {
  const user = parseFieldPath(field);
  const isName = isDocumentIdField(user);
  return { segs: isName ? user : storedSegments(user), isName, canonical: canonicalFieldPath(user), user } as NField;
}

function invalid(msg: string): never {
  throw new DocstoreError("invalid-argument", msg);
}

/** Query errors Firestore reports from the server (gRPC code), not from client-side validation. */
function serverInvalid(msg: string, code: "invalid-argument" | "failed-precondition" = "invalid-argument"): never {
  throw new DocstoreError(code, msg, { serverSide: true });
}

/** Resolve a __name__ operand (doc id, path or reference) to a full document path. */
function namePath(q: { parent: string; group: boolean }, v: unknown, op: string): string {
  let path: string;
  if (isRefLike(v)) path = splitPath(v[REF_PATH]).join("/");
  else if (isTagged(v) && (v as any).__t === "ref") path = splitPath((v as any).p).join("/");
  else if (typeof v === "string") {
    if (v === "") invalid(`Invalid query. When querying with FieldPath.documentId(), you must provide a valid document ID, but it was an empty string.`);
    if (q.group) {
      path = splitPath(v).join("/");
    } else {
      if (v.includes("/")) {
        invalid(`Invalid query. When querying a collection by FieldPath.documentId(), you must provide a plain document ID, but '${v}' contains a '/' character.`);
      }
      path = q.parent ? `${q.parent}/${v}` : v;
    }
  } else {
    invalid(`Invalid query. When querying with FieldPath.documentId(), you must provide a valid string or a DocumentReference, but it was: ${typeof v}.`);
  }
  const bad = splitPath(path).find((s, i) => i % 2 === 1 && isMalformedNumericId(s));
  if (bad !== undefined) serverInvalid(malformedNumericIdMessage(bad));
  if (splitPath(path).length % 2 !== 0) {
    invalid(`Invalid query. When querying a collection group by FieldPath.documentId(), the value provided must result in a valid document path, but '${path}' is not because it has an odd number of segments (${op}).`);
  }
  return path;
}

/**
 * A name bound no stored document can equal, rewritten into one Postgres can compare: Postgres text cannot hold
 * U+0000, so no stored segment contains it. A segment `s\u0000...` sits just after `s`, so the comparison is on the
 * document's segments up to that one against `P/s` (recursiveDelete() ends its scan at `coll\u0000/...`, the first
 * key after the collection). Equality never holds. Returns null when the path needs no rewrite.
 */
export interface NameBound {
  /** ">": the document sorts after the bound; "<=": before it. */
  op: ">" | "<=";
  /** Compared with the document's first prefix.length segments. */
  prefix: string[];
}

export function rewriteNameBound(op: "=" | "<>" | "<" | "<=" | ">" | ">=", path: string): NameBound | boolean | null {
  const segs = path.split("/");
  const i = segs.findIndex((x) => x.includes("\u0000"));
  if (i < 0) return null;
  if (op === "=") return false;
  if (op === "<>") return true;
  const after = op === ">" || op === ">=";
  return { op: after ? ">" : "<=", prefix: [...segs.slice(0, i), segs[i].slice(0, segs[i].indexOf("\u0000"))] };
}

/** Evaluates a rewritten name bound against a document path in memory, as the SQL does. */
export function matchesNameBound(b: NameBound, path: string): boolean {
  const c = comparePaths(path.split("/").slice(0, b.prefix.length).join("/"), b.prefix.join("/"));
  return b.op === ">" ? c > 0 : c <= 0;
}

/** Spec operands are in the stored encoding (wire); class instances (Timestamp, refs, ...) are also accepted. */
function encodeOperand(v: unknown): Encoded {
  const e = encodeValue(v, { mode: "wire" }, [], false);
  if (e === undefined) invalid(`Invalid query. Cannot use "undefined" as a Firestore value in a filter.`);
  return e;
}

function normalizeFilter(q: { parent: string; group: boolean }, f: Filter): NFilter {
  if (isCompositeFilter(f)) {
    return { kind: f.op, filters: (f.filters ?? []).map((x) => normalizeFilter(q, x)) };
  }
  const ff = f as FieldFilter;
  if (!OPS.has(ff.op)) invalid(`Invalid value for argument "opStr". Acceptable values are: <, <=, ==, !=, >, >=, array-contains, in, not-in, array-contains-any`);
  const field = nfield(ff.field);
  if (LIST_OPS.has(ff.op)) {
    if (!Array.isArray(ff.value) || ff.value.length === 0) {
      serverInvalid(`Invalid Query. A non-empty array is required for '${ff.op}' filters.`);
    }
    if (ff.value.length > MAX_DISJUNCTION) {
      serverInvalid(`Invalid Query. '${ff.op}' filters support a maximum of ${MAX_DISJUNCTION} elements in the value array.`);
    }
  }
  if (field.isName) {
    if (ff.op === "array-contains" || ff.op === "array-contains-any") {
      invalid(`Invalid query. You can't perform '${ff.op}' queries on FieldPath.documentId().`);
    }
    if (LIST_OPS.has(ff.op)) {
      const names = (ff.value as unknown[]).map((v) => namePath(q, v, ff.op));
      return { kind: "field", field, op: ff.op, value: null, names };
    }
    return { kind: "field", field, op: ff.op, value: null, names: [namePath(q, ff.value, ff.op)] };
  }
  if (LIST_OPS.has(ff.op)) {
    const list = (ff.value as unknown[]).map(encodeOperand);
    return { kind: "field", field, op: ff.op, value: list, list };
  }
  const value = encodeOperand(ff.value);
  if (RANGE.has(ff.op) && (value === null || isNaNValue(value))) {
    invalid(`Invalid query. Null and NaN only support '==' and '!=' comparisons.`);
  }
  return { kind: "field", field, op: ff.op, value };
}

function collectInequalityFields(f: NFilter, out: Map<string, NField>) {
  if (f.kind === "field") {
    if (INEQUALITY.has(f.op)) out.set(f.field.canonical, f.field);
  } else {
    for (const x of f.filters) collectInequalityFields(x, out);
  }
}

function hasNameEquality(f: NFilter): boolean {
  if (f.kind === "field") return f.field.isName && f.op === "==";
  return f.filters.some(hasNameEquality);
}

/** Firestore allows at most one array-contains / array-contains-any per query (per disjunct). */
function checkArrayContains(f: NComposite) {
  const count = (x: NFilter): number =>
    x.kind === "field"
      ? x.op === "array-contains" || x.op === "array-contains-any"
        ? 1
        : 0
      : x.kind === "and"
        ? x.filters.reduce((s, y) => s + count(y), 0)
        : Math.max(0, ...x.filters.map(count));
  if (count(f) > 1) {
    serverInvalid("A query can have at most one array-contains or array-contains-any filter.", "failed-precondition");
  }
}

const cache = new WeakMap<QuerySpec, NormalizedQuery>();

/** Validate and normalise a spec: parsed fields, encoded operands, implicit orderBy, bounds. Cached per spec object. */
export function normalizeQuery(spec: QuerySpec): NormalizedQuery {
  const hit = cache.get(spec);
  if (hit) return hit;
  const group = !!spec.allDescendants;
  const parentSegs = splitPath(spec.parent ?? "");
  const parent = parentSegs.join("/");
  let collectionId: string;
  if (group) {
    // An empty collectionId is a kindless query: every document under the parent, whatever its collection (what
    // the server SDKs' recursiveDelete() runs). Like Firestore, it filters and orders by __name__ only.
    if (spec.collectionId === undefined || spec.collectionId === null) invalid("A collection group query needs a collectionId");
    collectionId = String(spec.collectionId);
    if (parentSegs.length % 2 !== 0) invalid(`Collection group parent must be a document path or '' (got '${parent}')`);
  } else {
    if (parentSegs.length % 2 !== 1) invalid(`Query parent must be a collection path (got '${parent}')`);
    collectionId = parentSegs[parentSegs.length - 1];
  }
  const qctx = { parent, group };
  const filter: NComposite = { kind: "and", filters: (spec.where ?? []).map((f) => normalizeFilter(qctx, f)) };
  checkArrayContains(filter);
  if (group && !collectionId) {
    const onlyNames = (f: NFilter): boolean => (f.kind === "field" ? f.field.isName : f.filters.every(onlyNames));
    if (!onlyNames(filter) || (spec.orderBy ?? []).some((o) => !isDocumentIdField(parseFieldPath(o.field)))) {
      serverInvalid("Kindless queries (all collections) can only filter and order by __name__.");
    }
  }

  // Implicit ordering, as the Firestore SDKs normalise it: explicit orderBy, then inequality
  // fields (sorted by field path) in the last explicit direction, then __name__.
  const orderBy: NormalizedQuery["orderBy"] = [];
  const seen = new Set<string>();
  for (const o of spec.orderBy ?? []) {
    const f = nfield(o.field);
    if (o.dir !== "asc" && o.dir !== "desc") invalid(`Invalid orderBy direction '${o.dir}'`);
    if (seen.has(f.canonical)) continue;
    // The document key orders last: Firestore refuses fields after it.
    if (seen.has(DOCUMENT_ID)) invalid(`order by clause cannot contain more fields after the key ${f.canonical}`);
    seen.add(f.canonical);
    orderBy.push({ field: f, dir: o.dir });
  }
  const lastDir = orderBy.length ? orderBy[orderBy.length - 1].dir : "asc";
  const ineq = new Map<string, NField>();
  collectInequalityFields(filter, ineq);
  const ineqFields = [...ineq.values()].sort((a, b) => compareFieldPaths((a as any).user, (b as any).user));
  if (ineqFields.some((f) => !f.isName) && !ineqFields.some((f) => f.isName) && hasNameEquality(filter)) {
    invalid("Equality on key is not allowed if there are other inequality fields and key does not appear in inequalities.");
  }
  for (const f of ineqFields) {
    if (!seen.has(f.canonical) && !f.isName) {
      if (seen.has(DOCUMENT_ID)) invalid(`order by clause cannot contain more fields after the key ${f.canonical}`);
      seen.add(f.canonical);
      orderBy.push({ field: f, dir: lastDir });
    }
  }
  if (!seen.has(DOCUMENT_ID)) orderBy.push({ field: nfield(DOCUMENT_ID), dir: lastDir });

  const bound = (vals: unknown[] | undefined, inclusive: boolean): NBound | undefined => {
    if (!vals) return undefined;
    if (vals.length > orderBy.length) {
      invalid(`Too many cursor values specified. The specified values must match the orderBy() constraints of the query.`);
    }
    return {
      inclusive,
      values: vals.map((v, i) => (orderBy[i].field.isName ? namePath(qctx, v, "cursor") : encodeOperand(v))),
    };
  };
  const start = spec.startAt ? bound(spec.startAt, true) : bound(spec.startAfter, false);
  const end = spec.endAt ? bound(spec.endAt, true) : bound(spec.endBefore, false);

  for (const k of ["limit", "limitToLast", "offset"] as const) {
    const v = spec[k];
    if (v !== undefined && v !== null && !Number.isInteger(v)) invalid(`Value for argument "${k}" is not a valid integer.`);
    if (typeof v === "number" && v < 0) serverInvalid(`Invalid ${k}: ${v} is negative.`);
  }
  if (spec.limit && spec.limitToLast) invalid("A query cannot have both limit and limitToLast");

  const n: NormalizedQuery = {
    spec,
    parent,
    parentSegs,
    collectionId,
    group,
    filter,
    orderBy,
    start,
    end,
    // Firestore treats limit(0) as "no limit".
    limit: spec.limit || undefined,
    limitToLast: spec.limitToLast || undefined,
    offset: spec.offset ?? undefined,
    select: spec.select ? spec.select.map(parseFieldPath).filter((s) => !isDocumentIdField(s)).map(storedSegments) : undefined,
  };
  cache.set(spec, n);
  return n;
}

// ---------- SQL ----------

export interface CompileOptions {
  /** Postgres schema of the database ('public' for '(default)'). */
  schema?: string;
  /** Add `for update` row locks (transactions). */
  forUpdate?: boolean;
  /** Override the selected columns (default: DOC_COLUMNS, with select() projection applied to data). */
  columns?: string;
  /**
   * Field paths (user form) every result must have, applied before cursors and limits like the existence
   * filter an orderBy implies. Aggregations use it: sum() and average() only see documents that have the field.
   */
  requireFields?: string[];
  /** Extra SQL conditions (no parameters) ANDed into the WHERE clause, on alias `d`. */
  extraWhere?: string[];
  /** An SQL expression (no parameters) to order by first, ascending, before the query's own order. */
  orderFirst?: string;
}

/** Columns every docstore read returns (create_us / update_us are microseconds since epoch). */
export const DOC_COLUMNS =
  "path, parent, coll_id, doc_id, data, version, deleted, create_time, update_time, " +
  "(extract(epoch from create_time) * 1000000)::bigint as create_us, " +
  "(extract(epoch from update_time) * 1000000)::bigint as update_us";

class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

const TAG_BYTE: Record<string, number> = {
  null: 0x05,
  boolean: 0x0a,
  nan: 0x0f,
  number: 0x10,
  timestamp: 0x14,
  string: 0x19,
  bytes: 0x1e,
  reference: 0x23,
  geopoint: 0x28,
  array: 0x2d,
  vector: 0x30,
  map: 0x32,
};

function byteLit(b: number): string {
  return `'\\x${b.toString(16).padStart(2, "0")}'::bytea`;
}

function tagOf(v: Encoded): number {
  if (isNaNValue(v)) return TAG_BYTE.nan;
  return TAG_BYTE[typeOf(v)];
}

function nextTag(tag: number): number {
  const all = Object.values(TAG_BYTE).sort((a, b) => a - b);
  const i = all.indexOf(tag);
  return i + 1 < all.length ? all[i + 1] : 0xff;
}

/** Wrap value for a containment prefilter on the GIN index: {a:{b:v}}. */
function containment(segs: string[], v: Encoded): Encoded {
  let out: Encoded = v;
  for (let i = segs.length - 1; i >= 0; i--) out = { [segs[i]]: out };
  return out;
}

/**
 * The stored forms a value equal to v can have: a whole number past 2^53 is a plain number when it was written as a
 * double and an "int" tag when it was written as an integer. Null when such a number is inside a map or an array.
 */
function storedForms(v: Encoded): Encoded[] | null {
  const n = int64Of(v);
  if (n !== undefined) return BigInt(Number(n)) === n ? [v, Number(n)] : [v];
  if (typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v)) {
    const n = BigInt(v);
    return n >= INT64_MIN && n <= INT64_MAX ? [v, { __t: "int", v: n.toString() }] : [v];
  }
  // Without "k", so that it also matches a reference stored before the mark existed.
  if (v !== null && typeof v === "object" && !Array.isArray(v) && (v as any).__t === "ref") return [{ __t: "ref", p: (v as any).p }];
  return hasOwnForms(v) ? null : [v];
}

function hasOwnForms(v: Encoded): boolean {
  if (typeof v === "number") return Number.isInteger(v) && !Number.isSafeInteger(v);
  if (v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some(hasOwnForms);
  const t = (v as any).__t;
  if (typeof t === "string") return t === "int" || (t === "ref" && (v as any).k !== undefined);
  return Object.values(v).some(hasOwnForms);
}

/** The values whose docstore_key() a stored value equal to v can have: a reference to a numeric id has two. */
function keyForms(v: Encoded): Encoded[] {
  const o = v as any;
  return o !== null && typeof o === "object" && !Array.isArray(o) && o.__t === "ref" && o.k !== undefined ? [v, { __t: "ref", p: o.p }] : [v];
}

class SqlCompiler {
  readonly S: string;
  readonly p = new Params();
  constructor(
    readonly q: NormalizedQuery,
    schema: string,
    readonly required: NField[] = []
  ) {
    this.S = quoteIdent(schema);
  }

  key(f: NField): string {
    return fieldKeyExpr(this.S.slice(1, -1).replace(/""/g, '"'), f.segs, "d");
  }

  raw(f: NField): string {
    return `d.data #> ${textArrayLiteral(f.segs)}`;
  }

  vkey(v: Encoded): string {
    return `${this.S}.docstore_key(${this.p.add(JSON.stringify(v))}::jsonb)`;
  }

  /** Comparison of the document name against a path with SQL operator op. */
  nameCmp(op: "=" | "<>" | "<" | "<=" | ">" | ">=", path: string): string {
    const b = rewriteNameBound(op, path);
    if (typeof b === "boolean") return String(b);
    if (b) {
      return `(${this.nameKey()})[1:${b.prefix.length}] ${b.op} ${this.p.add(b.prefix.map(segmentSortKey))}::text[]`;
    }
    const segs = path.split("/");
    const id = segs[segs.length - 1];
    const eq = op === "=" || op === "<>";
    // Equality on a numeric id goes by path: doc_id holds its sort key only once the row was written or upgraded by
    // this release (upgrade.ts).
    if (!this.q.group && segs.slice(0, -1).join("/") === this.q.parent && !(eq && segmentSortKey(id) !== id)) {
      return `d.doc_id ${op} ${this.p.add(segmentSortKey(id))}`;
    }
    if (eq) return `d.path ${op} ${this.p.add(path)}`;
    return `${this.nameKey()} ${op} ${this.p.add(segs.map(segmentSortKey))}::text[]`;
  }

  nameOrderExpr(): string {
    return this.q.group ? this.nameKey() : `d.doc_id`;
  }

  private nameKey(): string {
    return nameKeyExpr(this.S.slice(1, -1).replace(/""/g, '"'), "d");
  }

  /** `data @> value at the field`, true for every document whose value equals v (a prefilter for the GIN index). */
  contains(segs: string[], v: Encoded, inArray = false): string {
    const forms = storedForms(v);
    if (!forms) return "true";
    const one = (x: Encoded) => `d.data @> ${this.p.add(JSON.stringify(containment(segs, inArray ? [x] : x)))}::jsonb`;
    return forms.length === 1 ? one(forms[0]) : `(${forms.map(one).join(" or ")})`;
  }

  /** `expr` equals one of the values. */
  keyIn(expr: string, list: Encoded[]): string {
    const all = list.flatMap(keyForms);
    return all.length === 1 ? `${expr} = ${this.vkey(all[0])}` : `${expr} in (${all.map((e) => this.vkey(e)).join(", ")})`;
  }

  filter(f: NFilter): string {
    if (f.kind !== "field") {
      if (f.filters.length === 0) return "true";
      const parts = f.filters.map((x) => this.filter(x));
      return "(" + parts.join(f.kind === "and" ? " and " : " or ") + ")";
    }
    if (f.field.isName) return this.nameFilter(f);
    const x = this.raw(f.field);
    const k = this.key(f.field);
    const v = f.value;
    switch (f.op) {
      case "==":
        return `(${this.contains(f.field.segs, v)} and ${this.keyIn(k, [v])})`;
      case "!=":
        return `(${x} is not null and ${x} <> 'null'::jsonb and not ${this.keyIn(k, [v])})`;
      case "<":
      case "<=":
        return `(${k} ${f.op} ${this.vkey(v)} and ${k} >= ${byteLit(tagOf(v))})`;
      case ">":
      case ">=":
        return `(${k} ${f.op} ${this.vkey(v)} and ${k} < ${byteLit(nextTag(tagOf(v)))})`;
      case "in": {
        // Firestore never matches null or NaN through `in` (they need ==).
        const list = f.list!.filter((e) => e !== null && !isNaNValue(e));
        if (list.length === 0) return "false";
        return `(${this.keyIn(k, list)})`;
      }
      case "not-in":
        if (f.list!.some((e) => e === null)) return "false";
        return `(${x} is not null and ${x} <> 'null'::jsonb and not ${this.keyIn(k, f.list!)})`;
      case "array-contains":
        return (
          `(${this.contains(f.field.segs, v, true)} and jsonb_typeof(${x}) = 'array' and ` +
          `exists (select 1 from jsonb_array_elements(${x}) e where ${this.keyIn(`${this.S}.docstore_key(e.value)`, [v])}))`
        );
      case "array-contains-any": {
        // Like `in`: null and NaN in the list match nothing.
        const list = f.list!.filter((e) => e !== null && !isNaNValue(e));
        if (list.length === 0) return "false";
        return (
          `(jsonb_typeof(${x}) = 'array' and exists (select 1 from jsonb_array_elements(${x}) e where ` +
          `${this.keyIn(`${this.S}.docstore_key(e.value)`, list)}))`
        );
      }
    }
    invalid(`unsupported operator ${f.op}`);
  }

  nameFilter(f: NFieldFilter): string {
    const names = f.names!;
    switch (f.op) {
      case "==":
        return this.nameCmp("=", names[0]);
      case "!=":
        return this.nameCmp("<>", names[0]);
      case "<":
      case "<=":
      case ">":
      case ">=":
        return this.nameCmp(f.op, names[0]);
      case "in":
      case "not-in": {
        // Names no stored document can have (with U+0000) match nothing, and Postgres cannot take U+0000.
        const real = names.filter((n) => rewriteNameBound("=", n) === null);
        if (!real.length) return f.op === "in" ? "false" : "true";
        return f.op === "in" ? `d.path = any(${this.p.add(real)}::text[])` : `not (d.path = any(${this.p.add(real)}::text[]))`;
      }
    }
    invalid(`unsupported operator ${f.op} on __name__`);
  }

  /** WHERE clause for a cursor bound. after = start bound, else end bound. */
  bound(b: NBound, after: boolean): string {
    const ors: string[] = [];
    const eqs: string[] = [];
    const n = b.values.length;
    for (let i = 0; i < n; i++) {
      const o = this.q.orderBy[i];
      const forward = (o.dir === "asc") === after;
      const op = forward ? ">" : "<";
      const val = b.values[i];
      const needEq = i < n - 1 || b.inclusive;
      let cmp: string;
      let eq = "";
      if (o.field.isName) {
        cmp = this.nameCmp(op, val as string);
        if (needEq) eq = this.nameCmp("=", val as string);
      } else {
        const k = this.key(o.field);
        const vk = this.vkey(val as Encoded);
        cmp = `${k} ${op} ${vk}`;
        eq = `${k} = ${vk}`;
      }
      ors.push([...eqs, cmp].join(" and "));
      if (needEq) eqs.push(eq);
    }
    if (b.inclusive) ors.push(eqs.join(" and "));
    return "(" + ors.map((x) => `(${x})`).join(" or ") + ")";
  }

  where(): string {
    const q = this.q;
    const parts: string[] = ["not d.deleted"];
    if (!q.group || q.collectionId) parts.push(`d.coll_id = ${quoteLiteral(q.collectionId)}`);
    if (!q.group) parts.push(`d.parent = ${this.p.add(q.parent)}`);
    else if (q.parent) parts.push(`starts_with(d.path, ${this.p.add(q.parent + "/")})`);
    if (q.filter.filters.length) parts.push(this.filter(q.filter));
    for (const o of q.orderBy) if (!o.field.isName) parts.push(`${this.key(o.field)} is not null`);
    for (const f of this.required) if (!f.isName) parts.push(`${this.raw(f)} is not null`);
    if (q.start) parts.push(this.bound(q.start, true));
    if (q.end) parts.push(this.bound(q.end, false));
    return parts.join(" and ");
  }

  orderExprs(): string[] {
    return this.q.orderBy.map((o) => (o.field.isName ? this.nameOrderExpr() : this.key(o.field)));
  }
}

/**
 * Compile a QuerySpec to one SELECT over docstore_docs returning DOC_COLUMNS in the query's final order
 * (limitToLast is applied in SQL and the rows come back in the user-visible order).
 */
export function compileQuery(spec: QuerySpec, opts: CompileOptions = {}): { sql: string; params: unknown[] } {
  const q = normalizeQuery(spec);
  const c = new SqlCompiler(q, opts.schema ?? DEFAULT_SCHEMA, (opts.requireFields ?? []).map(nfield));
  let cols = opts.columns ?? DOC_COLUMNS;
  if (!opts.columns && q.select) {
    const proj = `${c.S}.docstore_select(d.data, ${c.p.add(JSON.stringify(q.select))}::jsonb) as data`;
    cols = cols.replace(/(^|, )data(,|$)/, (_m, a, b) => `${a}${proj}${b}`);
  }
  const where = [c.where(), ...(opts.extraWhere ?? [])].join(" and ");
  const exprs = c.orderExprs();
  const reverse = q.limitToLast != null;
  const dirs = q.orderBy.map((o) => (reverse ? (o.dir === "asc" ? "desc" : "asc") : o.dir));
  if (opts.orderFirst) {
    if (reverse) invalid("orderFirst cannot be combined with limitToLast");
    exprs.unshift(opts.orderFirst);
    dirs.unshift("asc");
  }
  const tail =
    (q.limit != null ? ` limit ${q.limit}` : q.limitToLast != null ? ` limit ${q.limitToLast}` : "") +
    (q.offset ? ` offset ${q.offset}` : "") +
    (opts.forUpdate ? " for update of d" : "");
  if (!reverse) {
    const order = exprs.map((e, i) => `${e} ${dirs[i]}`).join(", ");
    const sql = `select ${prefixCols(cols)} from ${c.S}.docstore_docs d where ${where} order by ${order}${tail}`;
    return { sql, params: c.p.values };
  }
  const keyCols = exprs.map((e, i) => `${e} as _k${i}`).join(", ");
  const inner =
    `select ${prefixCols(cols)}, ${keyCols} from ${c.S}.docstore_docs d where ${where} ` +
    `order by ${exprs.map((e, i) => `${e} ${dirs[i]}`).join(", ")}${tail}`;
  const outerOrder = q.orderBy.map((o, i) => `_k${i} ${o.dir}`).join(", ");
  return { sql: `select * from (${inner}) q order by ${outerOrder}`, params: c.p.values };
}

/** Prefix bare column names with the table alias (computed expressions are left alone). */
function prefixCols(cols: string): string {
  return cols.replace(/(^|[\s,(])(path|parent|coll_id|doc_id|data|version|deleted|create_time|update_time)\b(?!\s*\()/g, (m, pre, col, off, s) => {
    // Do not touch "as <name>" aliases or already-qualified names.
    const before = s.slice(0, off + pre.length);
    if (/\bas\s*$/i.test(before) || /\.\s*$/.test(before)) return m;
    return `${pre}d.${col}`;
  });
}

/** count() over a query (respects limit / offset / cursors like Firestore). */
export function compileCount(spec: QuerySpec, opts: CompileOptions = {}): { sql: string; params: unknown[] } {
  const { sql, params } = compileQuery({ ...spec, select: undefined }, { ...opts, columns: "1 as one" });
  return { sql: `select count(*)::bigint as count from (${sql}) c`, params };
}

// ---------- in-memory ----------

function fieldValue(path: string, data: Record<string, Encoded>, f: NField): Encoded | string | undefined {
  if (f.isName) return path;
  return getField(data as Encoded, f.segs);
}

function matchFieldFilter(f: NFieldFilter, path: string, data: Record<string, Encoded>, group: boolean): boolean {
  if (f.field.isName) {
    const names = f.names!;
    if (f.op !== "in" && f.op !== "not-in") {
      const b = rewriteNameBound(f.op === "==" ? "=" : f.op === "!=" ? "<>" : (f.op as "<" | "<=" | ">" | ">="), names[0]);
      if (typeof b === "boolean") return b;
      if (b) return matchesNameBound(b, path);
    }
    const c = comparePaths(path, names[0]);
    switch (f.op) {
      case "==":
        return c === 0;
      case "!=":
        return c !== 0;
      case "<":
        return c < 0;
      case "<=":
        return c <= 0;
      case ">":
        return c > 0;
      case ">=":
        return c >= 0;
      case "in":
        return names.includes(path);
      case "not-in":
        return !names.includes(path);
    }
    return false;
  }
  void group;
  const other = getField(data as Encoded, f.field.segs);
  if (other === undefined) return false;
  const v = f.value;
  switch (f.op) {
    case "==":
      return compareValues(other, v) === 0;
    case "!=":
      return other !== null && compareValues(other, v) !== 0;
    case "<":
    case "<=":
    case ">":
    case ">=": {
      if (isNaNValue(other) !== isNaNValue(v) || tagOf(other) !== tagOf(v)) return false;
      const c = compareValues(other, v);
      return f.op === "<" ? c < 0 : f.op === "<=" ? c <= 0 : f.op === ">" ? c > 0 : c >= 0;
    }
    case "in":
      return other !== null && f.list!.some((e) => e !== null && !isNaNValue(e) && compareValues(other, e) === 0);
    case "not-in":
      if (f.list!.some((e) => e === null)) return false;
      return other !== null && !f.list!.some((e) => compareValues(other, e) === 0);
    case "array-contains":
      return Array.isArray(other) && other.some((e) => compareValues(e, v) === 0);
    case "array-contains-any":
      return Array.isArray(other) && other.some((e) => f.list!.some((x) => x !== null && !isNaNValue(x) && compareValues(e, x) === 0));
  }
  return false;
}

function matchFilter(f: NFilter, path: string, data: Record<string, Encoded>, group: boolean): boolean {
  if (f.kind === "field") return matchFieldFilter(f, path, data, group);
  if (f.kind === "and") return f.filters.every((x) => matchFilter(x, path, data, group));
  return f.filters.some((x) => matchFilter(x, path, data, group));
}

function cmpAt(q: NormalizedQuery, i: number, a: Encoded | string, b: Encoded | string): number {
  const o = q.orderBy[i];
  const c = o.field.isName ? comparePaths(a as string, b as string) : compareValues(a as Encoded, b as Encoded);
  return o.dir === "desc" ? -c : c;
}

function boundCompare(q: NormalizedQuery, b: NBound, path: string, data: Record<string, Encoded>): number {
  for (let i = 0; i < b.values.length; i++) {
    const v = fieldValue(path, data, q.orderBy[i].field);
    if (v === undefined) return NaN;
    const c = cmpAt(q, i, v, b.values[i]);
    if (c !== 0) return c;
  }
  return 0;
}

/** Is a document in scope of the query (collection / collection group / ancestor)? */
export function inScope(spec: QuerySpec, docPath: string): boolean {
  const q = normalizeQuery(spec);
  const segs = splitPath(docPath);
  if (segs.length % 2 !== 0 || segs.length === 0) return false;
  if (q.group) {
    if (q.collectionId && segs[segs.length - 2] !== q.collectionId) return false;
    return !q.parent || docPath.startsWith(q.parent + "/");
  }
  return segs.slice(0, -1).join("/") === q.parent;
}

/**
 * Does a document (stored encoding) satisfy the query's scope, filters, orderBy existence and cursor bounds?
 * limit / offset are not per-document and are not evaluated here.
 */
export function matches(spec: QuerySpec, docPath: string, data: Record<string, unknown>): boolean {
  const q = normalizeQuery(spec);
  const path = splitPath(docPath).join("/");
  if (!inScope(spec, path)) return false;
  const d = (data ?? {}) as Record<string, Encoded>;
  if (!matchFilter(q.filter, path, d, q.group)) return false;
  for (const o of q.orderBy) if (!o.field.isName && getField(d as Encoded, o.field.segs) === undefined) return false;
  if (q.start) {
    const c = boundCompare(q, q.start, path, d);
    if (!(q.start.inclusive ? c >= 0 : c > 0)) return false;
  }
  if (q.end) {
    const c = boundCompare(q, q.end, path, d);
    if (!(q.end.inclusive ? c <= 0 : c < 0)) return false;
  }
  return true;
}

/** Comparator in the query's (user-visible) result order. */
export function compareDocs(spec: QuerySpec): (a: { path: string; data: Record<string, unknown> }, b: { path: string; data: Record<string, unknown> }) => number {
  const q = normalizeQuery(spec);
  return (a, b) => {
    for (let i = 0; i < q.orderBy.length; i++) {
      const f = q.orderBy[i].field;
      const av = fieldValue(a.path, a.data as Record<string, Encoded>, f);
      const bv = fieldValue(b.path, b.data as Record<string, Encoded>, f);
      if (av === undefined || bv === undefined) {
        if (av === bv) continue;
        return av === undefined ? -1 : 1;
      }
      const c = cmpAt(q, i, av, bv);
      if (c !== 0) return c;
    }
    return 0;
  };
}

/**
 * Run the whole query in memory over a set of documents (filters, order, cursors, offset, limit,
 * limitToLast). Used by tests and by realtime to cross-check SQL.
 */
export function runInMemory<T extends { path: string; data: Record<string, unknown> }>(spec: QuerySpec, docs: T[]): T[] {
  const q = normalizeQuery(spec);
  const cmp = compareDocs(spec);
  let rows = docs.filter((d) => matches(spec, d.path, d.data)).sort(cmp);
  if (q.limitToLast != null) {
    rows = rows.reverse();
    if (q.offset) rows = rows.slice(q.offset);
    rows = rows.slice(0, q.limitToLast).reverse();
    return rows;
  }
  if (q.offset) rows = rows.slice(q.offset);
  if (q.limit != null) rows = rows.slice(0, q.limit);
  return rows;
}

/** select() projection on stored data. */
export function projectData(data: Record<string, unknown>, select: string[]): Record<string, unknown> {
  const out: Record<string, any> = {};
  for (const f of select) {
    const user = parseFieldPath(f);
    if (isDocumentIdField(user)) continue;
    const segs = storedSegments(user);
    const v = getField(data as Encoded, segs);
    if (v === undefined) continue;
    let dst = out;
    for (let i = 0; i < segs.length - 1; i++) {
      if (typeof dst[segs[i]] !== "object" || dst[segs[i]] === null) dst[segs[i]] = {};
      dst = dst[segs[i]];
    }
    dst[segs[segs.length - 1]] = v;
  }
  return out;
}
