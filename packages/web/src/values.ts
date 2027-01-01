// Value types (Timestamp, GeoPoint, Bytes, FieldPath, FieldValue sentinels), the wire
// encoding from docs/PROTOCOL.md "Value encoding", and Firestore ordering / equality used by
// the local query matcher.

import { invalidArgument } from "./errors";

// ---------------------------------------------------------------------------
// Timestamp
// ---------------------------------------------------------------------------

const MIN_SECONDS = -62135596800;
const MAX_SECONDS = 253402300800;

export class Timestamp {
  readonly seconds: number;
  readonly nanoseconds: number;
  constructor(seconds: number, nanoseconds: number) {
    if (!Number.isFinite(seconds) || !Number.isFinite(nanoseconds)) {
      throw invalidArgument(`Timestamp seconds and nanoseconds must be finite numbers`);
    }
    if (nanoseconds < 0 || nanoseconds >= 1e9) {
      throw invalidArgument(`Timestamp nanoseconds out of range: ${nanoseconds}`);
    }
    if (seconds < MIN_SECONDS || seconds >= MAX_SECONDS) {
      throw invalidArgument(`Timestamp seconds out of range: ${seconds}`);
    }
    this.seconds = Math.floor(seconds);
    this.nanoseconds = Math.floor(nanoseconds);
  }
  static now(): Timestamp {
    return Timestamp.fromMillis(Date.now());
  }
  static fromDate(date: Date): Timestamp {
    return Timestamp.fromMillis(date.getTime());
  }
  static fromMillis(milliseconds: number): Timestamp {
    const seconds = Math.floor(milliseconds / 1000);
    const nanos = Math.floor((milliseconds - seconds * 1000) * 1e6);
    return new Timestamp(seconds, nanos);
  }
  toDate(): Date {
    return new Date(this.toMillis());
  }
  toMillis(): number {
    return this.seconds * 1000 + this.nanoseconds / 1e6;
  }
  isEqual(other: Timestamp): boolean {
    return other instanceof Timestamp && other.seconds === this.seconds && other.nanoseconds === this.nanoseconds;
  }
  toString(): string {
    return `Timestamp(seconds=${this.seconds}, nanoseconds=${this.nanoseconds})`;
  }
  toJSON(): { seconds: number; nanoseconds: number; type: string } {
    return { seconds: this.seconds, nanoseconds: this.nanoseconds, type: "firestore/timestamp/1.1" };
  }
  // Same sortable string form as firebase, so `<` / `>` between Timestamps work.
  valueOf(): string {
    const adjusted = this.seconds - MIN_SECONDS;
    return String(adjusted).padStart(12, "0") + "." + String(this.nanoseconds).padStart(9, "0");
  }
}

// ---------------------------------------------------------------------------
// GeoPoint, Bytes, VectorValue
// ---------------------------------------------------------------------------

export class GeoPoint {
  private readonly _lat: number;
  private readonly _long: number;
  constructor(latitude: number, longitude: number) {
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      throw invalidArgument(`Latitude must be a number between -90 and 90, but was: ${latitude}`);
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      throw invalidArgument(`Longitude must be a number between -180 and 180, but was: ${longitude}`);
    }
    this._lat = latitude;
    this._long = longitude;
  }
  get latitude(): number {
    return this._lat;
  }
  get longitude(): number {
    return this._long;
  }
  isEqual(other: GeoPoint): boolean {
    return other instanceof GeoPoint && other._lat === this._lat && other._long === this._long;
  }
  toJSON(): { latitude: number; longitude: number } {
    return { latitude: this._lat, longitude: this._long };
  }
}

export class Bytes {
  private readonly _bytes: Uint8Array;
  private constructor(bytes: Uint8Array) {
    this._bytes = bytes;
  }
  static fromBase64String(base64: string): Bytes {
    return new Bytes(base64ToBytes(base64));
  }
  static fromUint8Array(array: Uint8Array): Bytes {
    return new Bytes(new Uint8Array(array));
  }
  toBase64(): string {
    return bytesToBase64(this._bytes);
  }
  toUint8Array(): Uint8Array {
    return new Uint8Array(this._bytes);
  }
  isEqual(other: Bytes): boolean {
    return other instanceof Bytes && compareBytes(this._bytes, other._bytes) === 0;
  }
  toString(): string {
    return `Bytes(base64: ${this.toBase64()})`;
  }
  /** @internal */
  _raw(): Uint8Array {
    return this._bytes;
  }
}

export class VectorValue {
  private readonly _values: number[];
  constructor(values: number[]) {
    this._values = [...values];
  }
  toArray(): number[] {
    return [...this._values];
  }
  isEqual(other: VectorValue): boolean {
    return (
      other instanceof VectorValue &&
      other._values.length === this._values.length &&
      other._values.every((v, i) => v === this._values[i])
    );
  }
}

export function vector(values?: number[]): VectorValue {
  return new VectorValue(values ?? []);
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length === 0 ? 0 : a.length < b.length ? -1 : 1;
}

// ---------------------------------------------------------------------------
// FieldPath
// ---------------------------------------------------------------------------

const DOCUMENT_ID = "__name__";
const SIMPLE_SEGMENT = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const FORBIDDEN = /[~*/[\]]/;

export class FieldPath {
  /** @internal */
  readonly _segments: string[];
  constructor(...fieldNames: string[]) {
    if (fieldNames.length === 0) throw invalidArgument("Invalid field path. Provide at least one field name.");
    for (const f of fieldNames) {
      if (typeof f !== "string" || f.length === 0) {
        throw invalidArgument("Invalid field name. Field names must not be empty.");
      }
    }
    this._segments = [...fieldNames];
  }
  isEqual(other: FieldPath): boolean {
    return other instanceof FieldPath && canonicalField(this._segments) === canonicalField(other._segments);
  }
  /** @internal */
  _isDocumentId(): boolean {
    return this._segments.length === 1 && this._segments[0] === DOCUMENT_ID;
  }
}

export function documentId(): FieldPath {
  return new FieldPath(DOCUMENT_ID);
}

/** Parses a user field path (dotted string or FieldPath) into segments. */
export function parseFieldPath(input: string | FieldPath, fn = "where"): string[] {
  if (input instanceof FieldPath) return input._segments;
  if (typeof input !== "string" || input.length === 0) {
    throw invalidArgument(`Function ${fn}() called with invalid data. Field path must be a non-empty string.`);
  }
  if (input === DOCUMENT_ID) return [DOCUMENT_ID];
  if (FORBIDDEN.test(input)) {
    throw invalidArgument(`Invalid field path (${input}). Paths must not contain '~', '*', '/', '[', or ']'`);
  }
  const segs = input.split(".");
  if (segs.some((s) => s.length === 0)) {
    throw invalidArgument(`Invalid field path (${input}). Paths must not be empty, begin with '.', end with '.', or contain '..'`);
  }
  return segs;
}

/**
 * Canonical dotted form used on the wire. A segment that contains '.', '`' or '\'
 * is wrapped in backticks with '`' and '\' escaped by a backslash.
 */
export function canonicalField(segments: string[]): string {
  return segments
    .map((s) => (/[.`\\]/.test(s) ? "`" + s.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`" : s))
    .join(".");
}

/** Inverse of canonicalField. */
export function parseCanonicalField(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === "\\" && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === "`") {
        quoted = false;
      } else cur += ch;
    } else if (ch === "`") {
      quoted = true;
    } else if (ch === ".") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export function isSimpleSegment(s: string): boolean {
  return SIMPLE_SEGMENT.test(s);
}

// ---------------------------------------------------------------------------
// FieldValue sentinels
// ---------------------------------------------------------------------------

export type SentinelKind = "delete" | "serverTimestamp" | "increment" | "arrayUnion" | "arrayRemove";

export class FieldValue {
  /** @internal */
  readonly _kind: SentinelKind;
  /** @internal */
  readonly _operand: unknown;
  /** @internal */
  constructor(kind: SentinelKind, operand?: unknown) {
    this._kind = kind;
    this._operand = operand;
  }
  isEqual(other: FieldValue): boolean {
    return other instanceof FieldValue && other._kind === this._kind && valuesEqual(this._operand, other._operand);
  }
}

export function deleteField(): FieldValue {
  return new FieldValue("delete");
}
export function serverTimestamp(): FieldValue {
  return new FieldValue("serverTimestamp");
}
export function increment(n: number): FieldValue {
  return new FieldValue("increment", n);
}
export function arrayUnion(...elements: unknown[]): FieldValue {
  return new FieldValue("arrayUnion", elements);
}
export function arrayRemove(...elements: unknown[]): FieldValue {
  return new FieldValue("arrayRemove", elements);
}

/** Local placeholder for a serverTimestamp() write that the server has not confirmed yet. */
export class PendingServerTimestamp {
  constructor(readonly localWriteTime: Timestamp, readonly previous: unknown) {}
}

// ---------------------------------------------------------------------------
// Document references (structural, to avoid an import cycle with refs.ts)
// ---------------------------------------------------------------------------

export interface RefLike {
  readonly type: "document";
  readonly path: string;
  readonly firestore: unknown;
}

export function isRefLike(v: unknown): v is RefLike {
  return typeof v === "object" && v !== null && (v as any).type === "document" && typeof (v as any).path === "string" && "firestore" in (v as any);
}

// ---------------------------------------------------------------------------
// Wire encoding
// ---------------------------------------------------------------------------

// Fidelity encoding, kept in step with core/values.ts (see docs/PROTOCOL.md "Fidelity encoding"):
// a string with U+0000 is {"__t":"s0","v":[parts split on U+0000]}, and a map key that is "__t",
// "__fv", contains U+0000 or starts with U+0001 is stored as U+0001 + key (U+0001 -> 01 01, U+0000 -> 01 02).
const KEY_ESC = "\u0001";

export function escapeKey(k: string): string {
  if (!(k === "__t" || k === "__fv" || k.includes("\u0000") || k.startsWith(KEY_ESC))) return k;
  return KEY_ESC + k.replace(/\u0001/g, "\u0001\u0001").replace(/\u0000/g, "\u0001\u0002");
}

export function unescapeKey(k: string): string {
  if (!k.startsWith(KEY_ESC)) return k;
  return k.slice(1).replace(/\u0001([\u0001\u0002])/g, (_m, c) => (c === "\u0001" ? "\u0001" : "\u0000"));
}

function encodeString(s: string): unknown {
  return s.includes("\u0000") ? { __t: "s0", v: s.split("\u0000") } : s;
}

export interface EncodeContext {
  fn: string; // calling function name, for error messages
  allowSentinels: boolean;
  allowDelete: boolean;
  ignoreUndefined: boolean;
}

function describe(v: unknown): string {
  if (v === undefined) return "undefined";
  if (typeof v === "function") return "a function";
  const ctor = (v as any)?.constructor?.name;
  return ctor ? `a custom ${ctor} object` : String(v);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Encodes a user value into the wire JSON. Throws invalid-argument like firebase does. */
export function encodeValue(v: unknown, ctx: EncodeContext, inArray = false, fieldPath = ""): unknown {
  const where = fieldPath ? ` (found in field ${fieldPath})` : "";
  if (v === undefined) {
    throw invalidArgument(`Function ${ctx.fn}() called with invalid data. Unsupported field value: undefined${where}`);
  }
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "string") return encodeString(v);
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { __t: "num", v: "NaN" };
    if (v === Infinity) return { __t: "num", v: "Infinity" };
    if (v === -Infinity) return { __t: "num", v: "-Infinity" };
    return v;
  }
  if (typeof v === "bigint") {
    // Never silently rounded: the web SDK has no 64-bit integer type (firebase refuses every BigInt).
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw invalidArgument(`Function ${ctx.fn}() called with invalid data. Unsupported field value: a BigInt outside the safe integer range${where}`);
    }
    return Number(v);
  }
  if (v instanceof FieldValue) {
    if (!ctx.allowSentinels || inArray) {
      throw invalidArgument(`Function ${ctx.fn}() called with invalid data. ${sentinelName(v)}() ${inArray ? "is not currently supported inside arrays" : "can only be used with update() and set()"}${where}`);
    }
    if (v._kind === "delete") {
      if (!ctx.allowDelete) {
        throw invalidArgument(`Function ${ctx.fn}() called with invalid data. deleteField() can only be used with update() and set() with {merge:true}${where}`);
      }
      return { __fv: "delete" };
    }
    if (v._kind === "serverTimestamp") return { __fv: "serverTimestamp" };
    if (v._kind === "increment") {
      const n = v._operand as number;
      if (typeof n !== "number") throw invalidArgument(`increment() requires a number`);
      return { __fv: "increment", v: n };
    }
    const elems = (v._operand as unknown[]).map((e) => encodeValue(e, { ...ctx, allowSentinels: false }, true, fieldPath));
    return { __fv: v._kind, v: elems };
  }
  if (v instanceof Timestamp) return { __t: "ts", s: v.seconds, n: v.nanoseconds };
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw invalidArgument(`Function ${ctx.fn}() called with invalid data. Invalid Date${where}`);
    const t = Timestamp.fromDate(v);
    return { __t: "ts", s: t.seconds, n: t.nanoseconds };
  }
  if (v instanceof GeoPoint) return { __t: "geo", lat: v.latitude, lng: v.longitude };
  if (v instanceof Bytes) return { __t: "bytes", b: v.toBase64() };
  if (v instanceof Uint8Array) return { __t: "bytes", b: bytesToBase64(v) };
  if (v instanceof VectorValue) return { __t: "vec", v: v.toArray() };
  if (isRefLike(v)) return { __t: "ref", p: v.path };
  if (Array.isArray(v)) {
    if (inArray) throw invalidArgument(`Function ${ctx.fn}() called with invalid data. Nested arrays are not supported${where}`);
    const out: unknown[] = [];
    for (let i = 0; i < v.length; i++) {
      if (v[i] === undefined && ctx.ignoreUndefined) continue;
      out.push(encodeValue(v[i], ctx, true, fieldPath));
    }
    return out;
  }
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      const child = v[k];
      if (child === undefined && ctx.ignoreUndefined) continue;
      out[escapeKey(k)] = encodeValue(child, ctx, false, fieldPath ? `${fieldPath}.${k}` : k);
    }
    return out;
  }
  throw invalidArgument(`Function ${ctx.fn}() called with invalid data. Unsupported field value: ${describe(v)}${where}`);
}

function sentinelName(v: FieldValue): string {
  return v._kind === "delete" ? "deleteField" : v._kind;
}

/**
 * Decodes wire JSON into local values. Tagged objects become classes; `{__fv}` transforms
 * become FieldValue instances (used when applying local writes); refs use `makeRef`.
 */
export function decodeValue(v: unknown, makeRef: (path: string) => unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((e) => decodeValue(e, makeRef));
  const o = v as Record<string, any>;
  if (typeof o.__t === "string") {
    switch (o.__t) {
      case "ts":
        return new Timestamp(Number(o.s), Number(o.n ?? 0));
      case "ref":
        return makeRef(String(o.p));
      case "bytes":
        return Bytes.fromBase64String(String(o.b));
      case "geo":
        return new GeoPoint(Number(o.lat), Number(o.lng));
      case "vec":
        return new VectorValue(Array.isArray(o.v) ? o.v : []);
      case "s0":
        return (Array.isArray(o.v) ? o.v : []).join("\u0000");
      case "int":
        // An integer beyond 2^53, rounded to the nearest number as the firebase SDK does.
        return Number(o.v);
      case "num":
        return o.v === "NaN" ? NaN : o.v === "Infinity" ? Infinity : o.v === "-Infinity" ? -Infinity : Number(o.v);
    }
  }
  if (typeof o.__fv === "string") {
    const kind = o.__fv as SentinelKind;
    if (kind === "arrayUnion" || kind === "arrayRemove") {
      return new FieldValue(kind, (o.v ?? []).map((e: unknown) => decodeValue(e, makeRef)));
    }
    return new FieldValue(kind, o.v);
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) out[unescapeKey(k)] = decodeValue(o[k], makeRef);
  return out;
}

// ---------------------------------------------------------------------------
// Ordering and equality (Firestore type order)
// ---------------------------------------------------------------------------

export function typeOrder(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "boolean") return 1;
  if (typeof v === "number") return 2;
  if (v instanceof Timestamp) return 3;
  if (v instanceof PendingServerTimestamp) return 4;
  if (typeof v === "string") return 5;
  if (v instanceof Bytes) return 6;
  if (isRefLike(v)) return 7;
  if (v instanceof GeoPoint) return 8;
  if (Array.isArray(v)) return 9;
  if (v instanceof VectorValue) return 10;
  return 11;
}

/** UTF-8 byte order (same as code point order). */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) {
      const surA = ca >= 0xd800 && ca <= 0xdfff;
      const surB = cb >= 0xd800 && cb <= 0xdfff;
      if (surA === surB) return ca < cb ? -1 : 1;
      // A surrogate (code point >= 0x10000) sorts after any BMP char.
      return surA ? 1 : -1;
    }
  }
  return a.length < b.length ? -1 : 1;
}

/** The number of a numeric document id, `__id<int64>__`, else null (core paths.ts numericIdOf). */
function numericIdOf(seg: string): bigint | null {
  if (!seg.startsWith("__id")) return null;
  const m = /^__id(0|-?[1-9]\d{0,18})__$/.exec(seg);
  if (!m) return null;
  const n = BigInt(m[1]!);
  return BigInt.asIntN(64, n) === n ? n : null;
}

/** Order of two path segments: numeric ids first, by number, then strings by UTF-8 bytes. */
function compareSegments(a: string, b: string): number {
  const x = numericIdOf(a);
  const y = numericIdOf(b);
  if (x === null && y === null) return compareStrings(a, b);
  if (x === null) return 1;
  if (y === null) return -1;
  return x < y ? -1 : x > y ? 1 : 0;
}

export function comparePaths(a: string, b: string): number {
  if (a === b) return 0;
  const sa = a.split("/");
  const sb = b.split("/");
  const n = Math.min(sa.length, sb.length);
  for (let i = 0; i < n; i++) {
    const c = compareSegments(sa[i], sb[i]);
    if (c !== 0) return c;
  }
  return sa.length < sb.length ? -1 : sa.length > sb.length ? 1 : 0;
}

function compareNumbers(a: number, b: number): number {
  if (a < b) return -1;
  if (a > b) return 1;
  if (a === b) return 0;
  // NaN sorts before every other number
  if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : -1;
  return 1;
}

export function compareValues(a: unknown, b: unknown): number {
  const ta = typeOrder(a);
  const tb = typeOrder(b);
  if (ta !== tb) return ta < tb ? -1 : 1;
  switch (ta) {
    case 0:
      return 0;
    case 1:
      return a === b ? 0 : a ? 1 : -1;
    case 2:
      return compareNumbers(a as number, b as number);
    case 3: {
      const x = a as Timestamp;
      const y = b as Timestamp;
      return compareNumbers(x.seconds, y.seconds) || compareNumbers(x.nanoseconds, y.nanoseconds);
    }
    case 4: {
      const x = (a as PendingServerTimestamp).localWriteTime;
      const y = (b as PendingServerTimestamp).localWriteTime;
      return compareNumbers(x.seconds, y.seconds) || compareNumbers(x.nanoseconds, y.nanoseconds);
    }
    case 5:
      return compareStrings(a as string, b as string);
    case 6:
      return compareBytes((a as Bytes)._raw(), (b as Bytes)._raw());
    case 7:
      return comparePaths((a as RefLike).path, (b as RefLike).path);
    case 8: {
      const x = a as GeoPoint;
      const y = b as GeoPoint;
      return compareNumbers(x.latitude, y.latitude) || compareNumbers(x.longitude, y.longitude);
    }
    case 9: {
      const x = a as unknown[];
      const y = b as unknown[];
      const n = Math.min(x.length, y.length);
      for (let i = 0; i < n; i++) {
        const c = compareValues(x[i], y[i]);
        if (c !== 0) return c;
      }
      return compareNumbers(x.length, y.length);
    }
    case 10: {
      const x = (a as VectorValue).toArray();
      const y = (b as VectorValue).toArray();
      return compareNumbers(x.length, y.length) || compareValues(x, y);
    }
    default: {
      const x = a as Record<string, unknown>;
      const y = b as Record<string, unknown>;
      const kx = Object.keys(x).sort(compareStrings);
      const ky = Object.keys(y).sort(compareStrings);
      const n = Math.min(kx.length, ky.length);
      for (let i = 0; i < n; i++) {
        const c = compareStrings(kx[i], ky[i]) || compareValues(x[kx[i]], y[ky[i]]);
        if (c !== 0) return c;
      }
      return compareNumbers(kx.length, ky.length);
    }
  }
}

/** Firestore equality: same type order and compare === 0, with NaN equal to NaN. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeOrder(a) !== typeOrder(b)) return false;
  if (typeof a === "number" && typeof b === "number") return (Number.isNaN(a) && Number.isNaN(b)) || a === b;
  if (a instanceof FieldValue && b instanceof FieldValue) return a.isEqual(b);
  return compareValues(a, b) === 0;
}

// ---------------------------------------------------------------------------
// Map helpers on local document data
// ---------------------------------------------------------------------------

export type DocData = Record<string, unknown>;

export function getField(data: DocData | null | undefined, segments: string[]): unknown {
  let cur: unknown = data;
  for (const s of segments) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !isPlainObject(cur)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, s)) return undefined;
    cur = (cur as DocData)[s];
  }
  return cur;
}

/** Deep clone of plain maps and arrays; value classes are immutable and shared. */
export function cloneData<T>(v: T): T {
  if (Array.isArray(v)) return v.map(cloneData) as unknown as T;
  if (isPlainObject(v)) {
    const out: DocData = {};
    for (const k of Object.keys(v)) out[k] = cloneData((v as DocData)[k]);
    return out as T;
  }
  return v;
}

export function isMap(v: unknown): v is DocData {
  return isPlainObject(v);
}

/** Structural equality used to decide whether a snapshot changed. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], (b as DocData)[k])) return false;
    }
    return true;
  }
  if (a instanceof PendingServerTimestamp && b instanceof PendingServerTimestamp) {
    return a.localWriteTime.isEqual(b.localWriteTime);
  }
  if (a.constructor !== b.constructor) return false;
  if (isRefLike(a) && isRefLike(b)) return a.path === b.path;
  return compareValues(a, b) === 0;
}

/** Replaces pending server timestamps for snapshot.data({serverTimestamps}). */
export function resolvePending(v: unknown, mode: "estimate" | "previous" | "none" | undefined): unknown {
  if (v instanceof PendingServerTimestamp) {
    if (mode === "estimate") return v.localWriteTime;
    if (mode === "previous") return v.previous === undefined ? null : resolvePending(v.previous, mode);
    return null;
  }
  if (Array.isArray(v)) return v.map((e) => resolvePending(e, mode));
  if (isPlainObject(v)) {
    const out: DocData = {};
    for (const k of Object.keys(v)) out[k] = resolvePending(v[k], mode);
    return out;
  }
  return v;
}
