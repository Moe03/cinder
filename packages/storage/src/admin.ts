/**
 * Server-side API shaped like `@google-cloud/storage` and `firebase-admin/storage`, on a pluggable backend.
 *
 *   import { Storage } from "@google-cloud/storage"        ->  import { Storage } from "@cinderdb/storage/admin"
 *   import { getStorage } from "firebase-admin/storage"    ->  import { getStorage } from "@cinderdb/storage/admin"
 *
 * Covered: Storage.bucket, Bucket.{file, upload, getFiles, deleteFiles, exists},
 * File.{save, download, exists, delete, getSignedUrl (read), createWriteStream, createReadStream, makePublic,
 * makePrivate, isPublic, publicUrl, getMetadata, setMetadata, copy, move, rename}, and getDownloadURL(file).
 * Promise results use the Cloud Storage tuple shapes (`[buffer]`, `[exists]`, `[url]`, `[metadata]`,
 * `[files, nextQuery, apiResponse]`), and the callback forms work too.
 */
import { promises as fsp } from "node:fs";
import { basename } from "node:path";
import { Readable, Writable } from "node:stream";
import type { ObjectInfo, Preconditions, PutOptions, StorageAdapter } from "./adapters/types.js";
import {
  assertPreconditionsSupported,
  checkPreconditions,
  collect,
  generationOf,
  hasPreconditions,
  metagenerationOf,
  paginate,
  putOptionsOf,
} from "./adapters/types.js";
import { crc32c, crc32cToBase64 } from "./crc32c.js";
import { StorageApiError, notFound, notSupported } from "./errors.js";
import { deliverEvent, newGeneration, objectData, type StorageEventKind, type StorageObjectData } from "./events.js";
import { globToRegExp, globLiteralPrefix } from "./glob.js";
import {
  DEFAULT_DOWNLOAD_URL_TTL_SEC,
  DEFAULT_UPLOAD_STAGING_PREFIX,
  resolveBucket,
  validateOptions,
  type ResolvedBucket,
  type StorageOptions,
  type UrlSigner,
} from "./options.js";
import { encodeKeyPath, expiresToUnixSeconds, guessContentType, joinPrefix, normalizeKey, stripPrefix } from "./paths.js";
import { capabilityKey, nameFromCapabilityKey } from "./signing.js";

export type { StorageOptions, UrlSigner, ResolvedBucket, WriteUrlRequest, WriteUrlSigner } from "./options.js";
export type { Preconditions } from "./adapters/types.js";
export { StorageApiError } from "./errors.js";

type Callback<T> = (err: Error | null, ...rest: any[]) => T;

/** Resolve `p` into `cb` when given (callback style), always also return the promise. */
function withCallback<T extends any[]>(p: Promise<T>, cb?: Callback<unknown>): Promise<T> {
  if (typeof cb !== "function") return p;
  p.then(
    (vals) => {
      try {
        cb(null, ...vals);
      } catch (e) {
        console.error("[cinder storage] callback threw:", e);
      }
    },
    (err) => {
      try {
        cb(err);
      } catch (e) {
        console.error("[cinder storage] callback threw:", e);
      }
    }
  );
  // The caller chose callbacks; do not leave an unhandled rejection behind.
  return p.catch(() => [] as unknown as T);
}

export interface FileMetadata {
  name: string;
  bucket: string;
  size?: string;
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  metadata?: Record<string, string>;
  timeCreated?: string;
  updated?: string;
  etag?: string;
  md5Hash?: string;
  /** Base64 big-endian CRC-32C, Cloud Storage style. */
  crc32c?: string;
  /** Decimal string; the generation of the live object. */
  generation?: string;
  /** Decimal string; starts at "1" and goes up with each metadata update. */
  metageneration?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  /** Upper-case hex SHA-256, on backends that report it (Bunny). */
  checksumSha256?: string;
  [key: string]: unknown;
}

export interface SaveOptions {
  contentType?: string;
  metadata?: {
    contentType?: string;
    cacheControl?: string;
    contentDisposition?: string;
    contentEncoding?: string;
    contentLanguage?: string;
    metadata?: Record<string, string>;
    [k: string]: unknown;
  };
  /** Write preconditions, e.g. `{ ifGenerationMatch: 0 }` to create only. The flat `ifGenerationMatch` form works too. */
  preconditionOpts?: Preconditions;
  ifGenerationMatch?: number | string;
  ifGenerationNotMatch?: number | string;
  ifMetagenerationMatch?: number | string;
  ifMetagenerationNotMatch?: number | string;
  /** Accepted for compatibility: saves are single writes, write streams always stream. */
  resumable?: boolean;
  /** Accepted for compatibility; objects are stored uncompressed. */
  gzip?: boolean | "auto";
  /** Store the object at its public key (Cloud Storage predefinedAcl publicRead). */
  public?: boolean;
  private?: boolean;
  validation?: unknown;
  [k: string]: unknown;
}

export interface GetSignedUrlConfig {
  action: "read" | "write" | "delete" | "resumable";
  expires: number | string | Date;
  version?: "v2" | "v4";
  /** write / resumable: the Content-Type the upload must send. */
  contentType?: string;
  [k: string]: unknown;
}

export interface GetFilesOptions {
  prefix?: string;
  delimiter?: string;
  maxResults?: number;
  pageToken?: string;
  autoPaginate?: boolean;
  matchGlob?: string;
  [k: string]: unknown;
}

function toPutOptions(name: string, options?: SaveOptions): PutOptions {
  const md = options?.metadata ?? {};
  return {
    contentType: options?.contentType ?? md.contentType ?? guessContentType(name),
    cacheControl: md.cacheControl,
    contentDisposition: md.contentDisposition,
    contentEncoding: md.contentEncoding,
    contentLanguage: md.contentLanguage,
    metadata: md.metadata && Object.keys(md.metadata).length ? md.metadata : undefined,
  };
}

function toBuffer(data: string | Buffer | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

function isStorageOptions(o: unknown): o is StorageOptions {
  return !!o && typeof o === "object" && "adapter" in (o as object) && !!(o as StorageOptions).adapter;
}

// ---------------------------------------------------------------------------
// Default configuration (for the default `getStorage()` / `new Storage()`)
// ---------------------------------------------------------------------------

let defaultOptions: StorageOptions | null = null;
let defaultStorage: Storage | null = null;

/** Sets the options `getStorage()` and `new Storage()` (without cinder options) use. `null` clears them. */
export function configureStorage(options: StorageOptions | null): void {
  defaultOptions = options ? validateOptions(options) : null;
  defaultStorage = null;
}

function currentDefaultOptions(): StorageOptions {
  if (!defaultOptions) throw new Error("cinder storage: not configured (call configureStorage() or pass options to createStorage())");
  return defaultOptions;
}

export class Storage {
  private readonly own: StorageOptions | null;

  /** `new Storage()` / `new Storage({ keyFilename })` use the configured defaults; `new Storage({ adapter })` its own. */
  constructor(options?: StorageOptions | unknown) {
    this.own = isStorageOptions(options) ? validateOptions(options) : null;
  }

  get options(): StorageOptions {
    return this.own ?? currentDefaultOptions();
  }

  get adapter(): StorageAdapter {
    return this.options.adapter;
  }

  bucket(name?: string): Bucket {
    let n = name;
    if (n === undefined) {
      try {
        n = this.options.defaultBucket;
      } catch {
        n = undefined;
      }
    }
    return new Bucket(this, n ?? "(default)");
  }
}

/** A Storage with its own options. */
export function createStorage(options: StorageOptions): Storage {
  return new Storage(validateOptions(options));
}

/** firebase-admin/storage `getStorage(app?)`. The app is ignored; buckets come from `configureStorage()`. */
export function getStorage(_app?: unknown): Storage {
  if (!defaultStorage) defaultStorage = new Storage();
  return defaultStorage;
}

// ---------------------------------------------------------------------------
// Bucket
// ---------------------------------------------------------------------------

export class Bucket {
  readonly name: string;
  readonly storage: Storage;
  private _resolved: ResolvedBucket | null = null;

  constructor(storage: Storage, name: string) {
    this.storage = storage;
    this.name = name;
  }

  /** Resolved lazily so module-level `bucket(...)` calls do not need config at import time. */
  get resolved(): ResolvedBucket {
    if (!this._resolved) this._resolved = resolveBucket(this.storage.options, this.name);
    return this._resolved;
  }

  get adapter(): StorageAdapter {
    return this.storage.adapter;
  }

  private capabilitySecret(): string {
    const s = this.storage.options.capabilitySecret;
    if (!s) throw new Error(`cinder storage: capabilitySecret is not set (needed for private bucket "${this.resolved.bucket}")`);
    return s;
  }

  /** True when the object must not have a guessable URL (private bucket, not matched by publicPaths). */
  isPrivateObject(name: string): boolean {
    const re = this.storage.options.publicPaths;
    return this.resolved.private && !(re && re.test(normalizeKey(name)));
  }

  /** "<prefix><name>": where public objects live (and the plain URL points). */
  publicKey(name: string): string {
    return joinPrefix(this.resolved.prefix, normalizeKey(name));
  }

  /** Backend key new writes of an object go to: its capability key when private, else its public key. */
  zoneKey(name: string): string {
    return this.isPrivateObject(name)
      ? capabilityKey(this.capabilitySecret(), this.resolved.bucket, name, this.resolved.capPrefix)
      : this.publicKey(name);
  }

  /** Keys an existing object may be at, in lookup order (a private object may also have a public copy). */
  readKeys(name: string): string[] {
    return this.isPrivateObject(name) ? [this.zoneKey(name), this.publicKey(name)] : [this.publicKey(name)];
  }

  /** Plain URL of a backend key, or null when nothing serves the backend publicly. */
  urlForKey(key: string): string | null {
    const base = this.storage.options.publicBaseUrl;
    if (base) return `${base.replace(/\/+$/, "")}/${encodeKeyPath(key)}`;
    return this.adapter.publicUrl?.(key) ?? null;
  }

  /** The signer `getSignedUrl()` uses, or null. */
  signer(): UrlSigner | null {
    const o = this.storage.options;
    if (o.urlSigner) return o.urlSigner;
    const a = this.adapter;
    if (typeof a.signedUrl === "function") return (key, exp) => a.signedUrl!(key, exp);
    return null;
  }

  /** Whether objects at their public key are world-readable. */
  get publicRead(): boolean {
    const o = this.storage.options;
    if (o.publicRead !== undefined) return o.publicRead;
    return !this.signer() && this.urlForKey(this.resolved.prefix + "x") !== null;
  }

  file(name: string, options?: FileOptions): File {
    return new File(this, name, options);
  }

  /** Backend folder of resumable upload staging, which listings never show. */
  get stagingPrefix(): string {
    return this.storage.options.uploadStagingPrefix ?? DEFAULT_UPLOAD_STAGING_PREFIX;
  }

  /** Backend keys that are not objects of this bucket (staging, capability keys of another bucket layout). */
  private isInternalKey(key: string): boolean {
    return key.startsWith(this.stagingPrefix) || (this.resolved.capPrefix !== this.resolved.prefix && key.startsWith(this.resolved.capPrefix) && this.resolved.capPrefix.startsWith(this.resolved.prefix));
  }

  upload(
    pathString: string,
    options?: (SaveOptions & { destination?: string | File }) | Callback<unknown>,
    callback?: Callback<unknown>
  ): Promise<[File, FileMetadata]> {
    const opts = typeof options === "function" ? undefined : options;
    const cb = typeof options === "function" ? options : callback;
    const p = (async (): Promise<[File, FileMetadata]> => {
      const dest = opts?.destination;
      const file = dest instanceof File ? dest : this.file(dest ?? basename(pathString));
      const data = await fsp.readFile(pathString);
      await file.save(data, opts);
      return [file, file.metadata];
    })();
    return withCallback(p, cb);
  }

  getFiles(
    query?: GetFilesOptions | Callback<unknown>,
    callback?: Callback<unknown>
  ): Promise<[File[], GetFilesOptions | null, { prefixes: string[] }]> {
    const q = typeof query === "function" ? {} : query ?? {};
    const cb = typeof query === "function" ? query : callback;
    const p = (async (): Promise<[File[], GetFilesOptions | null, { prefixes: string[] }]> => {
      if (q.matchGlob) return this.getGlobFiles(q);
      const r = this.resolved;
      if (r.private) return this.getPrivateBucketFiles(q);
      const prefix = joinPrefix(r.prefix, q.prefix ?? "");
      const autoPaginate = q.autoPaginate !== false;
      const files: File[] = [];
      const prefixes: string[] = [];
      let pageToken = q.pageToken;
      for (;;) {
        const remaining = q.maxResults !== undefined ? q.maxResults - files.length : undefined;
        const res = await this.adapter.list({
          prefix: prefix || undefined,
          delimiter: q.delimiter,
          maxResults: remaining ?? (autoPaginate ? undefined : 1000),
          pageToken,
        });
        for (const item of res.items) {
          const name = stripPrefix(r.prefix, item.key);
          if (name === null || name === "" || this.isInternalKey(item.key)) continue;
          const f = this.file(name);
          f.applyInfo(item);
          files.push(f);
        }
        for (const pf of res.prefixes) {
          const name = stripPrefix(r.prefix, pf);
          if (name !== null && !this.isInternalKey(pf)) prefixes.push(name);
        }
        pageToken = res.nextPageToken;
        const full = q.maxResults !== undefined && files.length >= q.maxResults;
        if (!pageToken || !autoPaginate || full) break;
      }
      const nextQuery = pageToken && !autoPaginate ? { ...q, pageToken } : null;
      return [files, nextQuery, { prefixes }];
    })();
    return withCallback(p, cb);
  }

  /**
   * Listing for private buckets: capability keys (names recovered and checked against their token) merged with
   * objects at public keys, then Cloud Storage prefix / delimiter / paging semantics applied to the merged names.
   */
  private async getPrivateBucketFiles(q: GetFilesOptions): Promise<[File[], GetFilesOptions | null, { prefixes: string[] }]> {
    const r = this.resolved;
    const secret = this.capabilitySecret();
    const prefix = q.prefix ?? "";
    const dir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "";
    const [capRes, pubRes] = await Promise.allSettled([
      this.adapter.list({ prefix: r.capPrefix + dir || undefined }),
      this.adapter.list({ prefix: r.prefix + prefix || undefined }),
    ]);
    if (capRes.status === "rejected") throw capRes.reason;
    if (pubRes.status === "rejected") throw pubRes.reason;
    const byName = new Map<string, ObjectInfo>();
    for (const item of pubRes.value.items) {
      const name = stripPrefix(r.prefix, item.key);
      if (name && !this.isInternalKey(item.key)) byName.set(name, item);
    }
    for (const item of capRes.value.items) {
      const rel = stripPrefix(r.capPrefix, item.key);
      const name = rel ? nameFromCapabilityKey(rel, r.bucket, secret) : null;
      if (name && name.startsWith(prefix)) byName.set(name, item);
    }
    return this.pageNames(byName, q);
  }

  /**
   * Cloud Storage paging over a full name -> info map: delimiter folding, `maxResults` counting items and prefixes
   * together, page tokens that resume after the last entry (and every name below it when that was a prefix).
   */
  private pageNames(byName: Map<string, ObjectInfo>, q: GetFilesOptions): [File[], GetFilesOptions | null, { prefixes: string[] }] {
    const entries = [...byName.keys()].sort().map((key) => ({ key, size: 0 }) as ObjectInfo);
    const autoPaginate = q.autoPaginate !== false;
    const page = paginate(entries, {
      prefix: q.prefix,
      delimiter: q.delimiter,
      maxResults: q.maxResults,
      pageToken: q.pageToken,
    });
    const files = page.items.map((e) => {
      const f = this.file(e.key);
      f.applyInfo(byName.get(e.key)!);
      return f;
    });
    const nextQuery = page.nextPageToken && !autoPaginate ? { ...q, pageToken: page.nextPageToken } : null;
    return [files, nextQuery, { prefixes: page.prefixes }];
  }

  /**
   * `matchGlob` (Cloud Storage glob syntax: `*`, `**`, `?`, `[...]`, `{a,b}`): lists below the glob's literal prefix and
   * filters by name; paging and `maxResults` then apply to the matching names.
   */
  private async getGlobFiles(q: GetFilesOptions): Promise<[File[], GetFilesOptions | null, { prefixes: string[] }]> {
    const re = globToRegExp(q.matchGlob!);
    const literal = globLiteralPrefix(q.matchGlob!);
    const prefix = q.prefix ?? "";
    const narrowed = literal.startsWith(prefix) ? literal : prefix.startsWith(literal) ? prefix : null;
    if (narrowed === null) return [[], null, { prefixes: [] }];
    const [all] = await this.getFiles({ prefix: narrowed, autoPaginate: true });
    const byName = new Map<string, ObjectInfo>();
    for (const f of all) {
      if (!f.name.startsWith(prefix) || !re.test(f.name)) continue;
      byName.set(f.name, {
        key: f.name,
        size: Number(f.metadata.size ?? 0),
        contentType: f.metadata.contentType,
        cacheControl: f.metadata.cacheControl,
        contentDisposition: f.metadata.contentDisposition,
        contentEncoding: f.metadata.contentEncoding,
        contentLanguage: f.metadata.contentLanguage,
        metadata: f.metadata.metadata,
        created: f.metadata.timeCreated ? new Date(f.metadata.timeCreated) : undefined,
        updated: f.metadata.updated ? new Date(f.metadata.updated) : undefined,
        etag: f.metadata.etag,
        md5Hash: f.metadata.md5Hash,
        crc32c: f.metadata.crc32c,
        generation: f.metadata.generation,
        metageneration: f.metadata.metageneration,
      });
    }
    const [files, next, info] = this.pageNames(byName, { ...q, matchGlob: undefined });
    // The next page is the same glob listing from the page token on, not a plain listing.
    return [files, next ? { ...next, matchGlob: q.matchGlob } : null, info];
  }

  async deleteFiles(query?: GetFilesOptions & { force?: boolean }): Promise<void> {
    const [files] = await this.getFiles({ ...query, autoPaginate: true });
    const results = await Promise.allSettled(files.map((f) => f.delete({ ignoreNotFound: true })));
    const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
    if (errors.length && !query?.force) {
      const err = new StorageApiError(500, `cinder storage: ${errors.length} of ${files.length} deletes failed`);
      (err as any).errors = errors;
      throw err;
    }
  }

  /** Buckets are folders, so an allowed bucket always exists. Checks that the backend answers. */
  async exists(): Promise<[boolean]> {
    await this.adapter.list({ prefix: this.resolved.prefix || undefined, maxResults: 1 });
    return [true];
  }

  /** Best-effort cache purge of one backend key so overwrites and deletes are not served stale. */
  async purge(key: string): Promise<void> {
    if (!this.adapter.purge) return;
    try {
      await this.adapter.purge(key);
    } catch (e) {
      console.warn(`[cinder storage] purge of ${key} failed:`, e);
    }
  }
}

// ---------------------------------------------------------------------------
// File
// ---------------------------------------------------------------------------

export interface FileOptions {
  /** Address one generation: reads of any other live generation answer 404 (there is no object versioning). */
  generation?: number | string;
  /** Preconditions applied to every write and delete of this File object (Cloud Storage instancePreconditionOpts). */
  preconditionOpts?: Preconditions;
  [k: string]: unknown;
}

/** Writes accepted by `File.writeFrom` (save, write streams, resumable upload assembly). */
export interface WriteFromOptions extends SaveOptions {
  /** CRC-32C (base64) the bytes must have. A stream that does not match is aborted with a 400 and nothing is stored. */
  crc32c?: string;
}

const PRECONDITION_KEYS = ["ifGenerationMatch", "ifGenerationNotMatch", "ifMetagenerationMatch", "ifMetagenerationNotMatch"] as const;

/** Preconditions from Cloud Storage option shapes: `{ preconditionOpts: {...} }` and the flat `{ ifGenerationMatch }`. */
function preconditionsOf(...sources: (Record<string, any> | undefined | null)[]): Preconditions | undefined {
  const out: Preconditions = {};
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const from of [src, src.preconditionOpts]) {
      if (!from || typeof from !== "object") continue;
      for (const k of PRECONDITION_KEYS) if (from[k] !== undefined && from[k] !== null) out[k] = from[k];
    }
  }
  return hasPreconditions(out) ? out : undefined;
}

function checkCustomMetadataKeys(md: Record<string, unknown> | undefined): void {
  for (const k of Object.keys(md ?? {})) {
    if (k.toLowerCase().startsWith("x-cinder-")) throw new StorageApiError(400, `cinder storage: custom metadata keys starting with "x-cinder-" are reserved (${k})`);
  }
}

export class File {
  readonly bucket: Bucket;
  name: string;
  metadata: FileMetadata;
  /** Set by `bucket.file(name, { generation })`. */
  generation?: string;
  instancePreconditionOpts?: Preconditions;

  constructor(bucket: Bucket, name: string, options?: FileOptions) {
    this.bucket = bucket;
    this.name = normalizeKey(name);
    this.metadata = { name: this.name, bucket: bucket.name };
    if (options?.generation !== undefined && options.generation !== null) this.generation = String(options.generation);
    this.instancePreconditionOpts = preconditionsOf(options?.preconditionOpts);
  }

  /** Key new writes go to. */
  get key(): string {
    return this.bucket.zoneKey(this.name);
  }

  private get adapter(): StorageAdapter {
    return this.bucket.adapter;
  }

  /** Whether `info` is the generation this File addresses (always, unless it was created with one). */
  private isAddressed(info: ObjectInfo): boolean {
    return this.generation === undefined || generationOf(info) === this.generation;
  }

  /** First key the object exists at, or null. */
  private async locate(): Promise<{ key: string; info: ObjectInfo } | null> {
    for (const k of this.bucket.readKeys(this.name)) {
      const info = await this.adapter.head(k);
      if (info) return this.isAddressed(info) ? { key: k, info } : null;
    }
    return null;
  }

  /**
   * Key the object is served from: the first existing read key, else the write key. If a probe fails, the write key
   * is the answer: for a private object that is its capability key, never a guessable one.
   */
  private async servingKey(): Promise<string> {
    const keys = this.bucket.readKeys(this.name);
    if (keys.length === 1) return keys[0];
    try {
      for (const k of keys) if (await this.adapter.exists(k)) return k;
    } catch (e) {
      console.warn(`[cinder storage] existence probe in ${this.bucket.name} failed, linking the capability key:`, (e as Error)?.message);
    }
    return keys[0];
  }

  /** @internal */
  applyInfo(info: ObjectInfo): FileMetadata {
    this.metadata = {
      name: this.name,
      bucket: this.bucket.name,
      generation: info.generation,
      metageneration: info.generation ? (info.metageneration ?? "1") : undefined,
      size: String(info.size),
      contentType: info.contentType,
      cacheControl: info.cacheControl,
      contentDisposition: info.contentDisposition,
      contentEncoding: info.contentEncoding,
      contentLanguage: info.contentLanguage,
      metadata: info.metadata,
      timeCreated: (info.created ?? info.updated)?.toISOString(),
      updated: (info.updated ?? info.created)?.toISOString(),
      etag: info.etag,
      md5Hash: info.md5Hash,
      crc32c: info.crc32c,
      checksumSha256: info.checksumSha256,
    };
    for (const k of Object.keys(this.metadata)) if (this.metadata[k] === undefined) delete this.metadata[k];
    return this.metadata;
  }

  /** The event payload of this object after a write (`info` as the adapter reports it, or as written). */
  private eventData(info: ObjectInfo) {
    const gen = generationOf(info);
    return objectData(this.bucket.resolved.bucket, this.name, info, gen, metagenerationOf(info));
  }

  private async emit(kind: StorageEventKind, info: ObjectInfo, extra?: Partial<StorageObjectData>): Promise<void> {
    const sink = this.bucket.storage.options.onEvent;
    if (!sink) return;
    await deliverEvent(sink, { kind, subject: `${this.bucket.resolved.bucket}/${this.name}`, data: { ...this.eventData(info), ...extra } });
  }

  /** Bytes and info in one call (first read key that exists). Null when missing. */
  async read(range?: { start?: number; end?: number }): Promise<{ body: Uint8Array; info: ObjectInfo } | null> {
    for (const k of this.bucket.readKeys(this.name)) {
      const got = await this.adapter.get(k, range);
      if (got) return this.isAddressed(got.info) ? got : null;
    }
    return null;
  }

  /** A web stream of the bytes (adapter streaming when it has it). Null when missing. */
  async readStream(range?: { start?: number; end?: number }): Promise<{ stream: ReadableStream<Uint8Array>; info: ObjectInfo } | null> {
    const a = this.adapter;
    if (!a.getStream) {
      const got = await this.read(range);
      return got ? { stream: new Blob([got.body as BlobPart]).stream(), info: got.info } : null;
    }
    for (const k of this.bucket.readKeys(this.name)) {
      const got = await a.getStream(k, range);
      if (!got) continue;
      if (this.isAddressed(got.info)) return got;
      await got.stream.cancel().catch(() => undefined);
      return null;
    }
    return null;
  }

  /** The PutOptions of a new write, checked against what the adapter can store. */
  private writeOptions(options: SaveOptions | undefined): PutOptions {
    const put = toPutOptions(this.name, options);
    const a = this.adapter;
    checkCustomMetadataKeys(put.metadata);
    if (put.metadata && !a.supportsCustomMetadata) throw notSupported(`custom object metadata on the ${a.kind} adapter`);
    if ((put.contentEncoding || put.contentLanguage) && !a.supportsContentEncoding) {
      throw notSupported(`contentEncoding / contentLanguage on the ${a.kind} adapter`);
    }
    const pre = preconditionsOf(this.instancePreconditionOpts, options);
    assertPreconditionsSupported(a, pre);
    put.preconditions = pre;
    put.generation = newGeneration();
    put.metageneration = "1";
    return put;
  }

  /**
   * The one write path: bytes or a byte stream become a new generation of the object, preconditions are enforced by
   * the adapter, CRC-32C is computed (and checked when `options.crc32c` is given), and one finalize event is sent.
   * @internal Used by save(), createWriteStream() and resumable upload sessions.
   */
  async writeFrom(data: Uint8Array | AsyncIterable<Uint8Array>, options?: WriteFromOptions): Promise<FileMetadata> {
    if (options?.public && !this.bucket.publicRead) {
      throw notSupported(`public: true on bucket ${this.bucket.name} (the backend is not publicly readable)`);
    }
    const put = this.writeOptions(options);
    // `public: true` publishes the object (predefinedAcl publicRead): it goes to its public key.
    const key = options?.public ? this.bucket.publicKey(this.name) : this.key;
    const a = this.adapter;
    let size = 0;
    if (data instanceof Uint8Array) {
      const crc = crc32cToBase64(crc32c(data));
      if (options?.crc32c && options.crc32c !== crc) throw invalidChecksum(options.crc32c, crc);
      put.crc32c = crc;
      size = data.byteLength;
      await a.put(key, data, put);
    } else {
      let crc = 0;
      let done = false;
      const expected = options?.crc32c;
      const source = (async function* () {
        for await (const chunk of data) {
          crc = crc32c(chunk, crc);
          size += chunk.byteLength;
          yield chunk;
        }
        const got = crc32cToBase64(crc);
        // Throwing here, before the source ends, makes the adapter abort the write: nothing is stored.
        if (expected && expected !== got) throw invalidChecksum(expected, got);
        done = true;
      })();
      // Adapters that write their metadata after the stream (fs, memory) read the computed checksum; others (S3
      // multipart) read it when the write starts, so it is only stored there when the caller passed it.
      Object.defineProperty(put, "crc32c", { enumerable: true, get: () => expected ?? (done ? crc32cToBase64(crc) : undefined) });
      if (a.putStream) await a.putStream(key, source, put);
      else await a.put(key, await collect(source), put);
    }
    const written = (await a.head(key)) ?? { key, size, ...put, created: new Date(), updated: new Date() };
    const md = this.applyInfo(written);
    await this.bucket.purge(key);
    await this.emit("storage.object.finalized", written);
    return md;
  }

  save(
    data: string | Buffer | Uint8Array | ArrayBuffer,
    options?: SaveOptions | Callback<unknown>,
    callback?: Callback<unknown>
  ): Promise<void> {
    const opts = typeof options === "function" ? undefined : options;
    const cb = typeof options === "function" ? options : callback;
    const p = (async (): Promise<[]> => {
      await this.writeFrom(toBuffer(data), opts);
      return [];
    })();
    return withCallback(p, cb).then(() => undefined);
  }

  download(
    options?: { destination?: string; start?: number; end?: number; [k: string]: unknown } | Callback<unknown>,
    callback?: Callback<unknown>
  ): Promise<[Buffer]> {
    const opts = typeof options === "function" ? undefined : options;
    const cb = typeof options === "function" ? options : callback;
    const p = (async (): Promise<[Buffer]> => {
      const got = await this.read({ start: opts?.start, end: opts?.end });
      if (!got) throw notFound(this.bucket.name, this.name);
      const buf = Buffer.from(got.body.buffer, got.body.byteOffset, got.body.byteLength);
      if (opts?.destination) await fsp.writeFile(opts.destination, buf);
      return [buf];
    })();
    return withCallback(p, cb);
  }

  exists(_options?: unknown, callback?: Callback<unknown>): Promise<[boolean]> {
    const cb = typeof _options === "function" ? (_options as Callback<unknown>) : callback;
    const p = (async (): Promise<[boolean]> => {
      if (this.generation !== undefined) return [(await this.locate()) !== null];
      for (const k of this.bucket.readKeys(this.name)) if (await this.adapter.exists(k)) return [true];
      return [false];
    })();
    return withCallback(p, cb);
  }

  delete(
    options?: { ignoreNotFound?: boolean; preconditionOpts?: Preconditions; [k: string]: unknown } | Callback<unknown>,
    callback?: Callback<unknown>
  ): Promise<[Record<string, unknown>]> {
    const opts = typeof options === "function" ? undefined : options;
    const cb = typeof options === "function" ? options : callback;
    const p = (async (): Promise<[Record<string, unknown>]> => {
      const a = this.adapter;
      const pre = preconditionsOf(this.instancePreconditionOpts, opts);
      assertPreconditionsSupported(a, pre);
      const keys = this.bucket.readKeys(this.name);
      const infos = await Promise.all(keys.map((k) => a.head(k)));
      const foundAt = infos.findIndex((i) => i !== null);
      const found = foundAt >= 0 ? { key: keys[foundAt], info: infos[foundAt]! } : null;
      if (found && !this.isAddressed(found.info)) {
        if (opts?.ignoreNotFound) return [{}];
        throw notFound(this.bucket.name, this.name);
      }
      if (!found) {
        checkPreconditions(null, pre);
        if (opts?.ignoreNotFound) return [{}];
        throw notFound(this.bucket.name, this.name);
      }
      // The live object is judged by the preconditions (atomically where the adapter can); every other copy goes too
      // (a private object may also have a public copy from makePublic or a migration).
      checkPreconditions(found.info, pre);
      await a.delete(found.key, pre ? { preconditions: pre } : undefined);
      const rest = keys.filter((k, i) => k !== found.key && infos[i] !== null);
      const results = await Promise.allSettled(rest.map((k) => a.delete(k)));
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
      await Promise.allSettled(keys.map((k) => this.bucket.purge(k)));
      await this.emit("storage.object.deleted", found.info, { timeDeleted: new Date().toISOString() });
      return [{}];
    })();
    return withCallback(p, cb);
  }

  /**
   * Signed URLs. "read": with a signer (the adapter's, or `urlSigner`) a time-limited URL; without one the plain
   * public URL, which for a private object is its capability URL. "write", "resumable" and "delete": URLs from
   * `StorageOptions.writeUrlSigner` (the storage handler), like Cloud Storage V4 signed URLs.
   */
  getSignedUrl(config: GetSignedUrlConfig, callback?: Callback<unknown>): Promise<[string]> {
    const p = (async (): Promise<[string]> => {
      const exp = expiresToUnixSeconds(config?.expires);
      if (config?.action === "write" || config?.action === "resumable" || config?.action === "delete") {
        const signer = this.bucket.storage.options.writeUrlSigner;
        if (!signer) {
          throw notSupported(`getSignedUrl action "${config.action}" without StorageOptions.writeUrlSigner (writeUrlSigner() from "@cinderdb/storage/server")`);
        }
        const now = Math.floor(Date.now() / 1000);
        if (exp <= now) throw new StorageApiError(400, "cinder storage: the expiration date provided was in the past");
        // Cloud Storage V4 signed URLs live at most 7 days.
        if (exp - now > 7 * 24 * 3600) throw new StorageApiError(400, "Max allowed expiration is seven days (604800 seconds).");
        const contentType = typeof config.contentType === "string" ? config.contentType : undefined;
        return [await signer({ action: config.action, bucket: this.bucket.resolved.bucket, name: this.name, expiresUnix: exp, contentType })];
      }
      if (config?.action !== "read") throw new StorageApiError(400, `cinder storage: unknown getSignedUrl action "${config?.action}"`);
      const key = this.bucket.isPrivateObject(this.name) ? await this.servingKey() : this.bucket.publicKey(this.name);
      const signer = this.bucket.signer();
      if (signer) return [await signer(key, exp, { bucket: this.bucket.resolved.bucket, name: this.name })];
      const url = this.bucket.urlForKey(key);
      if (!url) throw notSupported("getSignedUrl without publicBaseUrl, a urlSigner, or an adapter that signs URLs");
      return [url];
    })();
    return withCallback(p, callback);
  }

  /**
   * Plain URL at the public key (Cloud Storage publicUrl() also returns a URL whether or not it is readable). For a
   * private object it does not resolve unless the object was made public; it never reveals the capability key.
   */
  publicUrl(): string {
    const url = this.bucket.urlForKey(this.bucket.publicKey(this.name));
    if (!url) throw notSupported("publicUrl without publicBaseUrl or an adapter with a public URL");
    return url;
  }

  /** Private object: copied to its public key (both URLs then work). */
  async makePublic(): Promise<[Record<string, unknown>]> {
    if (!this.bucket.publicRead) {
      throw notSupported(`makePublic on bucket ${this.bucket.name} (the backend is not publicly readable; use getSignedUrl)`);
    }
    if (!this.bucket.isPrivateObject(this.name)) return [{}];
    const pub = this.bucket.publicKey(this.name);
    if (await this.adapter.exists(pub)) return [{}];
    const found = await this.locate();
    if (!found) throw notFound(this.bucket.name, this.name);
    await this.adapter.copy(found.key, pub, { ...putOptionsOf(found.info), generation: found.info.generation, metageneration: found.info.metageneration });
    await this.bucket.purge(pub);
    return [{}];
  }

  /** Private object: only its capability copy stays. Objects of public buckets cannot be made private. */
  async makePrivate(): Promise<[Record<string, unknown>]> {
    if (!this.bucket.publicRead) return [{}];
    if (!this.bucket.isPrivateObject(this.name)) throw notSupported(`makePrivate on public bucket ${this.bucket.name}`);
    const pub = this.bucket.publicKey(this.name);
    const info = await this.adapter.head(pub);
    if (!info) return [{}];
    if (!(await this.adapter.exists(this.key))) {
      await this.adapter.copy(pub, this.key, { ...putOptionsOf(info), generation: info.generation, metageneration: info.metageneration });
    }
    await this.adapter.delete(pub);
    await this.bucket.purge(pub);
    return [{}];
  }

  async isPublic(): Promise<[boolean]> {
    if (!this.bucket.publicRead) return [false];
    if (!this.bucket.isPrivateObject(this.name)) return [true];
    return [await this.adapter.exists(this.bucket.publicKey(this.name))];
  }

  getMetadata(_options?: unknown, callback?: Callback<unknown>): Promise<[FileMetadata, Record<string, unknown>]> {
    const cb = typeof _options === "function" ? (_options as Callback<unknown>) : callback;
    const opts = typeof _options === "object" && _options ? (_options as Record<string, any>) : undefined;
    const p = (async (): Promise<[FileMetadata, Record<string, unknown>]> => {
      const found = await this.locate();
      if (!found) throw notFound(this.bucket.name, this.name);
      checkPreconditions(found.info, preconditionsOf(opts));
      const md = this.applyInfo(found.info);
      return [md, { ...md }];
    })();
    return withCallback(p, cb);
  }

  /**
   * Cloud Storage patch semantics: given keys replace, `null` removes (a custom metadata key, or a field), others are
   * kept. The generation stays and the metageneration goes up by one. Preconditions (`ifMetagenerationMatch`, ...)
   * come from the options or the File's instancePreconditionOpts. Concurrent updates do not lose each other's changes
   * on adapters with preconditions (each update is a compare-and-swap, retried on a lost race).
   */
  async setMetadata(
    metadata: {
      contentType?: string | null;
      cacheControl?: string | null;
      contentDisposition?: string | null;
      contentEncoding?: string | null;
      contentLanguage?: string | null;
      metadata?: Record<string, string | null> | null;
      [k: string]: unknown;
    },
    options?: { preconditionOpts?: Preconditions; [k: string]: unknown } | Callback<unknown>,
    callback?: Callback<unknown>
  ): Promise<[FileMetadata, Record<string, unknown>]> {
    const opts = typeof options === "function" ? undefined : options;
    const cb = typeof options === "function" ? options : callback;
    const p = (async (): Promise<[FileMetadata, Record<string, unknown>]> => {
      const a = this.adapter;
      const userPre = preconditionsOf(this.instancePreconditionOpts, opts);
      assertPreconditionsSupported(a, userPre);
      checkCustomMetadataKeys(metadata.metadata ?? undefined);
      for (let attempt = 0; ; attempt++) {
        const found = await this.locate();
        if (!found) throw notFound(this.bucket.name, this.name);
        const info = found.info;
        checkPreconditions(info, userPre);
        const custom: Record<string, string> = metadata.metadata === null ? {} : { ...(info.metadata ?? {}) };
        for (const [k, v] of Object.entries(metadata.metadata ?? {})) {
          if (v === null) delete custom[k];
          else custom[k] = String(v);
        }
        const hasCustom = Object.keys(custom).length > 0;
        if (hasCustom && !a.supportsCustomMetadata) throw notSupported(`custom object metadata on the ${a.kind} adapter`);
        const field = (k: "contentType" | "cacheControl" | "contentDisposition" | "contentEncoding" | "contentLanguage") =>
          metadata[k] === null ? undefined : metadata[k] !== undefined ? (metadata[k] as string) : info[k];
        const next: PutOptions = {
          contentType: field("contentType"),
          cacheControl: field("cacheControl"),
          contentDisposition: field("contentDisposition"),
          contentEncoding: field("contentEncoding"),
          contentLanguage: field("contentLanguage"),
          metadata: hasCustom ? custom : undefined,
          crc32c: info.crc32c,
          generation: generationOf(info),
          metageneration: String(Number(metagenerationOf(info)) + 1),
        };
        if ((next.contentEncoding || next.contentLanguage) && !a.supportsContentEncoding) {
          throw notSupported(`contentEncoding / contentLanguage on the ${a.kind} adapter`);
        }
        if (!a.supportsGenerations) {
          next.generation = undefined;
          next.metageneration = undefined;
        }
        // Compare-and-swap on the state just read; the user's own conditions were checked against that same state.
        if (a.supportsPreconditions) next.preconditions = { ifGenerationMatch: generationOf(info), ifMetagenerationMatch: metagenerationOf(info) };
        try {
          await a.copy(found.key, found.key, next);
        } catch (e) {
          if ((e as StorageApiError)?.code === 412 && attempt < 5) continue;
          throw e;
        }
        await this.bucket.purge(found.key);
        const updated = (await a.head(found.key)) ?? { ...info, ...next, updated: new Date() };
        const md = this.applyInfo(updated);
        await this.emit("storage.object.metadataUpdated", updated);
        return [md, { ...md }] as [FileMetadata, Record<string, unknown>];
      }
    })();
    return withCallback(p, cb);
  }

  /** Copies to a new generation of the destination. Preconditions in `options` apply to the destination. */
  async copy(destination: string | File | Bucket, options?: SaveOptions): Promise<[File, Record<string, unknown>]> {
    const dest =
      destination instanceof File ? destination : destination instanceof Bucket ? destination.file(this.name) : this.bucket.file(destination);
    const found = await this.locate();
    if (!found) throw notFound(this.bucket.name, this.name);
    const replace = options?.metadata || options?.contentType ? toPutOptions(dest.name, options) : undefined;
    const base = replace ?? putOptionsOf(found.info);
    const put = dest.writeOptions({
      ...options,
      contentType: base.contentType,
      metadata: {
        cacheControl: base.cacheControl,
        contentDisposition: base.contentDisposition,
        contentEncoding: base.contentEncoding,
        contentLanguage: base.contentLanguage,
        metadata: base.metadata,
      },
    });
    put.crc32c = found.info.crc32c;
    if (dest.bucket.adapter === this.bucket.adapter) {
      await this.bucket.adapter.copy(found.key, dest.key, put);
    } else {
      const got = await this.readStream();
      if (!got) throw notFound(this.bucket.name, this.name);
      const target = dest.bucket.adapter;
      if (put.metadata && !target.supportsCustomMetadata) put.metadata = undefined;
      const source = got.stream as unknown as AsyncIterable<Uint8Array>;
      if (target.putStream) await target.putStream(dest.key, source, put);
      else await target.put(dest.key, await collect(source), put);
    }
    await dest.bucket.purge(dest.key);
    const written = await dest.bucket.adapter.head(dest.key);
    if (written) {
      dest.applyInfo(written);
      await dest.emit("storage.object.finalized", written);
    }
    return [dest, {}];
  }

  async move(destination: string | File | Bucket, options?: SaveOptions): Promise<[File, Record<string, unknown>]> {
    const [dest] = await this.copy(destination, options);
    const same = dest.bucket.adapter === this.bucket.adapter && dest.bucket.resolved.bucket === this.bucket.resolved.bucket && dest.name === this.name;
    if (!same) await this.delete({ ignoreNotFound: true });
    return [dest, {}];
  }

  rename(destination: string | File, options?: SaveOptions): Promise<[File, Record<string, unknown>]> {
    return this.move(destination, options);
  }

  /**
   * A Writable that streams into the backend (adapter `putStream`, e.g. an S3 multipart upload) with backpressure, so
   * large objects never sit in memory. The object appears when the stream finishes; an error or destroy() before
   * that stores nothing. Emits "finish" after the object is written, like Cloud Storage.
   */
  createWriteStream(options?: SaveOptions): Writable {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const file = this;
    const queue: Uint8Array[] = [];
    let ended = false;
    let failed: Error | null = null;
    let wake: (() => void) | null = null;
    let drained: ((err?: Error) => void) | null = null;
    const signal = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    const source = (async function* () {
      for (;;) {
        if (failed) throw failed;
        const next = queue.shift();
        if (next) {
          const d = drained as ((e?: Error) => void) | null;
          drained = null;
          d?.();
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((r) => (wake = r));
      }
    })();
    let writing: Promise<FileMetadata> | null = null;
    const start = () => {
      if (!writing) {
        writing = file.writeFrom(source, options);
        writing.catch((err) => {
          // A write that fails early (a precondition, the backend) must release a write waiting for backpressure.
          failed = err;
          const d = drained;
          drained = null;
          d?.(err);
        });
      }
      return writing;
    };
    return new Writable({
      write(chunk, encoding, cb) {
        start();
        queue.push(Buffer.isBuffer(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(chunk, encoding));
        signal();
        // Backpressure: the next write waits until the backend took this chunk.
        if (failed) return cb(failed);
        drained = (err) => cb(err);
      },
      final(cb) {
        ended = true;
        signal();
        start().then(
          () => cb(),
          (err) => cb(err)
        );
      },
      destroy(err, cb) {
        if (!ended) {
          failed = err ?? new Error("cinder storage: write stream destroyed before it finished");
          signal();
          const d = drained as ((e?: Error) => void) | null;
          drained = null;
          d?.();
        }
        cb(err);
      },
    });
  }

  createReadStream(options?: { start?: number; end?: number; [k: string]: unknown }): Readable {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const file = this;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let opening: Promise<void> | null = null;
    return new Readable({
      read() {
        const pump = async () => {
          if (!reader) {
            const got = await file.readStream({ start: options?.start, end: options?.end });
            if (!got) throw notFound(file.bucket.name, file.name);
            reader = got.stream.getReader();
          }
          const { done, value } = await reader.read();
          this.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        };
        opening = (opening ?? Promise.resolve()).then(pump).catch((err) => {
          this.destroy(err);
        });
      },
      destroy(err, cb) {
        reader?.cancel().catch(() => undefined);
        cb(err);
      },
    });
  }
}

function invalidChecksum(expected: string, got: string): StorageApiError {
  const e = new StorageApiError(400, `cinder storage: the uploaded bytes have CRC-32C ${got}, the client said ${expected}; nothing was stored`);
  e.errors[0].reason = "invalidChecksum";
  return e;
}

/** firebase-admin/storage `getDownloadURL(file)`: a long-lived URL for the object. 404 when it does not exist. */
export async function getDownloadURL(file: File, ttlSeconds?: number): Promise<string> {
  const [exists] = await file.exists();
  if (!exists) throw notFound(file.bucket.name, file.name);
  const ttl = ttlSeconds ?? file.bucket.storage.options.downloadUrlTtlSec ?? DEFAULT_DOWNLOAD_URL_TTL_SEC;
  const [url] = await file.getSignedUrl({ action: "read", expires: Date.now() + ttl * 1000 });
  return url;
}

export default { Storage, getStorage, getDownloadURL, createStorage, configureStorage };
