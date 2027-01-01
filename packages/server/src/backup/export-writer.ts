// Writes a folder in the layout of a Firestore managed export (`gcloud firestore export`), so a Cinder backup can be
// imported into Cloud Firestore or the Firestore emulator, and read back by `cinder-backfill load --export`.
//
//   <dir>/<name>.overall_export_metadata                                   LevelDB log: version record, then the kinds
//   <dir>/all_namespaces/all_kinds/all_namespaces_all_kinds.export_metadata   protobuf: name, start/end time, files
//   <dir>/all_namespaces/all_kinds/output-0 ... output-N                    LevelDB logs of EntityProto records
//   <dir>/cinder-backup.json                                               Cinder's own summary (ignored by Google)
//
// <name> is the folder's own name, as in a managed export. The metadata files carry the same fields, in the same
// order, as the Firestore emulator's export writes them.

import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Encoded } from "@cinderdb/core";
import { appForProject, encodeEntity } from "./entity";
import { LogEncoder, LogFileWriter } from "./leveldb-writer";
import { ProtoWriter } from "./proto";

export const KIND_DIR = join("all_namespaces", "all_kinds");
export const KIND_METADATA = "all_namespaces_all_kinds.export_metadata";
export const SUMMARY_FILE = "cinder-backup.json";

export interface ExportWriterOptions {
  /** Firestore project id that reference values name (default "cinder"). */
  projectId?: string;
  /** Start a new output file once the current one passes this size (default 128 MiB). */
  maxFileBytes?: number;
}

export class ExportWriter {
  readonly dir: string;
  readonly name: string;
  private readonly app: string;
  private readonly maxFileBytes: number;
  private current: LogFileWriter | null = null;
  private readonly files: string[] = [];
  private bytes = 0;
  documents = 0;

  private constructor(dir: string, opts: ExportWriterOptions) {
    this.dir = dir;
    this.name = basename(dir);
    this.app = appForProject(opts.projectId ?? "cinder");
    this.maxFileBytes = opts.maxFileBytes ?? 128 << 20;
  }

  /** Creates the folder. It must not exist yet, or be empty. */
  static async create(dir: string, opts: ExportWriterOptions = {}): Promise<ExportWriter> {
    await mkdir(dir, { recursive: true });
    const existing = await readdir(dir);
    if (existing.length) throw new Error(`backup: ${dir} is not empty`);
    await mkdir(join(dir, KIND_DIR), { recursive: true });
    return new ExportWriter(dir, opts);
  }

  async add(path: string, data: Record<string, Encoded>): Promise<void> {
    const record = encodeEntity(path, data, { app: this.app });
    if (!this.current || (this.current.size > 0 && this.current.size + record.length > this.maxFileBytes)) await this.rotate();
    await this.current!.add(record);
    this.documents++;
  }

  private async rotate(): Promise<void> {
    if (this.current) {
      this.bytes += this.current.size;
      await this.current.close();
    }
    const file = `output-${this.files.length}`;
    this.files.push(file);
    this.current = await LogFileWriter.create(join(this.dir, KIND_DIR, file));
  }

  /** Closes the last output file and writes the metadata files. */
  async finish(startMicros: number, endMicros: number, summary: Record<string, unknown>): Promise<{ files: string[]; bytes: number }> {
    if (!this.current) await this.rotate(); // an empty backup still has output-0, as an empty export does
    this.bytes += this.current!.size;
    await this.current!.close();
    this.current = null;

    const kind = new ProtoWriter(128);
    const head = new ProtoWriter(64).stringField(1, this.name).int64Field(2, startMicros).int64Field(3, endMicros).finish();
    kind.bytesField(1, head);
    for (const f of this.files) kind.bytesField(2, new ProtoWriter(32).stringField(1, "").stringField(2, f).finish());
    await writeFile(join(this.dir, KIND_DIR, KIND_METADATA), kind.finish());

    const entry = new ProtoWriter(128)
      .bytesField(1, new ProtoWriter(8).varintField(1, 2).varintField(3, 3).finish())
      .stringField(2, `all_namespaces/all_kinds/${KIND_METADATA}`)
      .varintField(3, 3)
      .varintField(4, this.bytes)
      .finish();
    const overall = new LogEncoder();
    overall.add(new TextEncoder().encode("3"));
    overall.add(new ProtoWriter(160).bytesField(1, entry).finish());
    await writeFile(join(this.dir, `${this.name}.overall_export_metadata`), overall.take());

    await writeFile(join(this.dir, SUMMARY_FILE), JSON.stringify({ format: "firestore-export", ...summary, documents: this.documents, files: this.files.length, bytes: this.bytes }, null, 2) + "\n");
    return { files: this.files.map((f) => join(KIND_DIR, f)), bytes: this.bytes };
  }
}
