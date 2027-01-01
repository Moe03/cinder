// Reader for a Firestore managed export (`gcloud firestore export gs://bucket/folder`) copied to local disk.
//
// Layout of an export folder:
//   <folder>/<folder>.overall_export_metadata
//   <folder>/all_namespaces/all_kinds/all_namespaces_all_kinds.export_metadata
//   <folder>/all_namespaces/all_kinds/output-0 ... output-N           (full export)
//   <folder>/all_namespaces/kind_<collectionId>/output-N               (export with --collection-ids)
// Every output file is a LevelDB log whose records are proto1 EntityProto messages (see entity.ts).
// The emulator's export endpoint writes the same format, which is what the tests use.
//
// Each output file is one shard; the resume cursor is the byte offset of the next record.
// Export records carry no create/update times; documents get the export start time from the
// export metadata (override with `snapshotTime`), and tail.ts later brings in anything newer.
//
// Copy an export to the server with: gsutil -m cp -r gs://bucket/folder /data/exports/
// (on the target server; this module never talks to Google).

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { BLOCK_SIZE, readLogRecords } from "./leveldb-log";
import { decodeEntity, type DecodeStats } from "./entity";
import { ProtoReader, WIRE_BYTES, WIRE_VARINT } from "./protobuf";
import type { DocSource, ReadItem, ShardDescriptor, SourceDoc } from "./types";

export interface ExportSourceOptions {
  /** Export start time to stamp documents with (ISO string or Date). Default: read from the export metadata. */
  snapshotTime?: string | Date;
  /** Verify crc32c of every record (default true). */
  verifyCrc?: boolean;
  /**
   * Split output files larger than this into block-aligned byte ranges so one big file is read in
   * parallel (default 64 MiB). Ranges resynchronise on the first record that starts in them.
   */
  splitBytes?: number;
}

async function findOutputFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    const entries = await readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (/^output-\d+$/.test(e.name)) out.push(p);
    }
  }
  await walk(dir);
  const num = (p: string) => Number(p.slice(p.lastIndexOf("-") + 1));
  return out.sort((a, b) => {
    const da = a.slice(0, a.lastIndexOf("/"));
    const db = b.slice(0, b.lastIndexOf("/"));
    return da < db ? -1 : da > db ? 1 : num(a) - num(b);
  });
}

async function findMetadataFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith(".export_metadata") && !e.name.endsWith(".overall_export_metadata")) out.push(p);
    }
  }
  await walk(dir);
  return out;
}

/**
 * Per-kind metadata is a plain protobuf: 1 { 1 name | 2 start micros | 3 end micros } | 2 { files }.
 * Returns the earliest start time found, in microseconds.
 */
export async function readExportStartMicros(dir: string): Promise<number | undefined> {
  let best: number | undefined;
  for (const f of await findMetadataFiles(dir)) {
    try {
      const buf = new Uint8Array(await readFile(f));
      const r = new ProtoReader(buf);
      while (!r.eof()) {
        const tag = r.varint();
        if (tag >>> 3 === 1 && (tag & 7) === WIRE_BYTES) {
          const [s, e] = r.span();
          const m = new ProtoReader(buf, s, e);
          while (!m.eof()) {
            const t = m.varint();
            if (t >>> 3 === 2 && (t & 7) === WIRE_VARINT) {
              const us = m.varint();
              // sanity: between 2017 and 2100
              if (us > 1.48e15 && us < 4.1e15 && (best === undefined || us < best)) best = us;
            } else m.skip(t & 7, t >>> 3);
          }
        } else r.skip(tag & 7, tag >>> 3);
      }
    } catch {
      // unreadable metadata: fall back to the explicit snapshotTime option
    }
  }
  return best;
}

export class ExportSource implements DocSource {
  readonly kind = "export" as const;
  readonly stats: DecodeStats & { records: number } = { lossyIntegers: 0, records: 0 };

  constructor(
    readonly dir: string,
    readonly opts: ExportSourceOptions = {}
  ) {}

  async listShards(): Promise<ShardDescriptor[]> {
    const files = await findOutputFiles(this.dir);
    if (!files.length) throw new Error(`no output-* files under ${this.dir}`);
    const split = Math.max(BLOCK_SIZE, Math.floor((this.opts.splitBytes ?? 64 * 1024 * 1024) / BLOCK_SIZE) * BLOCK_SIZE);
    const shards: ShardDescriptor[] = [];
    for (const f of files) {
      const rel = relative(this.dir, f);
      const size = (await stat(f)).size;
      for (let start = 0; start < size || start === 0; start += split) {
        const end = Math.min(size, start + split);
        shards.push({ id: `${rel}#${start}`, file: rel, start, end, size: end - start });
        if (end >= size) break;
      }
    }
    return shards;
  }

  async snapshotMicros(): Promise<number | undefined> {
    if (this.opts.snapshotTime !== undefined) {
      const ms = new Date(this.opts.snapshotTime).getTime();
      if (!Number.isFinite(ms)) throw new Error(`invalid snapshotTime ${String(this.opts.snapshotTime)}`);
      return ms * 1000;
    }
    return readExportStartMicros(this.dir);
  }

  async *readShard(shard: ShardDescriptor, resumeCursor: string | null): AsyncGenerator<ReadItem> {
    const file = join(this.dir, String(shard.file));
    const start = Number(shard.start);
    const end = Number(shard.end);
    const startOffset = resumeCursor ? Number(resumeCursor) : start;
    // Ranges start at block boundaries; the very first range of a file and resume points are record starts.
    const resync = !resumeCursor && start > 0;
    for await (const rec of readLogRecords(file, { startOffset, endOffset: end, resync, verifyCrc: this.opts.verifyCrc })) {
      let doc: SourceDoc;
      try {
        doc = decodeEntity(rec.data, this.stats);
      } catch (e) {
        throw new Error(`${shard.id} @${rec.offset}: ${(e as Error).message}`);
      }
      if (!doc.path) throw new Error(`${shard.id} @${rec.offset}: record without a key`);
      this.stats.records++;
      yield { doc, cursor: String(rec.next) };
    }
  }
}

/** Convenience: every document of an export, file by file. */
export async function* readExport(dir: string, opts: ExportSourceOptions = {}): AsyncGenerator<SourceDoc> {
  const src = new ExportSource(dir, opts);
  for (const shard of await src.listShards()) {
    for await (const item of src.readShard(shard, null)) yield item.doc;
  }
}
