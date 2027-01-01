// Aggregation queries (count, sum, average) compiled to one SQL statement, plus the same arithmetic in memory.
//
// Firestore semantics (checked against the emulator by the parity suite, scenarios/aggregates.ts):
// - sum() and average() only see documents that have the field (any value, null included): the field acts like
//   the existence filter an orderBy implies, so count() in the same aggregation counts those documents too;
// - non-numeric values are ignored; sum() of no numbers is 0, average() of no numbers is null;
// - NaN anywhere gives NaN, +Infinity and -Infinity together give NaN, otherwise an infinity wins;
// - integers are summed exactly, and a sum outside int64 is returned as a double;
// - as soon as a double is involved the result is a double, whole or not, and every value is summed as one with Kahan
//   compensation in query order (what the emulator does: 0.1 + 0.2 + 0.3 is 0.6, average(0.1, 0.2) is
//   0.15000000000000002); average() divides that sum by the number of numeric values;
// - at most 5 aggregations per query, and __name__ cannot be aggregated (server errors, invalid-argument).

import { DocstoreError } from "./errors";
import { isDocumentIdField, parseFieldPath } from "./paths";
import { CompileOptions, QuerySpec, compileQuery } from "./query";
import { DEFAULT_SCHEMA, quoteIdent, textArrayLiteral } from "./schema";
import { INT64_MAX, INT64_MIN } from "./paths";
import { Encoded, getField, int64Of, storedSegments } from "./values";

export type AggregateOp = "count" | "sum" | "avg";

/** One aggregation: its result alias, kind and (for sum / avg) the field path in user form ("a.b", "`x.y`"). */
export interface AggregateSpec {
  alias: string;
  op: AggregateOp;
  field?: string;
}

export const MAX_AGGREGATIONS = 5;

/** A sum of integers beyond 2^53 is a bigint; every other result is a number. */
export type AggregateResult = Record<string, number | bigint | null>;

/**
 * On an AggregateResult (not enumerable): the aliases of the sums that are doubles in Firestore: a double took part, or
 * the integers added up to more than int64 holds. The number alone does not say so when it is whole (22.5 + 0.5 is 23.0).
 */
export const DOUBLE_SUMS = Symbol.for("cinder.aggregate.doubleSums");

/** Per-field partial results, the same from SQL and from memory. */
interface Partial {
  /** Finite numbers seen. */
  n: number;
  /** How many of them are doubles (plain numbers that are not safe integers). */
  doubles: number;
  /** Exact sum of all of them as a decimal string (used when there are no doubles). */
  exact: string;
  /** Compensated double sum of all of them in query order (used when there are doubles). */
  kahan: number;
  nan: number;
  pinf: number;
  ninf: number;
}

function serverInvalid(msg: string): never {
  throw new DocstoreError("invalid-argument", msg, { serverSide: true });
}

interface Prepared {
  aggs: AggregateSpec[];
  /** Distinct fields (user form) with their stored segments. */
  fields: { field: string; segs: string[] }[];
  fieldIndex: Map<string, number>;
}

function prepare(aggs: readonly AggregateSpec[]): Prepared {
  if (!Array.isArray(aggs) || aggs.length === 0) serverInvalid("An aggregation query needs at least one aggregation.");
  if (aggs.length > MAX_AGGREGATIONS) {
    serverInvalid(`The maximum number of aggregations allowed in an aggregation query is ${MAX_AGGREGATIONS}. Received: ${aggs.length}`);
  }
  const fields: Prepared["fields"] = [];
  const fieldIndex = new Map<string, number>();
  const aliases = new Set<string>();
  for (const a of aggs) {
    if (!a || typeof a.alias !== "string" || a.alias === "") serverInvalid("Every aggregation needs a non-empty alias.");
    if (aliases.has(a.alias)) serverInvalid(`Duplicate aggregation alias '${a.alias}'.`);
    aliases.add(a.alias);
    if (a.op === "count") continue;
    if (a.op !== "sum" && a.op !== "avg") serverInvalid(`Unknown aggregation '${String(a.op)}'.`);
    if (typeof a.field !== "string" || a.field === "") serverInvalid(`The ${a.op} aggregation needs a field.`);
    const user = parseFieldPath(a.field);
    if (isDocumentIdField(user)) serverInvalid("Aggregations are not supported for the property: __key__");
    const key = user.join("\u0000");
    if (!fieldIndex.has(key)) {
      fieldIndex.set(key, fields.length);
      fields.push({ field: a.field, segs: storedSegments(user) });
    }
  }
  return { aggs: [...aggs], fields, fieldIndex };
}

function fieldSlot(p: Prepared, field: string): number {
  return p.fieldIndex.get(parseFieldPath(field).join("\u0000"))!;
}

const NAN = `'{"__t":"num","v":"NaN"}'::jsonb`;
const PINF = `'{"__t":"num","v":"Infinity"}'::jsonb`;
const NINF = `'{"__t":"num","v":"-Infinity"}'::jsonb`;

/**
 * One SELECT returning every aggregation of `aggs` over the query (filters, cursors, offset, limit and limitToLast
 * as Firestore applies them). Decode its single row with aggregateFromRow.
 */
export function compileAggregate(
  spec: QuerySpec,
  aggs: readonly AggregateSpec[],
  opts: Pick<CompileOptions, "schema"> = {}
): { sql: string; params: unknown[]; decode(row: Record<string, unknown>): AggregateResult; total(row: Record<string, unknown>): number } {
  const p = prepare(aggs);
  const columns = p.fields.length ? p.fields.map((f, i) => `d.data #> ${textArrayLiteral(f.segs)} as f${i}`).join(", ") : "1 as one";
  const inner = compileQuery({ ...spec, select: undefined }, { schema: opts.schema, columns, requireFields: p.fields.map((f) => f.field) });
  const outs = ["count(*)::bigint as c"];
  const S = quoteIdent(opts.schema ?? DEFAULT_SCHEMA);
  p.fields.forEach((_f, i) => {
    const x = `q.f${i}`;
    const plain = `jsonb_typeof(${x}) = 'number'`;
    const int = `${x}->>'__t' = 'int'`;
    const dbl = `${plain} and not (abs((${x})::numeric) <= 9007199254740991 and (${x})::numeric = trunc((${x})::numeric))`;
    outs.push(
      `count(*) filter (where ${plain} or ${int})::bigint as n${i}`,
      `count(*) filter (where ${dbl})::bigint as d${i}`,
      `(coalesce(sum((${x})::numeric) filter (where ${plain}), 0) + coalesce(sum((${x}->>'v')::numeric) filter (where ${int}), 0))::text as s${i}`,
      // Rows reach the aggregate in the subquery's order (no parallel plan: docstore_ksum has no combine function).
      `coalesce(${S}.docstore_ksum(case when ${plain} then (${x})::float8 else (${x}->>'v')::float8 end) filter (where ${plain} or ${int}), 0) as k${i}`,
      `count(*) filter (where ${x} = ${NAN})::bigint as nan${i}`,
      `count(*) filter (where ${x} = ${PINF})::bigint as pinf${i}`,
      `count(*) filter (where ${x} = ${NINF})::bigint as ninf${i}`
    );
  });
  const sql = `select ${outs.join(", ")} from (${inner.sql}) q`;
  return {
    sql,
    params: inner.params,
    decode(row) {
      const parts: Partial[] = p.fields.map((_f, i) => ({
        n: Number(row[`n${i}`]),
        doubles: Number(row[`d${i}`]),
        exact: String(row[`s${i}`]),
        kahan: Number(row[`k${i}`]),
        nan: Number(row[`nan${i}`]),
        pinf: Number(row[`pinf${i}`]),
        ninf: Number(row[`ninf${i}`]),
      }));
      return finish(p, Number(row.c), parts);
    },
    total: (row) => Number(row.c),
  };
}

function finish(p: Prepared, count: number, parts: Partial[]): AggregateResult {
  const out: AggregateResult = {};
  const doubleSums = new Set<string>();
  Object.defineProperty(out, DOUBLE_SUMS, { value: doubleSums });
  for (const a of p.aggs) {
    if (a.op === "count") {
      out[a.alias] = count;
      continue;
    }
    const x = parts[fieldSlot(p, a.field!)];
    const special = x.nan > 0 || (x.pinf > 0 && x.ninf > 0) ? NaN : x.pinf > 0 ? Infinity : x.ninf > 0 ? -Infinity : undefined;
    const total = x.doubles > 0 ? x.kahan : Number(x.exact);
    if (a.op === "sum") {
      // A double anywhere, or a sum outside int64, makes the result a double; otherwise it is the exact integer.
      const exact = special === undefined && x.doubles === 0 ? BigInt(x.exact) : undefined;
      const isInt = exact !== undefined && exact >= INT64_MIN && exact <= INT64_MAX;
      if (!isInt) doubleSums.add(a.alias);
      out[a.alias] = isInt ? (Number.isSafeInteger(total) ? total : exact) : (special ?? total);
      continue;
    }
    const seen = x.n + x.nan + x.pinf + x.ninf;
    if (seen === 0) out[a.alias] = null;
    else out[a.alias] = special ?? total / x.n;
  }
  return out;
}

/**
 * The same aggregations over documents already in memory (stored encoding), in the query's final window. Used where
 * SQL is not available (the remote store). The caller applies the query and the field-existence filter
 * (aggregateRequiredFields) before passing the documents.
 */
export function aggregateInMemory(docs: readonly { data: Record<string, unknown> }[], aggs: readonly AggregateSpec[]): AggregateResult {
  const p = prepare(aggs);
  const parts: Partial[] = p.fields.map(() => ({ n: 0, doubles: 0, exact: "0", kahan: 0, nan: 0, pinf: 0, ninf: 0 }));
  const exact = p.fields.map(() => 0n);
  const comp = p.fields.map(() => 0);
  let count = 0;
  for (const d of docs) {
    const vals = p.fields.map((f) => getField(d.data as Encoded, f.segs));
    if (vals.some((v) => v === undefined)) continue;
    count++;
    vals.forEach((raw, i) => {
      const x = parts[i];
      const big = int64Of(raw);
      const v = big === undefined ? raw : Number(big);
      if (typeof v === "number") {
        x.n++;
        if (big !== undefined) exact[i] += big;
        else if (Number.isSafeInteger(v)) exact[i] += BigInt(v);
        else x.doubles++;
        // Kahan step, the same as docstore_ksum_step; an overflow makes the sum infinite for good.
        if (!Number.isFinite(x.kahan)) {
          x.kahan += v;
          return;
        }
        const t = v - comp[i];
        const vel = x.kahan + t;
        if (!Number.isFinite(vel)) {
          x.kahan = vel;
          comp[i] = 0;
          return;
        }
        comp[i] = vel - x.kahan - t;
        x.kahan = vel;
      } else if (v && typeof v === "object" && !Array.isArray(v) && (v as any).__t === "num") {
        const k = (v as any).v;
        if (k === "NaN") x.nan++;
        else if (k === "Infinity") x.pinf++;
        else if (k === "-Infinity") x.ninf++;
      }
    });
  }
  parts.forEach((x, i) => {
    x.exact = exact[i].toString();
    x.kahan -= comp[i];
  });
  return finish(p, count, parts);
}

/** Field paths sum() / average() require on every counted document (validated like compileAggregate). */
export function aggregateRequiredFields(aggs: readonly AggregateSpec[]): string[] {
  return prepare(aggs).fields.map((f) => f.field);
}
