// Value encoding (docs/PROTOCOL.md "Value encoding") and Firestore value ordering.
//
// Encoded ("stored") values are plain JSON. Firestore-only types are tagged objects:
//   Timestamp  {"__t":"ts","s":<seconds>,"n":<nanos>}
//   Reference  {"__t":"ref","p":"<path>"}
//   Bytes      {"__t":"bytes","b":"<base64>"}
//   GeoPoint   {"__t":"geo","lat":n,"lng":n}
//   Vector     {"__t":"vec","v":[...]}
//   NaN/Inf    {"__t":"num","v":"NaN"|"Infinity"|"-Infinity"}
//   Integer    {"__t":"int","v":"<decimal>"}   only outside +-(2^53 - 1), where a JSON number loses digits in JS
//
// A plain JSON number at or beyond 2^53 is always a double. A reference to a document with a numeric id
// (`__id7__`) also carries "k":1, which makes docstore_key() sort it as Firestore does.

import { DocstoreError } from "./errors";
import { INT64_MAX, INT64_MIN, compareUtf8, comparePaths, hasSortKeySegment, normalizePath } from "./paths";
import { FieldTransform, GeoPoint, RefValue, REF_PATH, Timestamp, VectorValue, isRefLike } from "./types";

export type Encoded = null | boolean | number | string | Encoded[] | { [k: string]: Encoded };

const TAGS = new Set(["ts", "ref", "bytes", "geo", "vec", "num", "int", "s0"]);

// ---------- 64-bit integers ----------

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * CINDER_LEGACY_INTEGERS=1 writes integers beyond 2^53 the way releases before the "int" tag did (rounded, as a plain
 * number). For rolling upgrades only: an older process reads the tag as a map. Read once per process.
 */
const legacyIntegers = ((): boolean => {
  const v = typeof process !== "undefined" ? (process as any).env?.CINDER_LEGACY_INTEGERS : undefined;
  return v === "1" || v === "true";
})();

/** Whether this process writes exact 64-bit integers (true unless CINDER_LEGACY_INTEGERS=1). */
export function writesInt64(): boolean {
  return !legacyIntegers;
}

/** Stored form of an integer: a plain number within +-(2^53 - 1), else the "int" tag. Null outside int64. */
export function encodeInteger(n: bigint): Encoded | null {
  if (n <= MAX_SAFE && n >= -MAX_SAFE) return Number(n);
  if (n > INT64_MAX || n < INT64_MIN) return null;
  return legacyIntegers ? Number(n) : { __t: "int", v: n.toString() };
}

/**
 * Stored form of a proto3 JSON int64 (an `integerValue`): decimal text or a number. Like Firestore, also "01", "+1",
 * "1.0" and "1e3" when the value is whole. Null when it is not an integer within int64.
 */
export function encodeIntegerJson(raw: unknown): Encoded | null {
  if (typeof raw === "bigint") return encodeInteger(raw);
  if (typeof raw === "number") return Number.isSafeInteger(raw) ? raw + 0 : Number.isInteger(raw) ? encodeInteger(BigInt(raw)) : null;
  if (typeof raw !== "string") return null;
  const m = /^([+-]?)(\d{1,40})(?:\.0+)?$/.exec(raw);
  if (m) return encodeInteger(BigInt(m[2]) * (m[1] === "-" ? -1n : 1n));
  return /^[+-]?\d+(\.\d+)?[eE][+-]?\d{1,3}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? encodeInteger(BigInt(Number(raw))) : null;
}

/**
 * FieldValue.increment() on stored values, as docstore_incr64() computes it: integer + integer is exact and stops at
 * the int64 limits, anything else (or `double`: the operand is a double) is float64 arithmetic, and a value that is not a number is replaced by the operand.
 */
export function incrementValue(cur: unknown, by: unknown, double = false): Encoded {
  if (!isNumber(cur)) return by as Encoded;
  if (!isNumber(by)) return cur as Encoded;
  const a = exactInt(cur);
  const b = exactInt(by);
  if (!double && a !== null && b !== null) {
    const sum = a + b;
    return encodeInteger(sum > INT64_MAX ? INT64_MAX : sum < INT64_MIN ? INT64_MIN : sum)!;
  }
  const d = Number(numOf(cur as Encoded)) + Number(numOf(by as Encoded));
  return Number.isFinite(d) ? d : { __t: "num", v: String(d) };
}

const isNumber = (v: unknown): boolean => v !== null && v !== undefined && typeOf(v as Encoded) === "number";
/** The integer a stored number is: a safe whole number or an "int" tag. Null for doubles. */
const exactInt = (v: unknown): bigint | null => (typeof v === "number" ? (Number.isSafeInteger(v) ? BigInt(v) : null) : (int64Of(v) ?? null));

/** The exact integer of an "int" tag, else undefined. */
export function int64Of(v: unknown): bigint | undefined {
  return typeof v === "object" && v !== null && (v as any).__t === "int" && typeof (v as any).v === "string" ? BigInt((v as any).v) : undefined;
}

const INT_TEXT = /^-?[1-9]\d{15,18}$/;
/** Canonical text of an "int" tag: plain decimal, beyond +-(2^53 - 1), within int64. */
function isInt64Text(s: unknown): boolean {
  if (typeof s !== "string" || !INT_TEXT.test(s)) return false;
  const n = BigInt(s);
  return (n > MAX_SAFE || n < -MAX_SAFE) && n <= INT64_MAX && n >= INT64_MIN;
}

/** Stored form of a reference. */
export function encodeRef(path: string): Encoded {
  return hasSortKeySegment(path) ? { __t: "ref", p: path, k: 1 } : { __t: "ref", p: path };
}

// ---------- fidelity escapes (NUL characters, reserved keys) ----------
//
// Postgres jsonb cannot hold U+0000, and a map with a "__t" key would read back as a tagged value.
//  - A string containing NUL is stored as {"__t":"s0","v":[<parts split on NUL>]}.
//  - A map key is escaped when it contains NUL, starts with U+0001, or is "__t" / "__fv":
//    U+0001 + key, with U+0001 written as U+0001 U+0001 and NUL as U+0001 U+0002.
//    So a raw "__t" key in stored data always means a tag, and every escape is reversible.
// Field paths stay in user form everywhere (queries, update keys, select); storedSegments() maps them.

const KEY_ESC = "\u0001";

export function needsKeyEscape(k: string): boolean {
  return k === "__t" || k === "__fv" || k.includes("\u0000") || k.startsWith(KEY_ESC);
}

/** User map key -> stored key. */
export function escapeKey(k: string): string {
  if (!needsKeyEscape(k)) return k;
  return KEY_ESC + k.replace(/\u0001/g, "\u0001\u0001").replace(/\u0000/g, "\u0001\u0002");
}

/** Stored key -> user map key. */
export function unescapeKey(k: string): string {
  if (!k.startsWith(KEY_ESC)) return k;
  return k.slice(1).replace(/\u0001([\u0001\u0002])/g, (_m, c) => (c === "\u0001" ? "\u0001" : "\u0000"));
}

/**
 * A wire key starting with U+0001 must be the exact escape of a key that needs one. Anything else ("\u0001isAdmin")
 * would be stored as is, pass the security rules (which see a different name) and then read back as the real field
 * ("isAdmin"), so a client could set protected fields on its own docs.
 */
export function assertCanonicalWireKey(k: string, path: readonly string[] = []): void {
  if (!k.startsWith(KEY_ESC)) return;
  const user = unescapeKey(k);
  if (needsKeyEscape(user) && escapeKey(user) === k) return;
  throw new DocstoreError("invalid-argument", `Invalid escaped field name${fieldDesc([...path, k])}.`);
}

/** User field path segments -> stored segments. */
export function storedSegments(segs: readonly string[]): string[] {
  return segs.map(escapeKey);
}

/** Stored form of a string value. */
export function encodeString(s: string): Encoded {
  return s.includes("\u0000") ? { __t: "s0", v: s.split("\u0000") } : s;
}

/** A stored string value (plain or s0) as a JS string, else undefined. */
export function storedString(v: Encoded | undefined): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && !Array.isArray(v) && (v as any).__t === "s0" && Array.isArray((v as any).v)) return (v as any).v.join("\u0000");
  return undefined;
}

export interface EncodeOptions {
  /** Drop undefined values (firestore.settings({ ignoreUndefinedProperties: true })). Default: throw. */
  ignoreUndefinedProperties?: boolean;
  /**
   * 'js' (default): plain objects are user maps; their keys are escaped (a user map {"__t": ...} stays a map).
   * 'wire': input is already the stored encoding (wire values): objects with "__t" are tags
   * and map keys are already escaped.
   */
  mode?: "js" | "wire";
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** True when v is an already-encoded tagged value of a known type (wire input passes through unchanged). */
export function isTagged(v: unknown): v is { __t: string; [k: string]: unknown } {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const t = (v as any).__t;
  if (typeof t !== "string" || !TAGS.has(t)) return false;
  const o = v as any;
  switch (t) {
    case "ts":
      return typeof o.s === "number" && typeof o.n === "number";
    case "ref":
      return typeof o.p === "string";
    case "bytes":
      return typeof o.b === "string";
    case "geo":
      return typeof o.lat === "number" && typeof o.lng === "number";
    case "vec":
      return Array.isArray(o.v) && o.v.every((x: unknown) => typeof x === "number" || x === "NaN" || x === "Infinity" || x === "-Infinity");
    case "s0":
      return Array.isArray(o.v) && o.v.length >= 2 && o.v.every((x: unknown) => typeof x === "string" && !x.includes("\u0000"));
    case "num":
      return o.v === "NaN" || o.v === "Infinity" || o.v === "-Infinity";
    case "int":
      return isInt64Text(o.v);
  }
  return false;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (typeof v !== "object") return typeof v;
  const name = (v as any).constructor?.name;
  return name ? `an object of type "${name}"` : "an object";
}

function fieldDesc(path: string[]): string {
  return path.length ? ` (found in field "${path.join(".")}")` : "";
}

/**
 * Encode a JS value (Timestamp, Date, GeoPoint, refs, Uint8Array, VectorValue, plain objects, arrays)
 * into the stored JSON form. Returns `undefined` only for an undefined input with ignoreUndefinedProperties.
 */
export function encodeValue(v: unknown, opts: EncodeOptions = {}, path: string[] = [], inArray = false): Encoded | undefined {
  if (v === null) return null;
  switch (typeof v) {
    case "string":
      return encodeString(v);
    case "boolean":
      return v;
    case "number":
      if (Number.isNaN(v)) return { __t: "num", v: "NaN" };
      if (v === Infinity) return { __t: "num", v: "Infinity" };
      if (v === -Infinity) return { __t: "num", v: "-Infinity" };
      return v;
    case "bigint": {
      const n = encodeInteger(v);
      if (n === null) throw new DocstoreError("invalid-argument", `BigInt value ${v} is out of the 64-bit integer range${fieldDesc(path)}`, { serverSide: true });
      return n;
    }
    case "undefined":
      if (opts.ignoreUndefinedProperties) return undefined;
      throw new DocstoreError(
        "invalid-argument",
        `Cannot use "undefined" as a Firestore value${fieldDesc(path)}. If you want to ignore undefined values, enable \`ignoreUndefinedProperties\`.`
      );
    case "function":
    case "symbol":
      throw new DocstoreError("invalid-argument", `Cannot encode a ${typeof v} as a Firestore value${fieldDesc(path)}`);
  }
  const o = v as object;
  if (o instanceof FieldTransform) {
    throw new DocstoreError(
      "invalid-argument",
      `FieldValue.${o.kind}() cannot be used here${fieldDesc(path)}. Transforms are only allowed as field values in set(), update() and create().`
    );
  }
  // Firestore stores microsecond precision: nanoseconds are truncated.
  if (o instanceof Timestamp) return { __t: "ts", s: o.seconds, n: o.nanoseconds - (o.nanoseconds % 1000) };
  if (o instanceof Date) {
    if (isNaN(o.getTime())) throw new DocstoreError("invalid-argument", `Invalid Date${fieldDesc(path)}`);
    const ts = Timestamp.fromDate(o);
    return { __t: "ts", s: ts.seconds, n: ts.nanoseconds };
  }
  if (o instanceof GeoPoint) return { __t: "geo", lat: o.latitude, lng: o.longitude };
  if (o instanceof VectorValue) return { __t: "vec", v: o.toArray().map(vecStore) };
  if (isRefLike(o)) return encodeRef(normalizePath(o[REF_PATH]));
  if (o instanceof Uint8Array) return { __t: "bytes", b: bytesToBase64(o) };
  if (o instanceof ArrayBuffer) return { __t: "bytes", b: bytesToBase64(new Uint8Array(o)) };
  if (Array.isArray(o)) {
    if (inArray) {
      throw new DocstoreError("invalid-argument", `Cannot convert an array value in an array value${fieldDesc(path)}`, { serverSide: true });
    }
    const out: Encoded[] = [];
    for (let i = 0; i < o.length; i++) {
      const e = encodeValue(o[i], opts, path, true);
      // firebase-admin drops undefined array elements when ignoring undefined properties.
      if (e === undefined) continue;
      out.push(e);
    }
    return out;
  }
  const wire = opts.mode === "wire";
  if (wire && Object.prototype.hasOwnProperty.call(o, "__t")) {
    // Any int64 is accepted as an "int" tag; it is stored in the one form its size has.
    if ((o as any).__t === "int" && typeof (o as any).v === "string" && /^-?\d{1,19}$/.test((o as any).v)) {
      const n = encodeInteger(BigInt((o as any).v));
      if (n !== null) return n;
    }
    if (!isTagged(o)) {
      throw new DocstoreError("invalid-argument", `Invalid tagged value${fieldDesc(path)}: ${JSON.stringify(o).slice(0, 200)}`, { serverSide: true });
    }
    const t = o as any;
    if (t.__t === "ts") return { __t: "ts", s: t.s, n: t.n - (t.n % 1000) };
    if (t.__t === "ref") return encodeRef(t.p);
    return JSON.parse(JSON.stringify(t));
  }
  // Duck-typed Timestamps/GeoPoints from another copy of the SDK (e.g. real firebase-admin objects).
  const anyO = o as any;
  if (typeof anyO.toDate === "function" && typeof anyO.seconds === "number" && typeof anyO.nanoseconds === "number") {
    return { __t: "ts", s: anyO.seconds, n: anyO.nanoseconds - (anyO.nanoseconds % 1000) };
  }
  if (!isPlainObject(o)) {
    if (typeof anyO.latitude === "number" && typeof anyO.longitude === "number" && typeof anyO.isEqual === "function") {
      return { __t: "geo", lat: anyO.latitude, lng: anyO.longitude };
    }
    if (typeof anyO.path === "string" && typeof anyO.firestore === "object" && typeof anyO.collection === "function") {
      return encodeRef(normalizePath(anyO.path));
    }
    throw new DocstoreError(
      "invalid-argument",
      `Couldn't serialize ${describe(o)}${fieldDesc(path)}. Firestore doesn't support JavaScript objects with custom prototypes (i.e. objects that were created via the "new" operator).`
    );
  }
  const out: { [k: string]: Encoded } = {};
  for (const k of Object.keys(o)) {
    if (k === "") throw new DocstoreError("invalid-argument", `Invalid field name at argument "data". Field names must not be empty${fieldDesc(path)}.`);
    const e = encodeValue((o as any)[k], opts, [...path, k], false);
    if (e === undefined) continue;
    // Wire keys are already escaped; a raw NUL there is still escaped so jsonb can store it.
    if (wire) assertCanonicalWireKey(k, path);
    out[wire && !k.includes("\u0000") ? k : escapeKey(k)] = e;
  }
  return out;
}

export function encodeData(data: unknown, opts: EncodeOptions = {}): { [k: string]: Encoded } {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new DocstoreError("invalid-argument", `Value for argument "data" is not a valid Firestore document. Input is not a plain JavaScript object.`);
  }
  return encodeValue(data, opts) as { [k: string]: Encoded };
}

export interface DecodeOptions {
  /** Build a reference object for a stored path (admin passes DocumentReference construction). */
  ref?: (path: string) => unknown;
  /** Convert bytes (admin returns Buffer). Default: Uint8Array. */
  bytes?: (b: Uint8Array) => unknown;
  /**
   * Decode every integer as a BigInt (firestore.settings({ useBigInt: true })). Default: numbers, and an integer
   * beyond 2^53 is rounded to the nearest double, as firebase-admin does. "large": only integers beyond 2^53.
   */
  useBigInt?: boolean | "large";
}

export function decodeValue(v: Encoded | undefined, opts: DecodeOptions = {}): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v !== "object") return opts.useBigInt === true && typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : v;
  if (Array.isArray(v)) return v.map((e) => decodeValue(e, opts));
  if (isTagged(v)) {
    const o = v as any;
    switch (o.__t) {
      case "ts":
        return new Timestamp(o.s, o.n);
      case "ref":
        return opts.ref ? opts.ref(o.p) : new RefValue(o.p);
      case "bytes": {
        const b = base64ToBytes(o.b);
        return opts.bytes ? opts.bytes(b) : b;
      }
      case "geo":
        return new GeoPoint(o.lat, o.lng);
      case "vec":
        return new VectorValue(o.v.map(vecNum));
      case "num":
        return o.v === "NaN" ? NaN : o.v === "Infinity" ? Infinity : -Infinity;
      case "int":
        return opts.useBigInt ? BigInt(o.v) : Number(o.v);
      case "s0":
        return o.v.join("\u0000");
    }
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) out[unescapeKey(k)] = decodeValue((v as any)[k], opts);
  return out;
}

export function decodeData(data: Record<string, Encoded>, opts: DecodeOptions = {}): Record<string, unknown> {
  return decodeValue(data as Encoded, opts) as Record<string, unknown>;
}

// ---------- base64 (no Buffer: core must run in browsers too) ----------

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- ordering ----------

/** Firestore type order. NaN shares the number slot (it sorts before every other number). */
export const TYPE_ORDER = {
  null: 0,
  boolean: 1,
  number: 2,
  timestamp: 3,
  string: 4,
  bytes: 5,
  reference: 6,
  geopoint: 7,
  array: 8,
  vector: 9,
  map: 10,
} as const;

export type ValueType = keyof typeof TYPE_ORDER;

export function typeOf(v: Encoded): ValueType {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "string":
      return "string";
  }
  if (Array.isArray(v)) return "array";
  if (isTagged(v)) {
    switch ((v as any).__t) {
      case "ts":
        return "timestamp";
      case "ref":
        return "reference";
      case "bytes":
        return "bytes";
      case "geo":
        return "geopoint";
      case "vec":
        return "vector";
      case "num":
      case "int":
        return "number";
      case "s0":
        return "string";
    }
  }
  return "map";
}

export function typeOrder(v: Encoded): number {
  return TYPE_ORDER[typeOf(v)];
}

export function isNaNValue(v: Encoded): boolean {
  return typeof v === "object" && v !== null && !Array.isArray(v) && (v as any).__t === "num" && (v as any).v === "NaN";
}

/** A stored number for comparison: a BigInt for an "int" tag, since `<` and `>` compare BigInt and number exactly. */
function numOf(v: Encoded): number | bigint {
  if (typeof v === "number") return v;
  const t = (v as any).v;
  if ((v as any).__t === "int") return BigInt(t);
  return t === "NaN" ? NaN : t === "Infinity" ? Infinity : -Infinity;
}

/**
 * Vector elements are stored as JSON numbers, and the non-finite ones (which JSON cannot hold) as the strings "NaN",
 * "Infinity" and "-Infinity" (Postgres casts those to float8 directly, so the ordering key needs no special case).
 */
export function vecStore(x: number): number | string {
  return Number.isFinite(x) ? x : String(x);
}
export function vecNum(x: unknown): number {
  return typeof x === "number" ? x : x === "Infinity" ? Infinity : x === "-Infinity" ? -Infinity : NaN;
}

function cmpNum(a: number | bigint, b: number | bigint): number {
  const an = Number.isNaN(a as number);
  const bn = Number.isNaN(b as number);
  if (an || bn) return an && bn ? 0 : an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length < 0 ? -1 : a.length === b.length ? 0 : 1;
}

/** Total order over encoded values, exactly Firestore's (used for orderBy, cursors, range filters). */
export function compareValues(a: Encoded, b: Encoded): number {
  const ta = typeOrder(a);
  const tb = typeOrder(b);
  if (ta !== tb) return ta < tb ? -1 : 1;
  switch (typeOf(a)) {
    case "null":
      return 0;
    case "boolean":
      return a === b ? 0 : a ? 1 : -1;
    case "number":
      return cmpNum(numOf(a), numOf(b));
    case "timestamp": {
      const x = a as any;
      const y = b as any;
      return x.s !== y.s ? (x.s < y.s ? -1 : 1) : x.n !== y.n ? (x.n < y.n ? -1 : 1) : 0;
    }
    case "string":
      return compareUtf8(storedString(a)!, storedString(b)!);
    case "bytes":
      return cmpBytes(base64ToBytes((a as any).b), base64ToBytes((b as any).b));
    case "reference":
      return comparePaths((a as any).p, (b as any).p);
    case "geopoint": {
      const x = a as any;
      const y = b as any;
      return cmpNum(x.lat, y.lat) || cmpNum(x.lng, y.lng);
    }
    case "array": {
      const x = a as Encoded[];
      const y = b as Encoded[];
      const n = Math.min(x.length, y.length);
      for (let i = 0; i < n; i++) {
        const c = compareValues(x[i], y[i]);
        if (c !== 0) return c;
      }
      return x.length < y.length ? -1 : x.length > y.length ? 1 : 0;
    }
    case "vector": {
      const x = (a as any).v as number[];
      const y = (b as any).v as number[];
      if (x.length !== y.length) return x.length < y.length ? -1 : 1;
      for (let i = 0; i < x.length; i++) {
        const c = cmpNum(vecNum(x[i]), vecNum(y[i]));
        if (c !== 0) return c;
      }
      return 0;
    }
    case "map": {
      const x = a as Record<string, Encoded>;
      const y = b as Record<string, Encoded>;
      // Keys compare in user form (stored keys may be escaped).
      const byUser = (o: Record<string, Encoded>) =>
        Object.keys(o)
          .map((k) => [unescapeKey(k), k] as const)
          .sort((p, q) => compareUtf8(p[0], q[0]));
      const ex = byUser(x);
      const ey = byUser(y);
      const kx = ex.map((e) => e[1]);
      const ky = ey.map((e) => e[1]);
      const n = Math.min(kx.length, ky.length);
      for (let i = 0; i < n; i++) {
        const c = compareUtf8(ex[i][0], ey[i][0]);
        if (c !== 0) return c;
        const d = compareValues(x[kx[i]], y[ky[i]]);
        if (d !== 0) return d;
      }
      return kx.length < ky.length ? -1 : kx.length > ky.length ? 1 : 0;
    }
  }
  return 0;
}

/** Firestore equality (NaN equals NaN, 1 equals 1.0, -0 equals 0). */
export function valuesEqual(a: Encoded, b: Encoded): boolean {
  return compareValues(a, b) === 0;
}

/** Read a nested field from encoded data. Returns undefined when any segment is missing or not a map. */
export function getField(data: Encoded | undefined, segs: readonly string[]): Encoded | undefined {
  let cur: Encoded | undefined = data;
  for (const s of segs) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur) || isTagged(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, s)) return undefined;
    cur = (cur as any)[s];
  }
  return cur;
}
