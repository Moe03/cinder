// Writer for the LevelDB log format of Firestore export `output-N` files (the reader is @cinderdb/backfill's
// leveldb-log.ts).
//
// File = 32 KiB blocks. Each physical record: masked crc32c of (type + payload), 4 bytes little endian | payload
// length, 2 bytes little endian | type (1 FULL, 2 FIRST, 3 MIDDLE, 4 LAST) | payload. A block tail shorter than the
// 7-byte header is zero padding. A logical record that does not fit in the rest of a block is split.

import { open, type FileHandle } from "node:fs/promises";
import { crc32c } from "@cinderdb/backfill/leveldb-log";

export const BLOCK_SIZE = 32768;
const HEADER = 7;
const FULL = 1;
const FIRST = 2;
const MIDDLE = 3;
const LAST = 4;
const MASK_DELTA = 0xa282ead8;

export function maskCrc(crc: number): number {
  return (((crc >>> 15) | (crc << 17)) + MASK_DELTA) >>> 0;
}

/** Encodes logical records into physical records, block by block, into an in-memory buffer. */
export class LogEncoder {
  private chunks: Uint8Array[] = [];
  private blockOffset = 0;
  /** Bytes produced so far (the file size once flushed). */
  size = 0;

  add(record: Uint8Array): void {
    let pos = 0;
    let first = true;
    do {
      const left = BLOCK_SIZE - this.blockOffset;
      if (left < HEADER) {
        if (left > 0) this.push(new Uint8Array(left));
        this.blockOffset = 0;
        continue;
      }
      const avail = left - HEADER;
      const n = Math.min(avail, record.length - pos);
      const end = pos + n === record.length;
      const type = first && end ? FULL : first ? FIRST : end ? LAST : MIDDLE;
      const out = new Uint8Array(HEADER + n);
      out.set(record.subarray(pos, pos + n), HEADER);
      out[6] = type;
      const crc = maskCrc(crc32c(out, 6, HEADER + n));
      const view = new DataView(out.buffer);
      view.setUint32(0, crc, true);
      view.setUint16(4, n, true);
      this.push(out);
      this.blockOffset += HEADER + n;
      pos += n;
      first = false;
      if (end) break;
    } while (true);
  }

  private push(b: Uint8Array): void {
    this.chunks.push(b);
    this.size += b.length;
  }

  /** Takes the bytes produced since the last call. */
  take(): Uint8Array {
    if (this.chunks.length === 1) {
      const only = this.chunks[0];
      this.chunks = [];
      return only;
    }
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    this.chunks = [];
    return out;
  }
}

/** Streams logical records into one log file, flushing every `flushBytes`. */
export class LogFileWriter {
  private enc = new LogEncoder();
  private pending = 0;
  records = 0;

  private constructor(
    private readonly fh: FileHandle,
    private readonly flushBytes: number
  ) {}

  static async create(file: string, flushBytes = 4 << 20): Promise<LogFileWriter> {
    return new LogFileWriter(await open(file, "wx"), flushBytes);
  }

  get size(): number {
    return this.enc.size;
  }

  async add(record: Uint8Array): Promise<void> {
    const before = this.enc.size;
    this.enc.add(record);
    this.pending += this.enc.size - before;
    this.records++;
    if (this.pending >= this.flushBytes) await this.flush();
  }

  async flush(): Promise<void> {
    if (!this.pending) return;
    await this.fh.write(this.enc.take());
    this.pending = 0;
  }

  async close(): Promise<void> {
    await this.flush();
    await this.fh.sync();
    await this.fh.close();
  }
}
