// JSON encoding of callable data, identical on both ends of the callable protocol (firebase-functions
// common/providers/https.ts encode/decode and @firebase/functions serializer.ts).
//
// - Finite numbers, booleans, strings and null pass through; undefined becomes null.
// - Dates become ISO strings on the client (the server, like firebase-functions, encodes a Date as {}).
// - Integers sent as protobuf Int64Value / UInt64Value objects are decoded back to numbers.

const LONG_TYPE = "type.googleapis.com/google.protobuf.Int64Value";
const UNSIGNED_LONG_TYPE = "type.googleapis.com/google.protobuf.UInt64Value";

function mapValues(o: Record<string, unknown>, f: (v: unknown) => unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[k] = f(v);
  return out;
}

/** Server-side encoder (what firebase-functions does with a handler's return value). */
export function encode(data: unknown): unknown {
  if (data === null || typeof data === "undefined") return null;
  if (data instanceof Number) data = data.valueOf();
  if (typeof data === "number" && Number.isFinite(data)) return data;
  if (typeof data === "boolean") return data;
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return data.map(encode);
  if (typeof data === "object" || typeof data === "function") return mapValues(data as Record<string, unknown>, encode);
  throw new Error(`Data cannot be encoded in JSON: ${String(data)}`);
}

/** Client-side encoder (@firebase/functions): Dates become ISO strings. */
export function encodeClient(data: unknown): unknown {
  if (data == null) return null;
  if (data instanceof Number) data = data.valueOf();
  if (typeof data === "number" && isFinite(data)) return data;
  if (data === true || data === false) return data;
  if (Object.prototype.toString.call(data) === "[object String]") return data;
  if (data instanceof Date) return data.toISOString();
  if (Array.isArray(data)) return data.map(encodeClient);
  if (typeof data === "function" || typeof data === "object") return mapValues(data as Record<string, unknown>, encodeClient);
  throw new Error("Data cannot be encoded in JSON: " + String(data));
}

/** Both ends decode the same way. */
export function decode(json: unknown): unknown {
  if (json === null || json === undefined) return json;
  if (Array.isArray(json)) return json.map(decode);
  if (typeof json === "object") {
    const o = json as Record<string, unknown>;
    const t = o["@type"];
    if (t === LONG_TYPE || t === UNSIGNED_LONG_TYPE) {
      const value = Number(o.value);
      if (isNaN(value)) throw new Error("Data cannot be decoded from JSON: " + JSON.stringify(json));
      return value;
    }
    return mapValues(o, decode);
  }
  return json;
}
