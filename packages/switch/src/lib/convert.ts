// Value conversion between two Firestore-shaped SDKs (real firebase-admin and the docstore facade, or
// two real instances in tests). Values are recognised by shape, not by class, so a Timestamp from one
// SDK becomes the other SDK's Timestamp, a DocumentReference is re-bound to the other database, and
// FieldValue sentinels, FieldPaths, Filters and AggregateFields are rebuilt with the target's classes.
//
// `canonical()` turns any value into plain JSON in the contract's tagged encoding, for comparing the
// two sides (shadow reads, tests).
//
// Class checks here use `isExactInstance`, not `instanceof`: the exported classes also accept the other
// SDK's instances (./instances.ts), and conversion must still see which SDK a value really comes from.

import { isExactInstance as is } from "./instances";

export interface SdkModule {
  Timestamp: any;
  GeoPoint: any;
  FieldValue: any;
  FieldPath: any;
  Filter?: any;
  AggregateField?: any;
  VectorValue?: any;
}

export interface Target {
  mod: SdkModule;
  db: any;
}

// ---------- recognisers ----------

export function isTimestampLike(v: any): boolean {
  return !!v && typeof v === "object" && typeof v.toDate === "function" && typeof v.seconds === "number" && typeof v.nanoseconds === "number";
}

export function isGeoPointLike(v: any): boolean {
  return !!v && typeof v === "object" && typeof v.latitude === "number" && typeof v.longitude === "number" && typeof v.isEqual === "function";
}

export function isRefLike(v: any): boolean {
  return !!v && typeof v === "object" && typeof v.path === "string" && typeof v.collection === "function" && !!v.firestore && typeof v.id === "string";
}

export function isVectorLike(v: any): boolean {
  return !!v && typeof v === "object" && typeof v.toArray === "function" && v.constructor?.name === "VectorValue";
}

export function isFieldPathLike(v: any): boolean {
  return !!v && typeof v === "object" && Array.isArray(v.segments) && typeof v.isEqual === "function" && !isRefLike(v);
}

/** Real firebase-admin sentinels expose `methodName` ('FieldValue.increment'); docstore ones expose `kind`. */
export function sentinelKind(v: any): { kind: string; operand?: any } | null {
  if (!v || typeof v !== "object") return null;
  const mn = (() => {
    try {
      return v.methodName;
    } catch {
      return undefined;
    }
  })();
  if (typeof mn === "string" && mn.startsWith("FieldValue.")) {
    const kind = mn.slice("FieldValue.".length);
    if (kind === "increment") return { kind, operand: v.operand };
    if (kind === "arrayUnion" || kind === "arrayRemove") return { kind, operand: v.elements };
    return { kind };
  }
  if (typeof v.kind === "string" && ["delete", "serverTimestamp", "increment", "arrayUnion", "arrayRemove"].includes(v.kind) && "operand" in v) {
    return { kind: v.kind, operand: v.operand };
  }
  return null;
}

function isPlainObject(v: any): boolean {
  if (!v || typeof v !== "object") return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function isBytes(v: any): boolean {
  return v instanceof Uint8Array || v instanceof ArrayBuffer;
}

// ---------- conversion into a target SDK ----------

export function toTargetTimestamp(v: any, mod: SdkModule): any {
  if (is(v, mod.Timestamp)) return v;
  return new mod.Timestamp(v.seconds, v.nanoseconds);
}

export function toTargetFieldPath(v: any, mod: SdkModule): any {
  if (is(v, mod.FieldPath)) return v;
  const segs: string[] = v.segments;
  if (segs.length === 1 && segs[0] === "__name__") return mod.FieldPath.documentId();
  return new mod.FieldPath(...segs);
}

export function toTargetSentinel(v: any, mod: SdkModule, t: Target): any {
  if (is(v, mod.FieldValue)) return v;
  const s = sentinelKind(v)!;
  switch (s.kind) {
    case "delete":
      return mod.FieldValue.delete();
    case "serverTimestamp":
      return mod.FieldValue.serverTimestamp();
    case "increment":
      return mod.FieldValue.increment(s.operand);
    case "arrayUnion":
      return mod.FieldValue.arrayUnion(...(s.operand as any[]).map((e) => toTarget(e, t)));
    case "arrayRemove":
      return mod.FieldValue.arrayRemove(...(s.operand as any[]).map((e) => toTarget(e, t)));
  }
  throw new Error(`cinder-switch: unsupported FieldValue ${s.kind}`);
}

/**
 * A snapshot's data() with every integer beyond 2^53 as a BigInt, whatever its SDK's useBigInt setting: data() rounds
 * those, and a copy of the document must not. The exact digits come from the protobuf fields a firebase-admin snapshot
 * was built from; a @cinderdb/admin snapshot decodes them itself.
 */
export function exactData(snap: any): any {
  if (typeof snap._exactData === "function") return snap._exactData();
  return exactFields(snap.data(), snap._fieldsProto);
}

/** The same for data already decoded from the protobuf `fields`. */
export function exactFields(data: any, fields: Record<string, any> | undefined): any {
  return fields ? exactFromProto(data, { mapValue: { fields } }) : data;
}

const unsafe = (v: any): boolean => typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v);

function mapEntries(v: any, child: (k: string, x: any) => any): any {
  let out: any = v;
  for (const k of Object.keys(v)) {
    const y = child(k, v[k]);
    if (y === v[k]) continue;
    if (out === v) out = Array.isArray(v) ? [...v] : { ...v };
    out[k] = y;
  }
  return out;
}

function exactFromProto(v: any, p: any): any {
  if (unsafe(v)) return p?.integerValue !== undefined ? BigInt(String(p.integerValue)) : v;
  if (Array.isArray(v)) return p?.arrayValue ? mapEntries(v, (k, x) => exactFromProto(x, p.arrayValue.values?.[k])) : v;
  if (isPlainObject(v)) return p?.mapValue ? mapEntries(v, (k, x) => exactFromProto(x, p.mapValue.fields?.[k])) : v;
  return v;
}

/** Deep-convert a value (document data, query value, cursor value) into the target SDK's types. */
export function toTarget(v: any, t: Target): any {
  if (v === null || v === undefined) return v;
  if (typeof v !== "object") return v;
  const { mod, db } = t;
  if (sentinelKind(v)) return toTargetSentinel(v, mod, t);
  if (isTimestampLike(v)) return toTargetTimestamp(v, mod);
  if (isRefLike(v)) return v.firestore === db ? v : db.doc(v.path);
  if (isVectorLike(v)) {
    if (is(v, mod.VectorValue)) return v;
    return mod.FieldValue.vector(v.toArray());
  }
  if (isGeoPointLike(v)) return is(v, mod.GeoPoint) ? v : new mod.GeoPoint(v.latitude, v.longitude);
  if (isBytes(v) || v instanceof Date) return v;
  if (isFieldPathLike(v)) return toTargetFieldPath(v, mod);
  if (Array.isArray(v)) return v.map((e) => toTarget(e, t));
  if (isPlainObject(v)) {
    const out: Record<string, any> = {};
    for (const k of Object.keys(v)) out[k] = toTarget(v[k], t);
    return out;
  }
  return v;
}

/** Convert a Filter object (real `_getField/_getOperator/_getValue` or docstore `field/op/value`) into the target's Filter. */
export function toTargetFilter(f: any, t: Target): any {
  const F = t.mod.Filter;
  if (!F || is(f, F)) return f;
  if (typeof f._getFilters === "function") {
    const subs = f._getFilters().map((x: any) => toTargetFilter(x, t));
    return String(f._getOperator()).toUpperCase() === "OR" ? F.or(...subs) : F.and(...subs);
  }
  if (typeof f._getField === "function") {
    const field = f._getField();
    return F.where(isFieldPathLike(field) ? toTargetFieldPath(field, t.mod) : field, f._getOperator(), toTarget(f._getValue(), t));
  }
  if (Array.isArray(f.filters)) {
    const subs = f.filters.map((x: any) => toTargetFilter(x, t));
    return f.op === "or" ? F.or(...subs) : F.and(...subs);
  }
  if ("field" in f && "op" in f) {
    return F.where(isFieldPathLike(f.field) ? toTargetFieldPath(f.field, t.mod) : f.field, f.op, toTarget(f.value, t));
  }
  return f;
}

export function toTargetAggregateField(a: any, mod: SdkModule): any {
  const A = mod.AggregateField;
  if (!A || is(a, A)) return a;
  const field = isFieldPathLike(a._field) ? toTargetFieldPath(a._field, mod) : a._field;
  if (a.aggregateType === "count") return A.count();
  if (a.aggregateType === "sum") return A.sum(field);
  if (a.aggregateType === "avg") return A.average(field);
  return a;
}

// ---------- canonical JSON (for comparisons) ----------

function b64(u: Uint8Array): string {
  return Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString("base64");
}

/**
 * Plain JSON in the contract encoding: Timestamps truncated to microseconds (Firestore precision),
 * refs as paths, map keys sorted. Two documents are identical when their canonical JSON is equal.
 */
export function canonical(v: any): any {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { __t: "num", v: "NaN" };
    if (v === Infinity) return { __t: "num", v: "Infinity" };
    if (v === -Infinity) return { __t: "num", v: "-Infinity" };
    if (Object.is(v, -0)) return 0;
    return v;
  }
  // With useBigInt every integer is a BigInt; one a number holds exactly compares equal to that number.
  if (typeof v === "bigint") return BigInt(Number(v)) === v && Number.isSafeInteger(Number(v)) ? Number(v) : { __t: "int", v: v.toString() };
  if (typeof v !== "object") return v;
  if (isTimestampLike(v)) return { __t: "ts", s: v.seconds, n: v.nanoseconds - (v.nanoseconds % 1000) };
  if (v instanceof Date) {
    const ms = v.getTime();
    return { __t: "ts", s: Math.floor(ms / 1000), n: (ms % 1000) * 1e6 };
  }
  if (isRefLike(v)) return { __t: "ref", p: v.path };
  if (isVectorLike(v)) return { __t: "vec", v: v.toArray() };
  if (isGeoPointLike(v)) return { __t: "geo", lat: v.latitude, lng: v.longitude };
  if (v instanceof Uint8Array) return { __t: "bytes", b: b64(v) };
  if (v instanceof ArrayBuffer) return { __t: "bytes", b: b64(new Uint8Array(v)) };
  if (Array.isArray(v)) return v.map(canonical);
  const out: Record<string, any> = {};
  for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
  return out;
}

export function canonicalString(v: any): string {
  return JSON.stringify(canonical(v));
}

/** Top-level field names whose canonical values differ. */
export function diffFields(a: Record<string, any> | undefined | null, b: Record<string, any> | undefined | null): string[] {
  const ca = canonical(a ?? {});
  const cb = canonical(b ?? {});
  const keys = new Set([...Object.keys(ca), ...Object.keys(cb)]);
  const out: string[] = [];
  for (const k of keys) if (JSON.stringify(ca[k]) !== JSON.stringify(cb[k])) out.push(k);
  return out.sort();
}

/** Compare two Timestamp-like values (or {s,n} records). */
export function compareTimes(a: any, b: any): number {
  const as = a.seconds ?? a.s;
  const an = a.nanoseconds ?? a.n;
  const bs = b.seconds ?? b.s;
  const bn = b.nanoseconds ?? b.n;
  return as !== bs ? (as < bs ? -1 : 1) : an === bn ? 0 : an < bn ? -1 : 1;
}
