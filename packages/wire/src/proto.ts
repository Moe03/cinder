// Loads Google's Firestore v1 protos (vendored in ../protos, Apache-2.0) and converts between protobuf messages and
// their proto3 JSON form, the shape Firestore's REST API speaks. Everything inside @cinderdb/wire works on the JSON
// form, so one implementation serves gRPC (binary protobuf) and REST v1 (JSON).
//
// proto3 JSON mapping handled here: int64 as strings, bytes as base64, enums by name, Timestamp as RFC 3339,
// wrapper types (Int32Value, ...) as bare scalars, Empty as {}, NaN / Infinity doubles as strings.

import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import { encodeIntegerJson } from "@cinderdb/core/values";

const PROTO_DIR = fileURLToPath(new URL("../protos/", import.meta.url));

let rootCache: protobuf.Root | null = null;

export function protoRoot(): protobuf.Root {
  if (rootCache) return rootCache;
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => PROTO_DIR + target;
  root.loadSync("google/firestore/v1/firestore.proto", { keepCase: false });
  root.resolveAll();
  rootCache = root;
  return root;
}

export function lookupType(name: string): protobuf.Type {
  return protoRoot().lookupType(name);
}

export interface MethodInfo {
  name: string;
  requestType: protobuf.Type;
  responseType: protobuf.Type;
  requestStream: boolean;
  responseStream: boolean;
}

/** Methods of a service by name (e.g. google.firestore.v1.Firestore). */
export function serviceMethods(service: string): Map<string, MethodInfo> {
  const svc = protoRoot().lookupService(service);
  const out = new Map<string, MethodInfo>();
  for (const m of svc.methodsArray) {
    m.resolve();
    out.set(m.name, {
      name: m.name,
      requestType: m.resolvedRequestType!,
      responseType: m.resolvedResponseType!,
      requestStream: !!m.requestStream,
      responseStream: !!m.responseStream,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Timestamps

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/;

export interface Ts {
  seconds: number;
  nanos: number;
}

export function parseRfc3339(s: string): Ts | null {
  const m = RFC3339.exec(s);
  if (!m) return null;
  const [, y, mo, d, h, mi, se, frac, off] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  if (Number.isNaN(ms)) return null;
  if (off !== "Z" && off !== "z") {
    const sign = off[0] === "-" ? -1 : 1;
    const [oh, om] = off.slice(1).split(":").map(Number);
    ms -= sign * (oh * 60 + om) * 60_000;
  }
  return { seconds: Math.floor(ms / 1000), nanos: frac ? Number(frac.padEnd(9, "0")) : 0 };
}

/** Google JSON style: Z, and 0, 3, 6 or 9 fractional digits. */
export function formatRfc3339(ts: Ts): string {
  const d = new Date(ts.seconds * 1000);
  const base = d.toISOString().slice(0, 19);
  let frac = "";
  if (ts.nanos) {
    const nine = String(ts.nanos).padStart(9, "0");
    if (nine.endsWith("000000")) frac = "." + nine.slice(0, 3);
    else if (nine.endsWith("000")) frac = "." + nine.slice(0, 6);
    else frac = "." + nine;
  }
  // Years before 1000 or after 9999 are outside Firestore's range; toISOString would use 6-digit years.
  return `${base}${frac}Z`;
}

// ---------------------------------------------------------------------------
// protobuf message -> proto3 JSON

const WRAPPERS = new Set([
  "google.protobuf.DoubleValue",
  "google.protobuf.FloatValue",
  "google.protobuf.Int64Value",
  "google.protobuf.UInt64Value",
  "google.protobuf.Int32Value",
  "google.protobuf.UInt32Value",
  "google.protobuf.BoolValue",
  "google.protobuf.StringValue",
  "google.protobuf.BytesValue",
]);

const fullName = (t: protobuf.Type) => t.fullName.replace(/^\./, "");

function scalarToJson(field: protobuf.Field, v: unknown): unknown {
  if (field.resolvedType instanceof protobuf.Enum) return typeof v === "number" ? (field.resolvedType.valuesById[v] ?? v) : v;
  switch (field.type) {
    case "int64":
    case "uint64":
    case "sint64":
    case "fixed64":
    case "sfixed64":
      return String(v);
    case "bytes":
      return Buffer.from(v as Uint8Array).toString("base64");
    case "double":
    case "float": {
      const n = v as number;
      return Number.isFinite(n) ? n : String(n);
    }
    default:
      return v;
  }
}

function valueToJson(field: protobuf.Field, v: unknown): unknown {
  if (field.resolvedType instanceof protobuf.Type) return messageToJson(field.resolvedType, v as protobuf.Message);
  return scalarToJson(field, v);
}

/** A decoded protobuf message as proto3 JSON (fields left at their default are omitted, oneof members kept). */
export function messageToJson(type: protobuf.Type, msg: protobuf.Message | Record<string, unknown>): any {
  const name = fullName(type);
  const m = msg as Record<string, any>;
  if (name === "google.protobuf.Timestamp") {
    return formatRfc3339({ seconds: Number(m.seconds ?? 0), nanos: Number(m.nanos ?? 0) });
  }
  if (name === "google.protobuf.Duration") return formatDuration(Number(m.seconds ?? 0), Number(m.nanos ?? 0));
  if (WRAPPERS.has(name)) return scalarToJson(type.fields.value, m.value ?? defaultScalar(type.fields.value));
  const out: Record<string, unknown> = {};
  for (const field of type.fieldsArray) {
    const key = field.name;
    if (!Object.prototype.hasOwnProperty.call(m, key)) continue;
    const v = m[key];
    if (v === undefined || v === null) continue;
    if (field.map) {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = valueToJson(field, x);
      if (Object.keys(o).length || field.partOf) out[key] = o;
      continue;
    }
    if (field.repeated) {
      if (!(v as unknown[]).length) continue;
      out[key] = (v as unknown[]).map((x) => valueToJson(field, x));
      continue;
    }
    // proto3 scalars at their default are not on the wire unless they are oneof members (explicit presence).
    if (!field.partOf && !(field.resolvedType instanceof protobuf.Type) && isDefault(field, v)) continue;
    out[key] = valueToJson(field, v);
  }
  return out;
}

function defaultScalar(field: protobuf.Field): unknown {
  switch (field.type) {
    case "string":
      return "";
    case "bool":
      return false;
    case "bytes":
      return new Uint8Array();
    default:
      return 0;
  }
}

function isDefault(field: protobuf.Field, v: unknown): boolean {
  if (field.resolvedType instanceof protobuf.Enum) return v === 0 || v === (field.resolvedType as protobuf.Enum).valuesById[0];
  if (v === 0 || v === false || v === "") return true;
  if (typeof v === "object" && v !== null) {
    if (v instanceof Uint8Array) return v.length === 0;
    const anyV = v as { low?: number; high?: number };
    if (typeof anyV.low === "number" && typeof anyV.high === "number") return anyV.low === 0 && anyV.high === 0;
  }
  return false;
}

// ---------------------------------------------------------------------------
// proto3 JSON -> protobuf message

export class ProtoJsonError extends Error {}

function bad(msg: string): never {
  throw new ProtoJsonError(msg);
}

/** The decimal text of an int64 in proto3 JSON, a number or a string ("1", "+1", "1.0" and "1e3" are read, as Google's parser does); null when it is none. */
export function int64FromJson(v: unknown): string | null {
  const n = typeof v === "number" || typeof v === "string" ? encodeIntegerJson(v) : null;
  return n === null ? null : typeof n === "number" ? String(n) : (n as { v: string }).v;
}

function scalarFromJson(field: protobuf.Field, v: unknown, where: string): unknown {
  if (field.resolvedType instanceof protobuf.Enum) {
    const e = field.resolvedType;
    if (typeof v === "number") return v;
    if (typeof v === "string" && v in e.values) return e.values[v];
    if (v === null) return 0;
    bad(`Invalid value at '${where}' (type.googleapis.com/${fullName(e as any)}), ${JSON.stringify(v)}`);
  }
  switch (field.type) {
    case "int64":
    case "sint64":
    case "sfixed64": {
      // Out of range is an error: protobufjs would wrap it around.
      const n = int64FromJson(v);
      if (n === null) bad(`Invalid value at '${where}' (${field.type}), ${JSON.stringify(v)}`);
      return n;
    }
    case "uint64":
    case "fixed64":
    case "int32":
    case "uint32":
    case "sint32":
    case "fixed32":
    case "sfixed32": {
      if (typeof v === "number" && Number.isInteger(v)) return field.type.endsWith("64") ? String(v) : v;
      if (typeof v === "string" && /^-?\d+$/.test(v)) return field.type.endsWith("64") ? v : Number(v);
      bad(`Invalid value at '${where}' (${field.type}), ${JSON.stringify(v)}`);
    }
    case "double":
    case "float": {
      if (typeof v === "number") return v;
      if (v === "NaN") return NaN;
      if (v === "Infinity") return Infinity;
      if (v === "-Infinity") return -Infinity;
      if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
      bad(`Invalid value at '${where}' (TYPE_DOUBLE), ${JSON.stringify(v)}`);
    }
    case "bool":
      if (typeof v === "boolean") return v;
      bad(`Invalid value at '${where}' (TYPE_BOOL), ${JSON.stringify(v)}`);
    case "string":
      // Google's JSON parser coerces booleans and numbers into strings.
      if (typeof v === "string") return v;
      if (typeof v === "boolean" || typeof v === "number") return String(v);
      bad(`Invalid value at '${where}' (TYPE_STRING), ${JSON.stringify(v)}`);
    case "bytes": {
      if (typeof v !== "string") bad(`Invalid value at '${where}' (TYPE_BYTES), ${JSON.stringify(v)}`);
      const norm = (v as string).replace(/-/g, "+").replace(/_/g, "/");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(norm)) bad(`Invalid value at '${where}' (TYPE_BYTES), Base64 decoding failed for ${JSON.stringify(v)}`);
      return Buffer.from(norm, "base64");
    }
  }
  return v;
}

function valueFromJson(field: protobuf.Field, v: unknown, where: string): unknown {
  if (field.resolvedType instanceof protobuf.Type) return jsonToObject(field.resolvedType, v, where);
  return scalarFromJson(field, v, where);
}

/** proto3 JSON -> plain object accepted by protobufjs Type.fromObject (and by messageToJson). */
export function jsonToObject(type: protobuf.Type, json: unknown, where = ""): any {
  const name = fullName(type);
  if (name === "google.protobuf.Timestamp") {
    if (typeof json === "string") {
      const ts = parseRfc3339(json);
      if (!ts) bad(`Invalid value at '${where}' (type.googleapis.com/google.protobuf.Timestamp), Field '${where}', Invalid time format: ${json}`);
      return ts;
    }
    if (json && typeof json === "object") return { seconds: Number((json as any).seconds ?? 0), nanos: Number((json as any).nanos ?? 0) };
    bad(`Invalid value at '${where}' (type.googleapis.com/google.protobuf.Timestamp), ${JSON.stringify(json)}`);
  }
  if (name === "google.protobuf.Duration") {
    // proto3 JSON: decimal seconds with an "s" suffix, e.g. "1.000340012s"; the object form is accepted too.
    if (typeof json === "string") {
      const m = /^(-)?(\d+)(?:\.(\d{1,9}))?s$/.exec(json);
      if (!m) bad(`Invalid value at '${where}' (type.googleapis.com/google.protobuf.Duration), ${JSON.stringify(json)}`);
      const sign = m[1] ? -1 : 1;
      return { seconds: sign * Number(m[2]), nanos: sign * Number((m[3] ?? "").padEnd(9, "0")) };
    }
    if (json && typeof json === "object") return { seconds: Number((json as any).seconds ?? 0), nanos: Number((json as any).nanos ?? 0) };
    bad(`Invalid value at '${where}' (type.googleapis.com/google.protobuf.Duration), ${JSON.stringify(json)}`);
  }
  if (WRAPPERS.has(name)) {
    const inner = json !== null && typeof json === "object" && "value" in (json as object) ? (json as any).value : json;
    return { value: scalarFromJson(type.fields.value, inner, where) };
  }
  if (json === null || json === undefined) return {};
  if (typeof json !== "object" || Array.isArray(json)) bad(`Invalid value at '${where}' (type.googleapis.com/${name}), ${JSON.stringify(json)}`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    // Accept both lowerCamelCase (JSON) and the original snake_case names.
    const field = type.fields[k] ?? type.fieldsArray.find((f) => (f as any).options?.json_name === k || snake(f.name) === k);
    if (!field) bad(`Invalid JSON payload received. Unknown name "${k}" at '${where}': Cannot find field.`);
    const w = where ? `${where}.${k}` : k;
    if (v === null && !(field.resolvedType instanceof protobuf.Enum) && fullName(field.resolvedType as any) !== "google.protobuf.Value") {
      // null means "not set" in proto3 JSON (except for NullValue enums).
      if (!(field.resolvedType instanceof protobuf.Type)) continue;
      continue;
    }
    if (field.map) {
      if (typeof v !== "object" || v === null || Array.isArray(v)) bad(`Invalid value at '${w}', expected a map`);
      const o: Record<string, unknown> = {};
      for (const [mk, mv] of Object.entries(v as Record<string, unknown>)) o[mk] = valueFromJson(field, mv, `${w}[${mk}]`);
      out[field.name] = o;
    } else if (field.repeated) {
      if (!Array.isArray(v)) bad(`Invalid value at '${w}', expected a list`);
      out[field.name] = (v as unknown[]).map((x, i) => valueFromJson(field, x, `${w}[${i}]`));
    } else {
      out[field.name] = valueFromJson(field, v, w);
    }
  }
  return out;
}

function formatDuration(seconds: number, nanos: number): string {
  const neg = seconds < 0 || nanos < 0;
  const s = Math.abs(seconds);
  const n = Math.abs(nanos);
  const frac = n ? "." + String(n).padStart(9, "0").replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${s}${frac}s`;
}

function snake(s: string): string {
  return s.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
}

/** proto3 JSON -> encoded protobuf bytes. */
export function encodeJson(type: protobuf.Type, json: unknown): Uint8Array {
  return type.encode(type.fromObject(jsonToObject(type, json))).finish();
}

/** Encoded protobuf bytes -> proto3 JSON. */
export function decodeToJson(type: protobuf.Type, bytes: Uint8Array): any {
  return messageToJson(type, type.decode(bytes));
}
