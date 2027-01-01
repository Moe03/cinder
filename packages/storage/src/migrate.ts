/**
 * Moving existing files off Google Cloud Storage / Firebase Storage.
 *
 * 1. copyBucket(): lists a source bucket page by page (any `@google-cloud/storage` Bucket, or anything with the same
 *    getFiles/file shape) and copies each object to a cinder bucket, keeping its name, content type, cache control
 *    and custom metadata. A checkpoint file makes a stopped run resume where it left off. Objects already present at
 *    the destination with the same size are skipped, so a re-run is cheap and idempotent. Downloaded bytes are checked
 *    against the source MD5 (or CRC32C) when the source reports one.
 * 2. rewriteStorageUrl() / rewriteUrlsInValue(): map stored storage.googleapis.com / firebasestorage.googleapis.com
 *    URLs to their new URLs, for a later pass over your database. Objects of private buckets get their capability URL
 *    (never a guessable one).
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { dirname } from "node:path";
import { getStorage, type Bucket, type Storage } from "./admin.js";
import { crc32c } from "./crc32c.js";
import { resolveBucket } from "./options.js";
import { normalizeKey } from "./paths.js";
import { capabilityKey } from "./signing.js";
import { GOOGLE_STORAGE_URL_RE, parseGoogleStorageUrl } from "./urls.js";

// ---------------------------------------------------------------------------
// Copier
// ---------------------------------------------------------------------------

export interface SourceMetadata {
  size?: string | number;
  contentType?: string;
  cacheControl?: string;
  contentEncoding?: string;
  md5Hash?: string;
  crc32c?: string;
  metadata?: Record<string, unknown>;
  acl?: { entity?: string; role?: string }[];
}

/** The subset of a `@google-cloud/storage` File the copier needs. */
export interface SourceFile {
  name: string;
  metadata?: SourceMetadata;
  download(): Promise<[Buffer] | Buffer[]>;
}

/** The subset of a `@google-cloud/storage` Bucket the copier needs. */
export interface SourceBucket {
  name: string;
  getFiles(query: {
    prefix?: string;
    maxResults?: number;
    pageToken?: string;
    autoPaginate: false;
    [k: string]: unknown;
  }): Promise<[SourceFile[], { pageToken?: string } | null | undefined, ...unknown[]]>;
  file(name: string): SourceFile & { getMetadata(): Promise<[any, ...unknown[]]> };
}

export interface CopyCheckpoint {
  version: 1;
  source: string;
  dest: string;
  prefix: string;
  /** Page token of the page that has not been fully copied yet; null = first page. */
  pageToken: string | null;
  done: boolean;
  pages: number;
  copied: number;
  skipped: number;
  bytes: number;
  /** Objects whose custom metadata could not be kept (the destination adapter does not store it). */
  metadataDropped: number;
  /** gzip-encoded source objects, stored decompressed (what a browser received from Google). */
  decompressed: number;
  failed: { name: string; error: string }[];
  startedAt: string;
  updatedAt: string;
}

export interface CopyBucketOptions {
  source: SourceBucket;
  /** Destination bucket. Default: the bucket with the same name as the source, in `storage`. */
  dest?: Bucket;
  storage?: Storage;
  /** Checkpoint JSON path. Required: runs must be resumable. */
  checkpointPath: string;
  prefix?: string;
  pageSize?: number;
  concurrency?: number;
  /** Copy even when the destination already has an object of the same size. */
  overwrite?: boolean;
  /** Re-attempt objects listed as failed in the checkpoint before continuing. */
  retryFailed?: boolean;
  /** List and decide, but write nothing. */
  dryRun?: boolean;
  /** Stop after this many pages in this run (the checkpoint keeps the position). */
  maxPages?: number;
  signal?: AbortSignal;
  onProgress?: (cp: CopyCheckpoint) => void;
  attempts?: number;
  /** Check downloaded bytes against the source MD5 / CRC32C when present. Default true. */
  verify?: boolean;
  /**
   * Whether an object was publicly readable on Google. Such objects of a private destination bucket are written to
   * their public key (so old unsigned links keep working). Default: the object ACL grants allUsers (list with
   * `sourceQuery: { projection: "full" }` to get ACLs).
   */
  isPublic?: (file: SourceFile) => boolean;
  /** Extra getFiles query fields, e.g. `{ projection: "full" }`. */
  sourceQuery?: Record<string, unknown>;
}

/** Whether a Cloud Storage object ACL makes the object world-readable. */
export function aclIsPublic(acl: { entity?: string; role?: string }[] | undefined): boolean {
  return (acl ?? []).some((a) => a.entity === "allUsers" || a.entity === "allAuthenticatedUsers");
}

async function readCheckpoint(path: string): Promise<CopyCheckpoint | null> {
  try {
    const cp = JSON.parse(await fsp.readFile(path, "utf8")) as CopyCheckpoint;
    cp.metadataDropped ??= 0;
    cp.decompressed ??= 0;
    return cp;
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

async function writeCheckpoint(path: string, cp: CopyCheckpoint): Promise<void> {
  cp.updatedAt = new Date().toISOString();
  await fsp.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(cp, null, 2));
  await fsp.rename(tmp, path);
}

function stringMetadata(md: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!md) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(md)) if (v !== null && v !== undefined) out[k] = String(v);
  return Object.keys(out).length ? out : undefined;
}

async function withRetries<T>(attempts: number, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e: any) {
      last = e;
      if (e?.code === 404) break;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 250 * 2 ** i));
    }
  }
  throw last;
}

/** Checks bytes against the source checksums. Null when they match (or nothing can be checked). */
export function checksumMismatch(buf: Uint8Array, md: SourceMetadata | undefined): string | null {
  if (md?.md5Hash) {
    return createHash("md5").update(buf).digest("base64") === md.md5Hash ? null : "md5 mismatch";
  }
  if (md?.crc32c) {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32c(buf));
    return c.toString("base64") === md.crc32c ? null : "crc32c mismatch";
  }
  return null;
}

type Outcome = { kind: "copied"; bytes: number; metadataDropped: boolean; decompressed: boolean } | { kind: "skipped" };

async function copyOne(src: SourceFile, dest: Bucket, opts: CopyBucketOptions): Promise<Outcome> {
  // Folder placeholder objects ("a/b/") have no equivalent; folders are implicit.
  if (src.name.endsWith("/")) return { kind: "skipped" };
  const target = dest.file(src.name);
  const md = src.metadata;
  const size = md?.size !== undefined ? Number(md.size) : undefined;
  const gzip = /gzip/i.test(md?.contentEncoding ?? "");
  if (!opts.overwrite) {
    const [exists] = await target.exists();
    if (exists) {
      const [cur] = await target.getMetadata();
      if (size === undefined || gzip || Number(cur.size) === size) return { kind: "skipped" };
    }
  }
  const custom = stringMetadata(md?.metadata);
  const metadataDropped = !!custom && !dest.adapter.supportsCustomMetadata;
  if (opts.dryRun) return { kind: "copied", bytes: size ?? 0, metadataDropped, decompressed: gzip };
  const [buf] = (await src.download()) as [Buffer];
  // A gzip-encoded object is served decompressed by default, so its stored size and hashes do not apply.
  if (!gzip) {
    if (size !== undefined && buf.byteLength !== size) {
      throw new Error(`size mismatch after download: expected ${size}, got ${buf.byteLength}`);
    }
    if (opts.verify !== false) {
      const bad = checksumMismatch(buf, md);
      if (bad) throw new Error(`${bad} after download`);
    }
  }
  const isPublic = opts.isPublic ? opts.isPublic(src) : aclIsPublic(md?.acl);
  await target.save(buf, {
    contentType: md?.contentType,
    public: isPublic && dest.isPrivateObject(src.name) && dest.publicRead ? true : undefined,
    metadata: {
      cacheControl: md?.cacheControl,
      ...(custom && !metadataDropped ? { metadata: custom } : {}),
    },
  });
  return { kind: "copied", bytes: buf.byteLength, metadataDropped, decompressed: gzip };
}

async function runChunked(files: SourceFile[], dest: Bucket, opts: CopyBucketOptions, cp: CopyCheckpoint): Promise<void> {
  const concurrency = Math.max(1, opts.concurrency ?? 8);
  const attempts = Math.max(1, opts.attempts ?? 3);
  for (let i = 0; i < files.length; i += concurrency) {
    if (opts.signal?.aborted) throw new Error("aborted");
    const chunk = files.slice(i, i + concurrency);
    const results = await Promise.allSettled(chunk.map((f) => withRetries(attempts, () => copyOne(f, dest, opts))));
    results.forEach((r, j) => {
      const name = chunk[j].name;
      cp.failed = cp.failed.filter((f) => f.name !== name);
      if (r.status === "fulfilled") {
        if (r.value.kind === "copied") {
          cp.copied++;
          cp.bytes += r.value.bytes;
          if (r.value.metadataDropped) cp.metadataDropped++;
          if (r.value.decompressed) cp.decompressed++;
        } else cp.skipped++;
      } else {
        cp.failed.push({ name, error: String(r.reason?.message || r.reason).slice(0, 500) });
      }
    });
  }
}

export async function copyBucket(opts: CopyBucketOptions): Promise<CopyCheckpoint> {
  const storage = opts.storage ?? getStorage();
  const dest = opts.dest ?? storage.bucket(opts.source.name);
  // Resolve the destination before anything else: refused buckets fail here, once.
  void dest.resolved;
  const prefix = opts.prefix ?? "";
  const now = new Date().toISOString();
  let cp = await readCheckpoint(opts.checkpointPath);
  if (cp && (cp.source !== opts.source.name || cp.dest !== dest.name || cp.prefix !== prefix)) {
    throw new Error(`checkpoint ${opts.checkpointPath} belongs to ${cp.source} -> ${cp.dest} (prefix "${cp.prefix}"), not this run`);
  }
  if (!cp) {
    cp = {
      version: 1,
      source: opts.source.name,
      dest: dest.name,
      prefix,
      pageToken: null,
      done: false,
      pages: 0,
      copied: 0,
      skipped: 0,
      bytes: 0,
      metadataDropped: 0,
      decompressed: 0,
      failed: [],
      startedAt: now,
      updatedAt: now,
    };
  }

  if (opts.retryFailed && cp.failed.length) {
    const retry = cp.failed.map((f) => f.name);
    const metas = await Promise.allSettled(
      retry.map(async (name) => {
        const f = opts.source.file(name);
        const [md] = await f.getMetadata();
        f.metadata = md;
        return f;
      })
    );
    const files: SourceFile[] = [];
    metas.forEach((m, i) => {
      if (m.status === "fulfilled") files.push(m.value);
      else {
        cp!.failed = cp!.failed.filter((f) => f.name !== retry[i]);
        cp!.failed.push({ name: retry[i], error: `source metadata: ${String(m.reason?.message || m.reason)}` });
      }
    });
    await runChunked(files, dest, opts, cp);
    await writeCheckpoint(opts.checkpointPath, cp);
  }

  let pagesThisRun = 0;
  while (!cp.done) {
    if (opts.signal?.aborted) break;
    if (opts.maxPages !== undefined && pagesThisRun >= opts.maxPages) break;
    const [files, next] = await opts.source.getFiles({
      ...opts.sourceQuery,
      prefix: prefix || undefined,
      maxResults: opts.pageSize ?? 500,
      pageToken: cp.pageToken ?? undefined,
      autoPaginate: false,
    });
    await runChunked(files, dest, opts, cp);
    cp.pages++;
    pagesThisRun++;
    cp.pageToken = next?.pageToken ?? null;
    cp.done = !cp.pageToken;
    await writeCheckpoint(opts.checkpointPath, cp);
    opts.onProgress?.(cp);
  }
  return cp;
}

// ---------------------------------------------------------------------------
// URL rewriting
// ---------------------------------------------------------------------------

export interface RewriteOptions {
  /** Storage whose configuration maps buckets to URLs. Default: getStorage(). */
  storage?: Storage;
  /**
   * Only rewrite URLs to these buckets (as written in the URL or canonical); every other bucket is reported in
   * unmappedBuckets and left as is. Pass the buckets you copied, so other people's bucket links are never touched.
   */
  buckets?: ReadonlySet<string> | string[];
  /** Lifetime for URLs that never expired on Google (Firebase token URLs) when the backend signs. Default 10 years. */
  longLivedTtlSec?: number;
  /** Rewrite bare gs:// URIs too (only when the whole string is one). Default false. */
  rewriteGsUris?: boolean;
  nowUnix?: number;
  /**
   * Objects of private buckets that were public on Google (object ACL allUsers). An unsigned link to one of them keeps
   * working as a plain link; without this hook unsigned links to private buckets are left untouched (they never
   * granted access, so they must not start to).
   */
  isPublicObject?: (bucket: string, path: string) => boolean;
}

export interface RewriteReport {
  rewritten: number;
  /** Unsigned links to objects of private buckets, left untouched (see RewriteOptions.isPublicObject). */
  unsignedPrivate?: number;
  /** Buckets seen in URLs that are not mapped (not in `buckets`, or refused); left untouched. */
  unmappedBuckets: Set<string>;
}

function urlOrNull(b: Bucket, key: string): string | null {
  return b.urlForKey(key);
}

/**
 * Old Google URL -> new URL, or null when the string is not a Google storage URL, its bucket is not mapped, or the
 * link must stay as it is. Objects of private buckets (except `publicPaths`):
 *  - signed Google URL, Firebase token URL, gs:// (with rewriteGsUris): the object's capability URL;
 *  - objects isPublicObject reports as public on Google: the plain public URL;
 *  - other unsigned URLs: null, left untouched.
 * Other objects: the plain public URL when the backend is public; when it signs, a signed URL that keeps a signed
 * Google URL's expiry, or lasts `longLivedTtlSec` for Firebase token URLs. Unsigned links to a signing backend: null.
 */
export async function rewriteStorageUrl(url: string, opts: RewriteOptions = {}, report?: RewriteReport): Promise<string | null> {
  const parsed = parseGoogleStorageUrl(url);
  if (!parsed || !parsed.path) return null;
  if (parsed.kind === "gs" && !opts.rewriteGsUris) return null;
  const storage = opts.storage ?? getStorage();
  let resolved;
  try {
    resolved = resolveBucket(storage.options, parsed.bucket);
  } catch {
    report?.unmappedBuckets.add(parsed.bucket);
    return null;
  }
  if (opts.buckets) {
    const set = opts.buckets instanceof Set ? opts.buckets : new Set(opts.buckets as string[]);
    if (!set.has(resolved.bucket) && !set.has(parsed.bucket)) {
      report?.unmappedBuckets.add(parsed.bucket);
      return null;
    }
  }
  let name: string;
  try {
    name = normalizeKey(parsed.path);
  } catch {
    return null;
  }
  const bucket = storage.bucket(resolved.bucket);
  const grants = parsed.signed || parsed.kind === "gs" || (parsed.kind === "firebase" && /[?&]token=/.test(url));
  if (bucket.isPrivateObject(name)) {
    if (opts.isPublicObject?.(resolved.bucket, name)) {
      const u = urlOrNull(bucket, bucket.publicKey(name));
      if (u && report) report.rewritten++;
      return u;
    }
    if (!grants) {
      if (report) report.unsignedPrivate = (report.unsignedPrivate ?? 0) + 1;
      return null;
    }
    const secret = storage.options.capabilitySecret;
    if (!secret) throw new Error(`cinder storage: capabilitySecret is not set (needed for private bucket "${resolved.bucket}")`);
    const key = capabilityKey(secret, resolved.bucket, name, resolved.capPrefix);
    const signer = bucket.signer();
    const out = signer ? await signer(key, longExpiry(parsed, opts), { bucket: resolved.bucket, name }) : urlOrNull(bucket, key);
    if (out && report) report.rewritten++;
    return out;
  }
  const key = bucket.publicKey(name);
  const signer = bucket.signer();
  if (!signer) {
    const u = urlOrNull(bucket, key);
    if (u && report) report.rewritten++;
    return u;
  }
  if (!grants) return null;
  const out = await signer(key, longExpiry(parsed, opts), { bucket: resolved.bucket, name });
  if (report) report.rewritten++;
  return out;
}

function longExpiry(parsed: { signed: boolean; signedExpires?: number }, opts: RewriteOptions): number {
  if (parsed.signed && parsed.signedExpires !== undefined) return parsed.signedExpires;
  const now = opts.nowUnix ?? Math.floor(Date.now() / 1000);
  return now + (opts.longLivedTtlSec ?? 10 * 365 * 24 * 3600);
}

/** Rewrites every Google storage URL inside a string (markdown, HTML, JSON text). */
export async function rewriteUrlsInString(text: string, opts: RewriteOptions = {}, report?: RewriteReport): Promise<string> {
  if (opts.rewriteGsUris && /^gs:\/\/\S+$/.test(text)) {
    return (await rewriteStorageUrl(text, opts, report)) ?? text;
  }
  const matches = [...text.matchAll(GOOGLE_STORAGE_URL_RE)];
  if (!matches.length) return text;
  const replacements = await Promise.all(
    matches.map(async (m) => {
      const match = m[0];
      // Sentence punctuation right after a URL is not part of it.
      const trail = /[.,;:!?]+$/.exec(match)?.[0] ?? "";
      const core = trail ? match.slice(0, -trail.length) : match;
      // URLs inside HTML attributes / JSON text may have &amp; entities.
      const decoded = core.replace(/&amp;/g, "&");
      const out = await rewriteStorageUrl(decoded, opts, report);
      if (out === null) return match;
      return (decoded !== core ? out.replace(/&/g, "&amp;") : out) + trail;
    })
  );
  let result = "";
  let last = 0;
  matches.forEach((m, i) => {
    result += text.slice(last, m.index) + replacements[i];
    last = m.index! + m[0].length;
  });
  return result + text.slice(last);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-walks a document value (plain objects, arrays, strings) and returns a rewritten copy.
 * Non-plain objects (Timestamps, Buffers, Dates) are returned as-is. The input is not mutated.
 */
export async function rewriteUrlsInValue<T>(
  value: T,
  opts: RewriteOptions = {},
  report: RewriteReport = { rewritten: 0, unmappedBuckets: new Set() }
): Promise<{ value: T; report: RewriteReport }> {
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string") return rewriteUrlsInString(v, opts, report);
    if (Array.isArray(v)) {
      const out = await Promise.all(v.map(walk));
      return out.some((y, i) => y !== v[i]) ? out : v;
    }
    if (isPlainObject(v)) {
      const entries = Object.entries(v);
      const vals = await Promise.all(entries.map(([, x]) => walk(x)));
      if (!vals.some((y, i) => y !== entries[i][1])) return v;
      const out: Record<string, unknown> = {};
      entries.forEach(([k], i) => (out[k] = vals[i]));
      return out;
    }
    return v;
  };
  return { value: (await walk(value)) as T, report };
}
