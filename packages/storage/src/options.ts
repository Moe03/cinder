/**
 * Typed configuration for the server-side Storage. Nothing is read from the environment: you pass an options object
 * to `createStorage()` / `new Storage()`, or once to `configureStorage()` for the default `getStorage()`.
 */
import type { StorageAdapter } from "./adapters/types.js";
import { StorageApiError } from "./errors.js";
import type { StorageEventSink } from "./events.js";
import { canonicalBucketName, DEFAULT_CAPABILITY_PREFIX, DEFAULT_PREFIX, expandPrefix, type BucketNameOptions } from "./layout.js";

/** Default lifetime of signed download URLs (getDownloadURL with a signer, the upload handler): 7 days. */
export const DEFAULT_DOWNLOAD_URL_TTL_SEC = 7 * 24 * 3600;

/** Produces a time-limited read URL for a backend key. */
export type UrlSigner = (key: string, expiresUnix: number, target: { bucket: string; name: string }) => string | Promise<string>;

/** What `getSignedUrl({ action: "write" | "resumable" | "delete" })` asks a WriteUrlSigner for. */
export interface WriteUrlRequest {
  action: "write" | "resumable" | "delete";
  bucket: string;
  name: string;
  expiresUnix: number;
  /** The Content-Type the upload must send ("" or absent: any). */
  contentType?: string;
}

/** Produces signed write / resumable / delete URLs. `writeUrlSigner()` from "@cinderdb/storage/server" makes one. */
export type WriteUrlSigner = (req: WriteUrlRequest) => string | Promise<string>;

export interface StorageOptions extends BucketNameOptions {
  /** The backend: `fsAdapter()`, `s3Adapter()`, `bunnyAdapter()`, `memoryAdapter()` or your own. */
  adapter: StorageAdapter;
  /**
   * Folder of each bucket inside the backend, "{bucket}" is replaced by the bucket name. Default "{bucket}/".
   * A prefix without "{bucket}" (e.g. "" for one backend per bucket) allows only one bucket: `defaultBucket`.
   */
  prefix?: string;
  /** Only these buckets may be used (others fail with 403). Default: any valid name. */
  allowedBuckets?: string[];
  /** Buckets that are refused outright (403), e.g. ones holding backups that must never be served. */
  blockedBuckets?: string[];
  /**
   * Buckets whose objects are private. On a public backend (a CDN without signing) their objects are stored under
   * per-object capability keys, so the URL is the access grant. Needs `capabilitySecret`.
   */
  privateBuckets?: string[];
  /** Folder for capability keys, "{bucket}" is replaced. Default "_cap/{bucket}/". */
  capabilityPrefix?: string;
  /** HMAC secret for capability keys, at least 32 characters. Same value in every process that writes or links. */
  capabilitySecret?: string;
  /** Object names that stay public even in a private bucket (e.g. static build bundles). */
  publicPaths?: RegExp;
  /** Base URL that serves backend keys publicly. Overrides the adapter's own `publicUrl()`. */
  publicBaseUrl?: string;
  /** How `getSignedUrl()` signs. Default: the adapter's `signedUrl()` when it has one, else the public URL. */
  urlSigner?: UrlSigner;
  /**
   * Whether objects at their public key are world-readable (so `makePublic()` / `isPublic()` mean something).
   * Default: true when there is a public URL and no signer.
   */
  publicRead?: boolean;
  /**
   * Lifetime of `getDownloadURL()` URLs when a signer is used. Default 7 days. Firebase download URLs never expire:
   * set a longer value if your app stores these URLs, and revoke by rotating the signing secret.
   */
  downloadUrlTtlSec?: number;
  /**
   * Signs `getSignedUrl()` URLs for the write, resumable and delete actions. Use `writeUrlSigner({ baseUrl, secret })`
   * from "@cinderdb/storage/server", whose URLs point at the storage handler (same `secret` as the handler).
   */
  writeUrlSigner?: WriteUrlSigner;
  /** Receives one event per object finalize, delete and metadata update (see events.ts). */
  onEvent?: StorageEventSink;
  /**
   * Backend folder where resumable upload sessions keep their chunks until the upload completes. Default "_uploads/".
   * Shared by every process, so a session survives a restart and works behind a load balancer.
   */
  uploadStagingPrefix?: string;
}

export const DEFAULT_UPLOAD_STAGING_PREFIX = "_uploads/";

export interface ResolvedBucket {
  /** Canonical bucket name. */
  bucket: string;
  /** Backend folder of the bucket's public objects ("" or ending with "/"). */
  prefix: string;
  /** Backend folder of the bucket's capability keys. */
  capPrefix: string;
  /** Objects of this bucket get capability keys. */
  private: boolean;
}

export function validateOptions(o: StorageOptions): StorageOptions {
  if (!o || typeof o !== "object" || !o.adapter) throw new Error("cinder storage: options.adapter is required");
  if (o.capabilitySecret !== undefined && o.capabilitySecret.length < 32) {
    throw new Error("cinder storage: capabilitySecret must be at least 32 characters");
  }
  const prefix = o.prefix ?? DEFAULT_PREFIX;
  if (!prefix.includes("{bucket}") && !o.defaultBucket) {
    throw new Error('cinder storage: a prefix without "{bucket}" needs defaultBucket (it allows only that bucket)');
  }
  return o;
}

export function resolveBucket(o: StorageOptions, name: string | undefined): ResolvedBucket {
  let bucket: string;
  try {
    bucket = canonicalBucketName(name, o);
  } catch (e) {
    throw new StorageApiError(400, (e as Error).message);
  }
  if (o.blockedBuckets?.some((b) => canonicalBucketName(b, o) === bucket)) {
    throw new StorageApiError(403, `cinder storage: bucket "${bucket}" is blocked by configuration`);
  }
  if (o.allowedBuckets && !o.allowedBuckets.some((b) => canonicalBucketName(b, o) === bucket)) {
    throw new StorageApiError(403, `cinder storage: bucket "${bucket}" is not in allowedBuckets`);
  }
  const prefixT = o.prefix ?? DEFAULT_PREFIX;
  const capT = o.capabilityPrefix ?? DEFAULT_CAPABILITY_PREFIX;
  for (const t of [prefixT, capT]) {
    if (!t.includes("{bucket}") && bucket !== canonicalBucketName(o.defaultBucket, o)) {
      throw new StorageApiError(403, `cinder storage: prefix "${t}" has no "{bucket}", so only bucket "${o.defaultBucket}" is allowed`);
    }
  }
  const prefix = expandPrefix(prefixT, bucket);
  const capPrefix = expandPrefix(capT, bucket);
  const isPrivate = (o.privateBuckets ?? []).some((b) => canonicalBucketName(b, o) === bucket);
  if (isPrivate && capPrefix === prefix) {
    throw new Error("cinder storage: capabilityPrefix must differ from prefix for private buckets");
  }
  return { bucket, prefix, capPrefix, private: isPrivate };
}
