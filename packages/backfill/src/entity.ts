// Decode one proto1 EntityProto (a record of a Firestore managed export) into a document path and
// stored-encoding data (@cinderdb/core values.ts).
//
// Layout (storage_onestore_v3, observed in emulator and managed exports):
//   EntityProto   13 key: Reference | 14 property: Property* | 15 raw_property: Property* | 16 entity_group: Path
//   Reference     13 app | 14 path: Path | 20 name_space | 23 database_id
//   Path          group 1 Element { 2 type (collection id) | 3 id (int64) | 4 name (document id) }
//   Property      1 meaning | 2 meaning_uri | 3 name | 4 multiple | 5 value: PropertyValue
//   PropertyValue 1 int64 | 2 boolean | 3 string | 4 double | group 5 Point { 6 x | 7 y }
//                 group 8 User | group 12 Reference { 13 app | 20 name_space | group 14 Element { 15 type | 16 id | 17 name } }
// Meanings: 7 timestamp (int64 microseconds), 9 geo point (decoded from the Point group itself), 14/16 bytes, 19 embedded entity (map), 24 empty array.
// Arrays are repeated properties with multiple=true, in element order.
// Vectors are embedded entities whose only property is `__vector__` (multiple doubles).

import type { Encoded } from "@cinderdb/core";
import { bytesToBase64, encodeInteger, encodeRef, encodeString, escapeKey } from "@cinderdb/core";
import { ProtoReader, WIRE_BYTES, WIRE_START_GROUP, WIRE_VARINT, WIRE_FIXED64, WIRE_END_GROUP } from "./protobuf";
import type { EncodedMap } from "./types";

const MEANING_GD_WHEN = 7;
const MEANING_BLOB = 14;
const MEANING_BYTESTRING = 16;
const MEANING_ENTITY_PROTO = 19;
const MEANING_EMPTY_LIST = 24;

const utf8 = new TextDecoder("utf-8");

export interface DecodeStats {
  /** int64 values outside +-2^53 stored rounded: only with CINDER_LEGACY_INTEGERS=1 (core values.ts). */
  lossyIntegers: number;
}

export interface DecodedEntity {
  path: string;
  data: EncodedMap;
}

export function decodeEntity(buf: Uint8Array, stats?: DecodeStats): DecodedEntity {
  const r = new ProtoReader(buf);
  let path = "";
  const data: EncodedMap = Object.create(null);
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 13 && wire === WIRE_BYTES) {
      const [s, e] = r.span();
      path = decodeReferenceKey(new ProtoReader(buf, s, e));
    } else if ((field === 14 || field === 15) && wire === WIRE_BYTES) {
      const [s, e] = r.span();
      addProperty(data, new ProtoReader(buf, s, e), stats);
    } else {
      r.skip(wire, field);
    }
  }
  return { path, data };
}

/** Decode an embedded entity (map value): only properties matter, the key is empty. */
function decodeEmbedded(buf: Uint8Array, s: number, e: number, stats?: DecodeStats): EncodedMap {
  const r = new ProtoReader(buf, s, e);
  const data: EncodedMap = Object.create(null);
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if ((field === 14 || field === 15) && wire === WIRE_BYTES) {
      const [ps, pe] = r.span();
      addProperty(data, new ProtoReader(buf, ps, pe), stats);
    } else {
      r.skip(wire, field);
    }
  }
  return data;
}

function decodeReferenceKey(r: ProtoReader): string {
  let path = "";
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 14 && wire === WIRE_BYTES) {
      const [s, e] = r.span();
      path = decodePath(new ProtoReader(r.buf, s, e));
    } else {
      r.skip(wire, field);
    }
  }
  return path;
}

function decodePath(r: ProtoReader): string {
  const segs: string[] = [];
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === WIRE_START_GROUP) {
      segs.push(...decodeElementGroup(r, 1, 2, 3, 4));
    } else {
      r.skip(wire, field);
    }
  }
  return segs.join("/");
}

/** Reads an Element group (until its end tag) and returns [collectionId, docId]. */
function decodeElementGroup(r: ProtoReader, groupField: number, fType: number, fId: number, fName: number): string[] {
  let type = "";
  let name: string | undefined;
  let id: number | bigint | undefined;
  for (;;) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === WIRE_END_GROUP) {
      if (field !== groupField) throw new Error("entity: mismatched path element group");
      break;
    }
    if (field === fType && wire === WIRE_BYTES) type = r.string();
    else if (field === fName && wire === WIRE_BYTES) name = r.string();
    else if (field === fId && wire === WIRE_VARINT) id = r.int64();
    else r.skip(wire, field);
  }
  // Firestore shows numeric (Datastore-style) ids as __id<n>__.
  const docId = name ?? (id !== undefined ? `__id${id}__` : "");
  return [type, docId];
}

function decodeRefValueGroup(r: ProtoReader): string {
  const segs: string[] = [];
  for (;;) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === WIRE_END_GROUP) {
      if (field !== 12) throw new Error("entity: mismatched reference value group");
      break;
    }
    if (field === 14 && wire === WIRE_START_GROUP) segs.push(...decodeElementGroup(r, 14, 15, 16, 17));
    else r.skip(wire, field);
  }
  return segs.join("/");
}

interface RawValue {
  kind: "null" | "int" | "bool" | "string" | "double" | "point" | "ref";
  int?: number | bigint;
  bool?: boolean;
  strStart?: number;
  strEnd?: number;
  dbl?: number;
  x?: number;
  y?: number;
  ref?: string;
}

function readPropertyValue(r: ProtoReader): RawValue {
  const v: RawValue = { kind: "null" };
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === WIRE_VARINT) {
      v.kind = "int";
      v.int = r.int64();
    } else if (field === 2 && wire === WIRE_VARINT) {
      v.kind = "bool";
      v.bool = r.varint() !== 0;
    } else if (field === 3 && wire === WIRE_BYTES) {
      v.kind = "string";
      [v.strStart, v.strEnd] = r.span();
    } else if (field === 4 && wire === WIRE_FIXED64) {
      v.kind = "double";
      v.dbl = r.double();
    } else if (field === 5 && wire === WIRE_START_GROUP) {
      v.kind = "point";
      for (;;) {
        const t = r.varint();
        const f = t >>> 3;
        const w = t & 7;
        if (w === WIRE_END_GROUP) break;
        if (f === 6 && w === WIRE_FIXED64) v.x = r.double();
        else if (f === 7 && w === WIRE_FIXED64) v.y = r.double();
        else r.skip(w, f);
      }
    } else if (field === 12 && wire === WIRE_START_GROUP) {
      v.kind = "ref";
      v.ref = decodeRefValueGroup(r);
    } else {
      r.skip(wire, field);
    }
  }
  return v;
}

function toEncoded(meaning: number, v: RawValue, buf: Uint8Array, stats?: DecodeStats): Encoded {
  switch (v.kind) {
    case "null":
      return null;
    case "bool":
      return v.bool!;
    case "double": {
      const d = v.dbl!;
      if (Number.isNaN(d)) return { __t: "num", v: "NaN" };
      if (d === Infinity) return { __t: "num", v: "Infinity" };
      if (d === -Infinity) return { __t: "num", v: "-Infinity" };
      return d;
    }
    case "int": {
      const i = v.int!;
      if (meaning === MEANING_GD_WHEN) return microsToTs(i);
      if (typeof i === "bigint") {
        const e = encodeInteger(i)!;
        if (stats && typeof e === "number" && !Number.isSafeInteger(e)) stats.lossyIntegers++;
        return e;
      }
      return i;
    }
    case "point":
      return { __t: "geo", lat: v.x ?? 0, lng: v.y ?? 0 };
    case "ref":
      return encodeRef(v.ref!);
    case "string": {
      const s = v.strStart!;
      const e = v.strEnd!;
      if (meaning === MEANING_ENTITY_PROTO) {
        const map = decodeEmbedded(buf, s, e, stats);
        return asVector(map) ?? map;
      }
      if (meaning === MEANING_BLOB || meaning === MEANING_BYTESTRING) return { __t: "bytes", b: bytesToBase64(buf.subarray(s, e)) };
      return encodeString(utf8.decode(buf.subarray(s, e)));
    }
  }
}

function asVector(map: EncodedMap): Encoded | undefined {
  const keys = Object.keys(map);
  if (keys.length === 1 && keys[0] === "__vector__") {
    const v = map.__vector__;
    if (Array.isArray(v) && v.every((x) => typeof x === "number")) return { __t: "vec", v };
  }
  // Native Firestore representation of a vector, in case an export uses it.
  if (keys.length === 2 && map.__type__ === "__vector__" && Array.isArray(map.value) && map.value.every((x) => typeof x === "number")) {
    return { __t: "vec", v: map.value };
  }
  return undefined;
}

export function microsToTs(us: number | bigint): Encoded {
  if (typeof us === "bigint") {
    let s = us / 1000000n;
    let rem = us % 1000000n;
    if (rem < 0n) {
      rem += 1000000n;
      s -= 1n;
    }
    return { __t: "ts", s: Number(s), n: Number(rem) * 1000 };
  }
  const s = Math.floor(us / 1e6);
  return { __t: "ts", s, n: (us - s * 1e6) * 1000 };
}

function addProperty(data: EncodedMap, r: ProtoReader, stats?: DecodeStats): void {
  let meaning = 0;
  let name = "";
  let multiple = false;
  let value: RawValue = { kind: "null" };
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === WIRE_VARINT) meaning = r.varint();
    else if (field === 3 && wire === WIRE_BYTES) name = r.string();
    else if (field === 4 && wire === WIRE_VARINT) multiple = r.varint() !== 0;
    else if (field === 5 && wire === WIRE_BYTES) {
      const [s, e] = r.span();
      value = readPropertyValue(new ProtoReader(r.buf, s, e));
    } else r.skip(wire, field);
  }
  name = escapeKey(name);
  if (meaning === MEANING_EMPTY_LIST) {
    if (!(name in data)) data[name] = [];
    return;
  }
  const enc = toEncoded(meaning, value, r.buf, stats);
  if (multiple) {
    const cur = data[name];
    if (Array.isArray(cur)) cur.push(enc);
    else data[name] = [enc];
  } else {
    data[name] = enc;
  }
}
