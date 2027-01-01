/**
 * S3-compatible adapter: AWS S3, Cloudflare R2, MinIO, Backblaze B2 (S3 API), Wasabi, ...
 * Plain fetch + SigV4, no SDK.
 *
 *   PutObject / GetObject (Range) / HeadObject / DeleteObject / ListObjectsV2 / CopyObject
 *
 * Custom metadata is stored as x-amz-meta-* headers: S3 lower-cases the keys and only accepts ASCII values.
 * Generation, metageneration, CRC-32C and MD5 of streamed uploads live in reserved x-amz-meta-x-cinder-* headers.
 * Listings do not carry content types or generations (S3 does not return them); `head()` does.
 * `signedUrl()` returns presigned GET URLs, at most 7 days long (an S3 limit).
 *
 * Preconditions are a compare-and-swap on the ETag: HEAD, check the generation, then a conditional write
 * (If-None-Match: * when the object must not exist, If-Match: <etag> otherwise; AWS S3, R2 and MinIO honour both).
 * Because an ETag is a hash of the bytes, two racing writers of identical bytes can both pass, and a metadata-only
 * change does not move the ETag. Large writes (`putStream`) are multipart uploads, so memory stays at one part.
 */
import { StorageApiError, notFound } from "../errors.js";
import { presignUrl, sha256Hex, signRequest, uriEncode, type AwsCredentials } from "./sigv4.js";
import {
  checkPreconditions,
  hasPreconditions,
  rangeHeader,
  sliceRange,
  type ByteRange,
  type DeleteOptions,
  type ListOptions,
  type ListResult,
  type ObjectInfo,
  type PutOptions,
  type StorageAdapter,
} from "./types.js";

/** Reserved custom metadata keys (x-amz-meta-x-cinder-*), never shown as custom metadata. */
const RESERVED = "x-cinder-";
const META_GEN = `${RESERVED}generation`;
const META_METAGEN = `${RESERVED}metageneration`;
const META_CRC = `${RESERVED}crc32c`;
const META_ENC = `${RESERVED}content-encoding`;

export interface S3AdapterOptions {
  bucket: string;
  /** "us-east-1", "eu-central-1", "auto" for R2, "us-east-1" for MinIO. Default "us-east-1". */
  region?: string;
  /**
   * API origin, e.g. "https://<account>.r2.cloudflarestorage.com", "https://fsn1.your-objectstorage.com",
   * "http://127.0.0.1:9000". Default: AWS for the region.
   */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** "/bucket/key" URLs instead of "bucket.host/key". Default: true with a custom endpoint, false on AWS. */
  forcePathStyle?: boolean;
  /** Base URL that serves the bucket publicly (a CDN, R2 public bucket domain), for `publicUrl()`. */
  publicBaseUrl?: string;
  /** Presign read URLs (`signedUrl()`). Default true. Turn off when a public CDN fronts the bucket. */
  presign?: boolean;
  /** Part size of multipart uploads (`putStream`), at least 5 MiB. Default 16 MiB. */
  partSizeBytes?: number;
  fetch?: typeof fetch;
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlDecode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return XML_ENTITIES[e];
  });
}

function tag(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlDecode(m[1]) : undefined;
}

function blocks(xml: string, name: string): string[] {
  return [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
}

/** S3 ETag of a single-part upload is the hex MD5; multipart ETags ("...-N") are not. */
function md5FromEtag(etag: string | undefined | null): string | undefined {
  const m = /^"?([0-9a-f]{32})"?$/i.exec(etag ?? "");
  return m ? Buffer.from(m[1], "hex").toString("base64") : undefined;
}

export class S3Adapter implements StorageAdapter {
  readonly kind = "s3";
  readonly supportsCustomMetadata = true;
  readonly supportsContentDisposition = true;
  readonly supportsContentEncoding = true;
  readonly supportsGenerations = true;
  readonly supportsPreconditions = true;
  private readonly region: string;
  private readonly origin: URL;
  private readonly pathStyle: boolean;
  private readonly creds: AwsCredentials;
  private readonly f: typeof fetch;
  signedUrl?: (key: string, expiresUnix: number) => string;

  constructor(private readonly opts: S3AdapterOptions) {
    if (!opts?.bucket || !opts.accessKeyId || !opts.secretAccessKey) {
      throw new Error("cinder storage: s3 adapter needs bucket, accessKeyId and secretAccessKey");
    }
    this.region = opts.region ?? "us-east-1";
    this.origin = new URL(opts.endpoint ?? `https://s3.${this.region}.amazonaws.com`);
    this.pathStyle = opts.forcePathStyle ?? Boolean(opts.endpoint);
    this.creds = { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey, sessionToken: opts.sessionToken };
    this.f = opts.fetch ?? fetch;
    if (opts.presign !== false) {
      this.signedUrl = (key, exp) =>
        presignUrl({
          url: this.url(key),
          region: this.region,
          credentials: this.creds,
          expiresSec: exp - Math.floor(Date.now() / 1000),
        });
    }
  }

  /** Object URL ("" key = the bucket itself, for listings). */
  url(key: string, query?: Record<string, string | undefined>): URL {
    if (key) {
      for (const seg of key.split("/")) {
        if (seg === "." || seg === "..") throw new StorageApiError(400, `cinder storage: s3 key may not contain "${seg}" segments`);
      }
    }
    const path = key ? `/${uriEncode(key, false)}` : "/";
    const base = this.pathStyle
      ? `${this.origin.origin}${this.origin.pathname.replace(/\/+$/, "")}/${uriEncode(this.opts.bucket)}${path}`
      : `${this.origin.protocol}//${this.opts.bucket}.${this.origin.host}${path}`;
    const u = new URL(base);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, v);
    return u;
  }

  private async send(method: string, url: URL, headers: Record<string, string> = {}, body?: Uint8Array): Promise<Response> {
    const signed = signRequest({
      method,
      url,
      headers,
      payloadHash: sha256Hex(body ?? new Uint8Array()),
      region: this.region,
      credentials: this.creds,
    });
    delete signed.host;
    // The query must reach the server encoded exactly as it was signed.
    const q = url.search ? `?${[...url.searchParams].map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join("&")}` : "";
    return this.f(`${url.origin}${url.pathname}${q}`, { method, headers: signed, body: body as BodyInit | undefined });
  }

  private async fail(res: Response, what: string): Promise<never> {
    const text = await res.text().catch(() => "");
    const code = tag(text, "Code");
    const message = tag(text, "Message");
    throw new StorageApiError(res.status || 500, `cinder storage: s3 ${what} failed with ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`, {
      status: res.status,
      body: text,
    });
  }

  private infoFromHeaders(key: string, h: Headers, size?: number): ObjectInfo {
    const metadata: Record<string, string> = {};
    const reserved: Record<string, string> = {};
    h.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (!lk.startsWith("x-amz-meta-")) return;
      const name = lk.slice("x-amz-meta-".length);
      if (name.startsWith(RESERVED)) reserved[name] = v;
      else metadata[name] = v;
    });
    const lm = h.get("last-modified");
    const updated = lm ? new Date(lm) : undefined;
    const enc = reserved[META_ENC] ?? (h.get("content-encoding") && h.get("content-encoding") !== "identity" ? h.get("content-encoding")! : undefined);
    return {
      key,
      size: size ?? Number(h.get("content-length") ?? 0),
      contentType: h.get("content-type") || undefined,
      cacheControl: h.get("cache-control") || undefined,
      contentDisposition: h.get("content-disposition") || undefined,
      contentEncoding: enc || undefined,
      contentLanguage: h.get("content-language") || undefined,
      metadata: Object.keys(metadata).length ? metadata : undefined,
      updated,
      etag: h.get("etag") || undefined,
      md5Hash: md5FromEtag(h.get("etag")),
      crc32c: reserved[META_CRC],
      generation: reserved[META_GEN] ?? (updated ? String(updated.getTime() * 1000) : undefined),
      metageneration: reserved[META_GEN] ? (reserved[META_METAGEN] ?? "1") : "1",
    };
  }

  private metaHeaders(opts?: PutOptions): Record<string, string> {
    const headers: Record<string, string> = {};
    if (opts?.contentType) headers["content-type"] = opts.contentType;
    if (opts?.cacheControl) headers["cache-control"] = opts.cacheControl;
    if (opts?.contentDisposition) headers["content-disposition"] = opts.contentDisposition;
    if (opts?.contentLanguage) headers["content-language"] = opts.contentLanguage;
    if (opts?.contentEncoding) {
      headers["content-encoding"] = opts.contentEncoding;
      headers[`x-amz-meta-${META_ENC}`] = opts.contentEncoding;
    }
    for (const [k, v] of Object.entries(opts?.metadata ?? {})) {
      if (!/^[A-Za-z0-9_-]+$/.test(k) || !/^[\x20-\x7e]*$/.test(v)) {
        throw new StorageApiError(400, `cinder storage: s3 custom metadata needs ASCII keys and values (key "${k}")`);
      }
      if (k.toLowerCase().startsWith(RESERVED)) throw new StorageApiError(400, `cinder storage: custom metadata keys starting with "${RESERVED}" are reserved`);
      headers[`x-amz-meta-${k.toLowerCase()}`] = v;
    }
    if (opts?.generation) {
      headers[`x-amz-meta-${META_GEN}`] = opts.generation;
      headers[`x-amz-meta-${META_METAGEN}`] = opts.metageneration ?? "1";
    }
    if (opts?.crc32c) headers[`x-amz-meta-${META_CRC}`] = opts.crc32c;
    return headers;
  }

  /**
   * Checks preconditions against the current object and returns the conditional headers that make the following
   * write fail if the object changed in between (`prefix` "x-amz-copy-source-" for the copy source variant).
   */
  private async guard(key: string, opts?: { preconditions?: PutOptions["preconditions"] }): Promise<Record<string, string>> {
    if (!hasPreconditions(opts?.preconditions)) return {};
    const current = await this.head(key);
    checkPreconditions(current, opts!.preconditions);
    if (!current) return { "if-none-match": "*" };
    return current.etag ? { "if-match": current.etag } : {};
  }

  /** S3 answers a lost conditional write with 412 (or 409 ConditionalRequestConflict while another write is in flight). */
  private async failWrite(res: Response, what: string, conditional: boolean): Promise<never> {
    if (conditional && (res.status === 412 || res.status === 409)) {
      await res.arrayBuffer().catch(() => undefined);
      throw new StorageApiError(412, "At least one of the pre-conditions you specified did not hold.");
    }
    return this.fail(res, what);
  }

  async put(key: string, body: Uint8Array, opts?: PutOptions): Promise<void> {
    const cond = await this.guard(key, opts);
    const headers = { ...this.metaHeaders({ ...opts, contentType: opts?.contentType || "application/octet-stream" }), ...cond };
    const res = await this.send("PUT", this.url(key), headers, body);
    if (!res.ok) await this.failWrite(res, `upload ${key}`, Object.keys(cond).length > 0);
    await res.arrayBuffer().catch(() => undefined);
  }

  /**
   * Multipart upload in `partSizeBytes` parts (one part in memory at a time); a stream shorter than one part is a
   * single PUT. Like a Cloud Storage composite object, a multipart object has no MD5 (its ETag is not one); pass
   * `crc32c` to give it a checksum.
   */
  async putStream(key: string, source: AsyncIterable<Uint8Array>, opts?: PutOptions): Promise<void> {
    const partSize = Math.max(5 * 1024 * 1024, this.opts.partSizeBytes ?? 16 * 1024 * 1024);
    let buf = new Uint8Array(partSize);
    let fill = 0;
    let uploadId: string | null = null;
    const etags: string[] = [];
    const base = { ...opts, contentType: opts?.contentType || "application/octet-stream" };
    const flushPart = async (bytes: Uint8Array) => {
      if (uploadId === null) {
        const res = await this.send("POST", this.url(key, { uploads: "" }), this.metaHeaders(base));
        if (!res.ok) await this.fail(res, `start multipart upload ${key}`);
        const id = tag(await res.text(), "UploadId");
        if (!id) throw new StorageApiError(500, `cinder storage: s3 start multipart upload ${key} returned no UploadId`);
        uploadId = id;
      }
      const n = etags.length + 1;
      const res = await this.send("PUT", this.url(key, { partNumber: String(n), uploadId }), {}, bytes);
      if (!res.ok) await this.fail(res, `upload part ${n} of ${key}`);
      await res.arrayBuffer().catch(() => undefined);
      const etag = res.headers.get("etag");
      if (!etag) throw new StorageApiError(500, `cinder storage: s3 part ${n} of ${key} returned no ETag`);
      etags.push(etag);
    };
    try {
      for await (const chunk of source) {
        let off = 0;
        while (off < chunk.byteLength) {
          const take = Math.min(partSize - fill, chunk.byteLength - off);
          buf.set(chunk.subarray(off, off + take), fill);
          fill += take;
          off += take;
          if (fill === partSize) {
            await flushPart(buf);
            buf = new Uint8Array(partSize);
            fill = 0;
          }
        }
      }
      if (uploadId === null) {
        // Fits in one part: a plain (conditional) PUT, which keeps the ETag an MD5.
        await this.put(key, buf.subarray(0, fill), opts);
        return;
      }
      if (fill > 0) await flushPart(buf.subarray(0, fill));
      const cond = await this.guard(key, opts);
      const xml =
        `<CompleteMultipartUpload>` +
        etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")}</ETag></Part>`).join("") +
        `</CompleteMultipartUpload>`;
      const res = await this.send("POST", this.url(key, { uploadId: uploadId as string }), { "content-type": "application/xml", ...cond }, new TextEncoder().encode(xml));
      if (!res.ok) await this.failWrite(res, `complete multipart upload ${key}`, Object.keys(cond).length > 0);
      const text = await res.text().catch(() => "");
      if (/<Error>/.test(text)) {
        const code = tag(text, "Code") ?? "";
        if (code === "PreconditionFailed" || code === "ConditionalRequestConflict") {
          throw new StorageApiError(412, "At least one of the pre-conditions you specified did not hold.");
        }
        throw new StorageApiError(500, `cinder storage: s3 complete multipart upload ${key} failed: ${code} ${tag(text, "Message") ?? ""}`.trim());
      }
      uploadId = null;
    } catch (e) {
      if (uploadId !== null) {
        const id: string = uploadId;
        await this.send("DELETE", this.url(key, { uploadId: id }))
          .then((r) => r.arrayBuffer())
          .catch(() => undefined);
      }
      throw e;
    }
  }

  /** GET with Content-Encoding overridden to identity, so fetch never transparently decompresses stored gzip bytes. */
  private rawGet(key: string, range?: ByteRange): Promise<Response> {
    const rh = rangeHeader(range);
    return this.send("GET", this.url(key, { "response-content-encoding": "identity" }), rh ? { range: rh } : {});
  }

  async getStream(key: string, range?: ByteRange) {
    const res = await this.rawGet(key, range);
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    if (res.status === 416) {
      await res.arrayBuffer().catch(() => undefined);
      const info = await this.head(key);
      return info ? { stream: new Blob([]).stream(), info } : null;
    }
    if (!res.ok) await this.fail(res, `download ${key}`);
    const total = res.status === 206 ? Number(String(res.headers.get("content-range") ?? "").split("/")[1]) : Number(res.headers.get("content-length") ?? 0);
    const info = this.infoFromHeaders(key, res.headers, Number.isFinite(total) ? total : undefined);
    if (res.status !== 206 && range && (range.start !== undefined || range.end !== undefined)) {
      const body = sliceRange(new Uint8Array(await res.arrayBuffer()), range);
      return { stream: new Blob([body as BlobPart]).stream(), info };
    }
    return { stream: res.body ?? new Blob([]).stream(), info };
  }

  async get(key: string, range?: ByteRange) {
    const res = await this.rawGet(key, range);
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    if (res.status === 416) {
      await res.arrayBuffer().catch(() => undefined);
      const info = await this.head(key);
      return info ? { body: new Uint8Array(), info } : null;
    }
    if (!res.ok) await this.fail(res, `download ${key}`);
    const full = new Uint8Array(await res.arrayBuffer());
    const total = res.status === 206 ? Number(String(res.headers.get("content-range") ?? "").split("/")[1]) : full.length;
    const info = this.infoFromHeaders(key, res.headers, Number.isFinite(total) ? total : full.length);
    return { body: res.status === 206 ? full : sliceRange(full, range), info };
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const res = await this.send("HEAD", this.url(key));
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res, `head ${key}`);
    return this.infoFromHeaders(key, res.headers);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async delete(key: string, opts?: DeleteOptions): Promise<void> {
    const cond = await this.guard(key, opts);
    // A missing object that was allowed to be missing has nothing to delete.
    if (cond["if-none-match"]) return;
    const res = await this.send("DELETE", this.url(key), cond);
    if (!res.ok && res.status !== 404) await this.failWrite(res, `delete ${key}`, Object.keys(cond).length > 0);
    await res.arrayBuffer().catch(() => undefined);
  }

  private async listPage(opts: ListOptions, maxKeys: number): Promise<ListResult> {
    const res = await this.send(
      "GET",
      this.url("", {
        "list-type": "2",
        prefix: opts.prefix || undefined,
        delimiter: opts.delimiter || undefined,
        "max-keys": String(maxKeys),
        "continuation-token": opts.pageToken || undefined,
      })
    );
    if (!res.ok) await this.fail(res, `list ${opts.prefix ?? ""}`);
    const xml = await res.text();
    const items: ObjectInfo[] = blocks(xml, "Contents").map((c) => {
      const lm = tag(c, "LastModified");
      const etag = tag(c, "ETag");
      return {
        key: tag(c, "Key") ?? "",
        size: Number(tag(c, "Size") ?? 0),
        updated: lm ? new Date(lm) : undefined,
        etag,
        md5Hash: md5FromEtag(etag),
      };
    });
    const prefixes = blocks(xml, "CommonPrefixes")
      .map((p) => tag(p, "Prefix"))
      .filter((p): p is string => !!p);
    const truncated = tag(xml, "IsTruncated") === "true";
    return { items, prefixes, nextPageToken: truncated ? tag(xml, "NextContinuationToken") : undefined };
  }

  async list(opts: ListOptions): Promise<ListResult> {
    if (opts.maxResults !== undefined) return this.listPage(opts, Math.max(1, Math.min(1000, opts.maxResults)));
    const items: ObjectInfo[] = [];
    const prefixes = new Set<string>();
    let pageToken = opts.pageToken;
    do {
      const page = await this.listPage({ ...opts, pageToken }, 1000);
      items.push(...page.items);
      for (const p of page.prefixes) prefixes.add(p);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return { items, prefixes: [...prefixes].sort() };
  }

  async copy(src: string, dst: string, replace?: PutOptions): Promise<void> {
    const headers: Record<string, string> = {
      "x-amz-copy-source": `/${uriEncode(this.opts.bucket)}/${uriEncode(src, false)}`,
    };
    if (replace) {
      Object.assign(headers, this.metaHeaders({ ...replace, contentType: replace.contentType || "application/octet-stream" }));
      headers["x-amz-metadata-directive"] = "REPLACE";
    }
    const cond = await this.guard(dst, replace);
    Object.assign(headers, cond);
    // A metadata update copies an object onto itself: also pin the source, so a concurrent overwrite is not lost.
    if (src === dst && cond["if-match"]) headers["x-amz-copy-source-if-match"] = cond["if-match"];
    const res = await this.send("PUT", this.url(dst), headers);
    if (res.status === 404) throw notFound(this.opts.bucket, src);
    if (!res.ok) await this.failWrite(res, `copy ${src}`, Object.keys(cond).length > 0);
    // CopyObject can fail after a 200 status line, with an <Error> body.
    const text = await res.text().catch(() => "");
    if (/<Error>/.test(text)) {
      throw new StorageApiError(500, `cinder storage: s3 copy ${src} failed: ${tag(text, "Code") ?? ""} ${tag(text, "Message") ?? ""}`.trim());
    }
  }

  publicUrl(key: string): string | null {
    if (!this.opts.publicBaseUrl) return null;
    return `${this.opts.publicBaseUrl.replace(/\/+$/, "")}/${uriEncode(key, false)}`;
  }
}

export function s3Adapter(opts: S3AdapterOptions): S3Adapter {
  return new S3Adapter(opts);
}
