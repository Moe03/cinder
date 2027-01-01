// Query parameters (orderBy, startAt / startAfter, endAt / endBefore, equalTo, limitToFirst / limitToLast) and their
// evaluation, with the firebase JS SDK's semantics (core/view/QueryParams.ts and the Ranged / Limited filters): the
// client re-filters what the server sends with the same rules, so the server must pick exactly the same children.
//
// Wire form (`q` of a listen or get): sp/sn/sin start value, name, inclusive; ep/en/ein end; l limit; vf "l" | "r";
// i index (".key", ".value", a child path; absent = priority).
// REST form: orderBy="$key"|"$value"|"$priority"|"child/path", startAt, startAfter, endAt, endBefore, equalTo (JSON,
// optionally ",\"name\""), limitToFirst, limitToLast.

import {
  MAX_NAME,
  MAX_NODE,
  MIN_NAME,
  RtdbError,
  childKeys,
  childOf,
  compareNodes,
  getAt,
  isLeaf,
  nameCompare,
  normalize,
  parsePath,
  priorityOf,
  type SortNode,
  type Value,
} from "./node";

export type Index = { kind: "priority" } | { kind: "key" } | { kind: "value" } | { kind: "child"; path: string[] };

export interface Bound {
  value: Value;
  /** Tie-break key name; MIN_NAME / MAX_NAME when unset. */
  name: string;
  inclusive: boolean;
}

export interface QueryParams {
  index: Index;
  start?: Bound;
  end?: Bound;
  limit?: number;
  /** "l" keeps the first `limit` children, "r" the last. */
  viewFrom?: "l" | "r";
}

export const DEFAULT_QUERY: QueryParams = { index: { kind: "priority" } };

export function isDefaultQuery(q: QueryParams): boolean {
  return q.index.kind === "priority" && !q.start && !q.end && q.limit === undefined;
}

/** True when the query returns every child (only an orderBy): it is served as the plain path. */
export function loadsAllData(q: QueryParams): boolean {
  return !q.start && !q.end && q.limit === undefined;
}

export function indexToString(i: Index): string {
  switch (i.kind) {
    case "priority":
      return ".priority";
    case "key":
      return ".key";
    case "value":
      return ".value";
    case "child":
      return i.path.join("/");
  }
}

function parseIndex(s: unknown): Index {
  if (s === undefined || s === null || s === ".priority" || s === "$priority") return { kind: "priority" };
  if (s === ".key" || s === "$key") return { kind: "key" };
  if (s === ".value" || s === "$value") return { kind: "value" };
  if (typeof s !== "string" || !s) throw new RtdbError("invalid_query", "invalid index");
  const path = parsePath(s, "orderBy path");
  if (!path.length || path.includes(".priority")) throw new RtdbError("invalid_query", `invalid orderBy path ${JSON.stringify(s)}`);
  return { kind: "child", path };
}

function boundValue(v: unknown, index: Index): Value {
  if (v !== null && typeof v === "object") throw new RtdbError("invalid_query", "query bounds must be strings, numbers, booleans or null");
  const n = normalize(v);
  if (index.kind === "key" && typeof n !== "string") throw new RtdbError("invalid_query", "orderByKey bounds must be strings");
  if (index.kind === "priority" && typeof n === "boolean") throw new RtdbError("invalid_query", "priority bounds must be strings, numbers or null");
  return n;
}

/** The `q` object of a listen or get. */
export function fromWire(q: unknown): QueryParams {
  if (q === undefined || q === null) return { ...DEFAULT_QUERY };
  if (typeof q !== "object" || Array.isArray(q)) throw new RtdbError("invalid_query", "q must be an object");
  const o = q as Record<string, unknown>;
  const index = parseIndex(o.i);
  const out: QueryParams = { index };
  if ("sp" in o) out.start = { value: boundValue(o.sp, index), name: "sn" in o ? String(o.sn) : MIN_NAME, inclusive: o.sin !== false };
  if ("ep" in o) out.end = { value: boundValue(o.ep, index), name: "en" in o ? String(o.en) : MAX_NAME, inclusive: o.ein !== false };
  if ("l" in o) {
    const l = Number(o.l);
    if (!Number.isInteger(l) || l <= 0) throw new RtdbError("invalid_query", "limit must be a positive integer");
    out.limit = l;
    out.viewFrom = o.vf === "r" ? "r" : "l";
  }
  return out;
}

/** Back to the wire object (for the tag bookkeeping of revoked listens). */
export function toWire(q: QueryParams): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (q.start) {
    o.sp = q.start.value;
    if (q.start.name !== MIN_NAME) o.sn = q.start.name;
    o.sin = q.start.inclusive;
  }
  if (q.end) {
    o.ep = q.end.value;
    if (q.end.name !== MAX_NAME) o.en = q.end.name;
    o.ein = q.end.inclusive;
  }
  if (q.limit !== undefined) {
    o.l = q.limit;
    o.vf = q.viewFrom ?? "l";
  }
  if (q.index.kind !== "priority") o.i = indexToString(q.index);
  return o;
}

/** A stable identifier for one query on one path (the SDK's queryIdentifier role). */
export function queryKey(q: QueryParams): string {
  if (isDefaultQuery(q)) return "default";
  const o = toWire(q);
  return JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
}

function parseRestJson(name: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new RtdbError("invalid_query", `${name} must be a JSON value (strings in double quotes), got ${raw}`);
  }
}

/** A bound with an optional key: `startAt=5`, `startAt="a"`, `startAt=5,"key"`. */
function parseRestBound(name: string, raw: string): { value: unknown; key?: string } {
  try {
    return { value: JSON.parse(raw) };
  } catch {}
  // value,"key": split at the last comma that leaves a JSON string on the right.
  for (let i = raw.lastIndexOf(","); i > 0; i = raw.lastIndexOf(",", i - 1)) {
    try {
      const value = JSON.parse(raw.slice(0, i));
      const key = JSON.parse(raw.slice(i + 1));
      if (typeof key === "string") return { value, key };
    } catch {}
  }
  throw new RtdbError("invalid_query", `${name} must be a JSON value (strings in double quotes), got ${raw}`);
}

/** REST query parameters. Returns null when there is no orderBy (no query). */
export function fromRest(sp: URLSearchParams): QueryParams | null {
  const orderBy = sp.get("orderBy");
  const has = ["startAt", "startAfter", "endAt", "endBefore", "equalTo", "limitToFirst", "limitToLast"].filter((k) => sp.has(k));
  if (orderBy === null) {
    if (has.length) throw new RtdbError("invalid_query", "orderBy must be defined when other query parameters are defined");
    return null;
  }
  const ob = parseRestJson("orderBy", orderBy);
  if (typeof ob !== "string") throw new RtdbError("invalid_query", "orderBy must be a string");
  const index = parseIndex(ob);
  const q: QueryParams = { index };
  const bound = (name: string, inclusive: boolean, isStart: boolean): Bound | undefined => {
    const raw = sp.get(name);
    if (raw === null) return undefined;
    const b = parseRestBound(name, raw);
    if (b.key !== undefined && index.kind === "key") throw new RtdbError("invalid_query", `${name}: orderBy="$key" takes no key name`);
    const value = boundValue(b.value, index);
    let n = b.key ?? (isStart ? MIN_NAME : MAX_NAME);
    // startAfter / endBefore without a name step over every child with the bound value (queryParamsStartAfter).
    if (b.key === undefined && index.kind !== "key" && !inclusive) n = isStart ? MAX_NAME : MIN_NAME;
    return { value, name: n, inclusive };
  };
  if (sp.has("equalTo")) {
    if (sp.has("startAt") || sp.has("startAfter") || sp.has("endAt") || sp.has("endBefore")) throw new RtdbError("invalid_query", "equalTo cannot be combined with startAt, startAfter, endAt or endBefore");
    q.start = bound("equalTo", true, true);
    q.end = { ...bound("equalTo", true, false)! };
    if (q.start && q.start.name === MIN_NAME && q.end.name === MAX_NAME) {
      // equalTo without a name: the whole run of children with that value.
    }
  } else {
    if (sp.has("startAt") && sp.has("startAfter")) throw new RtdbError("invalid_query", "startAt and startAfter cannot both be set");
    if (sp.has("endAt") && sp.has("endBefore")) throw new RtdbError("invalid_query", "endAt and endBefore cannot both be set");
    q.start = bound("startAt", true, true) ?? bound("startAfter", false, true);
    q.end = bound("endAt", true, false) ?? bound("endBefore", false, false);
    if (!q.start) delete q.start;
    if (!q.end) delete q.end;
  }
  const lf = sp.get("limitToFirst");
  const ll = sp.get("limitToLast");
  if (lf !== null && ll !== null) throw new RtdbError("invalid_query", "limitToFirst and limitToLast cannot both be set");
  const lim = lf ?? ll;
  if (lim !== null) {
    const l = Number(lim);
    if (!Number.isInteger(l) || l <= 0) throw new RtdbError("invalid_query", "limitToFirst / limitToLast must be a positive integer");
    q.limit = l;
    q.viewFrom = lf !== null ? "l" : "r";
  }
  return q;
}

// ---------------------------------------------------------------- evaluation

interface Post {
  name: string;
  node: SortNode;
}

/** The node an index sorts a child by. */
function sortNodeOf(index: Index, child: Value): SortNode {
  switch (index.kind) {
    case "priority":
      return priorityOf(child);
    case "value":
      return child;
    case "child":
      return getAt(child, index.path);
    case "key":
      return null;
  }
}

export function comparePosts(index: Index, a: Post, b: Post): number {
  if (index.kind === "key") return nameCompare(a.name, b.name);
  const c = compareNodes(a.node, b.node);
  return c !== 0 ? c : nameCompare(a.name, b.name);
}

function startPost(q: QueryParams): Post {
  if (!q.start) return { name: MIN_NAME, node: null };
  if (q.index.kind === "key") return { name: String(q.start.value), node: null };
  return { name: q.start.name, node: q.start.value };
}

function endPost(q: QueryParams): Post {
  if (!q.end) return { name: MAX_NAME, node: MAX_NODE };
  if (q.index.kind === "key") return { name: String(q.end.value), node: null };
  return { name: q.end.name, node: q.end.value };
}

/** Children of `node` in index order, as [key, child] pairs. */
export function sortedChildren(node: Value, index: Index): Array<[string, Value]> {
  const keys = childKeys(node);
  const posts = keys.map((k) => ({ name: k, node: sortNodeOf(index, childOf(node, k)) }));
  posts.sort((a, b) => comparePosts(index, a, b));
  return posts.map((p) => [p.name, childOf(node, p.name)]);
}

/** The children a query selects, in index order. A leaf counts as no children (the filters drop leaves). */
export function queryChildren(node: Value, q: QueryParams): Array<[string, Value]> {
  if (node === null || isLeaf(node)) return [];
  const sorted = sortedChildren(node, q.index);
  if (loadsAllData(q)) return sorted;
  const sp = startPost(q);
  const ep = endPost(q);
  const startIncl = q.start ? q.start.inclusive : true;
  const endIncl = q.end ? q.end.inclusive : true;
  const inRange = sorted.filter(([k, c]) => {
    const p = { name: k, node: sortNodeOf(q.index, c) };
    const s = comparePosts(q.index, sp, p);
    const e = comparePosts(q.index, p, ep);
    return (startIncl ? s <= 0 : s < 0) && (endIncl ? e <= 0 : e < 0);
  });
  if (q.limit === undefined) return inRange;
  return q.viewFrom === "r" ? inRange.slice(Math.max(0, inRange.length - q.limit)) : inRange.slice(0, q.limit);
}

/**
 * The value a query listener sees: the selected children (with their priorities), and no priority on the node
 * itself (RangedFilter.updateFullNode). A query with only an orderBy returns the node unchanged.
 */
export function applyQuery(node: Value, q: QueryParams): Value {
  if (loadsAllData(q)) return node;
  const kids = queryChildren(node, q);
  if (!kids.length) return null;
  const out: Record<string, Value> = {};
  for (const [k, c] of kids) out[k] = c;
  return out;
}

/** Shallow REST read: children become `true`, a leaf stays itself. */
export function shallow(node: Value): Value {
  if (node === null || isLeaf(node)) return node === null ? null : (node as Value);
  const out: Record<string, Value> = {};
  for (const k of childKeys(node)) out[k] = true;
  return out;
}

/** The query fields rules see as `query.*`. */
export function ruleQueryObject(q: QueryParams | null): Record<string, unknown> {
  const o: Record<string, unknown> = {
    orderByKey: false,
    orderByPriority: false,
    orderByValue: false,
    orderByChild: null,
    startAt: null,
    startAfter: null,
    endAt: null,
    endBefore: null,
    equalTo: null,
    limitToFirst: null,
    limitToLast: null,
  };
  if (!q) return o;
  if (q.index.kind === "key") o.orderByKey = true;
  else if (q.index.kind === "priority") o.orderByPriority = !isDefaultQuery(q);
  else if (q.index.kind === "value") o.orderByValue = true;
  else o.orderByChild = q.index.path.join("/");
  const eq = q.start && q.end && q.start.inclusive && q.end.inclusive && compareNodes(q.start.value, q.end.value) === 0 && (q.start.name === q.end.name || (q.start.name === MIN_NAME && q.end.name === MAX_NAME));
  if (eq) o.equalTo = q.start!.value;
  else {
    if (q.start) o[q.start.inclusive ? "startAt" : "startAfter"] = q.start.value;
    if (q.end) o[q.end.inclusive ? "endAt" : "endBefore"] = q.end.value;
  }
  if (q.limit !== undefined) o[q.viewFrom === "r" ? "limitToLast" : "limitToFirst"] = q.limit;
  return o;
}
