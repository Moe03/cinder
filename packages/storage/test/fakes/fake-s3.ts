/**
 * In-process fake of an S3-compatible API for tests (synthetic data, 127.0.0.1 only, path-style).
 * It re-derives the SigV4 signature of every request (header or presigned) and refuses mismatches, so the client's
 * canonicalisation (key encoding, query sorting, signed headers) is exercised end to end.
 */
import { createHash } from "node:crypto";
import { presignUrl, signRequest } from "../../src/adapters/sigv4";

export interface S3Object {
  body: Uint8Array;
  contentType: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  meta: Record<string, string>;
  updated: Date;
  /** Multipart objects have a "<hash>-<parts>" ETag instead of the MD5. */
  etag?: string;
}

interface PendingUpload {
  key: string;
  bucket: string;
  headers: Headers;
  parts: Map<number, Uint8Array>;
}

const md5hex = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
const etagOf = (o: S3Object) => o.etag ?? `"${md5hex(o.body)}"`;

/** S3 conditional write rules: If-None-Match: * (must not exist) and If-Match: <etag>. */
function conditionFails(h: Headers, current: S3Object | undefined, prefix = ""): Response | null {
  const none = h.get(`${prefix}if-none-match`);
  const match = h.get(`${prefix}if-match`);
  if (none === "*" && current) return s3Error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
  if (match !== null) {
    if (!current) return s3Error(404, "NoSuchKey", "The specified key does not exist.");
    if (match !== etagOf(current)) return s3Error(412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
  }
  return null;
}

function metaOf(h: Headers): Record<string, string> {
  const meta: Record<string, string> = {};
  h.forEach((v, k) => {
    if (k.startsWith("x-amz-meta-")) meta[k.slice(11)] = v;
  });
  return meta;
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function fromAmzDate(s: string): Date {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s)!;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

function s3Error(status: number, code: string, message: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message></Error>`, {
    status,
    headers: { "content-type": "application/xml" },
  });
}

export class FakeS3 {
  buckets = new Map<string, Map<string, S3Object>>();
  requests: { method: string; path: string; query: string }[] = [];
  failNext = 0;
  uploads = new Map<string, PendingUpload>();
  private nextUploadId = 1;
  private server: ReturnType<typeof Bun.serve>;

  constructor(
    readonly accessKeyId = "SYNTHETICACCESSKEY",
    readonly secretAccessKey = "synthetic/secret/access/key/0123456789",
    readonly region = "us-east-1"
  ) {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.handle(req) });
  }

  get origin(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  bucket(name: string): Map<string, S3Object> {
    if (!this.buckets.has(name)) this.buckets.set(name, new Map());
    return this.buckets.get(name)!;
  }

  stop(): void {
    this.server.stop(true);
  }

  private checkAuth(req: Request, url: URL, body: Uint8Array): Response | null {
    const creds = { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey };
    if (url.searchParams.has("X-Amz-Signature")) {
      const given = url.searchParams.get("X-Amz-Signature")!;
      const date = fromAmzDate(url.searchParams.get("X-Amz-Date") ?? "");
      const expires = Number(url.searchParams.get("X-Amz-Expires"));
      if (date.getTime() + expires * 1000 < Date.now()) return s3Error(403, "AccessDenied", "Request has expired");
      const bare = new URL(`${url.origin}${url.pathname}`);
      const expected = new URL(presignUrl({ method: req.method, url: bare, region: this.region, credentials: creds, expiresSec: expires, now: date }));
      return expected.searchParams.get("X-Amz-Signature") === given ? null : s3Error(403, "SignatureDoesNotMatch", "presigned signature mismatch");
    }
    const auth = req.headers.get("authorization") ?? "";
    const m = /SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(auth);
    if (!m) return s3Error(403, "AccessDenied", "no signature");
    const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
    if (payloadHash !== createHash("sha256").update(body).digest("hex")) return s3Error(400, "XAmzContentSHA256Mismatch", "payload hash");
    const headers: Record<string, string> = {};
    for (const h of m[1].split(";")) {
      if (h === "host" || h === "x-amz-date" || h === "x-amz-content-sha256") continue;
      headers[h] = req.headers.get(h) ?? "";
    }
    const resigned = signRequest({
      method: req.method,
      url,
      headers,
      payloadHash,
      region: this.region,
      credentials: creds,
      now: fromAmzDate(req.headers.get("x-amz-date") ?? ""),
    });
    return resigned.authorization === auth ? null : s3Error(403, "SignatureDoesNotMatch", "header signature mismatch");
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.requests.push({ method: req.method, path: url.pathname, query: url.search });
    const body = new Uint8Array(await req.arrayBuffer());
    if (this.failNext > 0) {
      this.failNext--;
      return s3Error(500, "InternalError", "injected");
    }
    const denied = this.checkAuth(req, url, body);
    if (denied) return denied;
    const [, rawBucket, ...rest] = url.pathname.split("/");
    const bucketName = decodeURIComponent(rawBucket ?? "");
    const key = rest.map((s) => decodeURIComponent(s)).join("/");
    const objects = this.bucket(bucketName);

    if (req.method === "GET" && !key && url.searchParams.get("list-type") === "2") return this.list(objects, url.searchParams);

    // Multipart uploads.
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      const id = `upload-${this.nextUploadId++}`;
      this.uploads.set(id, { key, bucket: bucketName, headers: req.headers, parts: new Map() });
      return new Response(`<InitiateMultipartUploadResult><Bucket>${xmlEscape(bucketName)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, {
        headers: { "content-type": "application/xml" },
      });
    }
    const uploadId = url.searchParams.get("uploadId");
    if (uploadId !== null) {
      const up = this.uploads.get(uploadId);
      if (!up || up.key !== key) return s3Error(404, "NoSuchUpload", "The specified upload does not exist.");
      if (req.method === "PUT") {
        const n = Number(url.searchParams.get("partNumber"));
        up.parts.set(n, body);
        return new Response(null, { headers: { etag: `"${md5hex(body)}"` } });
      }
      if (req.method === "DELETE") {
        this.uploads.delete(uploadId);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST") {
        const listed = [...new TextDecoder().decode(body).matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]*)<\/ETag>/g)].map((m) => ({
          n: Number(m[1]),
          etag: m[2].replace(/&quot;/g, '"'),
        }));
        const chunks: Uint8Array[] = [];
        for (const [i, p] of listed.entries()) {
          const part = up.parts.get(p.n);
          if (!part || `"${md5hex(part)}"` !== p.etag) return s3Error(400, "InvalidPart", "part missing or etag mismatch");
          if (i < listed.length - 1 && part.byteLength < 5 * 1024 * 1024) return s3Error(400, "EntityTooSmall", "part below 5 MiB");
          chunks.push(part);
        }
        const failed = conditionFails(req.headers, objects.get(key));
        if (failed) return failed;
        const whole = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let off = 0;
        for (const c of chunks) {
          whole.set(c, off);
          off += c.byteLength;
        }
        const etag = `"${md5hex(new Uint8Array(Buffer.concat(chunks.map((c) => Buffer.from(md5hex(c), "hex")))))}-${chunks.length}"`;
        const h = up.headers;
        objects.set(key, {
          body: whole,
          contentType: h.get("content-type") || "binary/octet-stream",
          cacheControl: h.get("cache-control") || undefined,
          contentDisposition: h.get("content-disposition") || undefined,
          contentEncoding: h.get("content-encoding") || undefined,
          contentLanguage: h.get("content-language") || undefined,
          meta: metaOf(h),
          updated: new Date(),
          etag,
        });
        this.uploads.delete(uploadId);
        return new Response(`<CompleteMultipartUploadResult><Key>${xmlEscape(key)}</Key><ETag>${xmlEscape(etag)}</ETag></CompleteMultipartUploadResult>`, {
          headers: { "content-type": "application/xml" },
        });
      }
    }

    if (req.method === "PUT") {
      const copySource = req.headers.get("x-amz-copy-source");
      const meta = metaOf(req.headers);
      const failed = conditionFails(req.headers, objects.get(key));
      if (failed) return failed;
      if (copySource) {
        const [, srcBucket, ...srcRest] = copySource.split("/");
        const src = this.bucket(decodeURIComponent(srcBucket)).get(srcRest.map((s) => decodeURIComponent(s)).join("/"));
        if (!src) return s3Error(404, "NoSuchKey", "copy source missing");
        const srcMatch = req.headers.get("x-amz-copy-source-if-match");
        if (srcMatch !== null && srcMatch !== etagOf(src)) return s3Error(412, "PreconditionFailed", "copy source changed");
        const replace = req.headers.get("x-amz-metadata-directive") === "REPLACE";
        objects.set(key, {
          body: src.body,
          contentType: replace ? req.headers.get("content-type") || "binary/octet-stream" : src.contentType,
          cacheControl: replace ? req.headers.get("cache-control") || undefined : src.cacheControl,
          contentDisposition: replace ? req.headers.get("content-disposition") || undefined : src.contentDisposition,
          contentEncoding: replace ? req.headers.get("content-encoding") || undefined : src.contentEncoding,
          contentLanguage: replace ? req.headers.get("content-language") || undefined : src.contentLanguage,
          meta: replace ? meta : { ...src.meta },
          updated: new Date(),
        });
        return new Response(`<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>`, { headers: { "content-type": "application/xml" } });
      }
      objects.set(key, {
        body,
        contentType: req.headers.get("content-type") || "binary/octet-stream",
        cacheControl: req.headers.get("cache-control") || undefined,
        contentDisposition: req.headers.get("content-disposition") || undefined,
        contentEncoding: req.headers.get("content-encoding") || undefined,
        contentLanguage: req.headers.get("content-language") || undefined,
        meta,
        updated: new Date(),
      });
      return new Response(null, { status: 200, headers: { etag: `"${md5hex(body)}"` } });
    }

    const o = objects.get(key);
    if (req.method === "DELETE") {
      const failed = req.headers.has("if-match") ? conditionFails(req.headers, o) : null;
      if (failed) return failed;
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (!o) return req.method === "HEAD" ? new Response(null, { status: 404 }) : s3Error(404, "NoSuchKey", "The specified key does not exist.");
    const headers: Record<string, string> = {
      "content-type": o.contentType,
      etag: etagOf(o),
      "last-modified": o.updated.toUTCString(),
    };
    if (o.cacheControl) headers["cache-control"] = o.cacheControl;
    if (o.contentDisposition) headers["content-disposition"] = o.contentDisposition;
    if (o.contentLanguage) headers["content-language"] = o.contentLanguage;
    const encOverride = url.searchParams.get("response-content-encoding");
    if (encOverride) headers["content-encoding"] = encOverride;
    else if (o.contentEncoding) headers["content-encoding"] = o.contentEncoding;
    for (const [k, v] of Object.entries(o.meta)) headers[`x-amz-meta-${k}`] = v;
    if (req.method === "HEAD") return new Response(null, { headers: { ...headers, "content-length": String(o.body.byteLength) } });
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
    if (range) {
      const start = Number(range[1]);
      if (start >= o.body.byteLength) return s3Error(416, "InvalidRange", "range");
      const end = range[2] ? Math.min(Number(range[2]), o.body.byteLength - 1) : o.body.byteLength - 1;
      return new Response(o.body.subarray(start, end + 1) as BodyInit, {
        status: 206,
        headers: { ...headers, "content-range": `bytes ${start}-${end}/${o.body.byteLength}` },
      });
    }
    return new Response(o.body as BodyInit, { headers });
  }

  private list(objects: Map<string, S3Object>, q: URLSearchParams): Response {
    const prefix = q.get("prefix") ?? "";
    const delimiter = q.get("delimiter") ?? "";
    const maxKeys = Math.min(1000, Number(q.get("max-keys") ?? 1000));
    const after = q.get("continuation-token") ? Buffer.from(q.get("continuation-token")!, "base64url").toString("utf8") : "";
    const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const contents: string[] = [];
    const prefixes = new Set<string>();
    let last = "";
    let truncated = false;
    for (const k of keys) {
      if (after && k <= after) continue;
      if (contents.length + prefixes.size >= maxKeys) {
        truncated = true;
        break;
      }
      const restKey = k.slice(prefix.length);
      const idx = delimiter ? restKey.indexOf(delimiter) : -1;
      if (idx >= 0) prefixes.add(prefix + restKey.slice(0, idx + delimiter.length));
      else {
        const o = objects.get(k)!;
        contents.push(
          `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${o.updated.toISOString()}</LastModified><ETag>${xmlEscape(etagOf(o))}</ETag><Size>${o.body.byteLength}</Size></Contents>`
        );
      }
      last = k;
    }
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>` +
      contents.join("") +
      [...prefixes].map((p) => `<CommonPrefixes><Prefix>${xmlEscape(p)}</Prefix></CommonPrefixes>`).join("") +
      (truncated ? `<NextContinuationToken>${Buffer.from(last).toString("base64url")}</NextContinuationToken>` : "") +
      `</ListBucketResult>`;
    return new Response(xml, { headers: { "content-type": "application/xml" } });
  }
}
