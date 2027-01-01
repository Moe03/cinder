// Encode one document (stored encoding of @cinderdb/core) as a proto1 EntityProto, the record format of a Firestore
// managed export. The decoder is @cinderdb/backfill's entity.ts; this is its inverse, laid out the way the Firestore
// emulator's own export writes it (checked field by field against an emulator export):
//
//   EntityProto   13 key: Reference | 14 property (empty arrays) | 15 raw_property (everything else) | 16 entity_group
//   Reference     13 app | 14 path: Path
//   Path          group 1 Element { 2 type (collection id) | 3 id (int64) | 4 name (document id) }
//   Property      1 meaning | 3 name | 4 multiple | 5 value: PropertyValue
//   PropertyValue 1 int64 | 2 boolean | 3 string | 4 double | group 5 Point { 6 x | 7 y }
//                 | group 12 Reference { 13 app | group 14 Element { 15 type | 16 id | 17 name } }
//   Meanings      7 timestamp (int64 microseconds) | 9 geo point | 14 bytes | 19 embedded entity (map) | 24 empty array
//
// Firestore keeps microsecond precision, so timestamps lose nothing a Firestore export would keep. Integers are
// written as int64 and other numbers as doubles, the same split the REST API makes (integerValue / doubleValue).

import { base64ToBytes, numericIdOf, unescapeKey, type Encoded } from "@cinderdb/core";
import { ProtoWriter } from "./proto";

const MEANING_GD_WHEN = 7;
const MEANING_GEORSS_POINT = 9;
const MEANING_BLOB = 14;
const MEANING_ENTITY_PROTO = 19;
const MEANING_EMPTY_LIST = 24;

export interface EntityOptions {
  /**
   * App id written into keys and references: "s~" + the Firestore project id. Firestore and the emulator ignore it in
   * keys, but a reference value keeps the project it names, so it must be the project the data belongs to.
   */
  app: string;
}

/** The app id of a Firestore project, as managed exports write it. */
export function appForProject(projectId: string): string {
  return `s~${projectId}`;
}

function isTag(v: unknown, t: string): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v) && (v as any).__t === t;
}

function writeElements(w: ProtoWriter, segs: string[], group: number, fType: number, fId: number, fName: number): void {
  for (let i = 0; i + 1 < segs.length; i += 2) {
    w.startGroup(group);
    w.stringField(fType, segs[i]);
    // Numeric (Datastore-style) document ids, which Firestore shows as __id<n>__.
    const numeric = numericIdOf(segs[i + 1]);
    if (numeric !== null) w.int64Field(fId, numeric);
    else w.stringField(fName, segs[i + 1]);
    w.endGroup(group);
  }
}

function pathBytes(segs: string[]): Uint8Array {
  const p = new ProtoWriter(64);
  writeElements(p, segs, 1, 2, 3, 4);
  return p.finish();
}

function keyBytes(app: string, segs: string[]): Uint8Array {
  const k = new ProtoWriter(64);
  k.stringField(13, app);
  k.bytesField(14, pathBytes(segs));
  return k.finish();
}

const EMPTY_KEY = (() => {
  const k = new ProtoWriter(8);
  k.bytesField(13, new Uint8Array());
  k.bytesField(14, new Uint8Array());
  return k.finish();
})();

function tsMicros(v: Record<string, any>): bigint {
  return BigInt(Math.trunc(Number(v.s))) * 1_000_000n + BigInt(Math.floor(Number(v.n || 0) / 1000));
}

/** PropertyValue bytes and the meaning to put on the property. */
function valueBytes(v: Encoded, opts: EntityOptions, path: string): { meaning: number; bytes: Uint8Array } {
  const w = new ProtoWriter(32);
  const o = v as Record<string, any>;
  let meaning = 0;
  if (v === null) {
    // empty PropertyValue
  } else if (typeof v === "boolean") {
    w.varintField(2, v ? 1 : 0);
  } else if (typeof v === "number") {
    if (Number.isSafeInteger(v) && !Object.is(v, -0)) w.int64Field(1, v);
    else w.doubleField(4, v);
  } else if (typeof v === "string") {
    w.stringField(3, v);
  } else if (Array.isArray(v)) {
    throw new Error(`backup: ${path}: arrays cannot hold arrays directly`);
  } else if (isTag(v, "s0")) {
    w.stringField(3, (o.v as string[]).join("\u0000"));
  } else if (isTag(v, "int")) {
    w.int64Field(1, BigInt(o.v));
  } else if (isTag(v, "num")) {
    w.doubleField(4, o.v === "NaN" ? NaN : o.v === "Infinity" ? Infinity : -Infinity);
  } else if (isTag(v, "ts")) {
    meaning = MEANING_GD_WHEN;
    w.int64Field(1, tsMicros(o));
  } else if (isTag(v, "bytes")) {
    meaning = MEANING_BLOB;
    w.bytesField(3, base64ToBytes(String(o.b)));
  } else if (isTag(v, "geo")) {
    meaning = MEANING_GEORSS_POINT;
    w.startGroup(5).doubleField(6, Number(o.lat)).doubleField(7, Number(o.lng)).endGroup(5);
  } else if (isTag(v, "ref")) {
    w.startGroup(12);
    w.stringField(13, opts.app);
    writeElements(w, String(o.p).split("/"), 14, 15, 16, 17);
    w.endGroup(12);
  } else if (isTag(v, "vec")) {
    meaning = MEANING_ENTITY_PROTO;
    const e = new ProtoWriter(64);
    e.bytesField(13, EMPTY_KEY);
    // Vector elements are always doubles, even integral ones: an int64 element makes it a plain map.
    for (const n of o.v as number[]) {
      const p = new ProtoWriter(32).stringField(3, "__vector__").varintField(4, 1);
      p.bytesField(5, new ProtoWriter(16).doubleField(4, Number(n)).finish());
      e.bytesField(15, p.finish());
    }
    e.bytesField(16, new Uint8Array());
    w.bytesField(3, e.finish());
  } else {
    meaning = MEANING_ENTITY_PROTO;
    w.bytesField(3, entityBody(EMPTY_KEY, o as Record<string, Encoded>, opts, path, new Uint8Array()));
  }
  return { meaning, bytes: w.finish() };
}

function propertyBytes(name: string, v: Encoded, multiple: boolean, opts: EntityOptions, path: string, forceMeaning: number): Uint8Array {
  const p = new ProtoWriter(32);
  if (forceMeaning) {
    p.varintField(1, forceMeaning);
    p.stringField(3, name);
    p.varintField(4, 0);
    p.bytesField(5, new Uint8Array());
    return p.finish();
  }
  const { meaning, bytes } = valueBytes(v, opts, path);
  if (meaning) p.varintField(1, meaning);
  p.stringField(3, name);
  p.varintField(4, multiple ? 1 : 0);
  p.bytesField(5, bytes);
  return p.finish();
}

function entityBody(key: Uint8Array, data: Record<string, Encoded>, opts: EntityOptions, path: string, group: Uint8Array): Uint8Array {
  const e = new ProtoWriter(128);
  e.bytesField(13, key);
  const raw: Uint8Array[] = [];
  for (const stored of Object.keys(data)) {
    const name = unescapeKey(stored);
    const v = data[stored];
    if (Array.isArray(v)) {
      if (!v.length) e.bytesField(14, propertyBytes(name, null, false, opts, path, MEANING_EMPTY_LIST));
      else for (const item of v) raw.push(propertyBytes(name, item, true, opts, path, 0));
    } else {
      raw.push(propertyBytes(name, v, false, opts, path, 0));
    }
  }
  for (const r of raw) e.bytesField(15, r);
  e.bytesField(16, group);
  return e.finish();
}

/** One document as an EntityProto record. `data` is the stored encoding (docstore_docs.data). */
export function encodeEntity(path: string, data: Record<string, Encoded>, opts: EntityOptions): Uint8Array {
  const segs = path.split("/");
  if (segs.length < 2 || segs.length % 2 !== 0) throw new Error(`backup: not a document path: ${path}`);
  return entityBody(keyBytes(opts.app, segs), data, opts, path, pathBytes(segs.slice(0, 2)));
}
