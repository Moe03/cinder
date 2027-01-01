// Firestore Value (proto3 JSON) <-> cinder's stored / wire encoding (docs/architecture.md "Values").
//
//   Firestore                      cinder
//   nullValue                      null
//   booleanValue / stringValue     JSON boolean / string (strings with U+0000 become {"__t":"s0"})
//   integerValue                   JSON number within +-(2^53 - 1), else {"__t":"int","v":"<decimal>"}
//   doubleValue                    JSON number (NaN, +-Infinity: {"__t":"num"})
//   timestampValue                 {"__t":"ts","s","n"} (microsecond precision, as Firestore stores)
//   bytesValue                     {"__t":"bytes","b":<base64>}
//   referenceValue                 {"__t":"ref","p":<document path>} ("k":1 with a numeric id, see core values.ts)
//   geoPointValue                  {"__t":"geo","lat","lng"}
//   arrayValue / mapValue          JSON array / object (map keys escaped, see core escapeKey)
//   vector (__type__ map)          {"__t":"vec","v":[...]}

import { isMalformedNumericId, isNumericId, malformedNumericIdMessage } from "@cinderdb/core/paths";
import { encodeIntegerJson, encodeRef, encodeString, escapeKey, unescapeKey } from "@cinderdb/core/values";
import { WireError } from "./errors";
import { formatRfc3339, parseRfc3339, type Ts } from "./proto";

export type JsonValue = Record<string, any>;
export type JsonFields = Record<string, JsonValue>;

export interface DbRef {
  projectId: string;
  databaseId: string;
}

function invalid(msg: string): never {
  throw new WireError("invalid-argument", msg);
}

export function databaseName(db: DbRef): string {
  return `projects/${db.projectId}/databases/${db.databaseId}`;
}

export function documentsRoot(db: DbRef): string {
  return `${databaseName(db)}/documents`;
}

export function documentName(db: DbRef, path: string): string {
  return path ? `${documentsRoot(db)}/${path}` : documentsRoot(db);
}

const NAME_RE = /^projects\/([^/]+)\/databases\/([^/]+)\/documents(?:\/(.*))?$/;

/** Splits a resource name `projects/p/databases/d/documents/a/b` into its parts (path '' for the root). */
export function parseName(name: unknown): { projectId: string; databaseId: string; path: string } | null {
  if (typeof name !== "string") return null;
  const m = NAME_RE.exec(name);
  if (!m) return null;
  return { projectId: m[1], databaseId: m[2], path: m[3] ?? "" };
}

/**
 * Refuses resource ids Firestore refuses, with its messages. Ids of the form `__.*__` are reserved, except numeric
 * document ids (`__id7__`). `what` names the resource in the message for an empty or dot segment.
 */
export function checkSegments(path: string, what: string, name: unknown = path): void {
  path.split("/").forEach((s, i) => {
    if (!s || s === "." || s === "..") invalid(`Invalid ${what}: ${JSON.stringify(name)}`);
    if (!/^__[^]*__$/.test(s)) return;
    if (i % 2 === 1) {
      if (isNumericId(s)) return;
      if (isMalformedNumericId(s)) invalid(malformedNumericIdMessage(s));
    } else if (isMalformedNumericId(s) || isNumericId(s)) invalid(`Collection id "${s}" is invalid because it is reserved.`);
    invalid(`Resource id "${s}" is invalid because it is reserved.`);
  });
}

/** Document path of a document resource name in `db`; throws invalid-argument otherwise. */
export function docPathOf(db: DbRef, name: unknown, what = "document name"): string {
  const p = parseName(name);
  if (!p || !p.path) invalid(`Invalid ${what}: ${JSON.stringify(name)}`);
  if (p.projectId !== db.projectId || p.databaseId !== db.databaseId) {
    invalid(`Document name ${JSON.stringify(name)} lies outside database ${databaseName(db)}`);
  }
  const n = p.path.split("/").length;
  if (n % 2 !== 0) invalid(`Document name "${name}" has odd number of segments`);
  checkSegments(p.path, what, name);
  return p.path;
}

/** '' (database root) or a document path, from a `parent` resource name. */
export function parentPathOf(db: DbRef, name: unknown): string {
  const p = parseName(name);
  if (!p) invalid(`Invalid parent: ${JSON.stringify(name)}`);
  if (p.projectId !== db.projectId || p.databaseId !== db.databaseId) invalid(`Parent ${JSON.stringify(name)} lies outside database ${databaseName(db)}`);
  if (p.path && p.path.split("/").length % 2 !== 0) invalid(`Document parent name "${name}" lacks "/" at index`);
  if (p.path) checkSegments(p.path, "parent", name);
  return p.path;
}

// ---------------------------------------------------------------------------
// Firestore JSON -> cinder encoding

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

function normBase64(s: string): string {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("base64");
}

/** A Firestore Value to the cinder wire encoding. References must point into `db`. */
export function fromValue(tv: unknown, db: DbRef, inArray = false, filterList = false): unknown {
  if (tv === null || typeof tv !== "object" || Array.isArray(tv)) invalid("Invalid value: expected a Value object");
  const keys = Object.keys(tv as object).filter((k) => (tv as any)[k] !== undefined);
  if (keys.length === 0) invalid("Value has no value type set");
  if (keys.length > 1) invalid(`Value has more than one type set: ${keys.join(", ")}`);
  const key = keys[0];
  const raw = (tv as any)[key];
  if (!VALUE_KEYS.has(key)) invalid(`Unknown value type ${key}`);
  switch (key) {
    case "nullValue":
      return null;
    case "booleanValue":
      if (typeof raw !== "boolean") invalid(`Invalid booleanValue ${JSON.stringify(raw)}`);
      return raw;
    case "integerValue": {
      const enc = encodeIntegerJson(raw);
      if (enc === null) invalid(`Invalid integerValue ${JSON.stringify(raw)}`);
      return enc;
    }
    case "doubleValue": {
      const n = typeof raw === "number" ? raw : raw === "NaN" ? NaN : raw === "Infinity" ? Infinity : raw === "-Infinity" ? -Infinity : Number(raw);
      if (typeof n !== "number" || (Number.isNaN(n) && raw !== "NaN" && !(typeof raw === "number"))) invalid(`Invalid doubleValue ${JSON.stringify(raw)}`);
      if (Number.isNaN(n)) return { __t: "num", v: "NaN" };
      if (n === Infinity) return { __t: "num", v: "Infinity" };
      if (n === -Infinity) return { __t: "num", v: "-Infinity" };
      return n;
    }
    case "timestampValue": {
      const ts: Ts | null = typeof raw === "string" ? parseRfc3339(raw) : raw && typeof raw === "object" ? { seconds: Number(raw.seconds ?? 0), nanos: Number(raw.nanos ?? 0) } : null;
      if (!ts || !Number.isFinite(ts.seconds)) invalid(`Invalid timestampValue ${JSON.stringify(raw)}`);
      if (ts.seconds < -62135596800 || ts.seconds > 253402300799) invalid("timestamp out of range");
      return { __t: "ts", s: ts.seconds, n: Math.floor(ts.nanos / 1000) * 1000 };
    }
    case "stringValue":
      if (typeof raw !== "string") invalid(`Invalid stringValue ${JSON.stringify(raw)}`);
      return encodeString(raw);
    case "bytesValue":
      if (typeof raw !== "string") invalid("Invalid bytesValue");
      return { __t: "bytes", b: normBase64(raw) };
    case "referenceValue": {
      const p = parseName(raw);
      if (!p || !p.path || p.path.split("/").length % 2 !== 0) invalid(`Invalid reference value: ${JSON.stringify(raw)}`);
      if (p.projectId !== db.projectId || p.databaseId !== db.databaseId) {
        invalid(`Cannot store a reference to ${JSON.stringify(raw)}: it is not in ${databaseName(db)}`);
      }
      checkSegments(p.path, "reference value", raw);
      return encodeRef(p.path);
    }
    case "geoPointValue": {
      if (!raw || typeof raw !== "object") invalid("Invalid geoPointValue");
      const lat = Number(raw.latitude ?? 0);
      const lng = Number(raw.longitude ?? 0);
      if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) invalid("Invalid geoPointValue: latitude must be in [-90, 90] and longitude in [-180, 180]");
      return { __t: "geo", lat, lng };
    }
    case "arrayValue": {
      if (inArray) invalid("Cannot have an array directly inside an array");
      const values = raw?.values ?? [];
      if (!Array.isArray(values)) invalid("Invalid arrayValue");
      // The list of an in / not-in / array-contains-any filter holds values, and those may be arrays themselves.
      return values.map((x: unknown) => fromValue(x, db, !filterList));
    }
    case "mapValue": {
      const fields = raw?.fields ?? {};
      if (fields.__type__?.stringValue === "__vector__" && fields.value?.arrayValue !== undefined && Object.keys(fields).length === 2) {
        const arr = (fields.value.arrayValue.values ?? []).map((x: any) => {
          const v = fromValue(x, db, true) as any;
          // Non-finite doubles come back tagged; a vector stores them as strings (see core vecStore).
          if (v && typeof v === "object" && v.__t === "num") return v.v;
          if (v && typeof v === "object" && v.__t === "int") return Number(v.v);
          if (typeof v !== "number") invalid("Vector values must be doubles");
          return v;
        });
        return { __t: "vec", v: arr };
      }
      return fromFields(fields, db);
    }
  }
  invalid(`Unknown value type ${key}`);
}

/** A Firestore `fields` map to a cinder data object (stored keys). */
export function fromFields(fields: unknown, db: DbRef): Record<string, unknown> {
  if (fields === undefined || fields === null) return {};
  if (typeof fields !== "object" || Array.isArray(fields)) invalid("Invalid fields");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (k === "") invalid("Field name must not be empty");
    out[escapeKey(k)] = fromValue(v, db);
  }
  return out;
}

// ---------------------------------------------------------------------------
// cinder encoding -> Firestore JSON

function utf8Compare(a: string, b: string): number {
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

export function toValue(v: unknown, db: DbRef): JsonValue {
  if (v === null || v === undefined) return { nullValue: "NULL_VALUE" };
  switch (typeof v) {
    case "string":
      return { stringValue: v };
    case "boolean":
      return { booleanValue: v };
    case "bigint":
      return { integerValue: String(v) };
    case "number":
      if (Number.isSafeInteger(v) && !Object.is(v, -0)) return { integerValue: String(v) };
      // proto3 JSON spells the non-finite doubles as strings (JSON has no NaN or Infinity).
      if (!Number.isFinite(v)) return { doubleValue: String(v) };
      return { doubleValue: v };
    case "object": {
      if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map((x) => toValue(x, db)) } : {} };
      const o = v as any;
      if (typeof o.__t === "string") {
        switch (o.__t) {
          case "ts":
            return { timestampValue: formatRfc3339({ seconds: o.s, nanos: o.n || 0 }) };
          case "ref":
            return { referenceValue: documentName(db, o.p) };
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
                  value: { arrayValue: o.v.length ? { values: o.v.map((n: number | string) => ({ doubleValue: n })) } : {} },
                },
              },
            };
        }
      }
      const keys = Object.keys(o);
      return keys.length ? { mapValue: { fields: toFields(o, db) } } : { mapValue: {} };
    }
  }
  throw new WireError("internal", `cannot encode a ${typeof v}`);
}

export function toFields(o: Record<string, unknown>, db: DbRef): JsonFields {
  const out: JsonFields = {};
  const keys = Object.keys(o).map((k) => [unescapeKey(k), k] as const);
  keys.sort((a, b) => utf8Compare(a[0], b[0]));
  for (const [user, stored] of keys) out[user] = toValue(o[stored], db);
  return out;
}

type TimeLike = { seconds: number; nanos: number } | { __t: "ts"; s: number; n: number };

export function timeOf(t: TimeLike): Ts {
  return "__t" in t ? { seconds: t.s, nanos: t.n || 0 } : { seconds: t.seconds, nanos: t.nanos || 0 };
}

export function rfc(t: TimeLike): string {
  return formatRfc3339(timeOf(t));
}

/** A cinder document (DocRecord or WireDoc) as a Firestore Document. */
export function toDocument(d: { path: string; data: Record<string, unknown>; createTime: TimeLike; updateTime: TimeLike }, db: DbRef): JsonValue {
  const out: JsonValue = { name: documentName(db, d.path) };
  if (d.data && Object.keys(d.data).length) out.fields = toFields(d.data, db);
  out.createTime = rfc(d.createTime);
  out.updateTime = rfc(d.updateTime);
  return out;
}

// ---------------------------------------------------------------------------
// Field paths

const SIMPLE = /^[a-zA-Z_][a-zA-Z_0-9]*$/;

/** Splits a Firestore field path (`a.b`, `` `x.y`.z ``) into segments, validating like Firestore. */
export function splitFieldPath(fp: unknown): string[] {
  if (typeof fp !== "string" || fp === "") invalid("Field path must be a non-empty string");
  const s = fp as string;
  if (s === "__name__") return ["__name__"];
  const segs: string[] = [];
  let i = 0;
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
      if (!SIMPLE.test(seg)) invalid(`Invalid property path "${s}"`);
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

/** Canonical field path string (segments quoted with backticks when not simple), as core parses it. */
export function joinFieldPath(segs: readonly string[]): string {
  return segs.map((s) => (SIMPLE.test(s) ? s : "`" + s.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`")).join(".");
}

/** Validates and canonicalises a Firestore field path. */
export function canonicalFieldPath(fp: unknown): string {
  const segs = splitFieldPath(fp);
  return segs.length === 1 && segs[0] === "__name__" ? "__name__" : joinFieldPath(segs);
}

/** Value at a field path (user segments) of a cinder data object (stored keys), or undefined. */
export function getAtPath(data: Record<string, unknown>, segs: readonly string[]): unknown {
  let cur: unknown = data;
  for (const s of segs) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur) || typeof (cur as any).__t === "string") return undefined;
    cur = (cur as Record<string, unknown>)[escapeKey(s)];
  }
  return cur;
}

/** Keeps only the given field paths of a cinder data object (DocumentMask / select). */
export function maskData(data: Record<string, unknown>, paths: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of paths) {
    const segs = splitFieldPath(p);
    const v = getAtPath(data, segs);
    if (v === undefined) continue;
    let cur: Record<string, unknown> = out;
    for (let i = 0; i < segs.length - 1; i++) {
      const k = escapeKey(segs[i]);
      if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
      cur = cur[k] as Record<string, unknown>;
    }
    cur[escapeKey(segs[segs.length - 1])] = v;
  }
  return out;
}
