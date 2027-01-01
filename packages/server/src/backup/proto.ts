// Minimal protobuf wire-format writer for the proto1 (onestore v3) messages of a Firestore export: varints,
// fixed64 doubles, length-delimited bytes and groups (wire types 3/4, which proto1 still uses).
// The reader side is @cinderdb/backfill's protobuf.ts.

const utf8 = new TextEncoder();

export class ProtoWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initial = 256) {
    this.buf = new Uint8Array(initial);
  }

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  /** Unsigned varint of a non-negative safe integer. */
  uvarint(v: number): this {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`protobuf: bad varint ${v}`);
    this.ensure(10);
    while (v >= 0x80) {
      this.buf[this.len++] = (v % 128) | 0x80;
      v = Math.floor(v / 128);
    }
    this.buf[this.len++] = v;
    return this;
  }

  /** Signed int64 as a varint (two's complement: negative values take 10 bytes). */
  int64(v: number | bigint): this {
    let n = BigInt.asUintN(64, BigInt(v));
    this.ensure(10);
    while (n >= 0x80n) {
      this.buf[this.len++] = Number(n & 0x7fn) | 0x80;
      n >>= 7n;
    }
    this.buf[this.len++] = Number(n);
    return this;
  }

  tag(field: number, wire: number): this {
    return this.uvarint(field * 8 + wire);
  }

  varintField(field: number, v: number): this {
    return this.tag(field, 0).uvarint(v);
  }

  int64Field(field: number, v: number | bigint): this {
    return this.tag(field, 0).int64(v);
  }

  doubleField(field: number, v: number): this {
    this.tag(field, 1);
    this.ensure(8);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 8).setFloat64(0, v, true);
    this.len += 8;
    return this;
  }

  bytesField(field: number, b: Uint8Array): this {
    this.tag(field, 2).uvarint(b.length);
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
    return this;
  }

  stringField(field: number, s: string): this {
    return this.bytesField(field, utf8.encode(s));
  }

  startGroup(field: number): this {
    return this.tag(field, 3);
  }

  endGroup(field: number): this {
    return this.tag(field, 4);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}
