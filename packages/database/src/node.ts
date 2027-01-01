// The Realtime Database value model, on plain JSON in Firebase's "export format":
//
//   null                                   an empty node (nothing stored)
//   "x" | 1.5 | true                       a leaf
//   { ".value": "x", ".priority": 3 }      a leaf with a priority
//   { "a": ..., ".priority": "p" }         a node with children (and an optional priority)
//
// A value kept in this form is normalized: no empty objects, no children that are null, no ".priority" on an empty
// node, no arrays. That is exactly what the firebase SDKs send on the wire (`node.val(true)`) and expect back, so
// the server never needs another representation.
//
// Ordering, equality and hashing follow the firebase JS SDK (core/snap/*, core/util/util.ts): the client computes
// the same hash for its transactions, and the client filters query results with the same comparators, so the server
// must agree with it bit for bit.

import { createHash } from "node:crypto";

export type Leaf = string | number | boolean;
export type Prio = string | number | null;
export type Value = null | Leaf | { [key: string]: Value | Leaf };

export const MIN_NAME = "[MIN_NAME]";
export const MAX_NAME = "[MAX_NAME]";

export class RtdbError extends Error {
  constructor(
    /** Wire status ("permission_denied", "datastale", "invalid_data", ...). */
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const INTEGER_RE = /^-?(0*)\d{1,10}$/;

/** The SDK's tryParseInt: 32-bit integer keys sort numerically before all other keys. */
export function tryParseInt(s: string): number | null {
  if (INTEGER_RE.test(s)) {
    const n = Number(s);
    if (n >= -2147483648 && n <= 2147483647) return n;
  }
  return null;
}

/** The SDK's nameCompare (key order). */
export function nameCompare(a: string, b: string): number {
  if (a === b) return 0;
  if (a === MIN_NAME || b === MAX_NAME) return -1;
  if (b === MIN_NAME || a === MAX_NAME) return 1;
  const ai = tryParseInt(a);
  const bi = tryParseInt(b);
  if (ai !== null) {
    if (bi !== null) return ai - bi === 0 ? a.length - b.length : ai - bi;
    return -1;
  }
  if (bi !== null) return 1;
  return a < b ? -1 : 1;
}

export function isObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null;
}

/** True for a leaf (with or without priority). */
export function isLeaf(v: Value): boolean {
  return v !== null && (!isObject(v) || ".value" in v);
}

/** The primitive of a leaf, or undefined for an empty node or a node with children. */
export function leafValue(v: Value): Leaf | undefined {
  if (v === null) return undefined;
  if (!isObject(v)) return v;
  if (".value" in v) return v[".value"] as Leaf;
  return undefined;
}

export function priorityOf(v: Value): Prio {
  if (!isObject(v)) return null;
  const p = v[".priority"];
  return p === undefined ? null : (p as Prio);
}

/** Child keys of a node with children (unsorted), never ".priority" / ".value". */
export function childKeys(v: Value): string[] {
  if (!isObject(v) || ".value" in v) return [];
  return Object.keys(v).filter((k) => k !== ".priority");
}

export function hasChildren(v: Value): boolean {
  return childKeys(v).length > 0;
}

/** Immediate child (".priority" gives the priority as a node). */
export function childOf(v: Value, key: string): Value {
  if (key === ".priority") return priorityOf(v);
  if (!isObject(v) || ".value" in v) return null;
  const c = v[key];
  return c === undefined ? null : (c as Value);
}

export function getAt(v: Value, path: readonly string[]): Value {
  let cur = v;
  for (const k of path) {
    if (cur === null) return null;
    cur = childOf(cur, k);
  }
  return cur;
}

/** Returns `v` with its priority replaced (an empty node keeps no priority). */
export function withPriority(v: Value, p: Prio): Value {
  if (v === null) return null;
  if (!isObject(v)) return p === null ? v : { ".value": v, ".priority": p };
  if (".value" in v) return p === null ? (v[".value"] as Leaf) : { ".value": v[".value"], ".priority": p };
  const out: Record<string, Value> = {};
  for (const k of Object.keys(v)) if (k !== ".priority") out[k] = v[k] as Value;
  if (p !== null) out[".priority"] = p;
  return out;
}

/** Returns `v` with the immediate child `key` replaced (null removes it), as the SDK's updateImmediateChild. */
export function withChild(v: Value, key: string, child: Value): Value {
  if (key === ".priority") return withPriority(v, child === null ? null : (leafValue(child) as Prio) ?? null);
  if (v === null || !isObject(v) || ".value" in v) {
    // A leaf (or nothing) becomes a node with children; the leaf's priority stays (LeafNode.updateChild).
    if (child === null) return v;
    const out: Record<string, Value> = { [key]: child };
    const p = priorityOf(v);
    if (p !== null) out[".priority"] = p;
    return out;
  }
  const out: Record<string, Value> = { ...(v as Record<string, Value>) };
  if (child === null) delete out[key];
  else out[key] = child;
  for (const k in out) if (k !== ".priority") return out;
  return null; // no children left: the node is empty, its priority goes with it
}

/** Returns `v` with the node at `path` replaced. */
export function setAt(v: Value, path: readonly string[], newValue: Value): Value {
  if (path.length === 0) return newValue;
  const [head, ...rest] = path;
  if (head === ".priority") {
    // Only `.priority` itself is addressable; the SDK ignores a priority set on an empty node.
    if (v === null) return null;
    return withPriority(v, newValue === null ? null : ((leafValue(newValue) ?? null) as Prio));
  }
  return withChild(v, head, setAt(childOf(v, head), rest, newValue));
}

/** Applies a merge ({ "a/b": 1, c: null }) at `path`, keys in order. */
export function mergeAt(v: Value, path: readonly string[], children: Record<string, Value>): Value {
  let out = v;
  for (const [k, child] of Object.entries(children)) out = setAt(out, [...path, ...splitPath(k)], child);
  return out;
}

// ---------------------------------------------------------------- paths

/** Characters a key may not contain (the SDK's INVALID_KEY_REGEX_). */
const INVALID_KEY_RE = /[\[\].#$\/\u0000-\u001F\u007F]/;
/** A path may contain "/" but not the other forbidden characters (INVALID_PATH_REGEX_). */
const INVALID_PATH_RE = /[\[\].#$\u0000-\u001F\u007F]/;

export const MAX_KEY_BYTES = 768;
export const MAX_DEPTH = 32;

export function splitPath(p: string): string[] {
  return p.split("/").filter((s) => s.length > 0);
}

export function joinPath(segs: readonly string[]): string {
  return segs.join("/");
}

/** Parses a wire or REST path. ".priority" is allowed as the last segment only (setPriority). */
export function parsePath(p: unknown, what = "path"): string[] {
  if (typeof p !== "string") throw new RtdbError("invalid_path", `${what} must be a string`);
  const segs = splitPath(p);
  if (segs.length > MAX_DEPTH) throw new RtdbError("invalid_path", `${what} is deeper than ${MAX_DEPTH} levels`);
  segs.forEach((s, i) => {
    if (s === ".priority" && i === segs.length - 1) return;
    if (INVALID_KEY_RE.test(s)) throw new RtdbError("invalid_path", `${what} contains an invalid key: ${JSON.stringify(s)}`);
    if (Buffer.byteLength(s, "utf8") > MAX_KEY_BYTES) throw new RtdbError("invalid_path", `${what} has a key longer than ${MAX_KEY_BYTES} bytes`);
  });
  return segs;
}

export function isValidKey(k: string): boolean {
  return k.length > 0 && !INVALID_KEY_RE.test(k) && Buffer.byteLength(k, "utf8") <= MAX_KEY_BYTES;
}

export function isValidPathString(p: string): boolean {
  return !INVALID_PATH_RE.test(p);
}

/** Is `a` an ancestor of `b` or equal to it? */
export function contains(a: readonly string[], b: readonly string[]): boolean {
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------- normalization of client input

export interface NormalizeOptions {
  /** Keep {".sv": ...} placeholders (default true); they are resolved before storing. */
  serverValues?: boolean;
}

/** A server value placeholder: { ".sv": "timestamp" } or { ".sv": { increment: n } }. */
export function isServerValue(v: unknown): v is { ".sv": unknown } {
  return isObject(v) && ".sv" in v;
}

function checkPriority(p: unknown, path: string): Prio | { ".sv": unknown } {
  if (p === null || p === undefined) return null;
  if (typeof p === "string" || (typeof p === "number" && Number.isFinite(p))) return p;
  if (isServerValue(p)) return p as { ".sv": unknown };
  throw new RtdbError("invalid_data", `invalid priority at ${path || "/"}: must be a string, a number or null`);
}

/**
 * Turns client JSON (what the SDKs and REST callers send) into a normalized value, as the SDK's nodeFromJSON does:
 * arrays become objects keyed "0", "1", ...; ".value" and ".priority" are understood; empty objects and nulls vanish.
 * Invalid keys and non-JSON numbers are refused.
 */
export function normalize(input: unknown, path = "", depth = 0): Value {
  if (depth > MAX_DEPTH) throw new RtdbError("invalid_data", "data is nested too deeply");
  if (input === null || input === undefined) return null;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw new RtdbError("invalid_data", `invalid number at ${path || "/"}`);
    return input;
  }
  if (typeof input === "string" || typeof input === "boolean") return input;
  if (!isObject(input)) throw new RtdbError("invalid_data", `invalid value at ${path || "/"}`);
  let json: any = input;
  let prio: Prio | { ".sv": unknown } = null;
  if (!Array.isArray(json) && ".priority" in json) prio = checkPriority(json[".priority"], path);
  if (!Array.isArray(json) && ".value" in json) {
    const inner = json[".value"];
    if (isObject(inner) && !isServerValue(inner)) {
      json = inner;
    } else {
      const leaf = normalize(inner, path, depth + 1);
      if (leaf === null) return null;
      return prio === null ? leaf : ({ ".value": leaf, ".priority": prio } as Value);
    }
  }
  if (isServerValue(json)) {
    checkServerValue(json, path);
    const sv = { ".sv": json[".sv"] } as unknown as Value;
    return prio === null ? sv : ({ ".value": sv, ".priority": prio } as unknown as Value);
  }
  const out: Record<string, Value> = {};
  let any = false;
  const keys = Array.isArray(json) ? json.map((_, i) => String(i)) : Object.keys(json);
  for (const k of keys) {
    if (k.startsWith(".")) {
      if (k === ".priority" || k === ".value") continue;
      throw new RtdbError("invalid_data", `invalid key ${JSON.stringify(k)} at ${path || "/"}`);
    }
    if (!isValidKey(k)) throw new RtdbError("invalid_data", `invalid key ${JSON.stringify(k)} at ${path || "/"}`);
    const c = normalize(Array.isArray(json) ? json[Number(k)] : json[k], path + "/" + k, depth + 1);
    if (c !== null) {
      out[k] = c;
      any = true;
    }
  }
  if (!any) return null;
  if (prio !== null) out[".priority"] = prio as Value;
  return out;
}

function checkServerValue(v: { ".sv": unknown }, path: string): void {
  const sv = v[".sv"];
  if (sv === "timestamp") return;
  if (isObject(sv) && Object.keys(sv).length === 1 && "increment" in sv && typeof sv.increment === "number" && Number.isFinite(sv.increment)) return;
  throw new RtdbError("invalid_data", `invalid server value at ${path || "/"}: ${JSON.stringify(sv)}`);
}

export function containsServerValues(v: Value): boolean {
  if (!isObject(v)) return false;
  if (isServerValue(v)) return true;
  for (const k of Object.keys(v)) if (containsServerValues(v[k] as Value)) return true;
  return false;
}

/**
 * Resolves server values. `existing(path)` returns the current leaf at an absolute path (for increments); `base` is
 * the absolute path of `v`.
 */
export function resolveServerValues(v: Value, base: readonly string[], now: number, existing: (path: string[]) => Value): Value {
  if (!isObject(v)) return v;
  if (isServerValue(v)) {
    const sv = (v as any)[".sv"];
    if (sv === "timestamp") return now;
    const delta = sv.increment as number;
    const cur = leafValue(existing([...base]));
    return typeof cur === "number" ? cur + delta : delta;
  }
  if (".value" in v) {
    const inner = resolveServerValues(v[".value"] as Value, base, now, existing);
    const p = v[".priority"];
    return withPriority(inner, isServerValue(p) ? now : ((p as Prio) ?? null));
  }
  const out: Record<string, Value> = {};
  for (const k of Object.keys(v)) {
    if (k === ".priority") {
      const p = v[k];
      out[k] = isServerValue(p) ? (resolveServerValues(p as Value, base, now, existing) as Value) : (p as Value);
    } else out[k] = resolveServerValues(v[k] as Value, [...base, k], now, existing);
  }
  return out;
}

/** Absolute paths (relative to `base`) of every increment placeholder, for prefetching the leaves they add to. */
export function incrementPaths(v: Value, base: readonly string[], out: string[][] = []): string[][] {
  if (!isObject(v)) return out;
  if (isServerValue(v)) {
    if (isObject((v as any)[".sv"])) out.push([...base]);
    return out;
  }
  if (".value" in v) return incrementPaths(v[".value"] as Value, base, out);
  for (const k of Object.keys(v)) if (k !== ".priority") incrementPaths(v[k] as Value, [...base, k], out);
  return out;
}

// ---------------------------------------------------------------- export without priorities

/** The value as the SDK's `val()` returns it: no priorities, array-like objects as arrays. */
export function plainValue(v: Value): unknown {
  if (v === null) return null;
  if (!isObject(v)) return v;
  if (".value" in v) return v[".value"];
  const keys = childKeys(v);
  let allInt = true;
  let maxKey = 0;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = plainValue(v[k] as Value);
    const n = tryParseInt(k);
    if (allInt && n !== null && n >= 0 && String(n) === k) maxKey = Math.max(maxKey, n);
    else allInt = false;
  }
  if (allInt && keys.length && maxKey < 2 * keys.length) {
    const arr: unknown[] = [];
    for (const k of keys) arr[Number(k)] = out[k];
    for (let i = 0; i < arr.length; i++) if (arr[i] === undefined) arr[i] = null;
    return arr;
  }
  return out;
}

/** Children sorted by key, for stable output. */
export function sortedExport(v: Value): Value {
  if (!isObject(v) || ".value" in v) return v;
  const out: Record<string, Value> = {};
  for (const k of childKeys(v).sort(nameCompare)) out[k] = sortedExport(v[k] as Value);
  if (".priority" in v) out[".priority"] = v[".priority"] as Value;
  return out;
}

// ---------------------------------------------------------------- comparison (core/snap/LeafNode.ts, ChildrenNode.ts)

/** A sentinel above every node, for query end posts (the SDK's MAX_NODE). */
export const MAX_NODE: unique symbol = Symbol("MAX_NODE");
export type SortNode = Value | symbol;

const TYPE_ORDER = ["object", "boolean", "number", "string"];

/** Node.compareTo: empty < leaves (booleans < numbers < strings) < nodes with children, which all tie. */
export function compareNodes(a: SortNode, b: SortNode): number {
  if (a === MAX_NODE) return b === MAX_NODE ? 0 : 1;
  if (b === MAX_NODE) return -1;
  if (a === null) return b === null ? 0 : -1;
  if (b === null) return 1;
  const al = leafValue(a as Value);
  const bl = leafValue(b as Value);
  if (al !== undefined && bl !== undefined) {
    const at = TYPE_ORDER.indexOf(typeof al);
    const bt = TYPE_ORDER.indexOf(typeof bl);
    if (at !== bt) return at - bt;
    if (at === 0) return 0; // unresolved server values
    return al < bl ? -1 : al === bl ? 0 : 1;
  }
  if (al !== undefined) return -1;
  if (bl !== undefined) return 1;
  return 0;
}

/** Node.equals: same leaf value and priority, or the same children recursively. */
export function nodesEqual(a: Value, b: Value): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const al = leafValue(a);
  const bl = leafValue(b);
  if (al !== undefined || bl !== undefined) return al === bl && priorityOf(a) === priorityOf(b);
  if (priorityOf(a) !== priorityOf(b)) return false;
  const ak = childKeys(a);
  const bk = childKeys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) if (!nodesEqual(childOf(a, k), childOf(b, k))) return false;
  return true;
}

// ---------------------------------------------------------------- hashing (transactions, ETags, listen hashes)

/** The SDK's doubleToIEEE754String, copied operation for operation so the bits agree with the client's. */
export function doubleToIEEE754String(v: number): string {
  const ebits = 11;
  const fbits = 52;
  const bias = (1 << (ebits - 1)) - 1;
  let s: number | boolean;
  let e: number;
  let f: number;
  if (v === 0) {
    e = 0;
    f = 0;
    s = 1 / v === -Infinity ? 1 : 0;
  } else {
    s = v < 0;
    v = Math.abs(v);
    if (v >= Math.pow(2, 1 - bias)) {
      const ln = Math.min(Math.floor(Math.log(v) / Math.LN2), bias);
      e = ln + bias;
      f = Math.round(v * Math.pow(2, fbits - ln) - Math.pow(2, fbits));
    } else {
      e = 0;
      f = Math.round(v / Math.pow(2, 1 - bias - fbits));
    }
  }
  const bits: number[] = [];
  for (let i = fbits; i; i -= 1) {
    bits.push(f % 2 ? 1 : 0);
    f = Math.floor(f / 2);
  }
  for (let i = ebits; i; i -= 1) {
    bits.push(e % 2 ? 1 : 0);
    e = Math.floor(e / 2);
  }
  bits.push(s ? 1 : 0);
  bits.reverse();
  const str = bits.join("");
  let hex = "";
  for (let i = 0; i < 64; i += 8) {
    let b = parseInt(str.substr(i, 8), 2).toString(16);
    if (b.length === 1) b = "0" + b;
    hex += b;
  }
  return hex.toLowerCase();
}

function sha1b64(s: string): string {
  return createHash("sha1").update(s, "utf8").digest("base64");
}

function priorityHashText(p: string | number): string {
  return typeof p === "number" ? "number:" + doubleToIEEE754String(p) : "string:" + p;
}

/** Node.hash(): "" for an empty node, else base64 SHA-1 of the SDK's canonical text. */
export function hashNode(v: Value): string {
  if (v === null) return "";
  const p = priorityOf(v);
  let text = p !== null ? "priority:" + priorityHashText(p) + ":" : "";
  const leaf = leafValue(v);
  if (leaf !== undefined) {
    const t = typeof leaf;
    text += t + ":" + (t === "number" ? doubleToIEEE754String(leaf as number) : String(leaf));
    return sha1b64(text);
  }
  // Children in priority-index order (priority, then key).
  const keys = childKeys(v).sort((a, b) => {
    const c = compareNodes(priorityOf(childOf(v, a)), priorityOf(childOf(v, b)));
    return c !== 0 ? c : nameCompare(a, b);
  });
  for (const k of keys) {
    const h = hashNode(childOf(v, k));
    if (h !== "") text += ":" + k + ":" + h;
  }
  return text === "" ? "" : sha1b64(text);
}

/** Estimated size in bytes of the JSON of a value (for limits). */
export function jsonSize(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v) ?? "null", "utf8");
}
