// Vector search (Firestore's Query.findNearest) with pgvector when the extension is installed, in memory otherwise.
//
// Candidates are the query's documents (filters only) whose field holds a vector ({"__t":"vec"}) with as many
// dimensions as the query vector; plain arrays and other dimensions are never candidates, as in Firestore.
// With pgvector, Postgres computes the distances (vector type, C code) and returns only the nearest rows, so a
// collection is never shipped to Node. pgvector works in float4, so the rows it picks are re-scored here in float64
// and the final order, thresholds and returned distances are exact (a small margin of extra rows absorbs float4
// ties at the cut). Without pgvector the candidate rows are read (vector field only) and scored in memory.
//
// Distances, as Firestore reports them: EUCLIDEAN is the L2 distance, COSINE is 1 - cosine similarity, DOT_PRODUCT is
// the dot product (larger is nearer). distanceThreshold keeps distance <= threshold, or dot >= threshold.
//
// No vector index is created: Firestore's `flat` vector index is an exact search, and an approximate pgvector HNSW
// index would change results. The scan is still done by Postgres in C, next to the data.

import type { Pool, PoolClient } from "pg";
import { DocstoreError } from "./errors";
import { isDocumentIdField, parseFieldPath } from "./paths";
import { QuerySpec, compileQuery } from "./query";
import { DEFAULT_SCHEMA, textArrayLiteral } from "./schema";
import { Encoded, getField, storedSegments } from "./values";

type Client = Pick<Pool | PoolClient, "query">;

export type DistanceMeasure = "EUCLIDEAN" | "COSINE" | "DOT_PRODUCT";

export interface VectorSearch {
  /** Field path in user form. */
  field: string;
  queryVector: number[];
  limit: number;
  distanceMeasure: DistanceMeasure;
  distanceThreshold?: number;
}

export const MAX_VECTOR_LIMIT = 1000;
/** pgvector's largest vector (without an index). */
const PGVECTOR_MAX_DIMS = 16000;

function serverInvalid(msg: string): never {
  throw new DocstoreError("invalid-argument", msg, { serverSide: true });
}

/** Server-side validation, with Firestore's messages. */
export function validateVectorSearch(v: VectorSearch): void {
  if (!Number.isInteger(v.limit) || v.limit < 1 || v.limit > MAX_VECTOR_LIMIT) {
    serverInvalid(`limit must be a positive integer of at most ${MAX_VECTOR_LIMIT}, but was ${v.limit}.`);
  }
  if (v.distanceMeasure !== "EUCLIDEAN" && v.distanceMeasure !== "COSINE" && v.distanceMeasure !== "DOT_PRODUCT") {
    serverInvalid(`Unsupported distance measure: ${String(v.distanceMeasure)}.`);
  }
  if (!Array.isArray(v.queryVector) || v.queryVector.length === 0 || v.queryVector.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
    serverInvalid("The query vector must be a non-empty list of finite numbers.");
  }
  if (v.queryVector.length > 2048) serverInvalid("The query vector has more than 2048 dimensions.");
  if (v.distanceThreshold !== undefined && (typeof v.distanceThreshold !== "number" || Number.isNaN(v.distanceThreshold))) {
    serverInvalid("distanceThreshold must be a number.");
  }
  if (isDocumentIdField(parseFieldPath(v.field))) serverInvalid("findNearest cannot search __name__.");
}

/** Firestore's distance between two vectors of the same length. */
export function vectorDistance(measure: DistanceMeasure, a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  let sq = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
    sq += (a[i] - b[i]) ** 2;
  }
  if (measure === "EUCLIDEAN") return Math.sqrt(sq);
  if (measure === "DOT_PRODUCT") return dot;
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Is `d` nearer than (or within) the threshold for this measure? */
function withinThreshold(v: VectorSearch, d: number): boolean {
  if (v.distanceThreshold === undefined) return true;
  return v.distanceMeasure === "DOT_PRODUCT" ? d >= v.distanceThreshold : d <= v.distanceThreshold;
}

/** The stored vector at `segs`, if it has `dims` dimensions. */
export function storedVector(data: Record<string, unknown>, segs: string[], dims: number): number[] | null {
  const v = getField(data as Encoded, segs);
  if (!v || typeof v !== "object" || Array.isArray(v) || (v as any).__t !== "vec") return null;
  const arr = (v as any).v;
  if (!Array.isArray(arr) || arr.length !== dims || arr.some((x) => typeof x !== "number")) return null;
  return arr as number[];
}

/**
 * Score, threshold, order (nearest first; ties keep the input order, which is document order) and cut candidates.
 * Shared by both paths so they agree to the last bit.
 */
export function rankNearest<T extends { data: Record<string, unknown> }>(rows: readonly T[], v: VectorSearch): { row: T; distance: number }[] {
  const segs = storedSegments(parseFieldPath(v.field));
  const scored: { row: T; distance: number; i: number }[] = [];
  rows.forEach((row, i) => {
    const vec = storedVector(row.data, segs, v.queryVector.length);
    if (!vec) return;
    const distance = vectorDistance(v.distanceMeasure, vec, v.queryVector);
    if (Number.isNaN(distance) || !withinThreshold(v, distance)) return;
    scored.push({ row, distance, i });
  });
  const dir = v.distanceMeasure === "DOT_PRODUCT" ? -1 : 1;
  scored.sort((a, b) => (a.distance === b.distance ? a.i - b.i : dir * (a.distance - b.distance)));
  return scored.slice(0, v.limit).map(({ row, distance }) => ({ row, distance }));
}

const pgvectorCache = new WeakMap<object, Map<string, Promise<boolean>>>();

/** Whether the pgvector extension is installed in this database (cached per pool; schema-independent). */
export function hasPgvector(pool: Client): Promise<boolean> {
  let m = pgvectorCache.get(pool);
  if (!m) pgvectorCache.set(pool, (m = new Map()));
  let p = m.get("vector");
  if (!p) {
    p = pool
      .query(`select n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'`)
      .then((r: any) => r.rows.length > 0)
      .catch(() => false);
    m.set("vector", p);
  }
  return p;
}

/** Forget the cached pgvector probe (after CREATE EXTENSION in a running process). */
export function resetPgvectorCache(pool: Client): void {
  pgvectorCache.delete(pool);
}

/**
 * SQL expression giving the field as a pgvector `vector(dims)`, or null when it is not a vector of that size.
 * Index definitions (schema.ts) use the same text, so the planner can match them.
 */
export function pgvectorExpr(segs: readonly string[], dims: number, alias = ""): string {
  const a = alias ? alias + "." : "";
  const tag = `${a}data #>> ${textArrayLiteral([...segs, "__t"])}`;
  const arr = `${a}data #> ${textArrayLiteral([...segs, "v"])}`;
  // Nested CASE: each test runs only when the one before passed (jsonb_array_length fails on a non-array).
  // A vector holding a non-finite element (stored as a string) is never a candidate, as in memory (storedVector).
  return `(case when ${tag} = 'vec' and jsonb_typeof(${arr}) = 'array' then case when jsonb_array_length(${arr}) = ${dims} and not jsonb_path_exists(${arr}, '$[*] ? (@.type() != "number")') then (${arr})::text::vector(${dims}) end end)`;
}

const PG_OPS: Record<DistanceMeasure, string> = { EUCLIDEAN: "<->", COSINE: "<=>", DOT_PRODUCT: "<#>" };

/** Rows to fetch from pgvector for a limit: float4 scoring can swap neighbours at the cut, so take a margin. */
function margin(limit: number): number {
  return Math.min(limit * 2 + 16, limit + 200);
}

/**
 * The nearest documents of `spec` (its filters; cursors, orders and limits do not apply to a vector search) as
 * full rows of `columns` plus their exact distance.
 */
export async function findNearest<R extends { data: Record<string, unknown> }>(
  client: Client,
  spec: QuerySpec,
  v: VectorSearch,
  opts: { schema?: string; columns: string; mapRow: (row: any) => R; pgvector?: boolean }
): Promise<{ row: R; distance: number }[]> {
  validateVectorSearch(v);
  const schema = opts.schema ?? DEFAULT_SCHEMA;
  const segs = storedSegments(parseFieldPath(v.field));
  const dims = v.queryVector.length;
  const base: QuerySpec = { ...spec, orderBy: [], limit: undefined, limitToLast: undefined, offset: undefined, select: undefined };
  for (const k of ["startAt", "startAfter", "endAt", "endBefore"] as const) delete base[k];
  const usePg = (opts.pgvector ?? (await hasPgvector(client))) && dims <= PGVECTOR_MAX_DIMS;
  if (usePg) {
    const expr = pgvectorExpr(segs, dims, "d");
    // The query vector is inlined (validated finite numbers), so the statement has no extra parameter.
    const dist = `(${expr} ${PG_OPS[v.distanceMeasure]} '[${v.queryVector.map((x) => String(x)).join(",")}]'::vector(${dims}))`;
    // Ordered by distance first; compileQuery's own order (__name__) is the tie-break.
    const q = compileQuery({ ...base, limit: margin(v.limit) }, { schema, columns: opts.columns, extraWhere: [`${expr} is not null`], orderFirst: dist });
    const r = await client.query(q.sql, q.params);
    return rankNearest(r.rows.map(opts.mapRow), v);
  }
  // In memory: only documents whose field is a vector of the right size, in document order.
  const tag = `d.data #>> ${textArrayLiteral([...segs, "__t"])}`;
  const arr = `d.data #> ${textArrayLiteral([...segs, "v"])}`;
  const sized = `(case when ${tag} = 'vec' and jsonb_typeof(${arr}) = 'array' then jsonb_array_length(${arr}) end) = ${dims}`;
  const q = compileQuery(base, { schema, columns: opts.columns, extraWhere: [sized] });
  const r = await client.query(q.sql, q.params);
  return rankNearest(r.rows.map(opts.mapRow), v);
}
