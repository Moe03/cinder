/**
 * A storage adapter is the backend: low-level object operations on one flat key space.
 * Keys here are full backend keys (the bucket prefix already applied by the Storage layer).
 */
import { StorageApiError } from "../errors.js";

export interface ObjectInfo {
  key: string;
  size: number;
  contentType?: string;
  cacheControl?: string;
  /** Stored Content-Disposition (only on adapters with `supportsContentDisposition`). */
  contentDisposition?: string;
  /** Custom metadata (only on adapters with `supportsCustomMetadata`). */
  metadata?: Record<string, string>;
  created?: Date;
  updated?: Date;
  etag?: string;
  /** Base64 MD5 of the bytes, Cloud Storage style, when the backend knows it. */
  md5Hash?: string;
  /** Upper-case hex SHA-256 of the bytes, when the backend knows it (Bunny). */
  checksumSha256?: string;
  /** Base64 big-endian CRC-32C of the bytes, Cloud Storage style, when it was computed at write time. */
  crc32c?: string;
  /** Stored Content-Encoding (only on adapters with `supportsContentEncoding`). */
  contentEncoding?: string;
  /** Stored Content-Language (only on adapters with `supportsContentEncoding`). */
  contentLanguage?: string;
  /**
   * Cloud Storage generation of the live object (decimal string). Set on adapters with `supportsGenerations`; objects
   * written before generations were stored report one derived from their update time. Absent in some listings (S3).
   */
  generation?: string;
  /** Cloud Storage metageneration: "1" after a write, +1 per metadata update. */
  metageneration?: string;
}

/**
 * Cloud Storage preconditions. Generations compare as decimal strings; `ifGenerationMatch: 0` means "the object must
 * not exist" and `ifGenerationNotMatch: 0` means "the object must exist". A failed condition is a 412.
 */
export interface Preconditions {
  ifGenerationMatch?: number | string;
  ifGenerationNotMatch?: number | string;
  ifMetagenerationMatch?: number | string;
  ifMetagenerationNotMatch?: number | string;
}

export interface PutOptions {
  contentType?: string;
  cacheControl?: string;
  /** Sent as Content-Disposition when the object is served. Ignored by adapters without `supportsContentDisposition`. */
  contentDisposition?: string;
  /** Needs `supportsContentEncoding`. */
  contentEncoding?: string;
  /** Needs `supportsContentEncoding`. */
  contentLanguage?: string;
  metadata?: Record<string, string>;
  /** Generation to store (adapters with `supportsGenerations`). The Storage layer assigns it. */
  generation?: string;
  /** Metageneration to store (adapters with `supportsGenerations`). */
  metageneration?: string;
  /** CRC-32C to store, when the writer computed it (resumable uploads, streams). */
  crc32c?: string;
  /** Checked against the current object atomically with the write. Needs `supportsPreconditions`. */
  preconditions?: Preconditions;
}

export interface DeleteOptions {
  /** Checked against the current object before it is deleted. Needs `supportsPreconditions`. */
  preconditions?: Preconditions;
}

/** The PutOptions that recreate an object's stored headers and metadata (for copies). */
export function putOptionsOf(info: ObjectInfo): PutOptions {
  return {
    contentType: info.contentType,
    cacheControl: info.cacheControl,
    contentDisposition: info.contentDisposition,
    contentEncoding: info.contentEncoding,
    contentLanguage: info.contentLanguage,
    metadata: info.metadata,
    crc32c: info.crc32c,
  };
}

/** Generation of an existing object for precondition checks: the stored one, else one derived from its update time. */
export function generationOf(info: ObjectInfo): string {
  if (info.generation) return info.generation;
  const t = (info.updated ?? info.created)?.getTime();
  return t ? String(t * 1000) : "1";
}

export function metagenerationOf(info: ObjectInfo): string {
  return info.metageneration ?? "1";
}

export function hasPreconditions(p?: Preconditions | null): p is Preconditions {
  return !!p && (p.ifGenerationMatch !== undefined || p.ifGenerationNotMatch !== undefined || p.ifMetagenerationMatch !== undefined || p.ifMetagenerationNotMatch !== undefined);
}

function decimal(v: number | string, name: string): string {
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) throw new StorageApiError(400, `cinder storage: ${name} must be a non-negative integer, got "${String(v)}"`);
  return s.replace(/^0+(?=\d)/, "");
}

/**
 * Cloud Storage precondition semantics against the current object (null = missing). Throws a 412 StorageApiError
 * (reason conditionNotMet) when one does not hold, 400 when a value is not a decimal integer.
 */
export function checkPreconditions(current: ObjectInfo | null, p?: Preconditions | null): void {
  if (!hasPreconditions(p)) return;
  const gen = current ? generationOf(current) : "0";
  const fail = () => {
    throw new StorageApiError(412, "At least one of the pre-conditions you specified did not hold.");
  };
  if (p.ifGenerationMatch !== undefined && decimal(p.ifGenerationMatch, "ifGenerationMatch") !== gen) fail();
  if (p.ifGenerationNotMatch !== undefined && decimal(p.ifGenerationNotMatch, "ifGenerationNotMatch") === gen) fail();
  if (p.ifMetagenerationMatch !== undefined) {
    if (!current || decimal(p.ifMetagenerationMatch, "ifMetagenerationMatch") !== metagenerationOf(current)) fail();
  }
  if (p.ifMetagenerationNotMatch !== undefined) {
    if (!current || decimal(p.ifMetagenerationNotMatch, "ifMetagenerationNotMatch") === metagenerationOf(current)) fail();
  }
}

/** Refuses preconditions on an adapter that cannot enforce them (501), instead of silently ignoring them. */
export function assertPreconditionsSupported(adapter: StorageAdapter, p?: Preconditions | null): void {
  if (hasPreconditions(p) && !adapter.supportsPreconditions) {
    throw new StorageApiError(501, `cinder storage: preconditions (ifGenerationMatch, ...) are not supported by the ${adapter.kind} adapter`);
  }
}

/** Collects an async byte source into one buffer (for adapters without a streaming write). */
export async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const p of source) {
    parts.push(p);
    total += p.byteLength;
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export interface ListOptions {
  /** Plain string prefix, Cloud Storage style (not a directory). */
  prefix?: string;
  delimiter?: string;
  /** Without maxResults the adapter returns every match (it pages internally). */
  maxResults?: number;
  pageToken?: string;
}

export interface ListResult {
  /** Sorted by key. */
  items: ObjectInfo[];
  prefixes: string[];
  nextPageToken?: string;
}

export interface ByteRange {
  /** Inclusive, like Cloud Storage `start` / `end`. */
  start?: number;
  end?: number;
}

export interface StorageAdapter {
  /** "fs", "memory", "s3", "bunny" or your own. Used in error messages. */
  readonly kind: string;
  /** Whether `PutOptions.metadata` is stored. Writes with custom metadata fail with 501 otherwise. */
  readonly supportsCustomMetadata: boolean;
  /** Whether `PutOptions.contentDisposition` is stored and served with the object. */
  readonly supportsContentDisposition?: boolean;
  /** Whether `PutOptions.contentEncoding` and `contentLanguage` are stored. Writes with them fail with 501 otherwise. */
  readonly supportsContentEncoding?: boolean;
  /** Whether generation and metageneration are stored with each object. */
  readonly supportsGenerations?: boolean;
  /** Whether `PutOptions.preconditions` / `DeleteOptions.preconditions` are enforced. They fail with 501 otherwise. */
  readonly supportsPreconditions?: boolean;

  put(key: string, body: Uint8Array, opts?: PutOptions): Promise<void>;
  /**
   * Streaming write for large objects (resumable uploads, write streams): the bytes are never held in memory at once.
   * Optional; without it the Storage layer collects the stream and calls `put`.
   */
  putStream?(key: string, source: AsyncIterable<Uint8Array>, opts?: PutOptions): Promise<void>;
  /** Streaming read. Optional; without it reads go through `get`. Null when the object does not exist. */
  getStream?(key: string, range?: ByteRange): Promise<{ stream: ReadableStream<Uint8Array>; info: ObjectInfo } | null>;
  /** Returns null when the object does not exist. */
  get(key: string, range?: ByteRange): Promise<{ body: Uint8Array; info: ObjectInfo } | null>;
  head(key: string): Promise<ObjectInfo | null>;
  exists(key: string): Promise<boolean>;
  /** Deleting a missing object is not an error at this level (unless a precondition says it must exist). */
  delete(key: string, opts?: DeleteOptions): Promise<void>;
  list(opts: ListOptions): Promise<ListResult>;
  /** Copy within the backend. `replace` sets new content type / metadata instead of keeping the source's. */
  copy(src: string, dst: string, replace?: PutOptions): Promise<void>;

  /** Plain URL of a key when the backend is served publicly (a CDN, a public bucket). */
  publicUrl?(key: string): string | null;
  /** A time-limited read URL (S3 presign, Bunny token auth). Absent when the adapter cannot sign. */
  signedUrl?(key: string, expiresUnix: number): string | Promise<string>;
  /** Best-effort cache purge after an overwrite or delete (CDN backends). */
  purge?(key: string): Promise<void>;
}

/** Apply an inclusive range to a full buffer (used when the server ignored Range). */
export function sliceRange(body: Uint8Array, range?: ByteRange): Uint8Array {
  if (!range || (range.start === undefined && range.end === undefined)) return body;
  const start = range.start ?? 0;
  const end = range.end === undefined ? body.length : range.end + 1;
  return body.subarray(start, end);
}

export function rangeHeader(range?: ByteRange): string | undefined {
  if (!range || (range.start === undefined && range.end === undefined)) return undefined;
  return `bytes=${range.start ?? 0}-${range.end ?? ""}`;
}

function b64url(s: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function unb64url(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** Page token for emulated paging: the last key returned, base64url. */
export function encodePageToken(lastKey: string): string {
  return b64url(lastKey);
}

export function decodePageToken(token: string): string {
  return unb64url(token);
}

/**
 * Cloud Storage listing semantics over a full, sorted set of matches: delimiter folding, paging by last entry.
 * Like the JSON API, `maxResults` counts items and prefixes together, and a page ending on a prefix resumes after
 * every key below it. For adapters that cannot page natively (memory, fs, Bunny).
 */
export function paginate(all: ObjectInfo[], opts: ListOptions): ListResult {
  const prefix = opts.prefix ?? "";
  const sorted = all.filter((o) => o.key.startsWith(prefix)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const after = opts.pageToken ? decodePageToken(opts.pageToken) : undefined;
  const afterIsPrefix = !!(after && opts.delimiter && after.endsWith(opts.delimiter));
  const items: ObjectInfo[] = [];
  const prefixes: string[] = [];
  let count = 0;
  let last: string | undefined;
  let nextPageToken: string | undefined;
  for (const o of sorted) {
    if (after !== undefined && (o.key <= after || (afterIsPrefix && o.key.startsWith(after)))) continue;
    let entry: string = o.key;
    let isPrefix = false;
    if (opts.delimiter) {
      const rest = o.key.slice(prefix.length);
      const idx = rest.indexOf(opts.delimiter);
      if (idx >= 0) {
        entry = prefix + rest.slice(0, idx + opts.delimiter.length);
        isPrefix = true;
        if (entry === last) continue;
      }
    }
    if (opts.maxResults !== undefined && count >= opts.maxResults) {
      nextPageToken = last !== undefined ? encodePageToken(last) : undefined;
      break;
    }
    if (isPrefix) prefixes.push(entry);
    else items.push(o);
    last = entry;
    count++;
  }
  return { items, prefixes, nextPageToken };
}
