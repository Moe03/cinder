/**
 * Small HTTP endpoint that lets browsers upload without ever seeing backend credentials, and (optionally) serves
 * token-signed downloads for backends that have no public URL of their own (the fs adapter in development, a private
 * S3 bucket behind your API). Fetch-API shaped (`(Request) => Promise<Response>`), so it mounts in Bun.serve, a
 * Next.js route handler, Hono, or Express through a small adapter.
 *
 *   POST {base}/sign    {bucket, path, contentType, size, customMetadata?, cacheControl?, contentDisposition?,
 *                        contentEncoding?, contentLanguage?}
 *                       -> {uploadUrl, expiresAt}             (authorize "upload")
 *   PUT  {base}/upload?t=<token>   raw bytes                   (token checks bucket/path/type/exact size; usable once)
 *                       -> {bucket, fullPath, name, size, contentType, generation, metageneration, timeCreated, updated,
 *                           customMetadata, md5Hash, crc32c, downloadUrl}
 *   POST {base}/resumable  same body as /sign -> {sessionUrl, expiresAt}   (authorize "upload"; a resumable session)
 *   PUT  {base}/session?u=<session>   one chunk, Content-Range: bytes S-E/T   -> 308 {committed} | 200 result
 *                       Content-Range: bytes * /T, no body: the offset query  -> 308 {committed} | 200 result
 *                       (the final chunk may carry x-goog-hash: crc32c=<base64>, checked before anything is stored)
 *   DELETE {base}/session?u=<session>                         cancels the session, drops its chunks (499)
 *   PUT  {base}/object?t=<signed>      raw bytes              (File.getSignedUrl action "write")
 *   POST {base}/resumable?t=<signed>   x-goog-resumable: start -> 201, Location: <session URL>   (action "resumable")
 *   DELETE {base}/object?t=<signed>                            (action "delete") -> 204
 *   POST {base}/url     {bucket, path} -> {url}                (authorize "read")
 *   POST {base}/delete  {bucket, path} -> {ok: true}           (authorize "delete")
 *   POST {base}/list    {bucket, path ("" = root), maxResults?, pageToken?}
 *                       -> {prefixes, items, nextPageToken?}     (authorize "list"; one folder level, "/" delimited)
 *   POST {base}/metadata {bucket, path} -> metadata            (authorize "read")
 *   POST {base}/update-metadata {bucket, path, metadata} -> metadata   (authorize "update"; content type policy applies)
 *   POST {base}/bytes   {bucket, path, maxBytes?} -> raw bytes (authorize "read"; types outside the inline list come
 *                       back as application/octet-stream, so a Blob of them cannot render as a page)
 *   GET  {base}/download?t=<token>                             (download token from downloadUrlSigner, Range ok)
 *
 * Errors: {"error": {"code": "storage/unauthorized" | "storage/object-not-found" | ..., "message"}}
 * with the code strings the Firebase web SDK's StorageError uses, so browser catch blocks keep working.
 *
 * Session chunks are staged in the backend (see resumable.ts), so a session survives restarts and works across
 * processes; the session URL itself is the capability, like a Cloud Storage session URI.
 *
 * Uploaded content types go through a ContentTypePolicy (see content-policy.ts): types that could run script when
 * served from your CDN (HTML, SVG, XML, JavaScript, unknown) are stored download-only unless `authorize` allows them.
 */
import { randomBytes } from "node:crypto";
import { getStorage, type FileMetadata, type Storage } from "./admin.js";
import { attachmentDisposition, decideContentType, isInlineContentType, type ContentTypePolicy } from "./content-policy.js";
import { crc32cFromBase64 } from "./crc32c.js";
import { DEFAULT_DOWNLOAD_URL_TTL_SEC, type UrlSigner, type WriteUrlSigner } from "./options.js";
import { normalizeKey } from "./paths.js";
import {
  chainBytes,
  chainCrc32c,
  deleteQuietly,
  parseContentRange,
  partKey,
  readState,
  sessionDir,
  sweepUploadSessions,
  withFinalizeLock,
  type SessionState,
} from "./resumable.js";
import {
  signDownloadToken,
  signSessionToken,
  signSignedUrlToken,
  signUploadToken,
  verifyDownloadToken,
  verifySessionToken,
  verifySignedUrlToken,
  verifyUploadToken,
  type SessionTokenPayload,
  type UploadTokenPayload,
} from "./signing.js";

/**
 * "read": download URL, metadata and bytes of one object. "list": the names in one folder (`path` is the folder, ""
 * for the root). "update": metadata of an existing object (`contentType` is the requested type, if any).
 */
export type StorageAction = "upload" | "read" | "delete" | "list" | "update";

/**
 * What `authorize` sees, the way Firebase Storage rules see `request.resource`. For "upload": the object as it will
 * be stored (`contentType`, `size`, `customMetadata`, and cacheControl, contentDisposition, contentEncoding,
 * contentLanguage when the upload sets them). For "update": the requested `contentType` and the requested
 * `customMetadata` changes (a null value removes that key; `{}` when the update leaves custom metadata alone) and the
 * other fields it changes (null clears). Signed URLs (`getSignedUrl`) are grants of their own and skip `authorize`.
 */
export interface AuthorizeContext {
  request: Request;
  action: StorageAction;
  bucket: string;
  path: string;
  contentType?: string;
  size?: number;
  customMetadata?: Record<string, string | null>;
  cacheControl?: string | null;
  contentDisposition?: string | null;
  contentEncoding?: string | null;
  contentLanguage?: string | null;
}

export interface AuthorizeResult {
  maxBytes?: number;
  context?: string;
  /**
   * Upload only: keep the requested content type inline even when the content type policy would not. Applies only
   * when the sign request named a type (`AuthorizeContext.contentType`), so check that type before granting this.
   */
  allowAnyContentType?: boolean;
}

/** Remembers used upload token ids. Share one across processes (e.g. Redis SET NX with expiry) when you run several. */
export interface UploadTokenStore {
  /** True the first time `id` is seen, false after. Keep `id` until `expUnix` (the token expires then anyway). */
  consume(id: string, expUnix: number): boolean | Promise<boolean>;
}

/**
 * Process-local UploadTokenStore, the default. It only knows the tokens this process has seen: with several processes
 * or servers behind a load balancer, a token could be used once on each of them. Pass a shared `uploadTokenStore` then.
 */
export function memoryUploadTokenStore(): UploadTokenStore {
  const seen = new Map<string, number>();
  let nextPrune = 0;
  return {
    consume(id, expUnix) {
      const now = Math.floor(Date.now() / 1000);
      if (now >= nextPrune) {
        for (const [k, exp] of seen) if (exp < now) seen.delete(k);
        nextPrune = now + 60;
      }
      if (seen.has(id)) return false;
      seen.set(id, expUnix);
      return true;
    },
  };
}

export interface StorageHandlerOptions {
  /** HMAC secret for upload tokens. Server-only, at least 32 random characters. */
  secret: string;
  /**
   * Decide per request. Return false to deny; return {maxBytes} to tighten the size cap. For "upload", `context` is
   * signed into the upload token and handed to `runUpload` when the bytes arrive (e.g. the tenant the upload acts for).
   */
  authorize: (ctx: AuthorizeContext) => Promise<boolean | AuthorizeResult>;
  /**
   * Runs the storage write of a signed upload, with the `context` its sign request was authorized with. The upload
   * request itself carries only the token, so this is how the write gets the signer's context. Default: run as is.
   */
  runUpload?: (context: string | undefined, write: () => Promise<Response>) => Promise<Response>;
  storage?: Storage;
  /** Route prefix, default "/storage". */
  basePath?: string;
  /** Hard cap per upload, default 50 MB. */
  maxBytes?: number;
  /** Upload token lifetime, default 15 minutes. */
  uploadTokenTtlSec?: number;
  /**
   * Where used upload tokens are remembered, so each works once. Default: memoryUploadTokenStore(), which is per
   * process; give a shared store (e.g. Redis SET NX with the token's expiry) when more than one process serves uploads.
   */
  uploadTokenStore?: UploadTokenStore;
  /**
   * Lifetime of the download URLs that /upload and /url hand out when the backend signs URLs, default 7 days.
   * Firebase download URLs never expire; set a longer value if your app stores these URLs. Capability and public
   * URLs carry no expiry of their own.
   */
  downloadUrlTtlSec?: number;
  /**
   * Secret(s) of downloadUrlSigner(), to serve GET /download. Omit to turn the route off. A list accepts URLs signed
   * with any of them: to revoke every URL handed out so far, sign with a new secret and drop the old one; to rotate
   * without breaking URLs, list the new secret first and keep the old one until its URLs lapse.
   */
  downloadSecret?: string | string[];
  /** Which uploaded content types are served inline. Default: images, audio, video, PDF and plain text; others download-only. */
  contentTypes?: ContentTypePolicy;
  /** Largest chunk one session PUT may carry, default 64 MiB (the web client sends at most 16 MiB). */
  maxChunkBytes?: number;
  /** Lifetime of a resumable upload session, default 7 days (Cloud Storage's). */
  resumableSessionTtlSec?: number;
  /**
   * How often a request may trigger a background sweep of expired upload sessions' leftover chunks, default 600 s.
   * 0 turns it off (run `sweepUploadSessions()` yourself then).
   */
  sweepIntervalSec?: number;
  /**
   * Cross-origin access for browsers on other origins (the web client, signed URL PUTs). Like a bucket's CORS
   * configuration: answers preflights and exposes the headers resumable uploads read (Range, Location, x-goog-hash).
   * Omit when the app and this handler share an origin. No credentials mode: every route authenticates with a
   * bearer token or a signed URL, never cookies.
   */
  cors?: { origins: "*" | string[]; maxAgeSec?: number };
}

const CORS_EXPOSE = "Range, Location, ETag, Content-Range, Content-Length, Content-Type, x-goog-hash, x-goog-generation, x-goog-metageneration";
const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Content-Range, Content-Disposition, Cache-Control, Range, x-goog-resumable, x-goog-hash, x-upload-content-type, x-upload-content-length, x-goog-meta-*";

/** Wraps a handler with CORS answers. Exported for the standalone server. */
export function withCors(handler: (request: Request) => Promise<Response>, cors: { origins: "*" | string[]; maxAgeSec?: number }): (request: Request) => Promise<Response> {
  const allow = (origin: string | null): string | null => {
    if (!origin) return null;
    if (cors.origins === "*") return "*";
    return cors.origins.includes(origin) ? origin : null;
  };
  return async (request) => {
    const origin = allow(request.headers.get("origin"));
    if (request.method === "OPTIONS" && request.headers.has("access-control-request-method")) {
      if (!origin) return new Response(null, { status: 403 });
      const asked = request.headers.get("access-control-request-headers");
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET, HEAD, POST, PUT, DELETE",
          // x-goog-meta-* cannot be listed as a wildcard: echo what the browser asks for when it is all allowed.
          "access-control-allow-headers": asked && asked.split(",").every((h) => allowedHeader(h.trim().toLowerCase())) ? asked : CORS_ALLOW_HEADERS,
          "access-control-max-age": String(cors.maxAgeSec ?? 3600),
          vary: "Origin",
        },
      });
    }
    const res = await handler(request);
    if (!origin) return res;
    const headers = new Headers(res.headers);
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-expose-headers", CORS_EXPOSE);
    headers.append("vary", "Origin");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

function allowedHeader(h: string): boolean {
  return h.startsWith("x-goog-meta-") || CORS_ALLOW_HEADERS.toLowerCase().split(", ").includes(h);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function err(status: number, code: string, message: string): Response {
  return json(status, { error: { code: `storage/${code}`, message } });
}

/** Firebase FullMetadata fields of an object, from admin File metadata. */
function metadataJson(bucket: string, path: string, md: Record<string, any>) {
  return {
    bucket,
    fullPath: path,
    name: path.split("/").pop(),
    size: Number(md.size ?? 0),
    contentType: md.contentType ?? null,
    cacheControl: md.cacheControl || null,
    contentDisposition: md.contentDisposition ?? null,
    contentEncoding: md.contentEncoding ?? null,
    contentLanguage: md.contentLanguage ?? null,
    customMetadata: md.metadata ?? {},
    generation: md.generation ?? null,
    metageneration: md.metageneration ?? null,
    timeCreated: md.timeCreated ?? null,
    updated: md.updated ?? null,
    md5Hash: md.md5Hash ?? null,
    crc32c: md.crc32c ?? null,
  };
}

/** Custom metadata is capped so it fits a session URL: 64 keys, 8 KiB in all. */
function checkMetadataSize(md: Record<string, string> | undefined): string | null {
  if (!md) return null;
  if (Object.keys(md).length > 64) return "At most 64 custom metadata keys are allowed.";
  if (JSON.stringify(md).length > 8192) return "Custom metadata is larger than 8 KiB.";
  return null;
}

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v ? v.slice(0, max) : undefined);

function cleanMetadata(md: unknown): Record<string, string> | undefined {
  if (!md || typeof md !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(md as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(k)) continue;
    if (v === null || v === undefined) continue;
    out[k] = String(v).slice(0, 1024);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Reads the body but stops as soon as it passes `max` bytes (chunked bodies have no content-length). */
async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** "bytes=a-b" / "bytes=a-" / "bytes=-n" against a known size. Null = serve whole, "bad" = 416. */
function parseRange(h: string | null, size: number): { start: number; end: number } | null | "bad" {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1]) {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start > end || start >= size) return "bad";
  return { start, end };
}

/**
 * A UrlSigner for `StorageOptions.urlSigner` whose URLs point at this handler's GET /download route.
 * `baseUrl` is the absolute URL of the handler, e.g. "https://api.example.com/storage".
 */
export function downloadUrlSigner(opts: { baseUrl: string; secret: string }): UrlSigner {
  if (!opts.secret || opts.secret.length < 32) throw new Error("cinder storage: download secret must be at least 32 characters");
  const base = opts.baseUrl.replace(/\/+$/, "");
  return (_key, expiresUnix, target) => `${base}/download?t=${encodeURIComponent(signDownloadToken(opts.secret, { b: target.bucket, p: target.name, exp: expiresUnix }))}`;
}

/**
 * A WriteUrlSigner for `StorageOptions.writeUrlSigner`: `getSignedUrl({ action: "write" | "resumable" | "delete" })`
 * URLs that point at this handler. `secret` is the handler's `secret`; `baseUrl` its absolute URL.
 */
export function writeUrlSigner(opts: { baseUrl: string; secret: string }): WriteUrlSigner {
  if (!opts.secret || opts.secret.length < 32) throw new Error("cinder storage: handler secret must be at least 32 characters");
  const base = opts.baseUrl.replace(/\/+$/, "");
  return (req) => {
    const k = req.action === "write" ? "w" : req.action === "resumable" ? "r" : "d";
    const t = encodeURIComponent(signSignedUrlToken(opts.secret, { k, b: req.bucket, p: req.name, ct: req.contentType ?? "", exp: req.expiresUnix }));
    return k === "r" ? `${base}/resumable?t=${t}` : `${base}/object?t=${t}`;
  };
}

export function createStorageHandler(opts: StorageHandlerOptions): (request: Request) => Promise<Response> {
  if (!opts.secret || opts.secret.length < 32) throw new Error("cinder storage: handler secret must be at least 32 characters");
  const downloadSecrets = opts.downloadSecret === undefined ? [] : typeof opts.downloadSecret === "string" ? [opts.downloadSecret] : [...opts.downloadSecret];
  for (const s of downloadSecrets) {
    if (s === opts.secret) throw new Error("cinder storage: use a different downloadSecret than the upload secret");
    if (!s || s.length < 32) throw new Error("cinder storage: download secret must be at least 32 characters");
  }
  const usedTokens = opts.uploadTokenStore ?? memoryUploadTokenStore();
  const base = (opts.basePath ?? "/storage").replace(/\/+$/, "");
  const hardMax = opts.maxBytes ?? 50 * 1024 * 1024;
  const tokenTtl = opts.uploadTokenTtlSec ?? 15 * 60;
  const urlTtl = opts.downloadUrlTtlSec ?? DEFAULT_DOWNLOAD_URL_TTL_SEC;
  const storage = () => opts.storage ?? getStorage();

  async function readTarget(request: Request): Promise<{ bucket: string; path: string; body: any } | Response> {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return err(400, "invalid-argument", "JSON body required");
    }
    if (typeof body?.bucket !== "string" || typeof body?.path !== "string") {
      return err(400, "invalid-argument", "bucket and path are required");
    }
    try {
      return { bucket: body.bucket, path: normalizeKey(body.path), body };
    } catch (e: any) {
      return err(400, "invalid-argument", e?.message || "invalid path");
    }
  }

  async function allowed(ctx: AuthorizeContext): Promise<AuthorizeResult | null> {
    try {
      const r = await opts.authorize(ctx);
      if (!r) return null;
      return r === true ? {} : r;
    } catch (e) {
      console.error("[cinder storage] authorize threw:", e);
      return null;
    }
  }

  function storedType(bucket: string, path: string, requested: string, allowAny: boolean) {
    const adapter = storage().bucket(bucket).adapter;
    return decideContentType(requested, path, opts.contentTypes, !!adapter.supportsContentDisposition, allowAny);
  }

  /**
   * The stored type, disposition and headers of an upload from its signed fields. Only signed data decides the
   * stored type: an upload request's own Content-Type header never does. Without a signed type the type is guessed
   * from the (signed) name, and anything not inline-safe is stored download-only.
   */
  function uploadSaveOptions(f: { b: string; p: string; ct: string; ax?: 1; cc?: string; cd?: string; ce?: string; cl?: string; md?: Record<string, string> }) {
    const decided = storedType(f.b, f.p, f.ct, f.ax === 1 && !!f.ct);
    if ("rejected" in decided) return err(415, "invalid-argument", `Uploads of type ${decided.rejected} are not allowed.`);
    const adapter = storage().bucket(f.b).adapter;
    let disposition = decided.contentDisposition ?? (adapter.supportsContentDisposition ? f.cd : undefined);
    if (!f.ct && !disposition && decided.contentType === "application/octet-stream" && adapter.supportsContentDisposition) {
      disposition = attachmentDisposition(f.p);
    }
    return {
      contentType: decided.contentType,
      metadata: { cacheControl: f.cc, contentDisposition: disposition, contentEncoding: f.ce, contentLanguage: f.cl, metadata: f.md },
    };
  }

  /** The upload response: Firebase FullMetadata fields plus the download URL. */
  async function uploadResult(bucket: string, path: string, md: FileMetadata): Promise<Record<string, unknown>> {
    const file = storage().bucket(bucket).file(path);
    let downloadUrl: string | null = null;
    try {
      [downloadUrl] = await file.getSignedUrl({ action: "read", expires: Date.now() + urlTtl * 1000 });
    } catch (e: any) {
      // A backend with no public URL and no signer still accepts uploads; it just has no URL to hand out.
      if (e?.code !== 501) throw e;
    }
    return { ...metadataJson(bucket, path, md), downloadUrl };
  }

  async function writeUpload(payload: UploadTokenPayload, body: Uint8Array): Promise<Response> {
    const save = uploadSaveOptions(payload);
    if (save instanceof Response) return save;
    const md = await storage().bucket(payload.b).file(payload.p).writeFrom(body, save);
    return json(200, await uploadResult(payload.b, payload.p, md));
  }

  // -------------------------------------------------------------------------
  // Resumable sessions
  // -------------------------------------------------------------------------

  const maxChunk = opts.maxChunkBytes ?? 64 * 1024 * 1024;
  const sessionTtl = opts.resumableSessionTtlSec ?? 7 * 24 * 3600;
  const sweepEvery = opts.sweepIntervalSec ?? 600;
  let nextSweep = Math.floor(Date.now() / 1000) + 60;

  function maybeSweep(): void {
    if (sweepEvery <= 0) return;
    const now = Math.floor(Date.now() / 1000);
    if (now < nextSweep) return;
    nextSweep = now + sweepEvery;
    let st: Storage;
    try {
      st = storage();
    } catch {
      return;
    }
    void sweepUploadSessions(st).catch((e) => console.warn("[cinder storage] upload session sweep failed:", e?.message ?? e));
  }

  function sessionPath(payload: SessionTokenPayload): string {
    return `${base}/session?u=${encodeURIComponent(signSessionToken(opts.secret, payload))}`;
  }

  function newSession(fields: Omit<SessionTokenPayload, "id" | "exp">): SessionTokenPayload {
    return { ...fields, id: randomBytes(16).toString("base64url"), exp: Math.floor(Date.now() / 1000) + sessionTtl };
  }

  function incomplete(committed: number): Response {
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (committed > 0) headers.range = `bytes=0-${committed - 1}`;
    return new Response(JSON.stringify({ committed }), { status: 308, headers });
  }

  async function finalizeSession(payload: SessionTokenPayload, state: SessionState, clientCrc: string | null): Promise<Response> {
    const st = storage();
    const adapter = st.adapter;
    const dir = sessionDir(st, payload);
    const save = uploadSaveOptions(payload);
    if (save instanceof Response) return save;
    const write = async (): Promise<Response> => {
      const crc = clientCrc ?? (await chainCrc32c(adapter, state.chain));
      let md: FileMetadata;
      try {
        md = await st.bucket(payload.b).file(payload.p).writeFrom(chainBytes(adapter, state.chain), { ...save, crc32c: crc });
      } catch (e: any) {
        if (e?.code === 400 && e?.errors?.[0]?.reason === "invalidChecksum") {
          // The staged bytes are not what the client has: drop them, the upload has to start over.
          await deleteQuietly(adapter, state.keys);
          return err(400, "invalid-checksum", e.message);
        }
        throw e;
      }
      const result = await uploadResult(payload.b, payload.p, md);
      await adapter.put(`${dir}done.json`, new TextEncoder().encode(JSON.stringify(result)), { contentType: "application/json" });
      await deleteQuietly(
        adapter,
        state.keys.filter((k) => k !== `${dir}done.json` && k !== `${dir}lock`)
      );
      return json(200, result);
    };
    const busy = async (): Promise<Response> => {
      // Another request is assembling this session: wait for its result.
      for (let i = 0; i < 60; i++) {
        const now = await readState(adapter, dir);
        if (now.done) return json(200, now.done);
        await new Promise((r) => setTimeout(r, 500));
      }
      return err(503, "unknown", "The upload is being finalized; query the session again.");
    };
    return withFinalizeLock(adapter, dir, payload.id, () => (opts.runUpload ? opts.runUpload(payload.cx, write) : write()), busy);
  }

  async function sessionPut(request: Request, payload: SessionTokenPayload): Promise<Response> {
    const st = storage();
    const adapter = st.adapter;
    const dir = sessionDir(st, payload);
    const range = parseContentRange(request.headers.get("content-range"));
    if (range === "bad") return err(400, "invalid-argument", "Content-Range must be 'bytes S-E/T', 'bytes S-E/*' or 'bytes */T'.");
    const hash = /(?:^|,)\s*crc32c=([A-Za-z0-9+/=]+)/.exec(request.headers.get("x-goog-hash") ?? "");
    const clientCrc = hash && crc32cFromBase64(hash[1]) !== null ? hash[1] : null;
    let state = await readState(adapter, dir);
    if (state.done) {
      await request.body?.cancel().catch(() => undefined);
      return json(200, state.done);
    }
    const declaredTotal = range.kind === "whole" ? Number(request.headers.get("content-length") ?? NaN) : range.total;
    const total = declaredTotal ?? payload.sz ?? null;
    if (total !== null && Number.isFinite(total)) {
      if (payload.sz !== undefined && total !== payload.sz) return err(400, "invalid-argument", `The session was started for ${payload.sz} bytes, not ${total}.`);
      if (total > payload.max) return err(413, "quota-exceeded", `File is larger than ${payload.max} bytes.`);
    }
    if (range.kind === "query") {
      if (total !== null && state.committed === total) return finalizeSession(payload, state, clientCrc);
      return incomplete(state.committed);
    }
    const start = range.kind === "chunk" ? range.start : 0;
    const length = range.kind === "chunk" ? range.end - range.start + 1 : Number(request.headers.get("content-length") ?? NaN);
    if (range.kind === "whole" && !Number.isFinite(length)) return err(411, "invalid-argument", "Content-Length or Content-Range is required.");
    if (length > maxChunk) return err(413, "invalid-argument", `A chunk may be at most ${maxChunk} bytes.`);
    if (start + length > payload.max) return err(413, "quota-exceeded", `File is larger than ${payload.max} bytes.`);
    if (start !== state.committed) {
      // Not where the session is: tell the client the offset, store nothing.
      await request.body?.cancel().catch(() => undefined);
      return incomplete(state.committed);
    }
    let body: Uint8Array | null;
    try {
      body = await readCapped(request, length);
    } catch {
      // The connection broke mid-chunk: nothing is stored, the client queries the offset and sends it again.
      return err(400, "invalid-argument", "The chunk was cut off.");
    }
    if (!body || body.byteLength !== length) {
      return err(400, "invalid-argument", `The chunk has ${body ? body.byteLength : "more than " + length} bytes, Content-Range says ${length}.`);
    }
    if (length > 0) await adapter.put(partKey(dir, start, length), body, { contentType: "application/octet-stream" });
    state = await readState(adapter, dir);
    if (total !== null && Number.isFinite(total) && state.committed === total) return finalizeSession(payload, state, clientCrc);
    return incomplete(state.committed);
  }

  /** A request body as an async source that fails with 413 past `max` bytes (streamed writes of signed URLs). */
  async function* cappedBody(request: Request, max: number): AsyncGenerator<Uint8Array> {
    if (!request.body) return;
    let total = 0;
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > max) {
        const e: any = new Error(`Body is larger than ${max} bytes.`);
        e.code = 413;
        throw e;
      }
      yield chunk;
    }
  }

  function googMetadata(request: Request): Record<string, string> | undefined {
    const md: Record<string, string> = {};
    request.headers.forEach((v, k) => {
      if (k.toLowerCase().startsWith("x-goog-meta-")) md[k.slice("x-goog-meta-".length)] = v;
    });
    return cleanMetadata(md);
  }

  async function download(request: Request, url: URL): Promise<Response> {
    if (!downloadSecrets.length) return err(404, "unknown", "Not found");
    const payload = verifyDownloadToken(downloadSecrets, url.searchParams.get("t") || "");
    if (!payload) return err(403, "unauthorized", "Download token is invalid or expired.");
    const file = storage().bucket(payload.b).file(payload.p);
    let head: Awaited<ReturnType<typeof file.getMetadata>>[0];
    try {
      [head] = await file.getMetadata();
    } catch (e: any) {
      if (e?.code === 404) return err(404, "object-not-found", `Object '${payload.p}' does not exist.`);
      throw e;
    }
    const size = Number(head.size ?? 0);
    const got = { info: { contentType: head.contentType, contentDisposition: head.contentDisposition, cacheControl: head.cacheControl, etag: head.etag } };
    const type = got.info.contentType || "application/octet-stream";
    const disposition =
      got.info.contentDisposition ?? (isInlineContentType(type, opts.contentTypes?.inline) ? undefined : attachmentDisposition(payload.p));
    const headers: Record<string, string> = {
      "content-type": type,
      "accept-ranges": "bytes",
      // User uploads served from an API origin: never sniffed or run as a page.
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": got.info.cacheControl || "private, max-age=3600",
    };
    if (disposition) headers["content-disposition"] = disposition;
    if (got.info.etag) headers.etag = got.info.etag;
    if (head.contentEncoding) headers["content-encoding"] = head.contentEncoding;
    if (head.contentLanguage) headers["content-language"] = head.contentLanguage;
    if (request.method === "HEAD") return new Response(null, { status: 200, headers: { ...headers, "content-length": String(size) } });
    const range = parseRange(request.headers.get("range"), size);
    if (range === "bad") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
    const body = await file.readStream(range ? { start: range.start, end: range.end } : undefined);
    if (!body) return err(404, "object-not-found", `Object '${payload.p}' does not exist.`);
    if (range) {
      return new Response(body.stream, {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": String(range.end - range.start + 1) },
      });
    }
    return new Response(body.stream, { status: 200, headers: { ...headers, "content-length": String(size) } });
  }

  return opts.cors ? withCors(handle, opts.cors) : handle;

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : null;
    try {
      maybeSweep();
      if ((route === "/sign" || route === "/resumable") && request.method === "POST" && !url.searchParams.has("t")) {
        const t = await readTarget(request);
        if (t instanceof Response) return t;
        const contentType = typeof t.body.contentType === "string" ? t.body.contentType : "";
        const size = Number(t.body.size);
        if (!Number.isFinite(size) || size < 0) return err(400, "invalid-argument", "size is required");
        const md = cleanMetadata(t.body.customMetadata);
        const mdProblem = checkMetadataSize(md);
        if (mdProblem) return err(400, "invalid-argument", mdProblem);
        const headerFields = {
          cc: str(t.body.cacheControl, 200),
          cd: str(t.body.contentDisposition, 500),
          ce: str(t.body.contentEncoding, 100),
          cl: str(t.body.contentLanguage, 100),
        };
        // The session token carries exactly these fields, so the bytes that arrive later (one upload, or the chunks of
        // a resumable session up to the last one) cannot change what was authorized.
        const ok = await allowed({
          request,
          action: "upload",
          bucket: t.bucket,
          path: t.path,
          contentType,
          size,
          customMetadata: { ...(md ?? {}) },
          ...(headerFields.cc !== undefined ? { cacheControl: headerFields.cc } : {}),
          ...(headerFields.cd !== undefined ? { contentDisposition: headerFields.cd } : {}),
          ...(headerFields.ce !== undefined ? { contentEncoding: headerFields.ce } : {}),
          ...(headerFields.cl !== undefined ? { contentLanguage: headerFields.cl } : {}),
        });
        if (!ok) return err(403, "unauthorized", "User does not have permission to upload here.");
        const max = Math.min(hardMax, ok.maxBytes ?? hardMax);
        if (size > max) return err(413, "quota-exceeded", `File is larger than ${max} bytes.`);
        void storage().bucket(t.bucket).resolved; // throws for refused buckets
        const allowAny = ok.allowAnyContentType === true;
        // Checked here too (not only at upload) so a refused type fails before any bytes move. An empty type is judged
        // by the name, and `allowAnyContentType` only applies to a type the authorizer saw.
        const decided = storedType(t.bucket, t.path, contentType, allowAny && !!contentType);
        if ("rejected" in decided) return err(415, "invalid-argument", `Uploads of type ${decided.rejected} are not allowed.`);
        const fields = {
          b: t.bucket,
          p: t.path,
          ct: contentType,
          ax: allowAny && contentType ? (1 as const) : undefined,
          md,
          ...headerFields,
          cx: typeof ok.context === "string" && ok.context ? ok.context.slice(0, 200) : undefined,
        };
        const adapter = storage().bucket(t.bucket).adapter;
        if ((fields.ce || fields.cl) && !adapter.supportsContentEncoding) {
          return err(400, "invalid-argument", `contentEncoding and contentLanguage are not supported by the ${adapter.kind} adapter.`);
        }
        if (route === "/resumable") {
          const session = newSession({ ...fields, sz: size, max: Math.min(max, size) });
          return json(200, { sessionUrl: sessionPath(session), expiresAt: session.exp });
        }
        const exp = Math.floor(Date.now() / 1000) + tokenTtl;
        const token = signUploadToken(opts.secret, { ...fields, max: Math.min(max, size), sz: size, n: randomBytes(16).toString("base64url"), exp });
        return json(200, { uploadUrl: `${base}/upload?t=${encodeURIComponent(token)}`, expiresAt: exp });
      }

      if (route === "/resumable" && request.method === "POST" && url.searchParams.has("t")) {
        // Signed resumable URL (File.getSignedUrl action "resumable"), Cloud Storage style.
        const signed = verifySignedUrlToken(opts.secret, url.searchParams.get("t") || "");
        if (!signed || signed.k !== "r") return err(403, "unauthorized", "Signed URL is invalid or expired.");
        if ((request.headers.get("x-goog-resumable") || "").toLowerCase() !== "start") {
          return err(400, "invalid-argument", "A resumable start needs the header x-goog-resumable: start.");
        }
        const sent = (request.headers.get("x-upload-content-type") || request.headers.get("content-type") || "").split(";")[0].trim();
        if (signed.ct && sent && sent !== signed.ct.split(";")[0].trim()) return err(403, "unauthorized", "Content-Type does not match the signed URL.");
        const declared = request.headers.get("x-upload-content-length");
        const sz = declared !== null && /^\d+$/.test(declared) ? Number(declared) : undefined;
        if (sz !== undefined && sz > hardMax) return err(413, "quota-exceeded", `File is larger than ${hardMax} bytes.`);
        await request.body?.cancel().catch(() => undefined);
        void storage().bucket(signed.b).resolved;
        const ct = signed.ct || sent;
        const decided = storedType(signed.b, signed.p, ct, !!signed.ct);
        if ("rejected" in decided) return err(415, "invalid-argument", `Uploads of type ${decided.rejected} are not allowed.`);
        const md = googMetadata(request);
        const mdProblem = checkMetadataSize(md);
        if (mdProblem) return err(400, "invalid-argument", mdProblem);
        const session = newSession({ b: signed.b, p: signed.p, ct, ax: signed.ct ? 1 : undefined, md, sz, max: sz ?? hardMax });
        const location = new URL(sessionPath(session), request.url).toString();
        return new Response(JSON.stringify({ sessionUrl: location, expiresAt: session.exp }), {
          status: 201,
          headers: { location, "content-type": "application/json", "cache-control": "no-store" },
        });
      }

      if (route === "/session" && (request.method === "PUT" || request.method === "POST" || request.method === "DELETE")) {
        const session = verifySessionToken(opts.secret, url.searchParams.get("u") || "");
        if (!session) return err(404, "unknown", "Upload session is invalid or expired.");
        if (request.method === "DELETE") {
          const st = storage();
          const state = await readState(st.adapter, sessionDir(st, session));
          await deleteQuietly(st.adapter, state.keys);
          // Cloud Storage answers a cancelled session with 499.
          return new Response(null, { status: 499 });
        }
        return await sessionPut(request, session);
      }

      if (route === "/object" && (request.method === "PUT" || request.method === "DELETE")) {
        const signed = verifySignedUrlToken(opts.secret, url.searchParams.get("t") || "");
        const want = request.method === "PUT" ? "w" : "d";
        if (!signed || signed.k !== want) return err(403, "unauthorized", "Signed URL is invalid or expired.");
        const file = storage().bucket(signed.b).file(signed.p);
        if (request.method === "DELETE") {
          try {
            await file.delete();
          } catch (e: any) {
            if (e?.code === 404) return err(404, "object-not-found", `Object '${signed.p}' does not exist.`);
            throw e;
          }
          return new Response(null, { status: 204 });
        }
        const sent = (request.headers.get("content-type") || "").split(";")[0].trim();
        if (signed.ct && sent !== signed.ct.split(";")[0].trim()) return err(403, "unauthorized", "Content-Type does not match the signed URL.");
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > hardMax) return err(413, "quota-exceeded", `Body is larger than ${hardMax} bytes.`);
        const save = uploadSaveOptions({ b: signed.b, p: signed.p, ct: signed.ct || sent, ax: signed.ct ? 1 : undefined, md: googMetadata(request) });
        if (save instanceof Response) return save;
        try {
          const md = await file.writeFrom(cappedBody(request, hardMax), save);
          return json(200, await uploadResult(signed.b, signed.p, md));
        } catch (e: any) {
          if (e?.code === 413) return err(413, "quota-exceeded", e.message);
          throw e;
        }
      }

      if (route === "/upload" && (request.method === "PUT" || request.method === "POST")) {
        const payload = verifyUploadToken(opts.secret, url.searchParams.get("t") || "");
        if (!payload || typeof payload.n !== "string" || typeof payload.sz !== "number") {
          return err(403, "unauthorized", "Upload token is invalid or expired.");
        }
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > payload.max) {
          return err(413, "quota-exceeded", "Body is larger than the signed size.");
        }
        const sentType = (request.headers.get("content-type") || "").split(";")[0].trim();
        if (payload.ct && sentType && sentType !== payload.ct.split(";")[0].trim()) {
          return err(400, "invalid-argument", "Content-Type does not match the signed upload.");
        }
        const body = await readCapped(request, payload.max);
        if (!body) return err(413, "quota-exceeded", "Body is larger than the signed size.");
        if (body.byteLength !== payload.sz) return err(400, "invalid-argument", `Body is ${body.byteLength} bytes, the upload was signed for ${payload.sz}.`);
        // Single use: checked after the body is accepted, so a rejected attempt can be retried with the same token.
        if (!(await usedTokens.consume(payload.n, payload.exp))) return err(403, "unauthorized", "Upload token was already used.");
        const write = () => writeUpload(payload, body);
        return opts.runUpload ? await opts.runUpload(payload.cx, write) : await write();
      }

      if (route === "/url" && request.method === "POST") {
        const t = await readTarget(request);
        if (t instanceof Response) return t;
        if (!(await allowed({ request, action: "read", bucket: t.bucket, path: t.path }))) {
          return err(403, "unauthorized", "User does not have permission to read this object.");
        }
        const file = storage().bucket(t.bucket).file(t.path);
        const [exists] = await file.exists();
        if (!exists) return err(404, "object-not-found", `Object '${t.path}' does not exist.`);
        const [signed] = await file.getSignedUrl({ action: "read", expires: Date.now() + urlTtl * 1000 });
        return json(200, { url: signed });
      }

      if (route === "/delete" && request.method === "POST") {
        const t = await readTarget(request);
        if (t instanceof Response) return t;
        if (!(await allowed({ request, action: "delete", bucket: t.bucket, path: t.path }))) {
          return err(403, "unauthorized", "User does not have permission to delete this object.");
        }
        const file = storage().bucket(t.bucket).file(t.path);
        try {
          await file.delete();
        } catch (e: any) {
          if (e?.code === 404) return err(404, "object-not-found", `Object '${t.path}' does not exist.`);
          throw e;
        }
        return json(200, { ok: true });
      }

      if (route === "/list" && request.method === "POST") {
        let body: any;
        try {
          body = await request.json();
        } catch {
          return err(400, "invalid-argument", "JSON body required");
        }
        if (typeof body?.bucket !== "string" || typeof (body?.path ?? "") !== "string") return err(400, "invalid-argument", "bucket is required");
        const raw = String(body.path ?? "").replace(/^\/+|\/+$/g, "");
        let dir = "";
        try {
          dir = raw ? normalizeKey(raw) : "";
        } catch (e: any) {
          return err(400, "invalid-argument", e?.message || "invalid path");
        }
        const maxResults = body.maxResults === undefined || body.maxResults === null ? 1000 : Number(body.maxResults);
        if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000) {
          return err(400, "invalid-argument", "maxResults must be an integer from 1 to 1000.");
        }
        if (body.pageToken !== undefined && body.pageToken !== null && typeof body.pageToken !== "string") {
          return err(400, "invalid-argument", "pageToken must be a string");
        }
        if (!(await allowed({ request, action: "list", bucket: body.bucket, path: dir }))) {
          return err(403, "unauthorized", "User does not have permission to list here.");
        }
        const [files, next, extra] = await storage()
          .bucket(body.bucket)
          .getFiles({ prefix: dir ? `${dir}/` : "", delimiter: "/", maxResults, pageToken: body.pageToken || undefined, autoPaginate: false });
        return json(200, {
          prefixes: extra.prefixes.map((p) => p.replace(/\/+$/, "")).filter(Boolean),
          items: files.map((f) => f.name),
          ...(next?.pageToken ? { nextPageToken: next.pageToken } : {}),
        });
      }

      if (route === "/metadata" && request.method === "POST") {
        const t = await readTarget(request);
        if (t instanceof Response) return t;
        if (!(await allowed({ request, action: "read", bucket: t.bucket, path: t.path }))) {
          return err(403, "unauthorized", "User does not have permission to read this object.");
        }
        try {
          const [md] = await storage().bucket(t.bucket).file(t.path).getMetadata();
          return json(200, metadataJson(t.bucket, t.path, md));
        } catch (e: any) {
          if (e?.code === 404) return err(404, "object-not-found", `Object '${t.path}' does not exist.`);
          throw e;
        }
      }

      if (route === "/update-metadata" && request.method === "POST") {
        const t = await readTarget(request);
        if (t instanceof Response) return t;
        const md = t.body.metadata;
        if (!md || typeof md !== "object" || Array.isArray(md)) return err(400, "invalid-argument", "metadata object required");
        const requestedType = typeof md.contentType === "string" && md.contentType.trim() ? (md.contentType as string) : undefined;
        const custom: Record<string, string | null> = {};
        if (md.customMetadata !== undefined && md.customMetadata !== null) {
          if (typeof md.customMetadata !== "object" || Array.isArray(md.customMetadata)) return err(400, "invalid-argument", "customMetadata must be an object");
          for (const [k, v] of Object.entries(md.customMetadata as Record<string, unknown>)) {
            if (!/^[a-zA-Z0-9_-]{1,64}$/.test(k)) return err(400, "invalid-argument", `Invalid custom metadata key '${k.slice(0, 64)}'.`);
            custom[k] = v === null ? null : String(v).slice(0, 1024);
          }
        }
        const changed = (k: "cacheControl" | "contentDisposition" | "contentEncoding" | "contentLanguage") =>
          md[k] === null ? { [k]: null } : typeof md[k] === "string" ? { [k]: md[k] as string } : {};
        const ok = await allowed({
          request,
          action: "update",
          bucket: t.bucket,
          path: t.path,
          contentType: requestedType,
          customMetadata: { ...custom },
          ...changed("cacheControl"),
          ...changed("contentDisposition"),
          ...changed("contentEncoding"),
          ...changed("contentLanguage"),
        });
        if (!ok) return err(403, "unauthorized", "User does not have permission to update this object.");
        const file = storage().bucket(t.bucket).file(t.path);
        let current: Record<string, any>;
        try {
          [current] = await file.getMetadata();
        } catch (e: any) {
          if (e?.code === 404) return err(404, "object-not-found", `Object '${t.path}' does not exist.`);
          throw e;
        }
        // The content type policy decides the stored type and disposition, as for uploads: a type outside the inline
        // list stays download-only, whatever contentDisposition the browser asks for. allowAnyContentType applies
        // only to a type the authorizer saw.
        const decided = storedType(t.bucket, t.path, requestedType ?? current.contentType ?? "", requestedType !== undefined && ok.allowAnyContentType === true);
        if ("rejected" in decided) return err(415, "invalid-argument", `Objects of type ${decided.rejected} are not allowed.`);
        let disposition: string | null | undefined;
        if (decided.contentDisposition) disposition = decided.contentDisposition;
        else if (md.contentDisposition === null) disposition = null;
        else if (typeof md.contentDisposition === "string") disposition = md.contentDisposition.slice(0, 500);
        try {
          const header = (k: "cacheControl" | "contentEncoding" | "contentLanguage", max: number) =>
            md[k] === null ? { [k]: null } : typeof md[k] === "string" ? { [k]: (md[k] as string).slice(0, max) } : {};
          const [updated] = await file.setMetadata({
            contentType: decided.contentType,
            ...header("cacheControl", 200),
            ...header("contentEncoding", 100),
            ...header("contentLanguage", 100),
            ...(disposition !== undefined ? { contentDisposition: disposition } : {}),
            ...(Object.keys(custom).length ? { metadata: custom } : {}),
          });
          return json(200, metadataJson(t.bucket, t.path, updated));
        } catch (e: any) {
          if (e?.code === 501) return err(400, "invalid-argument", e.message);
          throw e;
        }
      }

      if (route === "/bytes" && request.method === "POST") {
        const t = await readTarget(request);
        if (t instanceof Response) return t;
        const maxBytes = t.body.maxBytes === undefined || t.body.maxBytes === null ? undefined : Number(t.body.maxBytes);
        if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 0)) return err(400, "invalid-argument", "maxBytes must be a non-negative integer");
        if (!(await allowed({ request, action: "read", bucket: t.bucket, path: t.path }))) {
          return err(403, "unauthorized", "User does not have permission to read this object.");
        }
        const file = storage().bucket(t.bucket).file(t.path);
        const got = await file.read(maxBytes ? { start: 0, end: maxBytes - 1 } : undefined);
        if (!got) return err(404, "object-not-found", `Object '${t.path}' does not exist.`);
        const body = maxBytes !== undefined ? got.body.subarray(0, maxBytes) : got.body;
        const stored = got.info.contentType || "application/octet-stream";
        return new Response(body as BodyInit, {
          status: 200,
          headers: {
            "content-type": isInlineContentType(stored, opts.contentTypes?.inline) ? stored : "application/octet-stream",
            "content-length": String(body.byteLength),
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "content-disposition": attachmentDisposition(t.path),
            "cache-control": "no-store",
          },
        });
      }

      if (route === "/download" && (request.method === "GET" || request.method === "HEAD")) {
        return await download(request, url);
      }

      return err(404, "unknown", "Not found");
    } catch (e: any) {
      if (e?.code === 400 || e?.code === 403) {
        return err(e.code === 400 ? 400 : 403, e.code === 400 ? "invalid-argument" : "unauthorized", e.message);
      }
      if (e?.code === 412) return err(412, "unknown", e.message);
      console.error("[cinder storage] handler error:", e);
      return err(500, "unknown", "Storage request failed.");
    }
  };
}
