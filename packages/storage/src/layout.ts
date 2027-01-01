/**
 * Where a bucket's objects live inside the backend, shared by the server and the browser client.
 * Runtime-neutral: no Node or Bun APIs here.
 *
 * Every bucket name a program uses becomes a folder in one backend:
 *   bucket "media", object "a/b.png"  ->  key "media/a/b.png"          (prefix "{bucket}/", the default)
 *   prefix ""                         ->  key "a/b.png"                 (one backend per bucket)
 * Objects of private buckets live under a per-object capability key instead (see capability.ts):
 *   ->  key "_cap/media/a/<32-char token>_b.png"                         (capabilityPrefix "_cap/{bucket}/")
 */

export const DEFAULT_PREFIX = "{bucket}/";
export const DEFAULT_CAPABILITY_PREFIX = "_cap/{bucket}/";

const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

export interface BucketNameOptions {
  /** Name used for `bucket()`, `(default)` and `getStorage()` with no name. */
  defaultBucket?: string;
  /** Extra names for the same bucket, e.g. `{ "my-app.firebasestorage.app": "my-app.appspot.com" }`. */
  aliases?: Record<string, string>;
}

/** Bucket name as written in code (`gs://x`, `(default)`, an alias) -> the canonical name. */
export function canonicalBucketName(name: string | undefined, opts: BucketNameOptions = {}): string {
  const n = `${name ?? ""}`.replace(/^gs:\/\//, "").replace(/\/+$/, "");
  if (!n || n === "(default)") {
    if (!opts.defaultBucket) throw new Error("cinder storage: no bucket name given and no defaultBucket configured");
    return canonicalBucketName(opts.defaultBucket, { aliases: opts.aliases });
  }
  const alias = opts.aliases?.[n];
  if (alias) return alias;
  if (!BUCKET_RE.test(n)) throw new Error(`cinder storage: invalid bucket name "${name}"`);
  return n;
}

/** Applies a "{bucket}" template. The result is "" or ends with "/". */
export function expandPrefix(template: string, bucket: string): string {
  const p = template.split("{bucket}").join(bucket).replace(/^\/+/, "");
  if (!p) return "";
  return p.endsWith("/") ? p : `${p}/`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parses a backend key back into bucket + object name for a prefix template. With a template that has no "{bucket}",
 * `fixedBucket` names the bucket. Returns null when the key is not under the template.
 */
export function parsePrefixedKey(template: string, key: string, fixedBucket?: string): { bucket: string; rest: string } | null {
  const t = template.replace(/^\/+/, "");
  if (!t.includes("{bucket}")) {
    if (!fixedBucket) return null;
    const pre = expandPrefix(t, fixedBucket);
    return key.startsWith(pre) ? { bucket: fixedBucket, rest: key.slice(pre.length) } : null;
  }
  const parts = (t.endsWith("/") ? t : `${t}/`).split("{bucket}").map(escapeRe);
  const re = new RegExp(`^${parts.join("([^/]+)")}(.+)$`);
  const m = re.exec(key);
  if (!m) return null;
  const buckets = m.slice(1, -1);
  if (buckets.some((b) => b !== buckets[0])) return null;
  return { bucket: buckets[0], rest: m[m.length - 1] };
}
