// QuerySpec helpers: find the constraints that prove every result of a query is readable,
// the way Firestore rules evaluate `list` against query filters instead of documents.

import type { Filter, FieldFilter, QuerySpec } from "./types";

/** All filters that are guaranteed to hold for every result (top-level AND, nested AND; OR branches ignored). */
function requiredFilters(filters: Filter[] | undefined): FieldFilter[] {
  const out: FieldFilter[] = [];
  for (const f of filters || []) {
    if (!f || typeof f !== "object") continue;
    if ("filters" in f) {
      if (f.op === "and") out.push(...requiredFilters(f.filters));
      else if (f.op === "or" && f.filters.length === 1) out.push(...requiredFilters(f.filters));
      continue;
    }
    out.push(f as FieldFilter);
  }
  return out;
}

/**
 * Each entry is a set of values the field is restricted to by one filter (`==` gives one value, `in` gives several).
 * A query is safe when, for at least one entry, every value is permitted.
 */
export function eqConstraints(spec: QuerySpec, field: string): unknown[][] {
  const out: unknown[][] = [];
  for (const f of requiredFilters(spec.where)) {
    if (f.field !== field) continue;
    if (f.op === "==") out.push([f.value]);
    else if (f.op === "in" && Array.isArray(f.value) && f.value.length > 0) out.push(f.value);
  }
  return out;
}

export function arrayContainsValues(spec: QuerySpec, field: string): unknown[] {
  return requiredFilters(spec.where)
    .filter((f) => f.field === field && f.op === "array-contains")
    .map((f) => f.value);
}

/** True when one constraint on `field` restricts results to values that all pass `ok`. */
export async function someConstraintAllows(
  spec: QuerySpec,
  field: string,
  ok: (value: unknown) => Promise<boolean> | boolean
): Promise<boolean> {
  for (const values of eqConstraints(spec, field)) {
    let all = true;
    for (const value of values) {
      if (!(await ok(value))) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}

/** Document paths a `__name__ ==` / `__name__ in` constraint restricts the query to, or null. */
export function nameConstraintPaths(spec: QuerySpec): string[] | null {
  const sets = eqConstraints(spec, "__name__");
  if (!sets.length) return null;
  const values = sets[0];
  const paths: string[] = [];
  for (const raw of values) {
    let v: unknown = raw;
    if (v && typeof v === "object" && (v as { __t?: unknown }).__t === "ref") v = (v as { p?: unknown }).p;
    if (typeof v !== "string" || !v) return null;
    const s = v.replace(/^\/+/, "");
    if (s.includes("/")) {
      const i = s.lastIndexOf("/");
      if (s.slice(0, i) !== spec.parent) return null;
      paths.push(s);
    } else paths.push(`${spec.parent}/${s}`);
  }
  return paths;
}
