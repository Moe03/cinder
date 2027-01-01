// The Firebase Storage REST API (/v0/b/{bucket}/o, what firebase/storage calls) on @cinderdb/storage.
//
// Writes, deletes, listings, metadata reads and metadata updates go through cinder's own storage handler
// (createStorageHandler from @cinderdb/storage/server) in process, so its rules apply unchanged: the `authorize`
// callback for every action, the size caps, the content type policy (script-capable types stored download-only),
// custom metadata limits, single-use upload tokens and `runUpload`. Downloads (`alt=media`) are served here with
// the same response headers as its /download route, after `authorize` ("read") or a valid download token.
//
// Download tokens: Firebase's `downloadTokens` metadata (what getDownloadURL puts in the URL) is an HMAC of the
// bucket and object name under a key derived from `secret`, so a token is specific to one object, needs no table,
// and every token can be revoked at once by changing the secret. A token gives read access to that object only.
//
// Authentication: firebase/storage sends `Authorization: Firebase <ID token>`; it reaches `authorize` as
// `Authorization: Bearer <ID token>` (the form cinder's own clients send), with the original headers otherwise.
//
// Resumable uploads are cinder's own sessions: authorized at the start (declared size and type), chunks staged in
// the backend, so a session survives restarts and works across processes behind a load balancer.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { attachmentDisposition, isInlineContentType, type ContentTypePolicy, type Storage } from "@cinderdb/storage";
import { createStorageHandler, type StorageHandlerOptions } from "@cinderdb/storage/server";

export interface FirebaseStorageOptions extends Omit<StorageHandlerOptions, "basePath" | "downloadSecret" | "storage"> {
  storage: Storage;
  /** Allowed CORS origins (default any). */
  allowedOrigins?: string[];
  /** Path prefix in front of /v0 (default none). */
  prefix?: string;
  /** @deprecated Ignored: resumable sessions are staged in the backend (no per-process session table). */
  maxResumableSessions?: number;
  onError?: (e: unknown) => void;
}

class StorageRestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const INTERNAL = "/__cinder_wire_storage";

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        reject(new StorageRestError(413, "Request body is larger than allowed."));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** multipart/related with a JSON metadata part and a media part (firebase/storage uploadBytes). */
function parseMultipart(body: Buffer, contentType: string): { metadata: any; media: Buffer; mediaType: string } {
  const m = /boundary=("?)([^";]+)\1/i.exec(contentType);
  if (!m) throw new StorageRestError(400, "multipart boundary missing");
  const boundary = Buffer.from(`--${m[2]}`);
  const parts: Buffer[] = [];
  let at = body.indexOf(boundary);
  while (at >= 0) {
    const start = at + boundary.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const next = body.indexOf(boundary, start);
    if (next < 0) break;
    parts.push(body.subarray(start, next));
    at = next;
  }
  if (parts.length !== 2) throw new StorageRestError(400, "multipart upload needs a metadata part and a media part");
  const split = (p: Buffer) => {
    const sep = p.indexOf("\r\n\r\n");
    if (sep < 0) throw new StorageRestError(400, "malformed multipart part");
    const head = p.subarray(0, sep).toString("utf8");
    let content = p.subarray(sep + 4);
    if (content.subarray(content.length - 2).toString() === "\r\n") content = content.subarray(0, content.length - 2);
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() ?? "";
    return { type, content };
  };
  const meta = split(parts[0]);
  const media = split(parts[1]);
  let metadata: any;
  try {
    metadata = JSON.parse(meta.content.toString("utf8") || "{}");
  } catch {
    throw new StorageRestError(400, "invalid metadata JSON");
  }
  return { metadata, media: media.content, mediaType: media.type };
}

const decodeName = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new StorageRestError(400, "invalid object name");
  }
};

export function createFirebaseStorageHandler(opts: FirebaseStorageOptions) {
  const inner = createStorageHandler({ ...opts, storage: opts.storage, basePath: INTERNAL });
  const prefix = (opts.prefix ?? "").replace(/\/+$/, "");
  const hardMax = opts.maxBytes ?? 50 * 1024 * 1024;
  const tokenKey = createHmac("sha256", opts.secret).update("cinder-wire-firebase-download-token-v1").digest();
  const contentTypes: ContentTypePolicy | undefined = opts.contentTypes;

  const downloadToken = (bucket: string, name: string) =>
    createHmac("sha256", tokenKey).update(`${bucket}\0${name}`).digest("base64url").slice(0, 32);

  function tokenValid(bucket: string, name: string, token: string | null): boolean {
    if (!token) return false;
    const want = Buffer.from(downloadToken(bucket, name));
    const got = Buffer.from(token);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  function forwardedHeaders(req: IncomingMessage): Headers {
    const h = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === "host" || k === "content-length" || k === "content-type" || k === "transfer-encoding" || k === "connection") continue;
      h.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    const auth = h.get("authorization");
    const m = auth ? /^Firebase\s+(.+)$/i.exec(auth) : null;
    if (m) h.set("authorization", `Bearer ${m[1]}`);
    return h;
  }

  /** Calls cinder's storage handler in process with the caller's headers. */
  async function call(req: IncomingMessage, route: string, body: unknown, init: { method?: string; raw?: Uint8Array; contentType?: string } = {}) {
    const headers = forwardedHeaders(req);
    headers.set("content-type", init.contentType ?? "application/json");
    const r = await inner(
      new Request(`http://cinder.internal${INTERNAL}${route}`, {
        method: init.method ?? "POST",
        headers,
        body: init.raw ? (init.raw as BodyInit) : JSON.stringify(body),
      })
    );
    const text = await r.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    if (r.status >= 400) throw new StorageRestError(r.status, String(data?.error?.message ?? "Storage request failed."));
    return data;
  }

  async function resource(bucket: string, name: string) {
    let md: any;
    try {
      [md] = await opts.storage.bucket(bucket).file(name).getMetadata();
    } catch (e: any) {
      if (e?.code === 404) throw new StorageRestError(404, "Not Found");
      throw e;
    }
    const updated = md.updated ?? md.timeCreated;
    return {
      name,
      bucket,
      generation: String(updated ? new Date(updated).getTime() * 1000 : 0),
      metageneration: "1",
      contentType: md.contentType ?? "application/octet-stream",
      timeCreated: md.timeCreated ?? updated,
      updated,
      storageClass: "STANDARD",
      size: String(md.size ?? 0),
      ...(md.md5Hash ? { md5Hash: md.md5Hash } : {}),
      ...(md.etag ? { etag: md.etag } : {}),
      contentEncoding: "identity",
      contentDisposition: md.contentDisposition ?? `inline; filename*=utf-8''${encodeURIComponent(name.slice(name.lastIndexOf("/") + 1))}`,
      ...(md.crc32c ? { crc32c: md.crc32c } : {}),
      ...(md.cacheControl ? { cacheControl: md.cacheControl } : {}),
      downloadTokens: downloadToken(bucket, name),
      metadata: md.metadata ?? {},
    };
  }

  /** Signs (authorize "upload", type policy, size caps) and writes one object through cinder's handler. */
  async function upload(req: IncomingMessage, bucket: string, name: string, metadata: any, bytes: Uint8Array, contentType: string) {
    const signed = await sign(req, bucket, name, metadata, bytes.byteLength, contentType);
    await put(req, signed, bytes, contentType);
    return resource(bucket, name);
  }

  async function sign(req: IncomingMessage, bucket: string, name: string, metadata: any, size: number, contentType: string): Promise<string> {
    const custom = metadata?.metadata && typeof metadata.metadata === "object" ? metadata.metadata : undefined;
    const out = await call(req, "/sign", {
      bucket,
      path: name,
      contentType,
      size,
      ...(custom ? { customMetadata: custom } : {}),
      ...(typeof metadata?.cacheControl === "string" ? { cacheControl: metadata.cacheControl } : {}),
    });
    return String(out.uploadUrl);
  }

  async function put(req: IncomingMessage, uploadUrl: string, bytes: Uint8Array, contentType: string) {
    const route = uploadUrl.slice(INTERNAL.length);
    await call(req, route, null, { method: "PUT", raw: bytes, contentType: contentType || "application/octet-stream" });
  }

  async function download(req: IncomingMessage, res: ServerResponse, bucket: string, name: string, url: URL) {
    if (!tokenValid(bucket, name, url.searchParams.get("token"))) {
      const ok = await opts
        .authorize({ request: new Request(`http://cinder.internal/v0/b/${bucket}/o`, { headers: forwardedHeaders(req) }), action: "read", bucket, path: name })
        .catch((e) => (opts.onError?.(e), false));
      if (!ok) throw new StorageRestError(403, "Permission denied.");
    }
    const got = await opts.storage.bucket(bucket).file(name).read();
    if (!got) throw new StorageRestError(404, "Not Found");
    const size = got.body.byteLength;
    const type = got.info.contentType || "application/octet-stream";
    const disposition = got.info.contentDisposition ?? (isInlineContentType(type, contentTypes?.inline) ? undefined : attachmentDisposition(name));
    const headers: Record<string, string> = {
      "content-type": type,
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": got.info.cacheControl || "private, max-age=3600",
    };
    if (disposition) headers["content-disposition"] = disposition;
    if (got.info.etag) headers.etag = got.info.etag;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? "").trim());
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
        res.end();
        return;
      }
      const part = got.body.subarray(start, end + 1);
      res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(part.byteLength) });
      res.end(req.method === "HEAD" ? undefined : Buffer.from(part));
      return;
    }
    res.writeHead(200, { ...headers, "content-length": String(size) });
    res.end(req.method === "HEAD" ? undefined : Buffer.from(got.body));
  }

  /** One call to the session route of cinder's handler (chunks, offset queries, cancel). */
  async function sessionCall(session: string, method: "PUT" | "DELETE", range: string | null, body?: Buffer) {
    const headers: Record<string, string> = {};
    if (range) headers["content-range"] = range;
    if (body) headers["content-length"] = String(body.length);
    return inner(new Request(`http://cinder.internal${INTERNAL}/session?u=${encodeURIComponent(session)}`, { method, headers, ...(body ? { body: new Uint8Array(body) } : {}) }));
  }

  /** The final response: the stored object's resource, from the upload result's bucket and path. */
  async function finished(res: ServerResponse, r: Response) {
    const done = (await r.json()) as { bucket: string; fullPath?: string; name: string };
    const out = JSON.stringify(await resource(done.bucket, done.fullPath ?? done.name));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-goog-upload-status": "final", "content-length": Buffer.byteLength(out) });
    res.end(out);
  }

  async function sessionError(r: Response): Promise<never> {
    let message = "Upload failed.";
    try {
      message = String(((await r.json()) as any)?.error?.message ?? message);
    } catch {}
    throw new StorageRestError(r.status === 404 ? 404 : r.status, r.status === 404 ? "Upload session not found." : message);
  }

  /**
   * Resumable uploads (X-Goog-Upload-Protocol: resumable). The start is authorized like any upload (`authorize`
   * "upload" with the declared size and type); the session is cinder's own, its chunks staged in the backend, so it
   * survives restarts and works across processes. The upload URL is the capability for its chunks.
   */
  async function resumable(req: IncomingMessage, res: ServerResponse, url: URL, bucket: string): Promise<void> {
    const command = String(req.headers["x-goog-upload-command"] ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
    const uploadId = url.searchParams.get("upload_id");
    if (!uploadId) {
      if (!command.includes("start")) throw new StorageRestError(400, "resumable upload needs X-Goog-Upload-Command: start");
      const name = url.searchParams.get("name") ?? "";
      const body = await readBody(req, 64 * 1024);
      let metadata: any = {};
      try {
        metadata = body.length ? JSON.parse(body.toString("utf8")) : {};
      } catch {
        throw new StorageRestError(400, "invalid metadata JSON");
      }
      const objectName = name || String(metadata?.name ?? "");
      const size = Number(req.headers["x-goog-upload-header-content-length"]);
      if (!Number.isInteger(size) || size < 0) throw new StorageRestError(400, "X-Goog-Upload-Header-Content-Length is required");
      if (size > hardMax) throw new StorageRestError(413, `File is larger than ${hardMax} bytes.`);
      const contentType = String(req.headers["x-goog-upload-header-content-type"] ?? metadata?.contentType ?? "");
      const custom = metadata?.metadata && typeof metadata.metadata === "object" ? metadata.metadata : undefined;
      const started = await call(req, "/resumable", {
        bucket,
        path: objectName,
        contentType,
        size,
        ...(custom ? { customMetadata: custom } : {}),
        ...(typeof metadata?.cacheControl === "string" ? { cacheControl: metadata.cacheControl } : {}),
      });
      const session = new URL(String(started.sessionUrl), "http://cinder.internal").searchParams.get("u")!;
      const host = req.headers.host ?? "localhost";
      const proto = (req.socket as any)?.encrypted ? "https" : "http";
      const next = new URL(`${proto}://${host}${url.pathname}`);
      next.searchParams.set("name", objectName);
      next.searchParams.set("upload_id", session);
      next.searchParams.set("upload_protocol", "resumable");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "x-goog-upload-status": "active", "x-goog-upload-url": next.toString(), "x-goog-upload-chunk-granularity": "262144", "x-goog-upload-control-url": "" });
      res.end("OK");
      return;
    }
    if (command.includes("query")) {
      const r = await sessionCall(uploadId, "PUT", "bytes */*");
      if (r.status === 200) return finished(res, r);
      if (r.status !== 308) return sessionError(r);
      const range = /bytes=0-(\d+)/.exec(r.headers.get("range") ?? "");
      await r.body?.cancel();
      res.writeHead(200, { "x-goog-upload-status": "active", "x-goog-upload-size-received": String(range ? Number(range[1]) + 1 : 0) });
      res.end();
      return;
    }
    if (command.includes("cancel")) {
      const r = await sessionCall(uploadId, "DELETE", null);
      if (r.status !== 499) return sessionError(r);
      res.writeHead(200, { "x-goog-upload-status": "cancelled" });
      res.end();
      return;
    }
    if (!command.includes("upload") && !command.includes("finalize")) throw new StorageRestError(400, "unknown upload command");
    let offset = Number(req.headers["x-goog-upload-offset"]);
    if (!command.includes("upload")) {
      // A lone "finalize" ends the upload with the bytes already received.
      const r = await sessionCall(uploadId, "PUT", "bytes */*");
      if (r.status === 200) return finished(res, r);
      if (r.status !== 308) return sessionError(r);
      const range = /bytes=0-(\d+)/.exec(r.headers.get("range") ?? "");
      await r.body?.cancel();
      offset = range ? Number(range[1]) + 1 : 0;
    }
    if (!Number.isInteger(offset) || offset < 0) throw new StorageRestError(400, "X-Goog-Upload-Offset is required");
    const body = await readBody(req, hardMax);
    const chunk = command.includes("upload") ? body : Buffer.alloc(0);
    const finalize = command.includes("finalize");
    const end = offset + chunk.length;
    const range = chunk.length ? `bytes ${offset}-${end - 1}/${finalize ? end : "*"}` : `bytes */${finalize ? end : "*"}`;
    const r = await sessionCall(uploadId, "PUT", range, chunk.length ? chunk : undefined);
    if (r.status === 200) return finished(res, r);
    if (r.status !== 308) return sessionError(r);
    const got = /bytes=0-(\d+)/.exec(r.headers.get("range") ?? "");
    await r.body?.cancel();
    const received = got ? Number(got[1]) + 1 : 0;
    if (received !== end || finalize) throw new StorageRestError(400, `Upload offset ${offset} does not match the ${received} bytes received.`);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "x-goog-upload-status": "active" });
    res.end("OK");
  }

  function cors(req: IncomingMessage, res: ServerResponse) {
    const origin = req.headers.origin;
    if (!origin || (opts.allowedOrigins && !opts.allowedOrigins.includes(origin))) return;
    res.setHeader("access-control-allow-origin", opts.allowedOrigins ? origin : "*");
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", String(req.headers["access-control-request-headers"] ?? "authorization, content-type, x-firebase-storage-version, x-goog-upload-protocol, x-goog-upload-command, x-goog-upload-offset, x-goog-upload-header-content-length, x-goog-upload-header-content-type, x-firebase-gmpid, x-firebase-appcheck"));
    res.setHeader("access-control-expose-headers", "x-goog-upload-status, x-goog-upload-url, x-goog-upload-size-received, x-goog-upload-chunk-granularity, x-goog-upload-control-url, content-range, content-disposition");
    res.setHeader("access-control-max-age", "3600");
  }

  function send(res: ServerResponse, status: number, body: unknown) {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(s) });
    res.end(s);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
    const m = /^\/v0\/b\/([^/]+)\/o(?:\/(.+)|\/)?$/.exec(p);
    if (!m) return false;
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }
    try {
      const bucket = decodeName(m[1]);
      const name = m[2] !== undefined ? decodeName(m[2]) : null;
      // An upload names its object in the query (web, Android) or in the path (iOS), and its chunks may be sent with PUT.
      if (req.method === "PUT" && url.searchParams.has("upload_id")) return await resumable(req, res, url, bucket), true;
      const tokenCall = url.searchParams.has("create_token") || url.searchParams.has("delete_token");
      if (name === null || (req.method === "POST" && !tokenCall)) {
        if (req.method === "POST") {
          if (name !== null && !url.searchParams.get("name")) url.searchParams.set("name", name);
          const protocol = String(req.headers["x-goog-upload-protocol"] ?? url.searchParams.get("upload_protocol") ?? url.searchParams.get("uploadType") ?? "").toLowerCase();
          if (protocol === "resumable") return await resumable(req, res, url, bucket), true;
          const body = await readBody(req, hardMax + 64 * 1024);
          const ct = String(req.headers["content-type"] ?? "");
          let objectName = url.searchParams.get("name") ?? "";
          if (protocol === "multipart" && !/^multipart\//i.test(ct)) throw new StorageRestError(400, "Bad content type.");
          if (/^multipart\//i.test(ct)) {
            const { metadata, media, mediaType } = parseMultipart(body, ct);
            objectName ||= String(metadata?.name ?? "");
            if (!objectName) throw new StorageRestError(400, "object name is required");
            send(res, 200, await upload(req, bucket, objectName, metadata, media, String(metadata?.contentType ?? mediaType ?? "")));
          } else {
            if (!objectName) throw new StorageRestError(400, "object name is required");
            send(res, 200, await upload(req, bucket, objectName, {}, body, ct.split(";")[0].trim()));
          }
          return true;
        }
        if (req.method === "GET") {
          const raw = url.searchParams.get("prefix") ?? "";
          const delimiter = url.searchParams.get("delimiter");
          if (delimiter !== null && delimiter !== "/") throw new StorageRestError(400, "only the / delimiter is supported");
          if (raw && !raw.endsWith("/")) throw new StorageRestError(400, "prefix must name a folder (end with /)");
          const maxResults = url.searchParams.get("maxResults");
          const out = await call(req, "/list", {
            bucket,
            path: raw.replace(/\/+$/, ""),
            ...(maxResults ? { maxResults: Number(maxResults) } : {}),
            ...(url.searchParams.get("pageToken") ? { pageToken: url.searchParams.get("pageToken") } : {}),
          });
          send(res, 200, {
            prefixes: (out.prefixes ?? []).map((x: string) => `${x}/`),
            items: (out.items ?? []).map((n: string) => ({ name: n, bucket })),
            ...(out.nextPageToken ? { nextPageToken: out.nextPageToken } : {}),
          });
          return true;
        }
        throw new StorageRestError(405, "Method not allowed");
      }
      if (req.method === "GET" || req.method === "HEAD") {
        if (url.searchParams.get("alt") === "media") {
          await download(req, res, bucket, name, url);
          return true;
        }
        await call(req, "/metadata", { bucket, path: name });
        send(res, 200, await resource(bucket, name));
        return true;
      }
      if (req.method === "DELETE") {
        await call(req, "/delete", { bucket, path: name });
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method === "PATCH") {
        const body = await readBody(req, 64 * 1024);
        let md: any;
        try {
          md = JSON.parse(body.toString("utf8") || "{}");
        } catch {
          throw new StorageRestError(400, "invalid metadata JSON");
        }
        const metadata: Record<string, unknown> = {};
        for (const k of ["contentType", "cacheControl", "contentDisposition", "contentEncoding", "contentLanguage"]) if (md[k] !== undefined) metadata[k] = md[k];
        if (md.contentEncoding === "identity") delete metadata.contentEncoding;
        if (md.metadata !== undefined) metadata.customMetadata = md.metadata;
        await call(req, "/update-metadata", { bucket, path: name, metadata });
        send(res, 200, await resource(bucket, name));
        return true;
      }
      throw new StorageRestError(405, "Method not allowed");
    } catch (e) {
      const err = e instanceof StorageRestError ? e : new StorageRestError(500, "Storage request failed.");
      if (!(e instanceof StorageRestError)) opts.onError?.(e);
      if (!res.headersSent) send(res, err.status, { error: { code: err.status, message: err.message } });
      else res.end();
    }
    return true;
  };
}
