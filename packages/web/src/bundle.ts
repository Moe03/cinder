// Firestore data bundles: the length-prefixed JSON format of firebase-admin's bundle().build() (and Cinder's
// admin bundle(), which writes the same bytes). Parsing turns typed values into this SDK's values and bundled
// structured queries into query state, so loadBundle can seed the cache and namedQuery can rebuild the query.

import { FirestoreError } from "./errors";
import type { Bound, FilterOp, LFilter, OrderSpec, QueryState } from "./query";
import { Bytes, GeoPoint, Timestamp, VectorValue, parseCanonicalField, type DocData } from "./values";

export interface BundleMetadata {
  id: string;
  createTime: Timestamp;
  version: number;
  totalDocuments: number;
  totalBytes: number;
}

export interface BundledDocument {
  path: string;
  readTime: Timestamp;
  exists: boolean;
  queries: string[];
  /** Present when exists. */
  data?: DocData;
}

export interface BundledQuery {
  name: string;
  readTime: Timestamp;
  state: QueryState;
}

export interface ParsedElement {
  kind: "metadata" | "namedQuery" | "documentMetadata" | "document";
  json: any;
  /** Bytes read so far, this element included. */
  bytesLoaded: number;
}

function bad(msg: string): never {
  throw new FirestoreError("invalid-argument", `Invalid bundle: ${msg}`);
}

/** Read a bundle's elements in order. Accepts what loadBundle accepts. */
export async function* readBundle(data: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string): AsyncGenerator<ParsedElement> {
  const dec = new TextDecoder();
  let buf: Uint8Array = new Uint8Array(0);
  let consumed = 0;
  let done = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  if (typeof data === "string") buf = new TextEncoder().encode(data);
  else if (data instanceof ArrayBuffer) buf = new Uint8Array(data);
  else if (data instanceof Uint8Array) buf = data;
  else if (data && typeof (data as ReadableStream).getReader === "function") reader = (data as ReadableStream<Uint8Array>).getReader();
  else bad("unsupported bundle data type");
  if (!reader) done = true;

  const pull = async (): Promise<boolean> => {
    if (done || !reader) return false;
    const r = await reader.read();
    if (r.done) {
      done = true;
      return false;
    }
    const next = new Uint8Array(buf.length + r.value.length);
    next.set(buf);
    next.set(r.value, buf.length);
    buf = next;
    return true;
  };

  let pos = 0;
  for (;;) {
    // Length prefix: ASCII digits up to the element's opening brace.
    let i = pos;
    for (;;) {
      while (i < buf.length && buf[i] !== 0x7b) {
        if (buf[i] < 0x30 || buf[i] > 0x39) bad("expected a length prefix");
        i++;
      }
      if (i < buf.length) break;
      if (!(await pull())) {
        if (i === pos) return;
        bad("truncated length prefix");
      }
    }
    const len = Number(dec.decode(buf.subarray(pos, i)));
    if (!Number.isSafeInteger(len) || len <= 0) bad("invalid element length");
    while (buf.length < i + len) if (!(await pull())) bad("truncated element");
    let json: any;
    try {
      json = JSON.parse(dec.decode(buf.subarray(i, i + len)));
    } catch {
      bad("an element is not valid JSON");
    }
    consumed += i + len - pos;
    pos = i + len;
    // Drop what has been read so long streams do not keep every byte.
    if (pos > 1 << 20) {
      buf = buf.slice(pos);
      pos = 0;
    }
    const kind = (["metadata", "namedQuery", "documentMetadata", "document"] as const).find((k) => json && json[k] !== undefined);
    if (!kind) bad("unknown element");
    yield { kind, json: json[kind], bytesLoaded: consumed };
  }
}

// ---------------------------------------------------------------------------
// Values

/** `{seconds, nanos}` (proto JSON) or an RFC 3339 string. */
export function bundleTimestamp(v: unknown): Timestamp {
  if (typeof v === "string") {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(v);
    if (!m) bad(`invalid timestamp ${v}`);
    const ms = Date.parse(m[1] + (m[3] === "Z" ? "Z" : m[3]));
    return new Timestamp(Math.floor(ms / 1000), m[2] ? Number(m[2].padEnd(9, "0")) : 0);
  }
  if (v && typeof v === "object") {
    const o = v as { seconds?: string | number; nanos?: number };
    return new Timestamp(Number(o.seconds ?? 0), Number(o.nanos ?? 0));
  }
  if (v === undefined) return new Timestamp(0, 0);
  bad("invalid timestamp");
}

function pathOfName(name: string): string {
  const m = /^projects\/[^/]+\/databases\/[^/]+\/documents(?:\/(.*))?$/.exec(name);
  if (!m) bad(`invalid resource name ${name}`);
  return m[1] ?? "";
}

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (v === "NaN") return NaN;
  if (v === "Infinity") return Infinity;
  if (v === "-Infinity") return -Infinity;
  if (typeof v === "string" && v.trim() !== "") return Number(v);
  bad("invalid number");
}

/** A typed value (proto JSON) as this SDK's value. */
export function fromBundleValue(tv: any, makeRef: (path: string) => unknown): unknown {
  if (!tv || typeof tv !== "object") bad("invalid value");
  if ("nullValue" in tv) return null;
  if ("booleanValue" in tv) return !!tv.booleanValue;
  if ("integerValue" in tv) return Number(tv.integerValue);
  if ("doubleValue" in tv) return num(tv.doubleValue);
  if ("timestampValue" in tv) return bundleTimestamp(tv.timestampValue);
  if ("stringValue" in tv) return String(tv.stringValue);
  if ("bytesValue" in tv) return Bytes.fromBase64String(String(tv.bytesValue));
  if ("referenceValue" in tv) return makeRef(pathOfName(String(tv.referenceValue)));
  if ("geoPointValue" in tv) return new GeoPoint(Number(tv.geoPointValue.latitude ?? 0), Number(tv.geoPointValue.longitude ?? 0));
  if ("arrayValue" in tv) return (tv.arrayValue?.values ?? []).map((x: any) => fromBundleValue(x, makeRef));
  if ("mapValue" in tv) {
    const fields = tv.mapValue?.fields ?? {};
    if (fields.__type__?.stringValue === "__vector__" && fields.value?.arrayValue !== undefined) {
      return new VectorValue((fields.value.arrayValue.values ?? []).map((x: any) => Number(fromBundleValue(x, makeRef))));
    }
    return fromBundleFields(fields, makeRef);
  }
  bad("unknown value type");
}

export function fromBundleFields(fields: Record<string, any> | undefined, makeRef: (path: string) => unknown): DocData {
  const out: DocData = {};
  for (const k of Object.keys(fields ?? {})) out[k] = fromBundleValue(fields![k], makeRef);
  return out;
}

// ---------------------------------------------------------------------------
// Queries

const FIELD_OPS: Record<string, FilterOp> = {
  LESS_THAN: "<",
  LESS_THAN_OR_EQUAL: "<=",
  GREATER_THAN: ">",
  GREATER_THAN_OR_EQUAL: ">=",
  EQUAL: "==",
  NOT_EQUAL: "!=",
  ARRAY_CONTAINS: "array-contains",
  IN: "in",
  ARRAY_CONTAINS_ANY: "array-contains-any",
  NOT_IN: "not-in",
};

function field(f: any): string[] {
  if (!f || typeof f.fieldPath !== "string") bad("invalid field reference");
  return parseCanonicalField(f.fieldPath);
}

function filterOf(f: any, makeRef: (path: string) => unknown): LFilter {
  if (f.fieldFilter) {
    const op = FIELD_OPS[f.fieldFilter.op];
    if (!op) bad(`unknown operator ${f.fieldFilter.op}`);
    return { kind: "field", field: field(f.fieldFilter.field), op, value: fromBundleValue(f.fieldFilter.value, makeRef) };
  }
  if (f.unaryFilter) {
    const fp = field(f.unaryFilter.field);
    switch (f.unaryFilter.op) {
      case "IS_NULL":
        return { kind: "field", field: fp, op: "==", value: null };
      case "IS_NOT_NULL":
        return { kind: "field", field: fp, op: "!=", value: null };
      case "IS_NAN":
        return { kind: "field", field: fp, op: "==", value: NaN };
      case "IS_NOT_NAN":
        return { kind: "field", field: fp, op: "!=", value: NaN };
    }
    bad(`unknown operator ${f.unaryFilter.op}`);
  }
  if (f.compositeFilter) {
    const op = f.compositeFilter.op === "OR" ? "or" : f.compositeFilter.op === "AND" ? "and" : bad(`unknown operator ${f.compositeFilter.op}`);
    return { kind: "composite", op, filters: (f.compositeFilter.filters ?? []).map((x: any) => filterOf(x, makeRef)) };
  }
  bad("unknown filter");
}

/** A bundled query (parent + structuredQuery + limitType) as query state. */
export function bundledQueryToState(bq: any, makeRef: (path: string) => unknown): QueryState {
  const sq = bq?.structuredQuery;
  if (!sq || !Array.isArray(sq.from) || sq.from.length !== 1) bad("a named query must have exactly one collection");
  const parent = pathOfName(String(bq.parent));
  const from = sq.from[0];
  const state: QueryState = {
    path: from.allDescendants ? parent : parent ? `${parent}/${from.collectionId}` : String(from.collectionId),
    filters: [],
    orderBy: [],
    limitType: bq.limitType === "LAST" ? "L" : "F",
  };
  if (from.allDescendants) state.collectionGroup = String(from.collectionId);
  if (sq.where) {
    const f = filterOf(sq.where, makeRef);
    // A top-level AND is the list of where() calls.
    state.filters = f.kind === "composite" && f.op === "and" ? f.filters : [f];
  }
  state.orderBy = (sq.orderBy ?? []).map((o: any): OrderSpec => ({ field: field(o.field), dir: o.direction === "DESCENDING" ? "desc" : "asc" }));
  if (sq.limit !== undefined && sq.limit !== null) state.limit = Number(typeof sq.limit === "object" ? sq.limit.value : sq.limit);
  if (sq.offset) bad("offset() queries cannot be loaded by the web SDK");
  const bound = (b: any, startSide: boolean): Bound => ({
    values: (b.values ?? []).map((v: any) => fromBundleValue(v, makeRef)),
    // before=true: the cursor sits before the value (startAt is inclusive, endBefore exclusive).
    inclusive: startSide ? !!b.before : !b.before,
  });
  if (sq.startAt) state.start = bound(sq.startAt, true);
  if (sq.endAt) state.end = bound(sq.endAt, false);
  return state;
}

export function parseDocumentMetadata(m: any): Omit<BundledDocument, "data"> {
  return { path: pathOfName(String(m.name)), readTime: bundleTimestamp(m.readTime), exists: !!m.exists, queries: Array.isArray(m.queries) ? m.queries.map(String) : [] };
}

export function parseMetadata(m: any): BundleMetadata {
  if (!m || typeof m.id !== "string") bad("missing metadata");
  return { id: m.id, createTime: bundleTimestamp(m.createTime), version: Number(m.version ?? 1), totalDocuments: Number(m.totalDocuments ?? 0), totalBytes: Number(m.totalBytes ?? 0) };
}
