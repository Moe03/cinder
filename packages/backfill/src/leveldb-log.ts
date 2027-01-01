// Streaming reader for the LevelDB log format used by Firestore managed export `output-N` files.
//
// File = 32 KiB blocks. Each physical record: crc32c (4, masked, little endian) | length (2) | type (1) | payload.
// Types: 1 FULL, 2 FIRST, 3 MIDDLE, 4 LAST. A block tail shorter than 7 bytes is zero padding.
// A logical record (one EntityProto) is FULL, or FIRST + MIDDLE* + LAST.
//
// Records are yielded with the byte offset where the next logical record starts, so a reader can
// resume exactly from a checkpoint (see load.ts).

import { open } from "node:fs/promises";

export const BLOCK_SIZE = 32768;
const HEADER = 7;
const FULL = 1;
const FIRST = 2;
const MIDDLE = 3;
const LAST = 4;

// ---------- crc32c (Castagnoli), slicing-by-8 ----------

const CRC_TABLES: Uint32Array[] = (() => {
  const tables: Uint32Array[] = [];
  const t0 = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    t0[i] = c >>> 0;
  }
  tables.push(t0);
  for (let t = 1; t < 8; t++) {
    const prev = tables[t - 1];
    const cur = new Uint32Array(256);
    for (let i = 0; i < 256; i++) cur[i] = (prev[i] >>> 8) ^ t0[prev[i] & 0xff];
    tables.push(cur);
  }
  return tables;
})();

export function crc32c(buf: Uint8Array, start = 0, end = buf.length, seed = 0): number {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = CRC_TABLES;
  let crc = ~seed >>> 0;
  let i = start;
  while (end - i >= 8) {
    const a = crc ^ (buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24));
    crc =
      t7[a & 0xff] ^
      t6[(a >>> 8) & 0xff] ^
      t5[(a >>> 16) & 0xff] ^
      t4[(a >>> 24) & 0xff] ^
      t3[buf[i + 4]] ^
      t2[buf[i + 5]] ^
      t1[buf[i + 6]] ^
      t0[buf[i + 7]];
    i += 8;
  }
  while (i < end) crc = t0[(crc ^ buf[i++]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

const MASK_DELTA = 0xa282ead8;
export function unmaskCrc(masked: number): number {
  const rot = (masked - MASK_DELTA) >>> 0;
  return ((rot >>> 17) | (rot << 15)) >>> 0;
}

// ---------- reader ----------

export interface LogRecord {
  data: Uint8Array;
  /** Byte offset of the first physical record of this logical record. */
  offset: number;
  /** Byte offset where the next logical record starts (resume point after this record). */
  next: number;
}

export interface LogReadOptions {
  /** Start at this byte offset (must be the start of a logical record, as returned in `next`). */
  startOffset?: number;
  /** Verify crc32c of every physical record (default true). */
  verifyCrc?: boolean;
  /** Read size, rounded to whole blocks (default 4 MiB). */
  chunkSize?: number;
  /**
   * Stop before the first logical record that starts at or after this offset (byte-range shards).
   * A record that starts before it and continues past it is still returned whole.
   */
  endOffset?: number;
  /**
   * Start at an arbitrary block boundary: skip continuation fragments until the first FULL or FIRST
   * record. Used for byte-range shards; a resume cursor is always a record start.
   */
  resync?: boolean;
}

export async function* readLogRecords(file: string, opts: LogReadOptions = {}): AsyncGenerator<LogRecord> {
  const verify = opts.verifyCrc !== false;
  const chunkBlocks = Math.max(1, Math.floor((opts.chunkSize ?? 4 * 1024 * 1024) / BLOCK_SIZE));
  const fh = await open(file, "r");
  try {
    const size = (await fh.stat()).size;
    let start = opts.startOffset ?? 0;
    let blockStart = start - (start % BLOCK_SIZE);
    let inBlock = start - blockStart;
    const chunk = new Uint8Array(chunkBlocks * BLOCK_SIZE);
    let parts: Uint8Array[] = [];
    let partsLen = 0;
    let recordOffset = -1;
    let synced = !opts.resync;
    const endOffset = opts.endOffset ?? Infinity;

    while (blockStart < size) {
      const want = Math.min(chunk.length, size - blockStart);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await fh.read(chunk, got, want - got, blockStart + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      if (got === 0) break;
      for (let b = 0; b < got; b += BLOCK_SIZE) {
        const blockLen = Math.min(BLOCK_SIZE, got - b);
        const absBlock = blockStart + b;
        let off = inBlock;
        inBlock = 0;
        while (blockLen - off >= HEADER) {
          const p = b + off;
          const masked = (chunk[p] | (chunk[p + 1] << 8) | (chunk[p + 2] << 16) | (chunk[p + 3] << 24)) >>> 0;
          const len = chunk[p + 4] | (chunk[p + 5] << 8);
          const type = chunk[p + 6];
          if (type === 0 && len === 0) break; // zero padding / preallocated tail
          if (off + HEADER + len > blockLen) {
            throw new Error(`leveldb log ${file}: record at ${absBlock + off} overruns its block (len ${len})`);
          }
          if (verify) {
            const actual = crc32c(chunk, p + 6, p + HEADER + len);
            if (actual !== unmaskCrc(masked)) throw new Error(`leveldb log ${file}: crc mismatch at offset ${absBlock + off}`);
          }
          const payload = chunk.subarray(p + HEADER, p + HEADER + len);
          const physStart = absBlock + off;
          off += HEADER + len;
          let nextPos = absBlock + off;
          if (blockLen - off < HEADER) nextPos = absBlock + BLOCK_SIZE; // the rest of the block is padding
          if ((type === FULL || type === FIRST) && physStart >= endOffset) return;
          if (!synced) {
            if (type === MIDDLE || type === LAST) continue;
            synced = true;
          }
          switch (type) {
            case FULL:
              if (partsLen) throw new Error(`leveldb log ${file}: FULL record inside a fragmented record at ${physStart}`);
              yield { data: payload.slice(), offset: physStart, next: Math.min(nextPos, size) };
              break;
            case FIRST:
              if (partsLen) throw new Error(`leveldb log ${file}: FIRST record inside a fragmented record at ${physStart}`);
              parts = [payload.slice()];
              partsLen = payload.length || 1;
              recordOffset = physStart;
              break;
            case MIDDLE:
              if (!partsLen) throw new Error(`leveldb log ${file}: MIDDLE record without FIRST at ${physStart}`);
              parts.push(payload.slice());
              break;
            case LAST: {
              if (!partsLen) throw new Error(`leveldb log ${file}: LAST record without FIRST at ${physStart}`);
              parts.push(payload.slice());
              let total = 0;
              for (const x of parts) total += x.length;
              const data = new Uint8Array(total);
              let o = 0;
              for (const x of parts) {
                data.set(x, o);
                o += x.length;
              }
              parts = [];
              partsLen = 0;
              yield { data, offset: recordOffset, next: Math.min(nextPos, size) };
              break;
            }
            default:
              throw new Error(`leveldb log ${file}: unknown record type ${type} at ${physStart}`);
          }
        }
      }
      blockStart += got;
    }
    if (partsLen) throw new Error(`leveldb log ${file}: file ends inside a fragmented record`);
  } finally {
    await fh.close();
  }
}
