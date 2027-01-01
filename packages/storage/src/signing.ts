/**
 * Server-only signing helpers.
 *
 * 1. Capability keys for objects of private buckets on a public CDN: the object's key carries an HMAC token, so its
 *    URL is the access grant ("the URL is the password") and one leaked URL reveals no other object's URL.
 * 2. Short-lived upload tokens for the browser upload endpoint, and download tokens for the handler's download route
 *    (HMAC-SHA256 over a JSON payload, domain-separated so one kind never verifies as the other).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { CAP_TOKEN_LEN, normalizeKey } from "./paths.js";

export { CAP_TOKEN_LEN } from "./paths.js";

const CAP_TOKEN_RE = new RegExp(`^[A-Za-z0-9_-]{${CAP_TOKEN_LEN}}_`);

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function requireSecret(secret: string, what: string): void {
  if (!secret || secret.length < 32) throw new Error(`cinder storage: ${what} must be at least 32 characters`);
}

// ---------------------------------------------------------------------------
// Capability keys
// ---------------------------------------------------------------------------

/**
 * Per-object capability token: base64url(HMAC-SHA256(secret, "cinder-cap-v1" NUL bucket NUL name)), first 32 chars.
 * Deterministic (no lookup table: every process with the secret computes the same key), and specific to one object.
 */
export function capabilityToken(secret: string, bucket: string, name: string): string {
  requireSecret(secret, "capability secret");
  const mac = createHmac("sha256", secret).update(`cinder-cap-v1\0${bucket}\0${normalizeKey(name)}`).digest();
  return base64url(mac).slice(0, CAP_TOKEN_LEN);
}

/**
 * Backend key of a private object: <capPrefix><dir>/<token>_<basename>. The directory layout of the object name is
 * kept (prefix listings stay one directory walk); the token sits in front of the file name, so the URL of the object
 * cannot be guessed from its name or from any other object's URL.
 */
export function capabilityKey(secret: string, bucket: string, name: string, capPrefix: string): string {
  const key = normalizeKey(name);
  const slash = key.lastIndexOf("/");
  const dir = slash >= 0 ? key.slice(0, slash + 1) : "";
  const base = key.slice(slash + 1);
  return `${capPrefix}${dir}${capabilityToken(secret, bucket, key)}_${base}`;
}

/**
 * Object name from a capability key relative to the bucket's capability prefix ("<dir>/<token>_<base>" -> "<dir>/<base>").
 * With a secret, the token must match the name (anything else in the folder is ignored). Null if it is not one.
 */
export function nameFromCapabilityKey(relKey: string, bucket: string, secret?: string): string | null {
  const slash = relKey.lastIndexOf("/");
  const dir = slash >= 0 ? relKey.slice(0, slash + 1) : "";
  const file = relKey.slice(slash + 1);
  if (!CAP_TOKEN_RE.test(file)) return null;
  const base = file.slice(CAP_TOKEN_LEN + 1);
  if (!base) return null;
  const name = dir + base;
  if (secret && !safeEqual(file.slice(0, CAP_TOKEN_LEN), capabilityToken(secret, bucket, name))) return null;
  return name;
}

// ---------------------------------------------------------------------------
// Upload and download tokens
// ---------------------------------------------------------------------------

export interface UploadTokenPayload {
  /** Bucket name (as the client used it). */
  b: string;
  /** Object name. */
  p: string;
  /** Content type the upload must carry ("" = any). */
  ct: string;
  /** Max bytes. */
  max: number;
  /** Expiry, unix seconds. */
  exp: number;
  /** Custom metadata to store with the object. */
  md?: Record<string, string>;
  cc?: string;
  /** Opaque context from the authorizer (StorageHandlerOptions.runUpload), e.g. a tenant id. */
  cx?: string;
  /** Random id: the handler accepts each token once. */
  n?: string;
  /** Exact byte size the upload must have. */
  sz?: number;
  /** 1 when `authorize` allowed any content type to be served inline. */
  ax?: 1;
  /** Content-Disposition, Content-Encoding and Content-Language the upload asked for. */
  cd?: string;
  ce?: string;
  cl?: string;
}

/**
 * A resumable upload session (the capability in its session URL). Everything the final write needs is signed in, so
 * the server keeps no session table: the chunks themselves, staged in the backend, are the only state.
 */
export interface SessionTokenPayload {
  /** Session id (random); names the staging folder. */
  id: string;
  b: string;
  p: string;
  /** Requested content type ("" = judged from the name). */
  ct: string;
  ax?: 1;
  md?: Record<string, string>;
  cc?: string;
  cd?: string;
  ce?: string;
  cl?: string;
  cx?: string;
  /** Exact total size, when known when the session started. */
  sz?: number;
  /** Size cap. */
  max: number;
  exp: number;
}

/** A URL signed by `File.getSignedUrl()` for write ("w"), resumable start ("r") or delete ("d"). */
export interface SignedUrlPayload {
  k: "w" | "r" | "d";
  b: string;
  p: string;
  /** Required Content-Type ("" = any). */
  ct: string;
  exp: number;
}

export interface DownloadTokenPayload {
  b: string;
  p: string;
  exp: number;
}

function signPayload(domain: string, secret: string, payload: object): string {
  requireSecret(secret, "token secret");
  const body = base64url(Buffer.from(JSON.stringify(payload)));
  const sig = base64url(createHmac("sha256", secret).update(`${domain}.${body}`).digest());
  return `${body}.${sig}`;
}

function verifyPayload<T extends { exp: number }>(domain: string, secret: string, token: string, nowUnix: number): T | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = base64url(createHmac("sha256", secret).update(`${domain}.${body}`).digest());
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof payload?.exp !== "number" || payload.exp < nowUnix) return null;
    return payload as T;
  } catch {
    return null;
  }
}

export function signUploadToken(secret: string, payload: UploadTokenPayload): string {
  return signPayload("cinder-upload-v1", secret, payload);
}

export function verifyUploadToken(secret: string, token: string, nowUnix = Math.floor(Date.now() / 1000)): UploadTokenPayload | null {
  return verifyPayload<UploadTokenPayload>("cinder-upload-v1", secret, token, nowUnix);
}

export function signSessionToken(secret: string, payload: SessionTokenPayload): string {
  return signPayload("cinder-session-v1", secret, payload);
}

export function verifySessionToken(secret: string, token: string, nowUnix = Math.floor(Date.now() / 1000)): SessionTokenPayload | null {
  const p = verifyPayload<SessionTokenPayload>("cinder-session-v1", secret, token, nowUnix);
  return p && typeof p.id === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(p.id) ? p : null;
}

export function signSignedUrlToken(secret: string, payload: SignedUrlPayload): string {
  return signPayload("cinder-signed-url-v1", secret, payload);
}

export function verifySignedUrlToken(secret: string, token: string, nowUnix = Math.floor(Date.now() / 1000)): SignedUrlPayload | null {
  return verifyPayload<SignedUrlPayload>("cinder-signed-url-v1", secret, token, nowUnix);
}

export function signDownloadToken(secret: string, payload: DownloadTokenPayload): string {
  return signPayload("cinder-download-v1", secret, payload);
}

/** Accepts tokens signed with any of `secret` (a list allows rotation: sign with the new one, keep the old one until its URLs may lapse). */
export function verifyDownloadToken(secret: string | readonly string[], token: string, nowUnix = Math.floor(Date.now() / 1000)): DownloadTokenPayload | null {
  for (const s of typeof secret === "string" ? [secret] : secret) {
    const payload = verifyPayload<DownloadTokenPayload>("cinder-download-v1", s, token, nowUnix);
    if (payload) return payload;
  }
  return null;
}
