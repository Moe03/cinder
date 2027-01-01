// Runtime values of the rules language and their conversion from Cinder's stored (wire) encoding.
//
// int is a JS bigint (64-bit, overflow is an error), float a JS number. Lists are JS arrays; the other types are
// small classes so `typeof` / `instanceof` tell them apart.

import { unescapeKey } from "@cinderdb/core/values";

export class RulesEvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RulesEvalError";
  }
}

export const fail = (msg: string): never => {
  throw new RulesEvalError(msg);
};

export class RMap {
  constructor(readonly m: Map<string, Value> = new Map()) {}
  static of(o: Record<string, Value>): RMap {
    return new RMap(new Map(Object.entries(o)));
  }
  get(k: string): Value | undefined {
    return this.m.get(k);
  }
  has(k: string): boolean {
    return this.m.has(k);
  }
}

export class RSet {
  readonly items: Value[];
  constructor(items: Value[]) {
    const out: Value[] = [];
    for (const v of items) if (!out.some((x) => looseEquals(x, v))) out.push(v);
    this.items = out;
  }
  /** Sets compare numbers by value at any depth (1 and 1.0 are the same member), as Firebase does. */
  has(v: Value): boolean {
    return this.items.some((x) => looseEquals(x, v));
  }
}

export class RBytes {
  constructor(readonly b: Uint8Array) {}
}

/** Nanoseconds since the Unix epoch. */
export class RTimestamp {
  constructor(readonly ns: bigint) {}
}

export class RDuration {
  constructor(readonly ns: bigint) {}
}

export class RLatLng {
  constructor(
    readonly lat: number,
    readonly lng: number
  ) {}
}

export class RPath {
  constructor(readonly segs: string[]) {}
  toString(): string {
    return "/" + this.segs.join("/");
  }
}

/**
 * A path whose segments are not known for this request: the recursive wildcard of a collection-group query. It is
 * a path and not null; anything that needs its segments is an error.
 */
export class ROpaquePath {}

export class RMapDiff {
  constructor(
    readonly left: RMap,
    readonly right: RMap
  ) {}
}

/** A namespace such as `math` or `timestamp`; only its members can be used. */
export class RNamespace {
  constructor(readonly name: string) {}
}

export type Value =
  | null
  | boolean
  | bigint
  | number
  | string
  | Value[]
  | RMap
  | RSet
  | RBytes
  | RTimestamp
  | RDuration
  | RLatLng
  | RPath
  | RMapDiff
  | ROpaquePath
  | RNamespace
  | Symbolic;

/**
 * A value only known through the constraints of a query (`list`): a field of `resource.data` the query constrains
 * with ranges, `!=`, `not-in` or `array-contains`. Only the comparisons these constraints prove give a result;
 * everything else is an error, so the rule fails as in Firestore.
 */
export class Symbolic {
  constructor(
    readonly field: string[],
    readonly facts: Fact[]
  ) {}
}

export type Fact =
  | { op: "<" | "<=" | ">" | ">="; value: Value }
  | { op: "!="; value: Value }
  | { op: "not-in"; values: Value[] }
  | { op: "array-contains"; value: Value };

export const INT_MIN = -(2n ** 63n);
export const INT_MAX = 2n ** 63n - 1n;

export function checkInt(v: bigint): bigint {
  if (v < INT_MIN || v > INT_MAX) fail("integer overflow");
  return v;
}

export function typeName(v: Value): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return "bool";
    case "bigint":
      return "int";
    case "number":
      return "float";
    case "string":
      return "string";
  }
  if (Array.isArray(v)) return "list";
  if (v instanceof RMap) return "map";
  if (v instanceof RSet) return "set";
  if (v instanceof RBytes) return "bytes";
  if (v instanceof RTimestamp) return "timestamp";
  if (v instanceof RDuration) return "duration";
  if (v instanceof RLatLng) return "latlng";
  if (v instanceof RPath || v instanceof ROpaquePath) return "path";
  if (v instanceof RMapDiff) return "map_diff";
  if (v instanceof RNamespace) return "namespace";
  return "unknown";
}

export const isNumber = (v: Value): v is bigint | number => typeof v === "bigint" || typeof v === "number";

/** Numeric comparison of int / float, exact for large ints. */
function numCompare(a: bigint | number, b: bigint | number): number {
  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0;
  const x = Number(a);
  const y = Number(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  if (x !== y) return x < y ? -1 : 1;
  // Equal as doubles: compare exactly when one side is a big int.
  if (typeof a === "bigint" && Number.isInteger(y) && Math.abs(y) < 2 ** 63) return numCompare(a, BigInt(y));
  if (typeof b === "bigint" && Number.isInteger(x) && Math.abs(x) < 2 ** 63) return numCompare(BigInt(x), b);
  return 0;
}

/**
 * `==` at the top level: int and float compare by value (1 == 1.0). Inside lists and maps the types must match too
 * ([1] != [1.0]), as Firebase does.
 */
export function equals(a: Value, b: Value): boolean {
  if (isNumber(a) && isNumber(b)) return numCompare(a, b) === 0;
  if (a instanceof ROpaquePath || b instanceof ROpaquePath) {
    if (a === null || b === null) return false;
    fail("the path of a collection-group query is not known");
  }
  return deepEquals(a, b, false);
}

/** Equality with int and float distinct at every level (list membership, hasAll, ...). */
export function strictEquals(a: Value, b: Value): boolean {
  return deepEquals(a, b, false);
}

/** Equality with int and float equal by value at every level (sets, map diffs). */
export function looseEquals(a: Value, b: Value): boolean {
  return deepEquals(a, b, true);
}

function deepEquals(a: Value, b: Value, loose: boolean): boolean {
  if (a === null || b === null) return a === b;
  if (a instanceof ROpaquePath || b instanceof ROpaquePath) fail("the path of a collection-group query is not known");
  if (loose && isNumber(a) && isNumber(b)) return numCompare(a, b) === 0;
  const ta = typeName(a);
  if (ta !== typeName(b)) return false;
  switch (ta) {
    case "bool":
    case "string":
    case "int":
    case "float":
      return a === b;
    case "list": {
      const x = a as Value[];
      const y = b as Value[];
      return x.length === y.length && x.every((v, i) => deepEquals(v, y[i], loose));
    }
    case "map": {
      const x = (a as RMap).m;
      const y = (b as RMap).m;
      if (x.size !== y.size) return false;
      for (const [k, v] of x) if (!y.has(k) || !deepEquals(v, y.get(k)!, loose)) return false;
      return true;
    }
    case "set": {
      const x = a as RSet;
      const y = b as RSet;
      return x.items.length === y.items.length && x.items.every((v) => y.has(v));
    }
    case "bytes": {
      const x = (a as RBytes).b;
      const y = (b as RBytes).b;
      return x.length === y.length && x.every((v, i) => v === y[i]);
    }
    case "timestamp":
      return (a as RTimestamp).ns === (b as RTimestamp).ns;
    case "duration":
      return (a as RDuration).ns === (b as RDuration).ns;
    case "latlng":
      return (a as RLatLng).lat === (b as RLatLng).lat && (a as RLatLng).lng === (b as RLatLng).lng;
    case "path": {
      const x = (a as RPath).segs;
      const y = (b as RPath).segs;
      return x.length === y.length && x.every((v, i) => v === y[i]);
    }
    default:
      return false;
  }
}

export function compareUtf8(a: string, b: string): number {
  // UTF-8 byte order equals code point order.
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i].codePointAt(0)!;
    const q = y[i].codePointAt(0)!;
    if (p !== q) return p < q ? -1 : 1;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

/** Ordering for `<` and friends; throws for types that do not order. Returns NaN when a float is NaN. */
export function compare(a: Value, b: Value): number {
  if (isNumber(a) && isNumber(b)) return numCompare(a, b);
  const ta = typeName(a);
  if (ta !== typeName(b)) fail(`cannot compare ${ta} with ${typeName(b)}`);
  switch (ta) {
    case "string":
      return compareUtf8(a as string, b as string);
    case "timestamp":
    case "duration": {
      const x = (a as RTimestamp).ns;
      const y = (b as RTimestamp).ns;
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case "bytes": {
      const x = (a as RBytes).b;
      const y = (b as RBytes).b;
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
    }
  }
  return fail(`cannot order values of type ${ta}`);
}

// ---------- wire encoding ----------

export const FIRESTORE_ROOT = ["databases", "(default)", "documents"];

/** Converts a stored (wire) value from @cinderdb/core into a rules value. */
export function fromWire(v: unknown, databaseRoot: readonly string[] = FIRESTORE_ROOT): Value {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case "boolean":
    case "string":
      return v;
    case "number":
      return Number.isSafeInteger(v) ? BigInt(v) : v;
    case "bigint":
      return v;
  }
  if (Array.isArray(v)) return v.map((x) => fromWire(x, databaseRoot));
  if (v instanceof Uint8Array) return new RBytes(v);
  if (v instanceof Date) return new RTimestamp(BigInt(v.getTime()) * 1000000n);
  const o = v as Record<string, unknown>;
  if (typeof o.__t === "string") {
    switch (o.__t) {
      case "ts":
        return new RTimestamp(BigInt(o.s as number) * 1000000000n + BigInt((o.n as number) ?? 0));
      case "ref":
        return new RPath([...databaseRoot, ...String(o.p).replace(/^\/+/, "").split("/")]);
      case "bytes":
        return new RBytes(new Uint8Array(Buffer.from(String(o.b), "base64")));
      case "geo":
        return new RLatLng(o.lat as number, o.lng as number);
      case "num":
        return o.v === "NaN" ? NaN : o.v === "Infinity" ? Infinity : -Infinity;
      case "int":
        return BigInt(o.v as string);
      case "float":
        return Number(o.v);
      case "s0":
        return (o.v as string[]).join("\u0000");
      case "vec":
        return RMap.of({ __type__: "__vector__", value: (o.v as number[]).map((x) => x as number) });
    }
  }
  // Firestore keeps map fields in key order; Postgres jsonb does not, so sort (values() follows this order).
  const entries = Object.entries(o).map(([k, x]) => [unescapeKey(k), x] as const);
  entries.sort((p, q) => compareUtf8(p[0], q[0]));
  const m = new Map<string, Value>();
  for (const [k, x] of entries) m.set(k, fromWire(x, databaseRoot));
  return new RMap(m);
}

/** Converts a plain JS object (already decoded user data) into a rules map. */
export function docToMap(doc: Record<string, unknown> | null | undefined, databaseRoot: readonly string[] = FIRESTORE_ROOT): RMap {
  return (doc ? fromWire(doc, databaseRoot) : new RMap()) as RMap;
}

/** JSON-ish rendering for messages and `debug()`. */
export function show(v: Value): string {
  if (v === null) return "null";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(1) : String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(show).join(", ")}]`;
  if (v instanceof RMap) return `{${[...v.m].map(([k, x]) => `${JSON.stringify(k)}: ${show(x)}`).join(", ")}}`;
  if (v instanceof RSet) return `set(${v.items.map(show).join(", ")})`;
  if (v instanceof RPath) return v.toString();
  if (v instanceof RTimestamp) return `timestamp(${v.ns}ns)`;
  if (v instanceof RDuration) return `duration(${v.ns}ns)`;
  if (v instanceof RBytes) return `bytes(${Buffer.from(v.b).toString("base64")})`;
  if (v instanceof RLatLng) return `latlng(${v.lat}, ${v.lng})`;
  return typeName(v);
}
