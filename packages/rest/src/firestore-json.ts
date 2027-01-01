// Conversion between Firestore REST typed-value JSON ({stringValue: ...}, {mapValue: {fields}}, ...)
// and the docstore value encoding (plain JSON plus {"__t": ...} tagged objects, see docs/PROTOCOL.md).
// Workers-safe: no Node or Bun APIs.

import { DocstoreError } from "./types";
import { encodeIntegerJson, encodeRef, encodeString, escapeKey, unescapeKey } from "@cinderdb/core/values";

export type TypedValue = Record<string, any>;
export type TypedFields = Record<string, TypedValue>;

export type FirestoreDocJson = {
  name: string;
  fields?: TypedFields;
  createTime: string;
  updateTime: string;
};

export type ResourceContext = { projectId: string; database: string };

const SIMPLE_SEGMENT = /^[a-zA-Z_][a-zA-Z_0-9]*$/;

function invalid(message: string): never {
  throw new DocstoreError("invalid-argument", message);
}

// ---------------------------------------------------------------------------
// Resource names

export function documentsRoot(ctx: ResourceContext): string {
  return `projects/${ctx.projectId}/databases/${ctx.database}/documents`;
}

export function documentName(ctx: ResourceContext, path: string): string {
  return `${documentsRoot(ctx)}/${path}`;
}

/** Accepts a full resource name or a plain path; returns the plain path. */
export function pathFromName(name: string): string {
  const m = /^projects\/[^/]+\/databases\/[^/]+\/documents(?:\/(.*))?$/.exec(name);
  return m ? m[1] || "" : name;
}

// ---------------------------------------------------------------------------
// Timestamps

export type Ts = { seconds: number; nanos: number };

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/;

export function parseRfc3339(s: string): Ts {
  const m = RFC3339.exec(s);
  if (!m) invalid(`Invalid timestamp: ${JSON.stringify(s)}`);
  const [, y, mo, d, h, mi, se, frac, off] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  if (Number.isNaN(ms)) invalid(`Invalid timestamp: ${JSON.stringify(s)}`);
  if (off !== "Z" && off !== "z") {
    const sign = off[0] === "-" ? -1 : 1;
    const [oh, om] = off.slice(1).split(":").map(Number);
    ms -= sign * (oh * 60 + om) * 60_000;
  }
  const nanos = frac ? Number(frac.padEnd(9, "0")) : 0;
  return { seconds: Math.floor(ms / 1000), nanos };
}

/** Google JSON mapping: Z-normalized, 0, 3, 6 or 9 fractional digits. */
export function formatRfc3339(ts: Ts): string {
  const base = new Date(ts.seconds * 1000).toISOString().slice(0, 19);
  let frac = "";
  if (ts.nanos) {
    const nine = String(ts.nanos).padStart(9, "0");
    if (nine.endsWith("000000")) frac = "." + nine.slice(0, 3);
    else if (nine.endsWith("000")) frac = "." + nine.slice(0, 6);
    else frac = "." + nine;
  }
  return `${base}${frac}Z`;
}

export function toTs(t: unknown): Ts {
  if (t instanceof Date) {
    const ms = t.getTime();
    return { seconds: Math.floor(ms / 1000), nanos: (((ms % 1000) + 1000) % 1000) * 1e6 };
  }
  if (typeof t === "string") return parseRfc3339(t);
  if (t && typeof t === "object" && "seconds" in (t as any)) {
    const o = t as any;
    return { seconds: Number(o.seconds), nanos: Number(o.nanos || 0) };
  }
  throw new DocstoreError("internal", `Unrecognised time value: ${String(t)}`);
}

// ---------------------------------------------------------------------------
// Key ordering: Firestore returns map keys sorted by UTF-8 bytes.

function utf8Compare(a: string, b: string): number {
  // Comparing by code points equals UTF-8 byte order.
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next();
    const y = bi.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0)!;
    const cy = y.value.codePointAt(0)!;
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

export function sortedKeys(o: Record<string, unknown>): string[] {
  return Object.keys(o).sort(utf8Compare);
}

// ---------------------------------------------------------------------------
// Encoding -> Firestore typed JSON

function isTagged(v: any, t: string): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v) && v.__t === t;
}

export function toTypedValue(v: unknown, ctx: ResourceContext): TypedValue {
  if (v === null || v === undefined) return { nullValue: null };
  switch (typeof v) {
    case "string":
      return { stringValue: v };
    case "boolean":
      return { booleanValue: v };
    case "number":
      if (Number.isSafeInteger(v) && !Object.is(v, -0)) return { integerValue: String(v) };
      return { doubleValue: v };
    case "bigint":
      return { integerValue: String(v) };
    case "object": {
      if (Array.isArray(v)) {
        return v.length ? { arrayValue: { values: v.map((x) => toTypedValue(x, ctx)) } } : { arrayValue: {} };
      }
      const o = v as any;
      if (typeof o.__t === "string") {
        switch (o.__t) {
          case "ts":
            return { timestampValue: formatRfc3339({ seconds: o.s, nanos: o.n || 0 }) };
          case "ref":
            return { referenceValue: documentName(ctx, o.p) };
          case "bytes":
            return { bytesValue: o.b };
          case "geo":
            return { geoPointValue: { latitude: o.lat, longitude: o.lng } };
          case "num":
            return { doubleValue: o.v };
          case "int":
            return { integerValue: o.v };
          case "s0":
            return { stringValue: (o.v as string[]).join("\u0000") };
          case "vec":
            return {
              mapValue: {
                fields: {
                  __type__: { stringValue: "__vector__" },
                  value: { arrayValue: o.v.length ? { values: o.v.map((n: number) => ({ doubleValue: n })) } : {} },
                },
              },
            };
        }
      }
      return toTypedMapValue(o, ctx);
    }
    default:
      throw new DocstoreError("internal", `Cannot encode value of type ${typeof v}`);
  }
}

function toTypedMapValue(o: Record<string, unknown>, ctx: ResourceContext): TypedValue {
  if (!Object.keys(o).length) return { mapValue: {} };
  return { mapValue: { fields: toTypedFields(o, ctx) } };
}

export function toTypedFields(o: Record<string, unknown>, ctx: ResourceContext): TypedFields {
  // Stored keys are escaped (see docs/PROTOCOL.md "Fidelity encoding"); REST shows the user's keys in their order.
  const out: TypedFields = {};
  const keys = Object.keys(o).map((k) => [unescapeKey(k), k] as const);
  keys.sort((a, b) => utf8Compare(a[0], b[0]));
  for (const [user, stored] of keys) out[user] = toTypedValue(o[stored], ctx);
  return out;
}

/** A store document as Firestore's REST API would return it. Empty documents have no `fields`. */
export function toFirestoreDoc(
  doc: { path: string; data: Record<string, unknown>; createTime: unknown; updateTime: unknown },
  ctx: ResourceContext
): FirestoreDocJson {
  const out: FirestoreDocJson = {
    name: documentName(ctx, doc.path),
    createTime: formatRfc3339(toTs(doc.createTime)),
    updateTime: formatRfc3339(toTs(doc.updateTime)),
  };
  if (doc.data && Object.keys(doc.data).length) {
    // Keep Firestore's key order: name, fields, createTime, updateTime.
    return { name: out.name, fields: toTypedFields(doc.data, ctx), createTime: out.createTime, updateTime: out.updateTime };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Firestore typed JSON -> encoding (validated the way Firestore validates request JSON)

const VALUE_KEYS = new Set([
  "nullValue",
  "booleanValue",
  "integerValue",
  "doubleValue",
  "timestampValue",
  "stringValue",
  "bytesValue",
  "referenceValue",
  "geoPointValue",
  "arrayValue",
  "mapValue",
]);

export function fromTypedValue(tv: unknown): unknown {
  if (tv === null || typeof tv !== "object" || Array.isArray(tv)) invalid("Invalid value: expected a Value object");
  const keys = Object.keys(tv as object).filter((k) => (tv as any)[k] !== undefined);
  if (keys.length === 0) invalid("Value has no value type set");
  if (keys.length > 1) invalid(`Value has more than one type set: ${keys.join(", ")}`);
  const key = keys[0];
  const raw = (tv as any)[key];
  if (!VALUE_KEYS.has(key)) invalid(`Unknown value type ${key}`);
  switch (key) {
    case "nullValue":
      if (raw !== null && raw !== "NULL_VALUE" && raw !== 0) invalid("Invalid nullValue");
      return null;
    case "booleanValue":
      if (typeof raw !== "boolean") invalid(`Invalid value for booleanValue: ${JSON.stringify(raw)}`);
      return raw;
    case "integerValue": {
      const enc = encodeIntegerJson(raw);
      if (enc === null) invalid(`Invalid value for integerValue: ${JSON.stringify(raw)}`);
      return enc;
    }
    case "doubleValue": {
      if (typeof raw === "number") return raw;
      if (raw === "NaN" || raw === "Infinity" || raw === "-Infinity") return { __t: "num", v: raw };
      if (typeof raw === "string" && raw.trim() !== "" && !Number.isNaN(Number(raw))) return Number(raw);
      invalid(`Invalid value for doubleValue: ${JSON.stringify(raw)}`);
    }
    case "timestampValue": {
      if (typeof raw !== "string") invalid("Invalid timestampValue");
      const ts = parseRfc3339(raw);
      // Firestore keeps microsecond precision.
      return { __t: "ts", s: ts.seconds, n: Math.floor(ts.nanos / 1000) * 1000 };
    }
    case "stringValue":
      // Google's JSON parser coerces JSON booleans and numbers into strings
      // (verified on the emulator: {stringValue: true} stores and matches "true").
      if (typeof raw === "boolean" || typeof raw === "number") return String(raw);
      if (typeof raw !== "string") invalid(`Invalid value for stringValue: ${JSON.stringify(raw)}`);
      return encodeString(raw);
    case "bytesValue":
      if (typeof raw !== "string") invalid("Invalid bytesValue");
      return { __t: "bytes", b: raw };
    case "referenceValue": {
      if (typeof raw !== "string") invalid("Invalid referenceValue");
      const p = pathFromName(raw);
      if (p === raw || !p || p.split("/").length % 2 !== 0) invalid(`Invalid referenceValue: ${raw}`);
      return encodeRef(p);
    }
    case "geoPointValue": {
      if (!raw || typeof raw !== "object") invalid("Invalid geoPointValue");
      return { __t: "geo", lat: Number(raw.latitude || 0), lng: Number(raw.longitude || 0) };
    }
    case "arrayValue": {
      if (!raw || typeof raw !== "object") invalid("Invalid arrayValue");
      const values = raw.values ?? [];
      if (!Array.isArray(values)) invalid("Invalid arrayValue.values");
      return values.map((x: unknown) => {
        const v = fromTypedValue(x);
        if (Array.isArray(v)) invalid("Cannot have an array directly inside an array");
        return v;
      });
    }
    case "mapValue": {
      if (!raw || typeof raw !== "object") invalid("Invalid mapValue");
      const fields = raw.fields ?? {};
      if (
        fields.__type__ &&
        fields.__type__.stringValue === "__vector__" &&
        fields.value &&
        fields.value.arrayValue !== undefined
      ) {
        const arr = fromTypedValue(fields.value) as unknown[];
        return { __t: "vec", v: arr.map((x: any) => (x && typeof x === "object" && x.__t === "int" ? Number(x.v) : Number(x))) };
      }
      return fromTypedFields(fields);
    }
  }
  invalid(`Unknown value type ${key}`);
}

export function fromTypedFields(fields: unknown): Record<string, unknown> {
  if (fields === undefined || fields === null) return {};
  if (typeof fields !== "object" || Array.isArray(fields)) invalid("Invalid fields");
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(fields as object)) {
    if ((fields as any)[k] === undefined) continue;
    out[escapeKey(k)] = fromTypedValue((fields as any)[k]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Field paths (Firestore REST syntax: a.b, `quoted.segment`, __name__)

export function parseFieldPath(fp: unknown): string[] {
  if (typeof fp !== "string" || fp === "") invalid("Field path must be a non-empty string");
  const segs: string[] = [];
  let i = 0;
  const s = fp as string;
  while (i < s.length) {
    if (s[i] === "`") {
      let seg = "";
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === "\\" && i + 1 < s.length) {
          seg += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === "`") {
          closed = true;
          i++;
          break;
        }
        seg += s[i++];
      }
      if (!closed || seg === "") invalid(`Invalid field path: ${s}`);
      segs.push(seg);
    } else {
      let j = s.indexOf(".", i);
      if (j === -1) j = s.length;
      const seg = s.slice(i, j);
      if (!SIMPLE_SEGMENT.test(seg)) invalid(`Invalid property path "${s}"`);
      segs.push(seg);
      i = j;
    }
    if (i < s.length) {
      if (s[i] !== ".") invalid(`Invalid field path: ${s}`);
      i++;
      if (i === s.length) invalid(`Invalid field path: ${s}`);
    }
  }
  return segs;
}

/**
 * Converts a REST field path to the protocol `field` string (dot-joined).
 * Segments that themselves contain dots or backticks cannot be expressed in the protocol
 * string form and are rejected rather than silently re-interpreted.
 */
export function fieldPathToContract(fp: unknown): string {
  const segs = parseFieldPath(fp);
  for (const seg of segs) {
    if (seg.includes(".") || seg.includes("`")) {
      invalid(`Field path segment ${JSON.stringify(seg)} contains '.' or '\`', not supported by docstore`);
    }
  }
  return segs.join(".");
}
