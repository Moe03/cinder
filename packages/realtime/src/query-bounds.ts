// Bounds on an end user's query, shared by the WebSocket gateway and @cinderdb/wire so both refuse the same queries:
// filter count, nesting and shape, value-list sizes, orderBy and cursor lengths, select size, and limit and offset.

export interface QueryBounds {
  /** Field filters per query, counted through and / or composites (default 100). */
  maxFilters?: number;
  /** Values in one in, not-in or array-contains-any filter (default 30). */
  maxFilterValues?: number;
  /** Largest limit, limitToLast and offset (default 10,000); Postgres walks every skipped row of an offset. */
  maxResults?: number;
}

/** Returns why the query is refused, or null when it is within bounds. `s` is a QuerySpec-shaped object. */
export function queryBoundsError(s: any, bounds: QueryBounds = {}): string | null {
  const maxFilters = bounds.maxFilters ?? 100;
  const maxValues = bounds.maxFilterValues ?? 30;
  const maxResults = bounds.maxResults ?? 10_000;
  let n = 0;
  const walk = (f: any, depth: number): string | null => {
    if (!f || typeof f !== "object") return "invalid filter";
    if (depth > 8) return "filters nested too deeply";
    // Composite exactly when core treats it as one (op and / or with a filters list). A filter that is half field
    // filter, half composite would be read one way here (and by the policy) and another way by core.
    const composite = f.op === "and" || f.op === "or";
    if ("filters" in f || composite) {
      if (!composite || !Array.isArray(f.filters) || "field" in f || "value" in f) return "invalid filter";
      for (const x of f.filters) {
        const e = walk(x, depth + 1);
        if (e) return e;
      }
      return null;
    }
    if (typeof f.field !== "string") return "invalid filter";
    if (++n > maxFilters) return `at most ${maxFilters} filters per query`;
    if ((f.op === "in" || f.op === "not-in" || f.op === "array-contains-any") && Array.isArray(f.value) && f.value.length > maxValues) {
      return `at most ${maxValues} values in an ${f.op} filter`;
    }
    return null;
  };
  for (const f of s.where ?? []) {
    const e = walk(f, 0);
    if (e) return e;
  }
  if ((s.orderBy ?? []).length > 32) return "at most 32 orderBy clauses";
  for (const k of ["startAt", "startAfter", "endAt", "endBefore"]) if (s[k] != null && (!Array.isArray(s[k]) || s[k].length > 33)) return `invalid ${k}`;
  if (s.select != null && (!Array.isArray(s.select) || s.select.length > 1000)) return "invalid select";
  if ((s.limit ?? 0) > maxResults || (s.limitToLast ?? 0) > maxResults) return `limit is at most ${maxResults}`;
  if ((s.offset ?? 0) > maxResults) return `offset is at most ${maxResults}`;
  return null;
}
