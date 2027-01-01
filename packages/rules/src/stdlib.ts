// The rules standard library: global functions, namespaces (math, timestamp, duration, hashing, latlng) and the
// methods of each value type.

import { createHash } from "node:crypto";
import { re2 } from "./re2";
import type { EvalContext } from "./evaluator";
import {
  RBytes,
  RDuration,
  RLatLng,
  RMap,
  RMapDiff,
  RPath,
  RSet,
  RTimestamp,
  Symbolic,
  type Value,
  checkInt,
  fail,
  looseEquals,
  INT_MAX,
  INT_MIN,
  isNumber,
  strictEquals,
  typeName,
} from "./values";

export const NAMESPACES = new Set(["math", "timestamp", "duration", "hashing", "latlng"]);

const NS_PER_S = 1_000_000_000n;
const NS_PER_DAY = 86_400n * NS_PER_S;

function arity(name: string, args: Value[], n: number | number[]): void {
  const ok = Array.isArray(n) ? n.includes(args.length) : args.length === n;
  if (!ok) fail(`${name}() takes ${Array.isArray(n) ? n.join(" or ") : n} argument(s), got ${args.length}`);
}

function noSymbolic(args: Value[]): void {
  for (const a of args) if (a instanceof Symbolic) fail("a query-dependent value cannot be used here");
}

function str(v: Value, what: string): string {
  if (typeof v !== "string") fail(`${what} must be a string, got ${typeName(v)}`);
  return v as string;
}

function int(v: Value, what: string): bigint {
  if (typeof v !== "bigint") fail(`${what} must be an int, got ${typeName(v)}`);
  return v as bigint;
}

function num(v: Value, what: string): number {
  if (!isNumber(v)) fail(`${what} must be a number, got ${typeName(v)}`);
  return Number(v);
}

function listOrSet(v: Value, what: string): Value[] {
  if (Array.isArray(v)) return v;
  if (v instanceof RSet) return v.items;
  return fail(`${what} must be a list or set, got ${typeName(v)}`);
}

function sortKeys(keys: string[]): string[] {
  return [...keys].sort((a, b) => {
    const x = [...a];
    const y = [...b];
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const p = x[i].codePointAt(0)!;
      const q = y[i].codePointAt(0)!;
      if (p !== q) return p - q;
    }
    return x.length - y.length;
  });
}

export async function callGlobal(name: string, args: Value[], ctx: EvalContext): Promise<Value> {
  switch (name) {
    case "get":
    case "getAfter":
    case "exists":
    case "existsAfter": {
      arity(name, args, 1);
      const p = args[0];
      if (!(p instanceof RPath)) fail(`${name}() needs a path, got ${typeName(p)}`);
      const doc = await ctx.docs.get(p as RPath, name.endsWith("After"));
      return name.startsWith("exists") ? doc !== null : doc;
    }
    case "debug":
      arity(name, args, 1);
      return args[0];
    case "int": {
      arity(name, args, 1);
      noSymbolic(args);
      const v = args[0];
      if (typeof v === "bigint") return v;
      if (typeof v === "number") {
        if (!Number.isFinite(v)) fail("cannot convert a non-finite float to int");
        const t = BigInt(Math.trunc(v));
        if (t < INT_MIN || t > INT_MAX) fail("int() out of range");
        return t;
      }
      if (typeof v === "string") {
        if (!/^[+-]?\d+$/.test(v)) fail(`cannot convert '${v}' to int`);
        return checkInt(BigInt(v.replace(/^\+/, "")));
      }
      return fail(`cannot convert ${typeName(v)} to int`);
    }
    case "float": {
      arity(name, args, 1);
      noSymbolic(args);
      const v = args[0];
      if (isNumber(v)) return Number(v);
      if (typeof v === "string") {
        // Java's Double.parseDouble: surrounding whitespace is ignored, NaN and Infinity are spelled out.
        const t = v.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
        if (!/^[+-]?((\d+\.?\d*|\.\d+)([eE][+-]?\d+)?[fFdD]?|NaN|Infinity)$/.test(t)) fail(`cannot convert '${v}' to float`);
        return Number(t.replace(/[fFdD]$/, ""));
      }
      return fail(`cannot convert ${typeName(v)} to float`);
    }
    case "string": {
      arity(name, args, 1);
      noSymbolic(args);
      return toStr(args[0]);
    }
    case "bool": {
      arity(name, args, 1);
      const v = args[0];
      if (typeof v === "boolean") return v;
      if (v === "true") return true;
      if (v === "false") return false;
      return fail(`cannot convert ${typeName(v)} to bool`);
    }
    case "path": {
      arity(name, args, 1);
      const s = str(args[0], "path()");
      const segs = s.split("/").filter((x) => x !== "");
      return new RPath(segs);
    }
  }
  return fail(`unknown function '${name}'`);
}

export function toStr(v: Value): string {
  if (typeof v === "string") return v;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return javaDouble(v);
  if (typeof v === "boolean") return String(v);
  if (v === null) return "null";
  if (v instanceof RPath) return v.toString();
  return fail(`cannot convert ${typeName(v)} to string`);
}

/** Java's Double.toString, which Firebase uses for string(float): 100.0, 0.001, 1.0E7, 1.0E-4. */
export function javaDouble(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const sign = v < 0 ? "-" : "";
  const [mant, expStr] = Math.abs(v).toExponential().split("e");
  const digits = mant.replace(".", "");
  const exp = Number(expStr);
  const a = Math.abs(v);
  if (a >= 1e-3 && a < 1e7) {
    if (exp >= 0) {
      const intPart = digits.slice(0, exp + 1).padEnd(exp + 1, "0");
      const frac = digits.slice(exp + 1) || "0";
      return `${sign}${intPart}.${frac}`;
    }
    return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  }
  return `${sign}${digits[0]}.${digits.slice(1) || "0"}E${exp}`;
}

export async function callNamespace(ns: string, fn: string, args: Value[], _ctx: EvalContext): Promise<Value> {
  noSymbolic(args);
  const key = `${ns}.${fn}`;
  switch (key) {
    case "math.abs": {
      arity(key, args, 1);
      const v = args[0];
      // Java's Math.abs: the most negative long stays negative.
      if (typeof v === "bigint") return v < 0n && v !== INT_MIN ? -v : v;
      return Math.abs(num(v, key));
    }
    case "math.ceil":
      arity(key, args, 1);
      return Math.ceil(num(args[0], key));
    case "math.floor":
      arity(key, args, 1);
      return Math.floor(num(args[0], key));
    case "math.round": {
      // Java's Math.round: half up, an int, NaN is 0 and infinities clamp.
      arity(key, args, 1);
      const x = num(args[0], key);
      if (Number.isNaN(x)) return 0n;
      const r = Math.floor(x + 0.5);
      if (r >= 2 ** 63) return INT_MAX;
      if (r <= -(2 ** 63)) return INT_MIN;
      return BigInt(r);
    }
    case "math.sqrt":
      arity(key, args, 1);
      return Math.sqrt(num(args[0], key));
    case "math.pow":
      arity(key, args, 2);
      return Math.pow(num(args[0], key), num(args[1], key));
    case "math.isNaN":
      arity(key, args, 1);
      return Number.isNaN(num(args[0], key));
    case "timestamp.value": {
      arity(key, args, 1);
      return new RTimestamp(int(args[0], key) * 1_000_000n);
    }
    case "timestamp.date": {
      arity(key, args, 3);
      const y = Number(int(args[0], "year"));
      const m = Number(int(args[1], "month"));
      const d = Number(int(args[2], "day"));
      if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1 || y > 9999) fail("invalid date");
      const ms = Date.UTC(y, m - 1, d);
      const back = new Date(ms);
      if (back.getUTCMonth() !== m - 1) fail("invalid date");
      return new RTimestamp(BigInt(ms) * 1_000_000n);
    }
    case "duration.value": {
      arity(key, args, 2);
      const unit = str(args[1], "unit");
      const per: Record<string, bigint> = {
        w: 7n * NS_PER_DAY,
        d: NS_PER_DAY,
        h: 3600n * NS_PER_S,
        m: 60n * NS_PER_S,
        s: NS_PER_S,
        ms: 1_000_000n,
        ns: 1n,
      };
      if (!per[unit]) fail(`unknown duration unit '${unit}'`);
      return new RDuration(int(args[0], "duration magnitude") * per[unit]);
    }
    case "duration.time": {
      arity(key, args, 4);
      const [h, m, s, n] = args.map((a, i) => int(a, ["hours", "minutes", "seconds", "nanos"][i]));
      return new RDuration(h * 3600n * NS_PER_S + m * 60n * NS_PER_S + s * NS_PER_S + n);
    }
    case "duration.abs": {
      arity(key, args, 1);
      const d = args[0];
      if (!(d instanceof RDuration)) fail("duration.abs() needs a duration");
      return new RDuration((d as RDuration).ns < 0n ? -(d as RDuration).ns : (d as RDuration).ns);
    }
    case "latlng.value": {
      arity(key, args, 2);
      const lat = num(args[0], "latitude");
      const lng = num(args[1], "longitude");
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) fail("latlng out of range");
      return new RLatLng(lat, lng);
    }
    case "hashing.crc32":
    case "hashing.crc32c":
    case "hashing.md5":
    case "hashing.sha256": {
      arity(key, args, 1);
      const v = args[0];
      const bytes = typeof v === "string" ? new TextEncoder().encode(v) : v instanceof RBytes ? v.b : fail(`${key}() needs a string or bytes`);
      if (fn === "md5" || fn === "sha256") return new RBytes(new Uint8Array(createHash(fn).update(bytes).digest()));
      const c = fn === "crc32" ? crc(bytes, CRC32) : crc(bytes, CRC32C);
      // Little-endian, as Firebase returns them.
      return new RBytes(new Uint8Array([c & 255, (c >>> 8) & 255, (c >>> 16) & 255, (c >>> 24) & 255]));
    }
  }
  return fail(`unknown function '${key}'`);
}

function table(poly: number): Uint32Array {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ poly : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
}
const CRC32 = table(0xedb88320);
const CRC32C = table(0x82f63b78);
function crc(b: Uint8Array, t: Uint32Array): number {
  let c = 0xffffffff;
  for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Calendar fields of a timestamp in UTC. */
function civil(ts: RTimestamp): { date: Date; nanosOfDay: bigint; dayNs: bigint } {
  let dayNs = ts.ns % NS_PER_DAY;
  if (dayNs < 0n) dayNs += NS_PER_DAY;
  const dayStart = ts.ns - dayNs;
  const date = new Date(Number(dayStart / 1_000_000n));
  return { date, nanosOfDay: dayNs, dayNs: dayStart };
}

export async function callMethod(obj: Value, name: string, args: Value[], ctx: EvalContext): Promise<Value> {
  if (obj instanceof Symbolic) {
    // `resource.data.list.hasAny([x])` is proven by array-contains x; nothing else is.
    if (name === "hasAny" && args.length === 1 && Array.isArray(args[0])) {
      const vals = args[0] as Value[];
      if (vals.some((v) => obj.facts.some((f) => f.op === "array-contains" && looseEquals(f.value, v)))) return true;
    }
    return fail("methods of query-dependent values are not decided by the query");
  }
  noSymbolic(args);
  if (typeof obj === "string") return stringMethod(obj, name, args);
  if (Array.isArray(obj)) return listMethod(obj, name, args);
  if (obj instanceof RSet) return setMethod(obj, name, args);
  if (obj instanceof RMap) return mapMethod(obj, name, args);
  if (obj instanceof RMapDiff) return diffMethod(obj, name, args);
  if (obj instanceof RTimestamp) return timestampMethod(obj, name, args);
  if (obj instanceof RDuration) {
    arity(name, args, 0);
    if (name === "seconds") return obj.ns / NS_PER_S;
    if (name === "nanos") return obj.ns % NS_PER_S;
  }
  if (obj instanceof RBytes) {
    arity(name, args, 0);
    if (name === "size") return BigInt(obj.b.length);
    if (name === "toBase64") return Buffer.from(obj.b).toString("base64url").padEnd(Math.ceil(obj.b.length / 3) * 4, "=");
    if (name === "toHexString") return Buffer.from(obj.b).toString("hex").toUpperCase();
  }
  if (obj instanceof RLatLng) {
    if (name === "latitude") return arity(name, args, 0), obj.lat;
    if (name === "longitude") return arity(name, args, 0), obj.lng;
    if (name === "distance") {
      arity(name, args, 1);
      const o = args[0];
      if (!(o instanceof RLatLng)) fail("distance() needs a latlng");
      return haversine(obj, o as RLatLng);
    }
  }
  if (obj instanceof RPath && name === "bind") {
    arity(name, args, 1);
    return obj;
  }
  void ctx;
  return fail(`${typeName(obj)} has no method '${name}'`);
}

function haversine(a: RLatLng, b: RLatLng): number {
  const R = 6371010;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const asciiUpper = (s: string) => s.replace(/[a-z]/g, (c) => c.toUpperCase());

/**
 * Splits like Firebase: every match separates (a zero-width match at the start gives a leading ""), then trailing
 * empty strings are dropped, keeping at least one element.
 */
function splitRe(s: string, pattern: string): string[] {
  const r = re2(pattern, "global");
  const out: string[] = [];
  let last = 0;
  for (const m of s.matchAll(r)) {
    const at = m.index!;
    if (m[0].length === 0 && at === s.length && at === last && out.length) break;
    out.push(s.slice(last, at));
    last = at + m[0].length;
  }
  out.push(s.slice(last));
  while (out.length > 1 && out[out.length - 1] === "") out.pop();
  return out;
}

/** Java Matcher.replaceAll replacement syntax: $n, ${name}, and \x for a literal x. */
function javaReplacement(sub: string): (m: RegExpMatchArray) => string {
  const parts: ({ lit: string } | { group: number | string })[] = [];
  let lit = "";
  for (let i = 0; i < sub.length; i++) {
    const c = sub[i];
    if (c === "\\") {
      if (i + 1 >= sub.length) fail("character to be escaped is missing");
      lit += sub[++i];
    } else if (c === "$") {
      if (i + 1 >= sub.length) fail("illegal group reference: group index is missing");
      if (sub[i + 1] === "{") {
        const end = sub.indexOf("}", i + 2);
        if (end < 0) fail("named capturing group is missing trailing '}'");
        parts.push({ lit }, { group: sub.slice(i + 2, end) });
        lit = "";
        i = end;
      } else if (/[0-9]/.test(sub[i + 1])) {
        parts.push({ lit }, { group: Number(sub[i + 1]) });
        lit = "";
        i++;
      } else fail("illegal group reference");
    } else lit += c;
  }
  parts.push({ lit });
  return (m) =>
    parts
      .map((p) => {
        if ("lit" in p) return p.lit;
        const g = typeof p.group === "number" ? m[p.group] : m.groups?.[p.group];
        if (typeof p.group === "number" && p.group >= m.length) fail(`no group ${p.group}`);
        if (typeof p.group === "string" && !(m.groups && p.group in m.groups)) fail(`no group with name {${p.group}}`);
        return g ?? "";
      })
      .join("");
}

function stringMethod(s: string, name: string, args: Value[]): Value {
  switch (name) {
    case "size":
      arity(name, args, 0);
      // UTF-16 code units, as Firebase counts them.
      return BigInt(s.length);
    case "lower":
      arity(name, args, 0);
      return asciiLower(s);
    case "upper":
      arity(name, args, 0);
      return asciiUpper(s);
    case "trim":
      arity(name, args, 0);
      return s.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
    case "matches":
      arity(name, args, 1);
      return re2(str(args[0], "matches()"), "whole").test(s);
    case "split":
      arity(name, args, 1);
      return splitRe(s, str(args[0], "split()"));
    case "replace": {
      arity(name, args, 2);
      const r = re2(str(args[0], "replace()"), "global");
      const rep = javaReplacement(str(args[1], "replace()"));
      return s.replace(r, (...a) => {
        const groupsObj = typeof a[a.length - 1] === "object" ? (a[a.length - 1] as Record<string, string>) : undefined;
        const nums = a.slice(0, groupsObj ? -3 : -2) as string[];
        const m = Object.assign([...nums], { groups: groupsObj }) as unknown as RegExpMatchArray;
        return rep(m);
      });
    }
    case "toUtf8":
      arity(name, args, 0);
      return new RBytes(new TextEncoder().encode(s));
  }
  return fail(`string has no method '${name}'`);
}

function listArg(v: Value, what: string): Value[] {
  if (!Array.isArray(v)) fail(`${what} needs a list, got ${typeName(v)}`);
  return v as Value[];
}

function listMethod(l: Value[], name: string, args: Value[]): Value {
  const has = (x: Value) => l.some((y) => strictEquals(x, y));
  switch (name) {
    case "size":
      arity(name, args, 0);
      return BigInt(l.length);
    case "hasAll":
      arity(name, args, 1);
      return listArg(args[0], "hasAll()").every(has);
    case "hasAny":
      arity(name, args, 1);
      return listArg(args[0], "hasAny()").some(has);
    case "hasOnly": {
      arity(name, args, 1);
      const allowed = listArg(args[0], "hasOnly()");
      return l.every((x) => allowed.some((y) => strictEquals(x, y)));
    }
    case "join": {
      arity(name, args, 1);
      const sep = str(args[0], "join()");
      return l.map((x) => toStr(x)).join(sep);
    }
    case "concat":
      arity(name, args, 1);
      return [...l, ...listArg(args[0], "concat()")];
    case "removeAll": {
      arity(name, args, 1);
      const rm = listArg(args[0], "removeAll()");
      return l.filter((x) => !rm.some((y) => strictEquals(x, y)));
    }
    case "toSet":
      arity(name, args, 0);
      return new RSet(l);
  }
  return fail(`list has no method '${name}'`);
}

function setMethod(s: RSet, name: string, args: Value[]): Value {
  const other = () => {
    const o = args[0];
    if (o instanceof RSet) return o.items;
    if (Array.isArray(o)) return o;
    return fail(`${name}() needs a set or list`);
  };
  const equals = looseEquals;
  switch (name) {
    case "size":
      arity(name, args, 0);
      return BigInt(s.items.length);
    case "hasAll":
      arity(name, args, 1);
      return other().every((x) => s.items.some((y) => equals(x, y)));
    case "hasAny":
      arity(name, args, 1);
      return other().some((x) => s.items.some((y) => equals(x, y)));
    case "hasOnly": {
      arity(name, args, 1);
      const allowed = other();
      return s.items.every((x) => allowed.some((y) => equals(x, y)));
    }
    case "difference": {
      arity(name, args, 1);
      const o = other();
      return new RSet(s.items.filter((x) => !o.some((y) => looseEquals(x, y))));
    }
    case "intersection": {
      arity(name, args, 1);
      const o = other();
      return new RSet(s.items.filter((x) => o.some((y) => looseEquals(x, y))));
    }
    case "union":
      arity(name, args, 1);
      return new RSet([...s.items, ...other()]);
  }
  return fail(`set has no method '${name}'`);
}

function mapMethod(m: RMap, name: string, args: Value[]): Value {
  switch (name) {
    case "size":
      arity(name, args, 0);
      return BigInt(m.m.size);
    case "keys":
      arity(name, args, 0);
      return sortKeys([...m.m.keys()]);
    case "values":
      // Keys come back sorted, values in the map's own order (documents keep fields sorted).
      arity(name, args, 0);
      return [...m.m.values()];
    case "get": {
      arity(name, args, 2);
      const key = args[0];
      const keys = typeof key === "string" ? [key] : Array.isArray(key) ? key : fail("get() key must be a string or list of strings");
      let cur: Value = m;
      for (const k of keys as Value[]) {
        if (typeof k !== "string") fail("get() key path must be strings");
        if (!(cur instanceof RMap) || !cur.m.has(k as string)) return args[1];
        cur = cur.m.get(k as string)!;
      }
      return cur;
    }
    case "diff": {
      arity(name, args, 1);
      const o = args[0];
      if (!(o instanceof RMap)) fail("diff() needs a map");
      return new RMapDiff(m, o as RMap);
    }
  }
  return fail(`map has no method '${name}'`);
}

function diffMethod(d: RMapDiff, name: string, args: Value[]): Value {
  arity(name, args, 0);
  // `a.diff(b)`: added = in a, not in b (from b's point of view a is the newer map).
  const a = d.left.m;
  const b = d.right.m;
  const added = [...a.keys()].filter((k) => !b.has(k));
  const removed = [...b.keys()].filter((k) => !a.has(k));
  const both = [...a.keys()].filter((k) => b.has(k));
  const changed = both.filter((k) => !looseEquals(a.get(k)!, b.get(k)!));
  const unchanged = both.filter((k) => looseEquals(a.get(k)!, b.get(k)!));
  switch (name) {
    case "addedKeys":
      return new RSet(added);
    case "removedKeys":
      return new RSet(removed);
    case "changedKeys":
      return new RSet(changed);
    case "affectedKeys":
      return new RSet([...added, ...removed, ...changed]);
    case "unchangedKeys":
      return new RSet(unchanged);
  }
  return fail(`map_diff has no method '${name}'`);
}

function timestampMethod(ts: RTimestamp, name: string, args: Value[]): Value {
  arity(name, args, 0);
  const { date, nanosOfDay, dayNs } = civil(ts);
  switch (name) {
    case "year":
      return BigInt(date.getUTCFullYear());
    case "month":
      return BigInt(date.getUTCMonth() + 1);
    case "day":
      return BigInt(date.getUTCDate());
    case "hours":
      return nanosOfDay / (3600n * NS_PER_S);
    case "minutes":
      return (nanosOfDay / (60n * NS_PER_S)) % 60n;
    case "seconds":
      return (nanosOfDay / NS_PER_S) % 60n;
    case "nanos":
      return nanosOfDay % NS_PER_S;
    case "dayOfWeek": {
      const d = date.getUTCDay();
      return BigInt(d === 0 ? 7 : d);
    }
    case "dayOfYear": {
      const start = Date.UTC(date.getUTCFullYear(), 0, 1);
      return BigInt(Math.round((date.getTime() - start) / 86_400_000) + 1);
    }
    case "date":
      return new RTimestamp(dayNs);
    case "time":
      return new RDuration(nanosOfDay);
    case "toMillis": {
      const ms = ts.ns / 1_000_000n;
      return ts.ns < 0n && ts.ns % 1_000_000n !== 0n ? ms - 1n : ms;
    }
  }
  return fail(`timestamp has no method '${name}'`);
}

