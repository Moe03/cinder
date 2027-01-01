// Minimal protobuf wire-format reader, enough for the proto1 (onestore v3) EntityProto records
// inside a Firestore managed export. Supports groups (wire types 3/4), which proto1 still uses.

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_START_GROUP = 3;
export const WIRE_END_GROUP = 4;
export const WIRE_FIXED32 = 5;

const utf8 = new TextDecoder("utf-8");
const TWO_32 = 4294967296;

export class ProtoReader {
  pos: number;
  readonly view: DataView;

  constructor(
    readonly buf: Uint8Array,
    start = 0,
    public end = buf.length
  ) {
    this.pos = start;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  eof(): boolean {
    return this.pos >= this.end;
  }

  /** Varint that must fit in 53 bits (tags, lengths, enums, small ints). */
  varint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new Error("protobuf: truncated varint");
      const b = this.buf[this.pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new Error("protobuf: varint too long");
  }

  /** Signed int64 varint. Returns a number when it is a safe integer, otherwise a bigint. */
  int64(): number | bigint {
    let lo = 0;
    let hi = 0;
    let shift = 0;
    let i = 0;
    // low 28 bits
    for (; i < 4; i++) {
      const b = this.byte();
      lo |= (b & 0x7f) << shift;
      shift += 7;
      if (b < 0x80) return lo >>> 0;
    }
    // byte 5 carries 4 bits of lo and 3 bits of hi
    let b = this.byte();
    lo |= (b & 0x0f) << 28;
    hi = (b & 0x7f) >> 4;
    if (b >= 0x80) {
      shift = 3;
      for (i = 5; i < 10; i++) {
        b = this.byte();
        hi |= (b & 0x7f) << shift;
        shift += 7;
        if (b < 0x80) break;
        if (i === 9) throw new Error("protobuf: varint too long");
      }
    }
    lo >>>= 0;
    hi >>>= 0;
    if (hi & 0x80000000) {
      // negative two's complement
      const big = (BigInt(hi) << 32n) | BigInt(lo);
      const neg = big - (1n << 64n);
      if (neg >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(neg);
      return neg;
    }
    if (hi < 0x200000) return hi * TWO_32 + lo;
    return (BigInt(hi) << 32n) | BigInt(lo);
  }

  private byte(): number {
    if (this.pos >= this.end) throw new Error("protobuf: truncated varint");
    return this.buf[this.pos++];
  }

  double(): number {
    if (this.pos + 8 > this.end) throw new Error("protobuf: truncated fixed64");
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  bytes(): Uint8Array {
    const len = this.varint();
    if (this.pos + len > this.end) throw new Error("protobuf: truncated bytes field");
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  string(): string {
    return utf8.decode(this.bytes());
  }

  /** Returns [start, end] of a length-delimited field without copying. */
  span(): [number, number] {
    const len = this.varint();
    const s = this.pos;
    if (s + len > this.end) throw new Error("protobuf: truncated message field");
    this.pos += len;
    return [s, s + len];
  }

  skip(wire: number, field: number): void {
    switch (wire) {
      case WIRE_VARINT:
        this.varint();
        return;
      case WIRE_FIXED64:
        this.pos += 8;
        return;
      case WIRE_BYTES: {
        const n = this.varint();
        this.pos += n;
        return;
      }
      case WIRE_FIXED32:
        this.pos += 4;
        return;
      case WIRE_START_GROUP:
        for (;;) {
          const tag = this.varint();
          const w = tag & 7;
          if (w === WIRE_END_GROUP) {
            if (tag >>> 3 !== field) throw new Error("protobuf: mismatched end group");
            return;
          }
          this.skip(w, tag >>> 3);
        }
      default:
        throw new Error(`protobuf: unsupported wire type ${wire}`);
    }
  }
}
