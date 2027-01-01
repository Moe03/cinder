// What a cinder backup keeps beyond the Firestore export itself, in a `cinder/` folder next to it (Cloud Firestore and
// the emulator ignore it on import, as they ignore cinder-backup.json):
//
//   cinder/document-times.ndjson.gz    [path, createMicros, updateMicros] per document, in backup order
//   cinder/auth/<table>.ndjson.gz      auth users: rows of "user", account, "twoFactor" and cinder_mfa_factor
//   cinder/storage-objects.ndjson.gz   storage object metadata (with --storage-metadata): key, size, content type,
//                                      cache control, custom metadata, hashes, generations; never the bytes
//
// Every file is gzip-compressed newline-delimited JSON. The auth files hold password hashes, second-factor secrets
// and OAuth tokens: keep the backup folder as private as the database itself.

import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip, createGzip } from "node:zlib";
import type { Pool, PoolClient } from "pg";
import type { DocSource, ReadItem, ShardDescriptor } from "@cinderdb/backfill/types";

export const EXTRAS_DIR = "cinder";
export const TIMES_FILE = join(EXTRAS_DIR, "document-times.ndjson.gz");
export const AUTH_DIR = join(EXTRAS_DIR, "auth");
export const STORAGE_FILE = join(EXTRAS_DIR, "storage-objects.ndjson.gz");

/** Auth tables a backup keeps, parents first. Sessions, verification codes and signing keys are not kept. */
export const AUTH_TABLES = ["user", "account", "twoFactor", "cinder_mfa_factor"] as const;

/** A gzip-compressed NDJSON file, written line by line with backpressure. */
export class NdjsonWriter {
  private readonly gz = createGzip();
  private readonly done: Promise<void>;
  lines = 0;

  private constructor(file: string) {
    const out = createWriteStream(file);
    this.gz.pipe(out);
    this.done = new Promise((res, rej) => {
      out.on("finish", () => res());
      out.on("error", rej);
      this.gz.on("error", rej);
    });
  }

  static async create(file: string): Promise<NdjsonWriter> {
    await mkdir(dirname(file), { recursive: true });
    return new NdjsonWriter(file);
  }

  async write(value: unknown): Promise<void> {
    this.lines++;
    if (!this.gz.write(JSON.stringify(value) + "\n")) await new Promise<void>((r) => this.gz.once("drain", () => r()));
  }

  async close(): Promise<void> {
    this.gz.end();
    await this.done;
  }
}

export async function* readNdjson<T = unknown>(file: string): AsyncGenerator<T> {
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of lines) if (line) yield JSON.parse(line) as T;
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

async function tableExists(q: Pool | PoolClient, table: string): Promise<boolean> {
  const r = await q.query(`select to_regclass($1) is not null as ok`, [ident(table)]);
  return !!r.rows[0].ok;
}

/** Whether the auth tables are in this database (the auth role, or `cinder db migrate` with auth, created them). */
export function hasAuthTables(q: Pool | PoolClient): Promise<boolean> {
  return tableExists(q, "user");
}

/**
 * Writes the auth tables to <dir>/cinder/auth, read through `c` (in the caller's snapshot transaction when the auth
 * tables share the documents' database). Returns rows per table.
 */
export async function backupAuth(c: PoolClient, dir: string, batch = 2000): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of AUTH_TABLES) {
    if (!(await tableExists(c, table))) continue;
    const w = await NdjsonWriter.create(join(dir, AUTH_DIR, `${table}.ndjson.gz`));
    const cursor = `cinder_backup_auth_${table.toLowerCase()}`;
    await c.query(`declare ${cursor} no scroll cursor for select row_to_json(t) as r from ${ident(table)} t order by t.id`);
    for (;;) {
      const r = await c.query(`fetch ${batch} from ${cursor}`);
      for (const row of r.rows) await w.write(row.r);
      if (r.rows.length < batch) break;
    }
    await c.query(`close ${cursor}`);
    await w.close();
    counts[table] = w.lines;
  }
  return counts;
}

/**
 * Loads <dir>/cinder/auth into the auth tables (which must exist: `cinder db migrate`). Without `merge` the user
 * table must be empty; with it, users already there (same id) are left as they are. One transaction.
 */
export async function restoreAuth(pool: Pool, dir: string, merge: boolean, batch = 500): Promise<Record<string, number>> {
  const base = join(dir, AUTH_DIR);
  if (!existsSync(base)) return {};
  if (!(await hasAuthTables(pool))) throw new Error('restore: the backup has auth users but this database has no auth tables; run `cinder db migrate` with the auth role (BETTER_AUTH_SECRET set) first, or pass --no-auth');
  const c = await pool.connect();
  const counts: Record<string, number> = {};
  try {
    await c.query("begin");
    if (!merge) {
      const n = await c.query(`select exists(select 1 from "user") as any`);
      if (n.rows[0].any) throw new Error('restore: the auth "user" table already has users; restore into an empty database, or pass merge');
    }
    for (const table of AUTH_TABLES) {
      const file = join(base, `${table}.ndjson.gz`);
      if (!existsSync(file)) continue;
      if (!(await tableExists(c, table))) throw new Error(`restore: the backup has auth table ${table}, this database does not; run \`cinder db migrate\` first`);
      let rows: unknown[] = [];
      let written = 0;
      const flush = async () => {
        if (!rows.length) return;
        const r = await c.query(
          `insert into ${ident(table)} select * from json_populate_recordset(null::${ident(table)}, $1::json) on conflict do nothing`,
          [JSON.stringify(rows)]
        );
        written += r.rowCount ?? 0;
        rows = [];
      };
      for await (const row of readNdjson(file)) {
        rows.push(row);
        if (rows.length >= batch) await flush();
      }
      await flush();
      counts[table] = written;
    }
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  return counts;
}

/** Reads <dir>/cinder/document-times into a map (path -> [create, update] microseconds); null if the backup has none. */
export async function readDocumentTimes(dir: string): Promise<Map<string, [number, number]> | null> {
  const file = join(dir, TIMES_FILE);
  if (!existsSync(file)) return null;
  const times = new Map<string, [number, number]>();
  for await (const [path, cre, upd] of readNdjson<[string, number, number]>(file)) times.set(path, [cre, upd]);
  return times;
}

/** A document source that adds the backed-up create and update times to every document it reads. */
export class TimedSource implements DocSource {
  readonly kind: DocSource["kind"];

  constructor(
    private readonly inner: DocSource,
    private readonly times: Map<string, [number, number]>
  ) {
    this.kind = inner.kind;
  }

  listShards(): Promise<ShardDescriptor[]> {
    return this.inner.listShards();
  }

  async *readShard(shard: ShardDescriptor, resumeCursor: string | null): AsyncGenerator<ReadItem> {
    for await (const item of this.inner.readShard(shard, resumeCursor)) {
      const t = this.times.get(item.doc.path);
      yield t ? { ...item, doc: { ...item.doc, createMicros: t[0], updateMicros: t[1] } } : item;
    }
  }

  snapshotMicros(): Promise<number | undefined> {
    return this.inner.snapshotMicros?.() ?? Promise.resolve(undefined);
  }

  close(): Promise<void> {
    return this.inner.close?.() ?? Promise.resolve();
  }
}

/** The part of a storage adapter (@cinderdb/storage StorageAdapter) a backup of object metadata uses. */
export interface StorageMetadataAdapter {
  readonly kind: string;
  list(opts: { prefix?: string; maxResults?: number; pageToken?: string }): Promise<{ items: StoredObject[]; nextPageToken?: string }>;
  head(key: string): Promise<StoredObject | null>;
  copy(src: string, dst: string, replace?: Record<string, unknown>): Promise<void>;
}

export interface StoredObject {
  key: string;
  size: number;
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  metadata?: Record<string, string>;
  created?: Date | string;
  updated?: Date | string;
  md5Hash?: string;
  crc32c?: string;
  generation?: string;
  metageneration?: string;
}

const META_FIELDS = ["contentType", "cacheControl", "contentDisposition", "contentEncoding", "contentLanguage"] as const;

/** Writes every object's metadata (never its bytes) to <dir>/cinder/storage-objects. Returns the object count. */
export async function backupStorageMetadata(adapter: StorageMetadataAdapter, dir: string): Promise<number> {
  const w = await NdjsonWriter.create(join(dir, STORAGE_FILE));
  let pageToken: string | undefined;
  do {
    const page = await adapter.list({ maxResults: 1000, pageToken });
    for (const o of page.items) {
      await w.write({
        key: o.key,
        size: o.size,
        ...Object.fromEntries(META_FIELDS.filter((f) => o[f] !== undefined).map((f) => [f, o[f]])),
        ...(o.metadata && Object.keys(o.metadata).length ? { metadata: o.metadata } : {}),
        ...(o.md5Hash ? { md5Hash: o.md5Hash } : {}),
        ...(o.crc32c ? { crc32c: o.crc32c } : {}),
        ...(o.generation ? { generation: o.generation } : {}),
        ...(o.metageneration ? { metageneration: o.metageneration } : {}),
        ...(o.created ? { created: new Date(o.created).toISOString() } : {}),
        ...(o.updated ? { updated: new Date(o.updated).toISOString() } : {}),
      });
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  await w.close();
  return w.lines;
}

export interface StorageMetadataRestore {
  /** Objects in the backup. */
  objects: number;
  /** Objects whose metadata was put back (it differed). */
  updated: number;
  /** Objects already carrying the backed-up metadata. */
  unchanged: number;
  /** Objects in the backup that the store does not have (copy their bytes first, then restore again). */
  missing: string[];
  /** Objects whose size differs from the backup's: left alone. */
  sizeMismatch: string[];
}

const sameMeta = (a: StoredObject, b: StoredObject) =>
  META_FIELDS.every((f) => (a[f] ?? undefined) === (b[f] ?? undefined)) && JSON.stringify(a.metadata ?? {}) === JSON.stringify(b.metadata ?? {});

/**
 * Puts the backed-up metadata back on objects the store already holds (the bytes are copied separately: the storage
 * directory or bucket). Objects whose metadata already matches are not touched.
 */
export async function restoreStorageMetadata(adapter: StorageMetadataAdapter, dir: string): Promise<StorageMetadataRestore | null> {
  const file = join(dir, STORAGE_FILE);
  if (!existsSync(file)) return null;
  const out: StorageMetadataRestore = { objects: 0, updated: 0, unchanged: 0, missing: [], sizeMismatch: [] };
  for await (const want of readNdjson<StoredObject>(file)) {
    out.objects++;
    const have = await adapter.head(want.key);
    if (!have) {
      out.missing.push(want.key);
      continue;
    }
    if (have.size !== want.size) {
      out.sizeMismatch.push(want.key);
      continue;
    }
    if (sameMeta(have, want)) {
      out.unchanged++;
      continue;
    }
    await adapter.copy(want.key, want.key, {
      ...Object.fromEntries(META_FIELDS.filter((f) => want[f] !== undefined).map((f) => [f, want[f]])),
      metadata: want.metadata ?? {},
      ...(want.crc32c ? { crc32c: want.crc32c } : {}),
      ...(have.generation ? { generation: have.generation } : {}),
      ...(have.metageneration ? { metageneration: String(Number(have.metageneration) + 1) } : {}),
    });
    out.updated++;
  }
  return out;
}
