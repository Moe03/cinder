// The Cloud Storage JSON API v1 subset that @google-cloud/storage (and so firebase-admin's getStorage()) uses, on
// @cinderdb/storage. Admin only: every call needs the admin credentials of `access`, except the chunks of a resumable
// upload, whose session URI is the capability (as on Cloud Storage).
//
//   GET    /storage/v1/b/{bucket}                                   bucket resource (bucket.exists(), getMetadata())
//   POST|GET /storage/v1/b, DELETE /storage/v1/b/{bucket}           plain buckets, only with `devBuckets` (dev stack)
//   GET    /storage/v1/b/{bucket}/o                                 list: prefix, delimiter, maxResults, pageToken,
//                                                                   matchGlob, includeTrailingDelimiter
//   GET    /storage/v1/b/{bucket}/o/{object}                        object resource; alt=media: the bytes (Range ok)
//   PATCH  /storage/v1/b/{bucket}/o/{object}                        metadata patch (null removes); PUT replaces
//   DELETE /storage/v1/b/{bucket}/o/{object}
//   POST   /storage/v1/b/{b}/o/{o}/copyTo/b/{b2}/o/{o2}             copy (body: metadata of the copy)
//   POST   /storage/v1/b/{b}/o/{o}/rewriteTo/b/{b2}/o/{o2}          copy in one call (done: true)
//   POST   /storage/v1/b/{bucket}/o/{object}/compose                up to 32 sources of the same bucket
//   POST   /storage/v1/b/{b}/o/{o}/acl {entity: "allUsers", role: "READER"}   makePublic; DELETE .../acl/allUsers
//   POST   /upload/storage/v1/b/{bucket}/o?uploadType=media|multipart|resumable
//   PUT    /upload/storage/v1/b/{bucket}/o?uploadType=resumable&upload_id=...    chunks (Content-Range), 308 + Range
//   GET    /download/storage/v1/b/{bucket}/o/{object}?alt=media    same as alt=media above
//   GET|HEAD /{bucket}/{object}                                     the XML API's read of an object, which is how
//                                                                   cloud.google.com/go/storage downloads
//   GET|HEAD|PUT|DELETE /{bucket}/{object}?X-Goog-Algorithm=GOOG4-RSA-SHA256&...   V4 signed URLs of `urlSigners`
//
// Every path also works without the /storage/v1 part: with STORAGE_EMULATOR_HOST set, @google-cloud/storage sends
// `{host}/b/...` (the Storage emulator serves both forms too).
//
// Resumable sessions go through @cinderdb/storage's own session handler, so their chunks are staged in the backend:
// a session survives restarts and works across processes (`secret` must be the same everywhere).
//
// Only the live generation of an object exists: `generation` in a read must name it (else 404), versioned listings
// return the live objects. Error bodies are Cloud Storage's ({error: {code, message, errors: [{reason}]}}).

import { createHash, verify as cryptoVerify } from "node:crypto";
import { gunzipSync, inflateSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { File, FileMetadata, Storage } from "@cinderdb/storage";
import { createStorageHandler, writeUrlSigner } from "@cinderdb/storage/server";
import { adminGate, IdtkError, type IdentityAdminAccess } from "./identity-admin";
import { signerKeys, type CustomTokenSigner } from "./identity";

export interface GcsJsonApiOptions {
  storage: Storage;
  /**
   * Who may call it: admin `tokens` (Bearer), `ownerFrom` addresses (requests without credentials, which is what
   * @google-cloud/storage sends to a custom endpoint, or `Bearer owner`), or `emulatorMode` (development only).
   * Default: nobody.
   */
  access?: IdentityAdminAccess;
  /** Signs resumable session URIs. At least 32 characters; the same in every process. */
  secret: string;
  /** Largest object accepted (default 5 GiB). */
  maxBytes?: number;
  /** Largest multipart upload, which is held in memory (default 64 MiB). Media and resumable uploads stream. */
  maxMultipartBytes?: number;
  /** Absolute URL clients reach this server at, for session URIs and selfLink / mediaLink (default: from Host). */
  publicUrl?: string;
  /** Path prefix in front of the API paths (default none). */
  prefix?: string;
  /**
   * Service accounts whose V4 signed URLs (file.getSignedUrl({version: "v4"}), GOOG4-RSA-SHA256) this server honours:
   * client_email plus the public key, certificate or private key. A signed URL needs no other credential.
   * Default: none, so signed URLs are refused.
   */
  urlSigners?: CustomTokenSigner[];
  /**
   * Development only (the dev stack of `cinder emulators:start`): POST /b, GET /b and DELETE /b/{bucket} work, for plain
   * buckets kept in memory, so a test suite can make its own. Refused with NODE_ENV=production; without it, which
   * buckets exist is the storage configuration's business and these calls answer 501.
   */
  devBuckets?: boolean;
  onError?: (e: unknown) => void;
}

class GcsError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason = reasonOf(status)
  ) {
    super(message);
  }
}

function reasonOf(status: number): string {
  return (
    { 400: "invalid", 401: "required", 403: "forbidden", 404: "notFound", 409: "conflict", 412: "conditionNotMet", 413: "uploadTooLarge", 416: "requestedRangeNotSatisfiable", 501: "notImplemented" }[status] ?? "backendError"
  );
}

const INTERNAL = "/__cinder_wire_gcs";
const INTERNAL_ORIGIN = "http://cinder-wire-gcs.internal";

/** Metadata fields an upload, patch or copy may set. */
const WRITABLE = ["contentType", "cacheControl", "contentDisposition", "contentEncoding", "contentLanguage", "metadata"] as const;
/** Fields of an object resource a client may send back unchanged (ignored). */
const READ_ONLY = new Set([
  "kind", "id", "selfLink", "mediaLink", "name", "bucket", "generation", "metageneration", "size", "md5Hash", "crc32c", "etag",
  "timeCreated", "timeFinalized", "updated", "timeStorageClassUpdated", "storageClass", "componentCount", "owner", "acl",
]);

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new GcsError(400, "Invalid object name encoding.");
  }
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > max) throw new GcsError(413, `The request body is larger than ${max} bytes.`);
    chunks.push(ch as Buffer);
  }
  return Buffer.concat(chunks);
}

/** A JSON request body; @google-cloud/storage gzips them (Content-Encoding: gzip). */
async function readJson(req: IncomingMessage, max = 1 << 20): Promise<any> {
  let buf = await readBody(req, max);
  const enc = String(req.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (enc && enc !== "identity") {
    try {
      if (enc === "gzip" || enc === "x-gzip") buf = gunzipSync(buf, { maxOutputLength: max });
      else if (enc === "deflate") buf = inflateSync(buf, { maxOutputLength: max });
      else throw new GcsError(400, `Unsupported Content-Encoding: ${enc}`);
    } catch (e) {
      if (e instanceof GcsError) throw e;
      throw new GcsError(400, "The request body could not be decompressed (or is too large).", "parseError");
    }
  }
  return parseJson(buf);
}

function parseJson(buf: Buffer): any {
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    throw new GcsError(400, "Invalid JSON payload received.", "parseError");
  }
}

/** multipart/related: a JSON metadata part, then the media part. */
function parseMultipart(body: Buffer, contentType: string): { metadata: any; media: Buffer; mediaType: string } {
  const m = /boundary=("?)([^";]+)\1/i.exec(contentType);
  if (!m) throw new GcsError(400, "Missing multipart boundary.");
  const delim = Buffer.from(`--${m[2]}`);
  const parts: Buffer[] = [];
  let at = body.indexOf(delim);
  while (at >= 0) {
    const start = at + delim.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const next = body.indexOf(delim, start);
    if (next < 0) break;
    parts.push(body.subarray(start, next));
    at = next;
  }
  if (parts.length !== 2) throw new GcsError(400, "A multipart upload needs a metadata part and a media part.");
  const split = (p: Buffer) => {
    const sep = p.indexOf("\r\n\r\n");
    if (sep < 0) throw new GcsError(400, "Malformed multipart part.");
    const head = p.subarray(0, sep).toString("utf8");
    let content = p.subarray(sep + 4);
    if (content.subarray(content.length - 2).toString() === "\r\n") content = content.subarray(0, content.length - 2);
    return { type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() ?? "", content };
  };
  const meta = split(parts[0]);
  const media = split(parts[1]);
  return { metadata: parseJson(meta.content), media: media.content, mediaType: media.type };
}

/** Preconditions from query parameters (ifGenerationMatch, ...), with `source` the ifSource* ones of copy and rewrite. */
function preconditions(q: URLSearchParams, source = false) {
  const pre: Record<string, string> = {};
  for (const k of ["ifGenerationMatch", "ifGenerationNotMatch", "ifMetagenerationMatch", "ifMetagenerationNotMatch"]) {
    const name = source ? `ifSource${k.slice(2)}` : k;
    const v = q.get(name);
    if (v !== null) {
      if (!/^\d+$/.test(v)) throw new GcsError(400, `Invalid value for ${name}: ${v}`);
      pre[k] = v;
    }
  }
  return Object.keys(pre).length ? pre : undefined;
}

/** The writable metadata of a request body; anything else that is not a read-only echo is refused. */
function writableFields(body: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(body ?? {})) {
    if ((WRITABLE as readonly string[]).includes(k)) {
      if (k === "metadata") {
        if (v !== null && (typeof v !== "object" || Array.isArray(v))) throw new GcsError(400, "metadata must be an object.");
        out.metadata = v === null ? null : Object.fromEntries(Object.entries(v as object).map(([mk, mv]) => [mk, mv === null ? null : String(mv)]));
      } else {
        if (v !== null && typeof v !== "string") throw new GcsError(400, `${k} must be a string.`);
        out[k] = v;
      }
    } else if (!READ_ONLY.has(k) && v !== null && v !== undefined) {
      throw new GcsError(501, `The object field ${k} is not supported by cinder.`);
    }
  }
  return out;
}

/** Writable fields as @cinderdb/storage SaveOptions (for uploads, copies and compose). */
function saveOptions(fields: Record<string, any>, extra: Record<string, unknown> = {}) {
  const custom = fields.metadata ? Object.fromEntries(Object.entries(fields.metadata).filter(([, v]) => v !== null)) : undefined;
  return {
    contentType: fields.contentType || "application/octet-stream",
    metadata: {
      cacheControl: fields.cacheControl ?? undefined,
      contentDisposition: fields.contentDisposition ?? undefined,
      contentEncoding: fields.contentEncoding ?? undefined,
      contentLanguage: fields.contentLanguage ?? undefined,
      metadata: custom && Object.keys(custom).length ? (custom as Record<string, string>) : undefined,
    },
    ...extra,
  };
}

/** Byte range of a Range header against `size`: null for the whole object, "bad" when unsatisfiable. */
function parseRange(h: string | undefined, size: number): { start: number; end: number } | null | "bad" {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "bad";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) return "bad";
  return { start, end };
}

export function createGcsJsonApiHandler(opts: GcsJsonApiOptions) {
  if (!opts.secret || opts.secret.length < 32) throw new Error("cinder wire: the GCS JSON API secret must be at least 32 characters");
  const gate = adminGate(opts.access, { anonymousOwner: true });
  const prefix = (opts.prefix ?? "").replace(/\/+$/, "");
  const hardMax = opts.maxBytes ?? 5 * 1024 ** 3;
  const multipartMax = Math.min(opts.maxMultipartBytes ?? 64 * 1024 ** 2, hardMax);
  const st = opts.storage;
  if (opts.devBuckets && process.env.NODE_ENV === "production") throw new Error("cinder wire: devBuckets is for development only and is refused with NODE_ENV=production");
  const created = new Map<string, string>(); // devBuckets: name -> time created
  // Resumable sessions: cinder's own session handler, reached in process. Admin uploads may store any type.
  const inner = createStorageHandler({ storage: st, secret: opts.secret, basePath: INTERNAL, maxBytes: hardMax, authorize: async () => ({ allowAnyContentType: true }) });
  const signResumable = writeUrlSigner({ baseUrl: `${INTERNAL_ORIGIN}${INTERNAL}`, secret: opts.secret });

  const originOf = (req: IncomingMessage) =>
    (opts.publicUrl ?? `${(req.socket as any)?.encrypted ? "https" : "http"}://${req.headers.host ?? "localhost"}`).replace(/\/+$/, "") + prefix;

  function resource(md: FileMetadata, origin: string): Record<string, unknown> {
    const b = encodeURIComponent(md.bucket);
    const o = encodeURIComponent(md.name);
    const out: Record<string, unknown> = {
      kind: "storage#object",
      id: `${md.bucket}/${md.name}/${md.generation ?? ""}`,
      selfLink: `${origin}/storage/v1/b/${b}/o/${o}`,
      mediaLink: `${origin}/download/storage/v1/b/${b}/o/${o}?generation=${md.generation ?? ""}&alt=media`,
      name: md.name,
      bucket: md.bucket,
      generation: md.generation,
      metageneration: md.metageneration ?? "1",
      contentType: md.contentType,
      storageClass: "STANDARD",
      size: md.size ?? "0",
      md5Hash: md.md5Hash,
      crc32c: md.crc32c,
      etag: md.etag,
      timeCreated: md.timeCreated,
      updated: md.updated,
      timeFinalized: md.timeCreated,
      timeStorageClassUpdated: md.timeCreated,
      cacheControl: md.cacheControl,
      contentDisposition: md.contentDisposition,
      contentEncoding: md.contentEncoding,
      contentLanguage: md.contentLanguage,
      metadata: md.metadata && Object.keys(md.metadata).length ? md.metadata : undefined,
    };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  function fileOf(bucket: string, name: string): File {
    if (!name) throw new GcsError(400, "Object name is required.", "required");
    if (name.length > 1024) throw new GcsError(400, "The object name is too long.");
    return st.bucket(bucket).file(name);
  }

  /** The live metadata, 404 when missing or when `generation` names another generation. */
  async function metadataOf(file: File, q?: URLSearchParams): Promise<FileMetadata> {
    const [md] = await file.getMetadata({ preconditionOpts: q ? preconditions(q) : undefined });
    const gen = q?.get("generation");
    if (gen && md.generation && gen !== md.generation) throw new GcsError(404, `No such object: ${file.bucket.name}/${file.name}`);
    return md;
  }

  function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
    if (body === undefined) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=UTF-8", "content-length": String(Buffer.byteLength(text)), "cache-control": "no-cache, no-store, max-age=0, must-revalidate", ...headers });
    res.end(text);
  }

  async function media(req: IncomingMessage, res: ServerResponse, file: File, q: URLSearchParams, overrides: Record<string, string> = {}) {
    const md = await metadataOf(file, q);
    const size = Number(md.size ?? 0);
    const headers: Record<string, string> = {
      "content-type": md.contentType || "application/octet-stream",
      "accept-ranges": "bytes",
      "x-goog-generation": String(md.generation ?? ""),
      "x-goog-metageneration": String(md.metageneration ?? "1"),
      "x-goog-stored-content-length": String(size),
      "x-goog-storage-class": "STANDARD",
      // Admin downloads from an API origin: never sniffed or run as a page.
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": md.cacheControl || "no-cache, no-store, max-age=0, must-revalidate",
    };
    const hashes = [md.crc32c ? `crc32c=${md.crc32c}` : "", md.md5Hash ? `md5=${md.md5Hash}` : ""].filter(Boolean).join(",");
    if (hashes) headers["x-goog-hash"] = hashes;
    if (md.etag) headers.etag = md.etag;
    if (md.updated) headers["last-modified"] = new Date(md.updated as string).toUTCString();
    if (md.contentDisposition) headers["content-disposition"] = md.contentDisposition;
    if (md.contentLanguage) headers["content-language"] = md.contentLanguage;
    if (md.contentEncoding) {
      headers["content-encoding"] = md.contentEncoding;
      headers["x-goog-stored-content-encoding"] = md.contentEncoding;
    }
    // response-content-type / -disposition of a signed URL; nosniff and the sandbox stay.
    Object.assign(headers, overrides);
    const range = parseRange(req.headers.range, size);
    if (range === "bad") {
      send(res, 416, { error: { code: 416, message: "The requested range cannot be satisfied.", errors: [{ message: "The requested range cannot be satisfied.", domain: "global", reason: "requestedRangeNotSatisfiable" }] } }, { "content-range": `bytes */${size}` });
      return;
    }
    if (size === 0) {
      res.writeHead(200, { ...headers, "content-length": "0" });
      res.end();
      return;
    }
    const got = await file.readStream(range ?? undefined);
    if (!got) throw new GcsError(404, `No such object: ${file.bucket.name}/${file.name}`);
    if (range) {
      delete headers["x-goog-hash"];
      res.writeHead(206, { ...headers, "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": String(range.end - range.start + 1) });
    } else res.writeHead(200, { ...headers, "content-length": String(size) });
    const body = Readable.fromWeb(got.stream as any);
    body.on("error", (e) => {
      opts.onError?.(e);
      res.destroy(e);
    });
    body.pipe(res);
  }

  async function list(bucket: string, q: URLSearchParams) {
    for (const k of ["startOffset", "endOffset"]) if (q.get(k)) throw new GcsError(501, `${k} is not supported by cinder.`);
    const max = q.get("maxResults");
    const delimiter = q.get("delimiter") ?? undefined;
    const [files, next, info] = await st.bucket(bucket).getFiles({
      prefix: q.get("prefix") ?? undefined,
      delimiter,
      maxResults: max && /^\d+$/.test(max) ? Math.min(Number(max), 1000) || 1000 : 1000,
      pageToken: q.get("pageToken") ?? undefined,
      matchGlob: q.get("matchGlob") ?? undefined,
      autoPaginate: false,
    });
    const items = await Promise.all(
      files.map(async (f) => (f.metadata && (f.metadata as FileMetadata).generation ? (f.metadata as FileMetadata) : (await f.getMetadata())[0]))
    );
    const prefixes = [...(info?.prefixes ?? [])];
    if (delimiter && q.get("includeTrailingDelimiter") === "true") {
      // Objects whose name ends in the delimiter are listed as items too (they are their own prefix).
      for (const p of prefixes) {
        const f = st.bucket(bucket).file(p);
        const [exists] = await f.exists();
        if (exists && !items.some((i) => i.name === p)) items.push((await f.getMetadata())[0]);
      }
      items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }
    return { items, prefixes, nextPageToken: next?.pageToken };
  }

  async function upload(req: IncomingMessage, res: ServerResponse, bucket: string, q: URLSearchParams, origin: string) {
    const type = q.get("uploadType") ?? (String(req.headers["x-goog-upload-protocol"] ?? "").toLowerCase() === "multipart" ? "multipart" : "media");
    const predefined = q.get("predefinedAcl");
    if (predefined && !["publicRead", "private", "projectPrivate", "bucketOwnerFullControl", "bucketOwnerRead", "authenticatedRead"].includes(predefined)) {
      throw new GcsError(400, `Invalid predefinedAcl: ${predefined}`);
    }
    const extra = { preconditionOpts: preconditions(q), ...(predefined === "publicRead" ? { public: true } : {}) };
    if (type === "media") {
      const name = q.get("name") ?? "";
      const file = fileOf(bucket, name);
      const ct = String(req.headers["content-type"] ?? "").trim();
      const declared = Number(req.headers["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > hardMax) throw new GcsError(413, `The object is larger than ${hardMax} bytes.`);
      let n = 0;
      const source = (async function* () {
        for await (const ch of req) {
          n += (ch as Buffer).length;
          if (n > hardMax) throw new GcsError(413, `The object is larger than ${hardMax} bytes.`);
          yield new Uint8Array(ch as Buffer);
        }
      })();
      const md = await file.writeFrom(source, saveOptions({ contentType: ct }, extra) as any);
      return send(res, 200, resource(md, origin));
    }
    if (type === "multipart") {
      if (!/^multipart\//i.test(String(req.headers["content-type"] ?? ""))) throw new GcsError(400, "Bad content type.");
      const body = await readBody(req, multipartMax);
      const parsed = parseMultipart(body, String(req.headers["content-type"] ?? ""));
      const name = q.get("name") ?? parsed.metadata.name ?? "";
      const fields = writableFields(parsed.metadata);
      if (!fields.contentType && parsed.mediaType) fields.contentType = parsed.mediaType;
      if (typeof parsed.metadata.md5Hash === "string" && parsed.metadata.md5Hash !== createHash("md5").update(parsed.media).digest("base64")) {
        throw new GcsError(400, "Provided MD5 hash doesn't match calculated MD5 hash.", "invalid");
      }
      const crc = typeof parsed.metadata.crc32c === "string" ? { crc32c: parsed.metadata.crc32c } : {};
      const md = await fileOf(bucket, name).writeFrom(new Uint8Array(parsed.media), saveOptions(fields, { ...extra, ...crc }) as any);
      return send(res, 200, resource(md, origin));
    }
    if (type === "resumable") return resumableStart(req, res, bucket, q, origin);
    throw new GcsError(400, `Invalid uploadType: ${type}`);
  }

  async function resumableStart(req: IncomingMessage, res: ServerResponse, bucket: string, q: URLSearchParams, origin: string) {
    const meta = await readJson(req);
    const name = q.get("name") ?? meta.name ?? "";
    const file = fileOf(bucket, name);
    void file.bucket.resolved; // refused buckets fail here, before a session exists
    const fields = writableFields(meta);
    const ct = String(req.headers["x-upload-content-type"] ?? fields.contentType ?? "").trim() || "application/octet-stream";
    const len = req.headers["x-upload-content-length"];
    const pre = preconditions(q);
    if (pre) {
      // Checked at the start like Cloud Storage; the final write cannot carry them through the session.
      const [exists] = await file.exists();
      const current = exists ? (await file.getMetadata())[0] : null;
      const gen = current?.generation ?? "0";
      const fail = () => {
        throw new GcsError(412, "At least one of the pre-conditions you specified did not hold.");
      };
      if (pre.ifGenerationMatch !== undefined && pre.ifGenerationMatch !== gen) fail();
      if (pre.ifGenerationNotMatch !== undefined && pre.ifGenerationNotMatch === gen) fail();
      if (pre.ifMetagenerationMatch !== undefined && (!current || pre.ifMetagenerationMatch !== current.metageneration)) fail();
      if (pre.ifMetagenerationNotMatch !== undefined && (!current || pre.ifMetagenerationNotMatch === current.metageneration)) fail();
    }
    const url = await signResumable({ action: "resumable", bucket, name, contentType: ct, expiresUnix: Math.floor(Date.now() / 1000) + 600 });
    const headers: Record<string, string> = { "x-goog-resumable": "start", "x-upload-content-type": ct };
    if (typeof len === "string" && /^\d+$/.test(len)) headers["x-upload-content-length"] = len;
    for (const [k, v] of Object.entries((fields.metadata ?? {}) as Record<string, string | null>)) if (v !== null) headers[`x-goog-meta-${k}`] = v;
    const r = await inner(new Request(url, { method: "POST", headers }));
    if (r.status !== 201) return relayError(res, r);
    const session = new URL(r.headers.get("location")!).searchParams.get("u")!;
    // Header fields other than the type and custom metadata are applied when the upload completes.
    const later = Object.fromEntries(["cacheControl", "contentDisposition", "contentEncoding", "contentLanguage"].filter((k) => fields[k]).map((k) => [k, fields[k]]));
    const sessionId = Object.keys(later).length ? `${session}~${Buffer.from(JSON.stringify(later)).toString("base64url")}` : session;
    const location = `${origin}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=resumable&name=${encodeURIComponent(name)}&upload_id=${encodeURIComponent(sessionId)}`;
    send(res, 200, undefined, { location, "x-guploader-uploadid": sessionId, "content-length": "0" });
  }

  async function resumableChunk(req: IncomingMessage, res: ServerResponse, q: URLSearchParams, origin: string) {
    const [session, laterB64] = (q.get("upload_id") ?? "").split("~");
    const method = req.method === "DELETE" ? "DELETE" : "PUT";
    const headers: Record<string, string> = {};
    for (const k of ["content-range", "content-length", "x-goog-hash"]) {
      const v = req.headers[k];
      if (typeof v === "string") headers[k] = v;
    }
    const sessionUrl = `${INTERNAL_ORIGIN}${INTERNAL}/session?u=${encodeURIComponent(session)}`;
    const open = /^bytes (\d+)-\*\/\*$/.exec(headers["content-range"] ?? "");
    let r: Response;
    if (open && method === "PUT") r = await streamRest(req, sessionUrl, Number(open[1]), headers["x-goog-hash"]);
    else {
      const hasBody = method === "PUT" && (Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined);
      r = await inner(new Request(sessionUrl, { method, headers, ...(hasBody ? { body: Readable.toWeb(req) as any, duplex: "half" } : {}) } as RequestInit));
      if (!hasBody) req.resume();
    }
    if (r.status === 308) {
      const range = r.headers.get("range");
      await r.body?.cancel();
      // Google's Go client asks for 200 with the real status in a header, as Go's HTTP client treats 308 as a redirect.
      const no308 = req.headers["x-guploader-no-308"] === "yes";
      return send(res, no308 ? 200 : 308, undefined, { ...(no308 ? { "x-http-status-code-override": "308" } : {}), ...(range ? { range } : {}), "content-length": "0", "x-guploader-uploadid": q.get("upload_id") ?? "" });
    }
    if (r.status === 499) return send(res, 499, undefined, { "content-length": "0" });
    if (r.status !== 200) return relayError(res, r);
    const done = (await r.json()) as { bucket: string; fullPath?: string; name: string };
    const file = st.bucket(done.bucket).file(done.fullPath ?? done.name);
    let md = (await file.getMetadata())[0];
    if (laterB64) {
      let later: Record<string, string> = {};
      try {
        later = JSON.parse(Buffer.from(laterB64, "base64url").toString("utf8"));
      } catch {
        /* not ours: ignore */
      }
      const fields = writableFields(later);
      delete fields.metadata;
      delete fields.contentType;
      const pending = Object.entries(fields).some(([k, v]) => (md as any)[k] !== v);
      if (pending) md = (await file.setMetadata(fields))[0];
    }
    send(res, 200, resource(md, origin));
  }

  /**
   * `Content-Range: bytes S-*\/*`: the rest of the object in one request of unknown length (what a streamed
   * createWriteStream sends). Forwarded as staged pieces; the last one carries the total, which completes the upload.
   */
  async function streamRest(req: IncomingMessage, sessionUrl: string, start: number, hash: string | undefined): Promise<Response> {
    const piece = 8 * 1024 * 1024;
    let offset = start;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const put = (body: Buffer | null, range: string, last: boolean) =>
      inner(new Request(sessionUrl, { method: "PUT", headers: { "content-range": range, ...(last && hash ? { "x-goog-hash": hash } : {}), ...(body ? { "content-length": String(body.length) } : {}) }, ...(body ? { body: new Uint8Array(body) } : {}) }));
    const flush = async (bytes: number): Promise<Response | null> => {
      const all = Buffer.concat(pending);
      const out = all.subarray(0, bytes);
      pending = [all.subarray(bytes)];
      pendingBytes = all.length - bytes;
      const r = await put(out, `bytes ${offset}-${offset + bytes - 1}/*`, false);
      if (r.status !== 308 || r.headers.get("range") !== `bytes=0-${offset + bytes - 1}`) return r;
      await r.body?.cancel();
      offset += bytes;
      return null;
    };
    for await (const ch of req) {
      pending.push(ch as Buffer);
      pendingBytes += (ch as Buffer).length;
      while (pendingBytes > piece) {
        const stop = await flush(piece);
        if (stop) {
          req.resume();
          return stop;
        }
      }
    }
    const rest = Buffer.concat(pending);
    const total = offset + rest.length;
    if (!rest.length) return put(null, `bytes */${total}`, true);
    return put(rest, `bytes ${offset}-${total - 1}/${total}`, true);
  }

  async function relayError(res: ServerResponse, r: Response) {
    let message = `Upload failed (${r.status}).`;
    try {
      const j: any = await r.json();
      message = j?.error?.message ?? message;
    } catch {
      /* no JSON */
    }
    const status = r.status === 403 ? 403 : r.status === 404 ? 404 : r.status;
    throw new GcsError(status, r.status === 404 ? "No such upload session." : message);
  }

  async function copy(src: File, dest: File, q: URLSearchParams, body: any) {
    await metadataOf(src, new URLSearchParams(Object.entries(Object.fromEntries(q)).filter(([k]) => k === "sourceGeneration").map(([, v]) => ["generation", v])));
    const srcPre = preconditions(q, true);
    if (srcPre) await src.getMetadata({ preconditionOpts: srcPre });
    const fields = writableFields(body);
    const replace = Object.keys(fields).length > 0;
    await src.copy(dest, { ...(replace ? saveOptions(fields) : {}), preconditionOpts: preconditions(q) } as any);
    return (await dest.getMetadata())[0];
  }

  async function compose(bucket: string, name: string, q: URLSearchParams, body: any) {
    const sources = body?.sourceObjects;
    if (!Array.isArray(sources) || sources.length === 0) throw new GcsError(400, "sourceObjects is required.", "required");
    if (sources.length > 32) throw new GcsError(400, "At most 32 source objects can be composed.");
    const files: File[] = [];
    for (const s of sources) {
      if (!s || typeof s.name !== "string") throw new GcsError(400, "Every source object needs a name.", "required");
      const f = fileOf(bucket, s.name);
      const sq = new URLSearchParams();
      if (s.generation !== undefined) sq.set("generation", String(s.generation));
      if (s.objectPreconditions?.ifGenerationMatch !== undefined) sq.set("ifGenerationMatch", String(s.objectPreconditions.ifGenerationMatch));
      await metadataOf(f, sq);
      files.push(f);
    }
    const dest = fileOf(bucket, name);
    const fields = writableFields(body.destination ?? {});
    const source = (async function* () {
      for (const f of files) {
        const got = await f.readStream();
        if (!got) throw new GcsError(404, `No such object: ${bucket}/${f.name}`);
        for await (const ch of got.stream as unknown as AsyncIterable<Uint8Array>) yield ch;
      }
    })();
    const md = await dest.writeFrom(source, saveOptions(fields, { preconditionOpts: preconditions(q) }) as any);
    return { ...md, componentCount: files.length };
  }

  /**
   * Cinder buckets are folders, created by their first object. Like Cloud Storage, a bucket that was never created
   * does not exist (404, so `bucket.exists()` is false): one exists when it is the default bucket, is named in
   * allowedBuckets, or holds at least one object.
   */
  async function bucketExists(bucket: string): Promise<boolean> {
    const b = st.bucket(bucket);
    const { bucket: name } = b.resolved; // 403 for refused buckets
    const o = st.options;
    const canonical = (n: string | undefined) => (n ? st.bucket(n).resolved.bucket : null);
    if (name === canonical(o.defaultBucket) || created.has(bucket)) return true;
    if (o.allowedBuckets?.some((a) => canonical(a) === name)) return true;
    const [files, , info] = await b.getFiles({ maxResults: 1, delimiter: "/", autoPaginate: false });
    return files.length > 0 || (info?.prefixes?.length ?? 0) > 0;
  }

  async function bucketResource(bucket: string, origin: string) {
    if (!(await bucketExists(bucket))) throw new GcsError(404, "The specified bucket does not exist.");
    return {
      kind: "storage#bucket",
      selfLink: `${origin}/storage/v1/b/${encodeURIComponent(bucket)}`,
      id: bucket,
      name: bucket,
      projectNumber: "0",
      metageneration: "1",
      location: "US",
      storageClass: "STANDARD",
      etag: "CAE=",
      locationType: "region",
      ...(created.has(bucket) ? { timeCreated: created.get(bucket), updated: created.get(bucket) } : {}),
    };
  }

  /** devBuckets: create (POST /b), list (GET /b) and delete an empty bucket (DELETE /b/{bucket}). */
  async function devBucket(req: IncomingMessage, res: ServerResponse, bucket: string | null, q: URLSearchParams, origin: string) {
    const m = req.method;
    if (bucket === null && m === "POST") {
      const body = await readJson(req);
      const name = String(body.name ?? "");
      if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(name)) throw new GcsError(400, `Invalid bucket name: '${name}'`);
      const plain = { location: () => true, projection: () => true, storageClass: (v: unknown) => v === "" || v === "STANDARD" } as Record<string, (v: unknown) => boolean>;
      // Clients send unset settings as empty values ({"lifecycle": {}} from Go).
      const empty = (v: unknown): boolean => !v || (typeof v === "object" && Object.values(v).every(empty));
      const unknown = Object.keys(body).filter((k) => k !== "name" && !plain[k]?.(body[k]) && !empty(body[k]));
      if (unknown.length) throw new GcsError(501, `Only plain buckets can be created here: ${unknown.join(", ")} is not supported by cinder.`);
      if (await bucketExists(name)) throw new GcsError(409, "Your previous request to create the named bucket succeeded and you already own it.", "conflict");
      created.set(name, new Date().toISOString());
      return send(res, 200, await bucketResource(name, origin));
    }
    if (bucket === null && m === "GET") {
      const prefix = q.get("prefix") ?? "";
      const names = [...created.keys()].filter((n) => n.startsWith(prefix)).sort();
      const from = q.get("pageToken");
      const rest = from ? names.filter((n) => n > from) : names;
      const page = rest.slice(0, Math.max(1, Number(q.get("maxResults") ?? 1000) || 1000));
      const items = await Promise.all(page.map((n) => bucketResource(n, origin)));
      return send(res, 200, { kind: "storage#buckets", ...(items.length ? { items } : {}), ...(rest.length > page.length ? { nextPageToken: page.at(-1) } : {}) });
    }
    if (bucket !== null && m === "DELETE") {
      if (!(await bucketExists(bucket))) throw new GcsError(404, "The specified bucket does not exist.");
      const [files] = await st.bucket(bucket).getFiles({ maxResults: 1, autoPaginate: false });
      if (files.length) throw new GcsError(409, "The bucket you tried to delete is not empty.", "conflict");
      created.delete(bucket);
      return send(res, 204);
    }
    throw new GcsError(501, "Only reading a bucket's metadata is supported.");
  }

  function errorBody(e: GcsError) {
    return { error: { code: e.status, message: e.message, errors: [{ message: e.message, domain: "global", reason: e.reason }] } };
  }

  const urlSigners = signerKeys(opts.urlSigners);

  /** RFC 3986 encoding as the V4 signing process wants it (only A-Z a-z 0-9 - . _ ~ left). */
  const enc = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

  /**
   * Checks a V4 signed URL (GOOG4-RSA-SHA256) against the configured service accounts: credential scope, date and
   * expiry (at most 7 days), the signed headers (host always), then the RSA signature over the canonical request.
   * Returns the signed payload hash when the URL pins one (x-goog-content-sha256), else null.
   */
  function verifySignedUrl(req: IncomingMessage, path: string, rawQuery: string, q: URLSearchParams): string | null {
    const deny = (why: string): never => {
      throw new GcsError(403, `Invalid signed URL: ${why}`, "SignatureDoesNotMatch");
    };
    if (q.get("X-Goog-Algorithm") !== "GOOG4-RSA-SHA256") deny("only GOOG4-RSA-SHA256 is supported");
    for (const k of ["X-Goog-Credential", "X-Goog-Date", "X-Goog-Expires", "X-Goog-SignedHeaders", "X-Goog-Signature"]) {
      if (q.getAll(k).length !== 1) deny(`${k} is required once`);
    }
    const date = q.get("X-Goog-Date")!;
    const dm = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date);
    if (!dm) deny("bad X-Goog-Date");
    const start = Date.UTC(+dm![1], +dm![2] - 1, +dm![3], +dm![4], +dm![5], +dm![6]);
    const expires = q.get("X-Goog-Expires")!;
    if (!/^\d{1,6}$/.test(expires) || +expires < 1 || +expires > 604800) deny("X-Goog-Expires must be 1 to 604800 seconds");
    const now = Date.now();
    if (now < start - 60_000) deny("the URL is not valid yet");
    if (now > start + +expires * 1000) throw new GcsError(400, "Request has expired", "ExpiredToken");
    const cred = /^(.+)\/(\d{8})\/auto\/storage\/goog4_request$/.exec(q.get("X-Goog-Credential")!);
    if (!cred || cred[2] !== date.slice(0, 8)) deny("bad X-Goog-Credential");
    const key = urlSigners.get(cred![1]);
    if (!key) deny("unknown signer");
    const signed = q.get("X-Goog-SignedHeaders")!.split(";");
    if (!signed.includes("host") || signed.some((h) => !/^[a-z0-9-]+$/.test(h)) || [...signed].sort().join(";") !== signed.join(";")) deny("bad X-Goog-SignedHeaders");
    const headerValue = (h: string) => {
      if (h === "host") return String(req.headers.host ?? "").replace(/:\d+$/, "");
      const v = req.headers[h];
      if (v === undefined) deny(`signed header ${h} is missing`);
      return (Array.isArray(v) ? v.join(",") : String(v)).trim().replace(/\s{2,}/g, " ");
    };
    const canonicalHeaders = signed.map((h) => `${h}:${headerValue(h)}\n`).join("");
    // Query parameters exactly as sent (decoded once, then re-encoded the canonical way), minus the signature.
    const pairs = rawQuery
      .split("&")
      .filter(Boolean)
      .map((kv) => {
        const i = kv.indexOf("=");
        const k = decodeURIComponent((i < 0 ? kv : kv.slice(0, i)).replace(/\+/g, " "));
        const v = i < 0 ? "" : decodeURIComponent(kv.slice(i + 1).replace(/\+/g, " "));
        return [k, v] as const;
      })
      .filter(([k]) => k !== "X-Goog-Signature")
      .map(([k, v]) => [enc(k), enc(v)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
    const payload = signed.includes("x-goog-content-sha256") ? headerValue("x-goog-content-sha256").toLowerCase() : null;
    const canonical = [req.method ?? "GET", path, pairs.map(([k, v]) => `${k}=${v}`).join("&"), canonicalHeaders, signed.join(";"), payload ?? "UNSIGNED-PAYLOAD"].join("\n");
    const toSign = ["GOOG4-RSA-SHA256", date, `${date.slice(0, 8)}/auto/storage/goog4_request`, createHash("sha256").update(canonical).digest("hex")].join("\n");
    const sig = q.get("X-Goog-Signature")!;
    if (!/^(?:[0-9a-f]{2})+$/i.test(sig) || !cryptoVerify("RSA-SHA256", Buffer.from(toSign), key!, Buffer.from(sig, "hex"))) deny("the signature does not match");
    return payload;
  }

  /** Serves a V4 signed URL: GET / HEAD read the object, PUT writes it (the signed Content-Type), DELETE removes it. */
  async function signedUrl(req: IncomingMessage, res: ServerResponse, raw: string, rawQuery: string, q: URLSearchParams): Promise<void> {
    const m = /^\/([^/]+)\/(.+)$/.exec(raw);
    if (!m) throw new GcsError(400, "A signed URL names /{bucket}/{object}.");
    const payload = verifySignedUrl(req, raw, rawQuery, q);
    const file = fileOf(decode(m[1]), m[2].split("/").map(decode).join("/"));
    const method = req.method ?? "GET";
    if (method === "GET" || method === "HEAD") {
      await media(req, res, file, q, {
        ...(q.get("response-content-type") ? { "content-type": q.get("response-content-type")! } : {}),
        ...(q.get("response-content-disposition") ? { "content-disposition": q.get("response-content-disposition")! } : {}),
      });
      return;
    }
    if (method === "DELETE") {
      await file.delete();
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== "PUT") throw new GcsError(405, "Method not allowed.");
    const ct = String(req.headers["content-type"] ?? "").trim();
    if (payload && payload !== "unsigned-payload") {
      const body = await readBody(req, multipartMax);
      if (createHash("sha256").update(body).digest("hex") !== payload) throw new GcsError(400, "The provided x-goog-content-sha256 does not match the body.", "invalid");
      await file.writeFrom(new Uint8Array(body), saveOptions({ contentType: ct }, {}) as any);
    } else {
      const declared = Number(req.headers["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > hardMax) throw new GcsError(413, `The object is larger than ${hardMax} bytes.`);
      let n = 0;
      const source = (async function* () {
        for await (const ch of req) {
          n += (ch as Buffer).length;
          if (n > hardMax) throw new GcsError(413, `The object is larger than ${hardMax} bytes.`);
          yield new Uint8Array(ch as Buffer);
        }
      })();
      await file.writeFrom(source, saveOptions({ contentType: ct }, {}) as any);
    }
    res.writeHead(200, { "content-length": "0" });
    res.end();
  }

  /**
   * A caller that sends its own encryption key, or names a Cloud KMS one, must not be told the object was stored when
   * it was stored without it. 400, not 501: the Go client retries a 501 until its context ends.
   */
  function noCallerKeys(req: IncomingMessage, q: URLSearchParams) {
    if (Object.keys(req.headers).some((h) => /^x-goog-(copy-source-)?encryption-/.test(h)) || q.get("kmsKeyName") || q.get("destinationKmsKeyName"))
      throw new GcsError(400, "Customer-supplied and Cloud KMS encryption keys are not supported by cinder; encrypt the bytes before the upload, or the disk or bucket they are kept on.");
  }

  /** Whether this is a bucket the server knows; false (no error) for a name it refuses. */
  async function knownBucket(bucket: string): Promise<boolean> {
    if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) return false;
    try {
      return await bucketExists(bucket);
    } catch {
      return false;
    }
  }

  /**
   * The XML API's object read, GET|HEAD /{bucket}/{object}: the only way the Go client downloads. The path has no
   * prefix of its own, so it is taken only from an admin caller and for a bucket this server knows; everything else
   * goes on to the next handler. Conditions come as x-goog-if-* headers, custom metadata goes out as x-goog-meta-*.
   */
  async function xmlRead(req: IncomingMessage, res: ServerResponse, raw: string, query: URLSearchParams): Promise<boolean> {
    const m = /^\/([^/]+)\/(.+)$/.exec(raw);
    if (!m || (req.method !== "GET" && req.method !== "HEAD")) return false;
    let bucket: string, object: string;
    try {
      gate(req);
      bucket = decode(m[1]);
      object = m[2].split("/").map(decode).join("/");
    } catch {
      return false;
    }
    if (!(await knownBucket(bucket))) return false;
    try {
      const q = new URLSearchParams();
      if (query.get("generation")) q.set("generation", query.get("generation")!);
      for (const [h, k] of [
        ["x-goog-if-generation-match", "ifGenerationMatch"],
        ["x-goog-if-metageneration-match", "ifMetagenerationMatch"],
      ]) {
        const v = req.headers[h];
        if (typeof v === "string") q.set(k, v);
      }
      const file = fileOf(bucket, object);
      const md = await metadataOf(file, q);
      const custom = Object.entries((md.metadata ?? {}) as Record<string, unknown>)
        .filter(([k, v]) => /^[\w.-]+$/.test(k) && typeof v === "string" && /^[\x20-\x7e]*$/.test(v))
        .map(([k, v]) => [`x-goog-meta-${k.toLowerCase()}`, String(v)]);
      await media(req, res, file, q, Object.fromEntries(custom));
    } catch (e) {
      fail(req, res, e, `${bucket}/${object}`);
    }
    return true;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://x");
    const raw = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : null;
    if (raw === null) return false;
    if (url.searchParams.has("X-Goog-Algorithm") || url.searchParams.has("X-Goog-Signature")) {
      // Signed URLs are verified on the path and query exactly as sent.
      const target = req.url ?? "/";
      const qi = target.indexOf("?");
      const rawPath = (qi < 0 ? target : target.slice(0, qi)).slice(prefix.length);
      try {
        await signedUrl(req, res, rawPath, qi < 0 ? "" : target.slice(qi + 1), url.searchParams);
      } catch (e) {
        fail(req, res, e, null);
      }
      return true;
    }
    const up = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(raw);
    const api = up ? null : /^(?:\/storage\/v1|\/download\/storage\/v1)?\/b\/([^/]+)(?:\/o(?:\/([^/]+)(\/.*)?)?)?$/.exec(raw);
    if (opts.devBuckets && /^(?:\/storage\/v1)?\/b$/.test(raw)) {
      try {
        gate(req);
        await devBucket(req, res, null, url.searchParams, originOf(req));
      } catch (e) {
        fail(req, res, e, null);
      }
      return true;
    }
    if (!up && !api) return xmlRead(req, res, raw, url.searchParams);
    const q = url.searchParams;
    const origin = originOf(req);
    try {
      if (up) {
        const bucket = decode(up[1]);
        // Chunks come as PUT, or as POST from the Go client; a start has no upload_id.
        if (q.has("upload_id")) {
          await resumableChunk(req, res, q, origin);
          return true;
        }
        gate(req);
        if (req.method !== "POST") throw new GcsError(405, "Method not allowed.");
        noCallerKeys(req, q);
        await upload(req, res, bucket, q, origin);
        return true;
      }
      gate(req);
      noCallerKeys(req, q);
      const bucket = decode(api![1]);
      const hasO = /\/o(\/|$)/.test(raw.replace(/^(?:\/storage\/v1|\/download\/storage\/v1)?\/b\/[^/]+/, ""));
      const object = api![2] !== undefined ? decode(api![2]) : null;
      const rest = api![3] ?? "";
      const m = req.method ?? "GET";
      if (!hasO) {
        if (m !== "GET" && opts.devBuckets) {
          await devBucket(req, res, bucket, q, origin);
          return true;
        }
        if (m !== "GET") throw new GcsError(501, "Only reading a bucket's metadata is supported.");
        send(res, 200, await bucketResource(bucket, origin));
        return true;
      }
      if (object === null) {
        if (m !== "GET") throw new GcsError(405, "Use /upload/storage/v1/b/{bucket}/o to insert objects.");
        const r = await list(bucket, q);
        send(res, 200, {
          kind: "storage#objects",
          ...(r.nextPageToken ? { nextPageToken: r.nextPageToken } : {}),
          ...(r.prefixes.length ? { prefixes: r.prefixes } : {}),
          ...(r.items.length ? { items: r.items.map((i) => resource(i, origin)) } : {}),
        });
        return true;
      }
      const file = fileOf(bucket, object);
      if (rest === "") {
        if (m === "GET" || m === "HEAD") {
          if (q.get("alt") === "media" || raw.startsWith("/download/")) await media(req, res, file, q);
          else send(res, 200, resource(await metadataOf(file, q), origin));
          return true;
        }
        if (m === "PATCH" || m === "PUT") {
          const body = await readJson(req);
          if (q.get("generation")) await metadataOf(file, new URLSearchParams({ generation: q.get("generation")! }));
          const fields = writableFields(body);
          if (m === "PUT") for (const k of WRITABLE) if (!(k in fields)) fields[k] = null;
          if (fields.contentType === null) fields.contentType = "application/octet-stream";
          const [md] = await file.setMetadata(fields, { preconditionOpts: preconditions(q) });
          send(res, 200, resource(md, origin));
          return true;
        }
        if (m === "DELETE") {
          if (q.get("generation")) await metadataOf(file, new URLSearchParams({ generation: q.get("generation")! }));
          await file.delete({ preconditionOpts: preconditions(q) });
          send(res, 204);
          return true;
        }
        throw new GcsError(405, "Method not allowed.");
      }
      const ct = /^\/(copyTo|rewriteTo)\/b\/([^/]+)\/o\/([^/]+)$/.exec(rest);
      if (ct && m === "POST") {
        const body = await readJson(req);
        const md = await copy(file, fileOf(decode(ct[2]), decode(ct[3])), q, body);
        const r = resource(md, origin);
        if (ct[1] === "copyTo") send(res, 200, r);
        else send(res, 200, { kind: "storage#rewriteResponse", totalBytesRewritten: md.size ?? "0", objectSize: md.size ?? "0", done: true, resource: r });
        return true;
      }
      if (rest === "/compose" && m === "POST") {
        const body = await readJson(req);
        const md = await compose(bucket, object, q, body);
        send(res, 200, { ...resource(md, origin), componentCount: md.componentCount });
        return true;
      }
      const acl = /^\/acl(?:\/([^/]+))?$/.exec(rest);
      if (acl) {
        const entity = acl[1] ? decode(acl[1]) : null;
        if (m === "POST" && !entity) {
          const body = await readJson(req);
          if (body.entity !== "allUsers" || body.role !== "READER") throw new GcsError(501, "Only {entity: allUsers, role: READER} (makePublic) is supported.");
          await metadataOf(file);
          await file.makePublic();
          send(res, 200, { kind: "storage#objectAccessControl", entity: "allUsers", role: "READER", bucket, object });
          return true;
        }
        if (m === "DELETE" && entity === "allUsers") {
          await metadataOf(file);
          await file.makePrivate();
          send(res, 204);
          return true;
        }
        throw new GcsError(501, "Object ACLs are not supported by cinder beyond makePublic / makePrivate.");
      }
      throw new GcsError(404, "Not found.");
    } catch (e) {
      fail(req, res, e, api?.[2] ? `${decode(api[1])}/${decode(api[2])}` : null);
      return true;
    }
  };

  /** Sends a failure in Cloud Storage's error shape (or cuts a response already under way). */
  function fail(req: IncomingMessage, res: ServerResponse, e: any, object: string | null) {
    let err: GcsError;
    if (e instanceof GcsError) err = e;
    else if (e instanceof IdtkError) err = new GcsError(e.status, e.status === 401 ? "Anonymous caller does not have storage.objects access." : "The caller does not have permission.");
    else if (typeof e?.code === "number" && e.code >= 400 && e.code < 600) {
      err = new GcsError(e.code, e.code === 404 && object ? `No such object: ${object}` : String(e.message ?? "error"));
    } else {
      opts.onError?.(e);
      err = new GcsError(500, "Internal error.");
    }
    if (res.headersSent) res.destroy();
    else send(res, err.status, errorBody(err));
    req.resume();
  }
}
