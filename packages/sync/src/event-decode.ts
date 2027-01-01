// Decode a Firestore Eventarc event (as republished to Pub/Sub by the relay) into a CdcEvent.
//
// Message data: the CloudEvent body unchanged, protobuf google.events.cloud.firestore.v1.DocumentEventData
//   DocumentEventData { Document value = 1; Document old_value = 2; DocumentMask update_mask = 3; }
//   Document { string name = 1; map<string, Value> fields = 2; Timestamp create_time = 3; Timestamp update_time = 4; }
//   Value oneof { NullValue null_value = 11; bool boolean_value = 1; int64 integer_value = 2; double double_value = 3;
//                 Timestamp timestamp_value = 10; string string_value = 17; bytes bytes_value = 18;
//                 string reference_value = 5; LatLng geo_point_value = 8; ArrayValue array_value = 9; MapValue map_value = 6; }
//   ArrayValue { repeated Value values = 1; }  MapValue { map<string, Value> fields = 1; }  (map entry: key = 1, value = 2)
//   Timestamp { int64 seconds = 1; int32 nanos = 2; }  LatLng { double latitude = 1; double longitude = 2; }
// Message attributes (set by the relay from the CloudEvent headers): ce-id, ce-time, ce-type, ce-document, ce-database.
//
// The protobuf is turned into the Firestore REST JSON shape and then encoded by firestore-rest.ts fromFields, so
// every value gets exactly the encoding the backfill uses (timestamps truncated to microseconds, vectors, NaN,
// U+0000 strings, reserved map keys).
//
// Never logs document data.

import { ProtoReader, WIRE_BYTES, WIRE_FIXED64, WIRE_VARINT } from "@cinderdb/backfill/protobuf";
import type { EncodedMap } from "@cinderdb/backfill/types";
import { fromFields } from "./firestore-rest";

export interface CdcEvent {
  /** CloudEvent id (unique per event; redeliveries keep it). */
  id: string;
  /** Document path without a leading slash. */
  path: string;
  kind: "upsert" | "delete";
  /** Source time in microseconds: the after document's update_time, or the delete commit time (ce-time). */
  srcMicros: number;
  /** Upsert only. */
  createMicros?: number;
  data?: EncodedMap;
  /** Firestore database id from the event (events of other databases than the target's are skipped). */
  database: string;
}

export interface PubsubMessageLike {
  /** base64 */
  data?: string;
  attributes?: Record<string, string>;
  messageId?: string;
}

export class CdcDecodeError extends Error {
  constructor(
    message: string,
    readonly path: string | null
  ) {
    super(message);
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

interface RestTs {
  seconds: number;
  nanos: number;
}

function readTimestamp(r: ProtoReader, [s, e]: [number, number]): RestTs {
  const sub = new ProtoReader(r.buf, s, e);
  let seconds = 0;
  let nanos = 0;
  while (!sub.eof()) {
    const tag = sub.varint();
    const f = tag >>> 3;
    const w = tag & 7;
    if (f === 1 && w === WIRE_VARINT) seconds = Number(sub.int64());
    else if (f === 2 && w === WIRE_VARINT) nanos = Number(sub.int64());
    else sub.skip(w, f);
  }
  return { seconds, nanos };
}

function tsToRfc3339(t: RestTs): string {
  const iso = new Date(t.seconds * 1000).toISOString().slice(0, 19);
  return `${iso}.${String(t.nanos).padStart(9, "0")}Z`;
}

function tsToMicros(t: RestTs): number {
  return t.seconds * 1e6 + Math.floor(t.nanos / 1000);
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function readMapEntries(r: ProtoReader, [s, e]: [number, number], fieldNo: number): Record<string, any> {
  // A message whose field `fieldNo` is a repeated map entry {key = 1, value = 2}.
  const sub = new ProtoReader(r.buf, s, e);
  const out: Record<string, any> = {};
  while (!sub.eof()) {
    const tag = sub.varint();
    const f = tag >>> 3;
    const w = tag & 7;
    if (f === fieldNo && w === WIRE_BYTES) {
      const [es, ee] = sub.span();
      const ent = new ProtoReader(sub.buf, es, ee);
      let key = "";
      let val: any = { nullValue: null };
      while (!ent.eof()) {
        const t2 = ent.varint();
        const f2 = t2 >>> 3;
        const w2 = t2 & 7;
        if (f2 === 1 && w2 === WIRE_BYTES) key = utf8.decode(ent.bytes());
        else if (f2 === 2 && w2 === WIRE_BYTES) val = readValue(ent, ent.span());
        else ent.skip(w2, f2);
      }
      out[key] = val;
    } else sub.skip(w, f);
  }
  return out;
}

function readValue(r: ProtoReader, span: [number, number]): any {
  const sub = new ProtoReader(r.buf, span[0], span[1]);
  let v: any = { nullValue: null }; // an empty Value message is treated as null
  while (!sub.eof()) {
    const tag = sub.varint();
    const f = tag >>> 3;
    const w = tag & 7;
    switch (f) {
      case 11:
        sub.varint();
        v = { nullValue: null };
        break;
      case 1:
        v = { booleanValue: sub.varint() !== 0 };
        break;
      case 2: {
        const n = sub.int64();
        v = { integerValue: String(n) };
        break;
      }
      case 3:
        if (w !== WIRE_FIXED64) throw new Error("protobuf: double_value wire type");
        v = { doubleValue: sub.double() };
        break;
      case 10:
        v = { timestampValue: tsToRfc3339(readTimestamp(sub, sub.span())) };
        break;
      case 17:
        v = { stringValue: utf8.decode(sub.bytes()) };
        break;
      case 18:
        v = { bytesValue: b64(sub.bytes()) };
        break;
      case 5:
        v = { referenceValue: utf8.decode(sub.bytes()) };
        break;
      case 8: {
        const [s, e] = sub.span();
        const g = new ProtoReader(sub.buf, s, e);
        let latitude = 0;
        let longitude = 0;
        while (!g.eof()) {
          const t2 = g.varint();
          if (t2 >>> 3 === 1 && (t2 & 7) === WIRE_FIXED64) latitude = g.double();
          else if (t2 >>> 3 === 2 && (t2 & 7) === WIRE_FIXED64) longitude = g.double();
          else g.skip(t2 & 7, t2 >>> 3);
        }
        v = { geoPointValue: { latitude, longitude } };
        break;
      }
      case 9: {
        const [s, e] = sub.span();
        const a = new ProtoReader(sub.buf, s, e);
        const values: any[] = [];
        while (!a.eof()) {
          const t2 = a.varint();
          if (t2 >>> 3 === 1 && (t2 & 7) === WIRE_BYTES) values.push(readValue(a, a.span()));
          else a.skip(t2 & 7, t2 >>> 3);
        }
        v = { arrayValue: { values } };
        break;
      }
      case 6:
        v = { mapValue: { fields: readMapEntries(sub, sub.span(), 1) } };
        break;
      default:
        sub.skip(w, f);
    }
  }
  // fromValue treats a NaN/Infinity double as a string marker; numbers that are not finite must be mapped.
  if ("doubleValue" in v && !Number.isFinite(v.doubleValue)) {
    v = { doubleValue: Number.isNaN(v.doubleValue) ? "NaN" : v.doubleValue > 0 ? "Infinity" : "-Infinity" };
  }
  return v;
}

export interface RestDocument {
  name: string;
  fields: Record<string, any>;
  createTime?: RestTs;
  updateTime?: RestTs;
}

export function decodeDocumentEventData(bytes: Uint8Array): { value?: RestDocument; oldValue?: RestDocument } {
  const r = new ProtoReader(bytes);
  const out: { value?: RestDocument; oldValue?: RestDocument } = {};
  while (!r.eof()) {
    const tag = r.varint();
    const f = tag >>> 3;
    const w = tag & 7;
    if (f === 1 && w === WIRE_BYTES) out.value = readDocumentFields(r, r.span());
    else if (f === 2 && w === WIRE_BYTES) out.oldValue = readDocumentFields(r, r.span());
    else r.skip(w, f);
  }
  return out;
}

/** Document decoder: field 2 occurrences are map entries {key = 1, value = 2}. */
function readDocumentFields(r: ProtoReader, [s, e]: [number, number]): RestDocument {
  const sub = new ProtoReader(r.buf, s, e);
  const doc: RestDocument = { name: "", fields: {} };
  while (!sub.eof()) {
    const tag = sub.varint();
    const f = tag >>> 3;
    const w = tag & 7;
    if (f === 1 && w === WIRE_BYTES) doc.name = utf8.decode(sub.bytes());
    else if (f === 2 && w === WIRE_BYTES) {
      const [es, ee] = sub.span();
      const ent = new ProtoReader(sub.buf, es, ee);
      let key = "";
      let val: any = { nullValue: null };
      while (!ent.eof()) {
        const t2 = ent.varint();
        const f2 = t2 >>> 3;
        const w2 = t2 & 7;
        if (f2 === 1 && w2 === WIRE_BYTES) key = utf8.decode(ent.bytes());
        else if (f2 === 2 && w2 === WIRE_BYTES) val = readValue(ent, ent.span());
        else ent.skip(w2, f2);
      }
      doc.fields[key] = val;
    } else if (f === 3 && w === WIRE_BYTES) doc.createTime = readTimestamp(sub, sub.span());
    else if (f === 4 && w === WIRE_BYTES) doc.updateTime = readTimestamp(sub, sub.span());
    else sub.skip(w, f);
  }
  return doc;
}

function docPathFromName(name: string): string {
  const i = name.indexOf("/documents/");
  return i >= 0 ? name.slice(i + "/documents/".length) : name;
}

/** RFC 3339 (up to 9 fractional digits) -> microseconds since the epoch. */
export function rfc3339Micros(s: string): number {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m) throw new Error(`bad timestamp ${s}`);
  const secs = Math.floor(Date.parse(m[1] + m[3]) / 1000);
  const micros = m[2] ? Math.floor(Number(m[2].padEnd(9, "0")) / 1000) : 0;
  return secs * 1e6 + micros;
}

/** Where an event must come from: the target's Firestore project and database. */
export interface EventOrigin {
  project?: string;
  database?: string;
}

const NAME_RE = /^projects\/([^/]+)\/databases\/([^/]+)\/documents\/(.+)$/;
const SOURCE_RE = /projects\/([^/]+)\/databases\/([^/]+)/;

/**
 * The project and database an event names (document name, ce-source, ce-database), checked against each other and
 * against `expect`. Anything that disagrees throws: an event of another project or database on the same topic, or a
 * crafted POST to a relay, must go to the dead letters, never into the target.
 */
function checkOrigin(names: string[], a: Record<string, string>, expect: EventOrigin): { project?: string; database: string } {
  let project: string | undefined;
  let database: string | undefined;
  const see = (what: string, p: string | undefined, d: string | undefined) => {
    if (p !== undefined) {
      if (project !== undefined && p !== project) throw new Error(`${what} names project ${p}, the event names ${project}`);
      project = p;
    }
    if (d !== undefined) {
      if (database !== undefined && d !== database) throw new Error(`${what} names database ${d}, the event names ${database}`);
      database = d;
    }
  };
  for (const n of names) {
    const m = NAME_RE.exec(n);
    if (!m) throw new Error("document name is not projects/<p>/databases/<d>/documents/<path>");
    see("document name", m[1], m[2]);
  }
  if (a["ce-source"]) {
    const m = SOURCE_RE.exec(a["ce-source"]);
    if (!m) throw new Error("ce-source does not name a Firestore database");
    see("ce-source", m[1], m[2]);
  }
  if (a["ce-database"]) see("ce-database", undefined, a["ce-database"]);
  const db = database ?? "(default)";
  if (expect.project !== undefined && project !== undefined && project !== expect.project) {
    throw new Error(`event of project ${project}, this target copies project ${expect.project}`);
  }
  if (expect.database !== undefined && db !== expect.database) {
    throw new Error(`event of database ${db}, this target copies database ${expect.database}`);
  }
  return { project, database: db };
}

/**
 * Decode one Pub/Sub message. Throws CdcDecodeError (to the dead-letter table) on anything malformed, and on an event
 * whose project or database is not `expect`'s.
 */
export function decodeMessage(msg: PubsubMessageLike, expect: EventOrigin = {}): CdcEvent {
  const a = msg.attributes ?? {};
  const id = a["ce-id"] ?? msg.messageId ?? "";
  const attrPath = a["ce-document"] ? docPathFromName(a["ce-document"]) : null;
  try {
    if (!msg.data) throw new Error("empty message data");
    const bytes = Buffer.from(msg.data, "base64");
    const ev = decodeDocumentEventData(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    // ce-document is the relative path ("users/u1"), not a full name; it is not an origin.
    const names = [ev.value?.name, ev.oldValue?.name].filter((n): n is string => !!n);
    const { database } = checkOrigin(names, a, expect);
    if (ev.value) {
      const path = docPathFromName(ev.value.name) || attrPath;
      if (!path) throw new Error("no document name");
      if (!ev.value.updateTime) throw new Error("upsert without update_time");
      return {
        id,
        path,
        kind: "upsert",
        srcMicros: tsToMicros(ev.value.updateTime),
        createMicros: ev.value.createTime ? tsToMicros(ev.value.createTime) : tsToMicros(ev.value.updateTime),
        data: fromFields(ev.value.fields),
        database,
      };
    }
    const path = (ev.oldValue && docPathFromName(ev.oldValue.name)) || attrPath;
    if (!path) throw new Error("no document name");
    if (!a["ce-time"]) throw new Error("delete without ce-time");
    const srcMicros = rfc3339Micros(a["ce-time"]);
    if (ev.oldValue?.updateTime && tsToMicros(ev.oldValue.updateTime) >= srcMicros) {
      throw new Error("delete time not after the old update_time");
    }
    return { id, path, kind: "delete", srcMicros, database };
  } catch (e) {
    throw new CdcDecodeError((e as Error).message, attrPath);
  }
}
