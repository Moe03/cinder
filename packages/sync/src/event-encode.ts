// Encoder for synthetic DocumentEventData events (tests and the local emulator publisher only).
// The field numbers mirror event-decode.ts. Values are given in the Firestore REST JSON shape.

export interface SynthDoc {
  name: string;
  fields: Record<string, any>;
  createTime?: { seconds: number; nanos: number };
  updateTime?: { seconds: number; nanos: number };
}

class W {
  parts: number[] = [];
  varint(n: number | bigint) {
    let v = BigInt.asUintN(64, BigInt(n));
    while (v >= 0x80n) {
      this.parts.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.parts.push(Number(v));
  }
  tag(f: number, w: number) {
    this.varint((f << 3) | w);
  }
  bytes(f: number, b: Uint8Array) {
    this.tag(f, 2);
    this.varint(b.length);
    for (const x of b) this.parts.push(x);
  }
  str(f: number, s: string) {
    this.bytes(f, new TextEncoder().encode(s));
  }
  msg(f: number, m: W) {
    this.bytes(f, m.out());
  }
  double(f: number, d: number) {
    this.tag(f, 1);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, d, true);
    for (const x of b) this.parts.push(x);
  }
  out(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function ts(t: { seconds: number; nanos: number }): W {
  const w = new W();
  if (t.seconds) {
    w.tag(1, 0);
    w.varint(t.seconds);
  }
  if (t.nanos) {
    w.tag(2, 0);
    w.varint(t.nanos);
  }
  return w;
}

function rfcToTs(s: string): { seconds: number; nanos: number } {
  const m = /^(.*?)(?:\.(\d{1,9}))?Z$/.exec(s)!;
  return { seconds: Math.floor(Date.parse(m[1] + "Z") / 1000), nanos: m[2] ? Number(m[2].padEnd(9, "0")) : 0 };
}

function value(v: any): W {
  const w = new W();
  if ("nullValue" in v) {
    w.tag(11, 0);
    w.varint(0);
  } else if ("booleanValue" in v) {
    w.tag(1, 0);
    w.varint(v.booleanValue ? 1 : 0);
  } else if ("integerValue" in v) {
    w.tag(2, 0);
    w.varint(BigInt(v.integerValue));
  } else if ("doubleValue" in v) {
    const d = v.doubleValue === "NaN" ? NaN : v.doubleValue === "Infinity" ? Infinity : v.doubleValue === "-Infinity" ? -Infinity : Number(v.doubleValue);
    w.double(3, d);
  } else if ("timestampValue" in v) w.msg(10, ts(rfcToTs(v.timestampValue)));
  else if ("stringValue" in v) w.str(17, v.stringValue);
  else if ("bytesValue" in v) w.bytes(18, Uint8Array.from(Buffer.from(v.bytesValue, "base64")));
  else if ("referenceValue" in v) w.str(5, v.referenceValue);
  else if ("geoPointValue" in v) {
    const g = new W();
    g.double(1, v.geoPointValue.latitude);
    g.double(2, v.geoPointValue.longitude);
    w.msg(8, g);
  } else if ("arrayValue" in v) {
    const a = new W();
    for (const x of v.arrayValue.values ?? []) a.msg(1, value(x));
    w.msg(9, a);
  } else if ("mapValue" in v) {
    const m = new W();
    for (const [k, x] of Object.entries(v.mapValue.fields ?? {})) m.msg(1, entry(k, x));
    w.msg(6, m);
  } else throw new Error("unknown value");
  return w;
}

function entry(k: string, v: any): W {
  const e = new W();
  e.str(1, k);
  e.msg(2, value(v));
  return e;
}

function document(d: SynthDoc): W {
  const w = new W();
  w.str(1, d.name);
  for (const [k, v] of Object.entries(d.fields)) w.msg(2, entry(k, v));
  if (d.createTime) w.msg(3, ts(d.createTime));
  if (d.updateTime) w.msg(4, ts(d.updateTime));
  return w;
}

export function encodeDocumentEventData(ev: { value?: SynthDoc; oldValue?: SynthDoc }): Uint8Array {
  const w = new W();
  if (ev.value) w.msg(1, document(ev.value));
  if (ev.oldValue) w.msg(2, document(ev.oldValue));
  return w.out();
}

/** Document name prefix of synthetic events (tests): a demo project, the default database. */
export const DOC_PREFIX = "projects/demo-project/databases/(default)/documents/";

export function microsToTs(us: number): { seconds: number; nanos: number } {
  return { seconds: Math.floor(us / 1e6), nanos: (us % 1e6) * 1000 };
}

export function microsToRfc3339(us: number): string {
  const t = microsToTs(us);
  return `${new Date(t.seconds * 1000).toISOString().slice(0, 19)}.${String(t.nanos).padStart(9, "0")}Z`;
}

let seq = 0;
/** A Pub/Sub message as the relay publishes it, for a synthetic upsert or delete. */
export function synthMessage(o: {
  path: string;
  kind: "upsert" | "delete";
  srcMicros: number;
  createMicros?: number;
  fields?: Record<string, any>;
  oldFields?: Record<string, any>;
  oldUpdateMicros?: number;
  id?: string;
  /** Firestore database id of the event (default "(default)"). */
  database?: string;
  /** Firestore project of the event (default "demo-project"). */
  project?: string;
}): { data: string; attributes: Record<string, string> } {
  const database = o.database ?? "(default)";
  const project = o.project ?? "demo-project";
  const name = `projects/${project}/databases/${database}/documents/` + o.path;
  const old = o.oldFields || o.oldUpdateMicros
    ? { name, fields: o.oldFields ?? {}, createTime: microsToTs(o.createMicros ?? (o.oldUpdateMicros ?? o.srcMicros) - 1), updateTime: microsToTs(o.oldUpdateMicros ?? o.srcMicros - 1) }
    : undefined;
  const bytes =
    o.kind === "upsert"
      ? encodeDocumentEventData({ value: { name, fields: o.fields ?? {}, createTime: microsToTs(o.createMicros ?? o.srcMicros), updateTime: microsToTs(o.srcMicros) }, oldValue: old })
      : encodeDocumentEventData({ oldValue: old });
  return {
    data: Buffer.from(bytes).toString("base64"),
    attributes: {
      "ce-id": o.id ?? `synth-${Date.now().toString(36)}-${seq++}`,
      "ce-time": microsToRfc3339(o.srcMicros),
      "ce-type": "google.cloud.firestore.document.v1.written",
      "ce-document": o.path,
      "ce-database": database,
      "ce-source": `//firestore.googleapis.com/projects/${project}/databases/${database}`,
    },
  };
}
