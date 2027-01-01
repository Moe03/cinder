/**
 * Local filesystem adapter, for development and tests.
 *
 *   {root}/objects/<key>        the bytes, at the key's own path (easy to inspect)
 *   {root}/meta/<key>.json      content type, cache control, custom metadata, times, MD5
 *   {root}/tmp/                 writes land here first, then are renamed into place (atomic per object)
 *
 * Limits: a key and a longer key below it ("a" and "a/b") cannot both exist, and keys with empty segments
 * ("a//b", "a/") are refused. Single process per root is the expected use: writes to one key are serialised inside
 * the process (so preconditions are atomic there), but two processes writing one key race (last rename wins).
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, promises as fsp, type Stats } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StorageApiError, notFound } from "../errors.js";
import {
  checkPreconditions,
  paginate,
  putOptionsOf,
  sliceRange,
  type ByteRange,
  type DeleteOptions,
  type ListOptions,
  type ListResult,
  type ObjectInfo,
  type PutOptions,
  type StorageAdapter,
} from "./types.js";

export interface FsAdapterOptions {
  /** Directory that holds everything. Created on first write. */
  root: string;
  /** Base URL that serves `{root}/objects/` (a static server, or the dev handler), for `publicUrl()`. */
  publicBaseUrl?: string;
}

interface MetaFile {
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  metadata?: Record<string, string>;
  created?: string;
  updated?: string;
  md5Hash?: string;
  crc32c?: string;
  generation?: string;
  metageneration?: string;
}

export class FsAdapter implements StorageAdapter {
  readonly kind = "fs";
  readonly supportsCustomMetadata = true;
  readonly supportsContentDisposition = true;
  readonly supportsContentEncoding = true;
  readonly supportsGenerations = true;
  readonly supportsPreconditions = true;
  readonly root: string;
  /** Per-key write queue: writes, copies and deletes of one key run one at a time in this process. */
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly objectsDir: string;
  private readonly metaDir: string;
  private readonly tmpDir: string;

  constructor(private readonly opts: FsAdapterOptions) {
    if (!opts?.root) throw new Error("cinder storage: fs adapter needs a root directory");
    this.root = resolve(opts.root);
    this.objectsDir = join(this.root, "objects");
    this.metaDir = join(this.root, "meta");
    this.tmpDir = join(this.root, "tmp");
  }

  /** Validates a key and returns its object and metadata paths. Never escapes the root. */
  private paths(key: string): { obj: string; meta: string } {
    const segs = key.split("/");
    for (const s of segs) {
      if (s === "" || s === "." || s === ".." || s.includes("\0") || s.includes("\\")) {
        throw new StorageApiError(400, `cinder storage: the fs adapter cannot store key "${key}" (empty, "." or ".." segment)`);
      }
    }
    const obj = join(this.objectsDir, ...segs);
    const meta = join(this.metaDir, ...segs) + ".json";
    if (!obj.startsWith(this.objectsDir + sep) || !meta.startsWith(this.metaDir + sep)) {
      throw new StorageApiError(400, `cinder storage: key "${key}" escapes the fs root`);
    }
    return { obj, meta };
  }

  private async readMeta(path: string): Promise<MetaFile> {
    try {
      return JSON.parse(await fsp.readFile(path, "utf8")) as MetaFile;
    } catch (e: any) {
      if (e?.code === "ENOENT") return {};
      throw e;
    }
  }

  private info(key: string, st: Stats, m: MetaFile): ObjectInfo {
    return {
      key,
      size: st.size,
      contentType: m.contentType,
      cacheControl: m.cacheControl,
      contentDisposition: m.contentDisposition,
      contentEncoding: m.contentEncoding,
      contentLanguage: m.contentLanguage,
      metadata: m.metadata && Object.keys(m.metadata).length ? m.metadata : undefined,
      created: m.created ? new Date(m.created) : st.birthtime,
      updated: m.updated ? new Date(m.updated) : st.mtime,
      md5Hash: m.md5Hash,
      etag: m.md5Hash ? `"${Buffer.from(m.md5Hash, "base64").toString("hex")}"` : undefined,
      crc32c: m.crc32c,
      generation: m.generation,
      metageneration: m.generation ? (m.metageneration ?? "1") : undefined,
    };
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  private metaFor(prev: MetaFile, md5Hash: string, opts?: PutOptions): MetaFile {
    const now = new Date().toISOString();
    return {
      contentType: opts?.contentType || "application/octet-stream",
      cacheControl: opts?.cacheControl,
      contentDisposition: opts?.contentDisposition,
      contentEncoding: opts?.contentEncoding,
      contentLanguage: opts?.contentLanguage,
      metadata: opts?.metadata && Object.keys(opts.metadata).length ? opts.metadata : undefined,
      created: prev.created ?? now,
      updated: now,
      md5Hash,
      crc32c: opts?.crc32c,
      generation: opts?.generation,
      metageneration: opts?.generation ? (opts.metageneration ?? "1") : undefined,
    };
  }

  /** Current object of a key for precondition checks (null when missing). */
  private async current(key: string): Promise<ObjectInfo | null> {
    return this.head(key);
  }

  private async atomicWrite(path: string, data: Uint8Array | string): Promise<void> {
    await fsp.mkdir(this.tmpDir, { recursive: true });
    const tmp = join(this.tmpDir, `${process.pid}-${randomBytes(8).toString("hex")}`);
    await fsp.writeFile(tmp, data);
    try {
      await fsp.mkdir(dirname(path), { recursive: true });
      await fsp.rename(tmp, path);
    } catch (e: any) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      if (e?.code === "ENOTDIR" || e?.code === "EISDIR" || e?.code === "EEXIST") {
        throw new StorageApiError(409, `cinder storage: the fs adapter cannot store both a key and keys below it (${path})`);
      }
      throw e;
    }
  }

  async put(key: string, body: Uint8Array, opts?: PutOptions): Promise<void> {
    const p = this.paths(key);
    await this.withLock(key, async () => {
      if (opts?.preconditions) checkPreconditions(await this.current(key), opts.preconditions);
      const prev = await this.readMeta(p.meta);
      await this.atomicWrite(p.obj, body);
      await this.atomicWrite(p.meta, JSON.stringify(this.metaFor(prev, createHash("md5").update(body).digest("base64"), opts)));
    });
  }

  /** Streams into a temp file (MD5 computed on the way), then renames it into place: constant memory at any size. */
  async putStream(key: string, source: AsyncIterable<Uint8Array>, opts?: PutOptions): Promise<void> {
    const p = this.paths(key);
    await fsp.mkdir(this.tmpDir, { recursive: true });
    const tmp = join(this.tmpDir, `${process.pid}-${randomBytes(8).toString("hex")}`);
    const md5 = createHash("md5");
    try {
      const hashed = (async function* () {
        for await (const chunk of source) {
          md5.update(chunk);
          yield chunk;
        }
      })();
      // pipeline: backpressure, and the file stream is closed whether the source ends or throws.
      await pipeline(Readable.from(hashed, { objectMode: false }), createWriteStream(tmp));
      await this.withLock(key, async () => {
        if (opts?.preconditions) checkPreconditions(await this.current(key), opts.preconditions);
        const prev = await this.readMeta(p.meta);
        try {
          await fsp.mkdir(dirname(p.obj), { recursive: true });
          await fsp.rename(tmp, p.obj);
        } catch (e: any) {
          if (e?.code === "ENOTDIR" || e?.code === "EISDIR" || e?.code === "EEXIST") {
            throw new StorageApiError(409, `cinder storage: the fs adapter cannot store both a key and keys below it (${p.obj})`);
          }
          throw e;
        }
        await this.atomicWrite(p.meta, JSON.stringify(this.metaFor(prev, md5.digest("base64"), opts)));
      });
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private async stat(path: string): Promise<Stats | null> {
    try {
      const st = await fsp.stat(path);
      return st.isFile() ? st : null;
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
      throw e;
    }
  }

  async get(key: string, range?: ByteRange) {
    const p = this.paths(key);
    let body: Uint8Array;
    try {
      body = new Uint8Array(await fsp.readFile(p.obj));
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR" || e?.code === "EISDIR") return null;
      throw e;
    }
    const st = await this.stat(p.obj);
    if (!st) return null;
    return { body: sliceRange(body, range), info: this.info(key, st, await this.readMeta(p.meta)) };
  }

  async getStream(key: string, range?: ByteRange) {
    const p = this.paths(key);
    const st = await this.stat(p.obj);
    if (!st) return null;
    const info = this.info(key, st, await this.readMeta(p.meta));
    const start = range?.start ?? 0;
    const end = range?.end === undefined ? st.size - 1 : Math.min(range.end, st.size - 1);
    if (st.size === 0 || start > end) return { stream: new Blob([]).stream(), info };
    const node = createReadStream(p.obj, { start, end });
    return { stream: Readable.toWeb(node) as unknown as ReadableStream<Uint8Array>, info };
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const p = this.paths(key);
    const st = await this.stat(p.obj);
    return st ? this.info(key, st, await this.readMeta(p.meta)) : null;
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(this.paths(key).obj)) !== null;
  }

  /** Removes now-empty folders up to (not including) `stop`. */
  private async prune(from: string, stop: string): Promise<void> {
    let d = from;
    while (d.startsWith(stop + sep)) {
      try {
        await fsp.rmdir(d);
      } catch {
        return;
      }
      d = dirname(d);
    }
  }

  async delete(key: string, opts?: DeleteOptions): Promise<void> {
    const p = this.paths(key);
    await this.withLock(key, async () => {
      if (opts?.preconditions) checkPreconditions(await this.current(key), opts.preconditions);
      await Promise.all([fsp.rm(p.obj, { force: true }), fsp.rm(p.meta, { force: true })]);
    });
    await Promise.allSettled([this.prune(dirname(p.obj), this.objectsDir), this.prune(dirname(p.meta), this.metaDir)]);
  }

  /** Every object under the deepest folder the prefix names. */
  private async walk(prefix: string): Promise<ObjectInfo[]> {
    const startRel = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
    const out: ObjectInfo[] = [];
    const visit = async (rel: string): Promise<void> => {
      const abs = rel ? join(this.objectsDir, ...rel.split("/")) : this.objectsDir;
      let entries;
      try {
        entries = await fsp.readdir(abs, { withFileTypes: true });
      } catch (e: any) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return;
        throw e;
      }
      const subdirs: Promise<void>[] = [];
      const files: Promise<void>[] = [];
      for (const ent of entries) {
        const childKey = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          const d = `${childKey}/`;
          if (d.startsWith(prefix) || prefix.startsWith(d)) subdirs.push(visit(childKey));
        } else if (ent.isFile() && childKey.startsWith(prefix)) {
          files.push(
            (async () => {
              const info = await this.head(childKey);
              if (info) out.push(info);
            })()
          );
        }
      }
      const results = await Promise.allSettled([...files, ...subdirs]);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    };
    await visit(startRel);
    return out;
  }

  async list(opts: ListOptions): Promise<ListResult> {
    return paginate(await this.walk(opts.prefix ?? ""), opts);
  }

  async copy(src: string, dst: string, replace?: PutOptions): Promise<void> {
    const got = await this.getStream(src);
    if (!got) throw notFound("fs", src);
    await this.putStream(dst, got.stream as unknown as AsyncIterable<Uint8Array>, replace ?? putOptionsOf(got.info));
  }

  publicUrl(key: string): string | null {
    if (!this.opts.publicBaseUrl) return null;
    return `${this.opts.publicBaseUrl.replace(/\/+$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }
}

export function fsAdapter(opts: FsAdapterOptions): FsAdapter {
  return new FsAdapter(opts);
}
