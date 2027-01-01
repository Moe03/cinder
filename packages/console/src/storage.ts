// Storage browser API over @cinderdb/storage's admin Storage (the Cloud Storage-shaped API): folders and files of a
// bucket, metadata, download, upload and delete.

import { ApiError } from "./data";

/** The part of @cinderdb/storage's Storage the console uses. */
export interface StorageLike {
  bucket(name?: string): {
    name: string;
    getFiles(q: Record<string, unknown>): Promise<[Array<{ name: string; metadata: Record<string, any> }>, Record<string, any> | null, { prefixes: string[] }]>;
    file(name: string): {
      name: string;
      getMetadata(): Promise<[Record<string, any>, unknown]>;
      download(): Promise<[Buffer]>;
      save(data: Uint8Array, opts?: Record<string, unknown>): Promise<void>;
      delete(opts?: Record<string, unknown>): Promise<unknown>;
    };
  };
}

export interface StorageSource {
  storage: StorageLike;
  /** Buckets to show. */
  buckets: string[];
}

/** Types a browser may show inline from the console origin; everything else downloads. */
const PREVIEWABLE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|text\/plain|application\/json)$/i;
const MAX_UPLOAD = 100 * 1024 * 1024;

function objectPath(p: unknown): string {
  const s = String(p ?? "");
  if (!s || s.startsWith("/") || s.endsWith("/") || s.includes("//") || s.length > 1024) throw new ApiError(400, "invalid-argument", `bad object path "${s}"`);
  return s;
}

function mapErr(e: any): never {
  if (e instanceof ApiError) throw e;
  const code = String(e?.code ?? "");
  if (e?.status === 404 || code === "404" || /not.?found/i.test(String(e?.message))) throw new ApiError(404, "storage/object-not-found", "No object at that path.");
  throw e;
}

function summary(name: string, md: Record<string, any>) {
  return {
    name,
    size: Number(md.size ?? 0),
    contentType: md.contentType ?? null,
    updated: md.updated ?? null,
    timeCreated: md.timeCreated ?? null,
    md5Hash: md.md5Hash ?? null,
    customMetadata: md.metadata ?? {},
    cacheControl: md.cacheControl ?? null,
  };
}

export class StorageApi {
  constructor(private readonly src: StorageSource) {}

  buckets(): string[] {
    return this.src.buckets;
  }

  private bucket(name: string) {
    if (!this.src.buckets.includes(name)) throw new ApiError(404, "storage/bucket-not-found", `bucket "${name}" is not configured`);
    return this.src.storage.bucket(name);
  }

  async list(bucket: string, prefix: string, pageToken: string | undefined, pageSize: number) {
    if (prefix && !prefix.endsWith("/")) throw new ApiError(400, "invalid-argument", "prefix must end with /");
    const [files, next, { prefixes }] = await this.bucket(bucket).getFiles({
      prefix: prefix || undefined,
      delimiter: "/",
      autoPaginate: false,
      maxResults: Math.min(Math.max(1, pageSize || 200), 1000),
      ...(pageToken ? { pageToken } : {}),
    });
    return {
      prefixes: prefixes.sort(),
      items: files.map((f) => summary(f.name, f.metadata ?? {})),
      nextPageToken: (next?.pageToken as string | undefined) ?? null,
    };
  }

  async metadata(bucket: string, path: string) {
    try {
      const [md] = await this.bucket(bucket).file(objectPath(path)).getMetadata();
      return summary(path, md);
    } catch (e) {
      mapErr(e);
    }
  }

  /** The object's bytes. Inline only for types that cannot run script; the rest download as attachments. */
  async download(bucket: string, path: string, inline: boolean): Promise<Response> {
    const p = objectPath(path);
    try {
      const file = this.bucket(bucket).file(p);
      const [[md], [buf]] = await Promise.all([file.getMetadata(), file.download()]);
      const type = String(md.contentType ?? "application/octet-stream");
      const show = inline && PREVIEWABLE.test(type);
      const name = p.split("/").pop() || "download";
      return new Response(new Uint8Array(buf), {
        headers: {
          "content-type": show ? type : "application/octet-stream",
          "content-length": String(buf.length),
          "content-disposition": `${show ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
          "cache-control": "private, no-store",
        },
      });
    } catch (e) {
      mapErr(e);
    }
  }

  async upload(bucket: string, path: string, request: Request) {
    const p = objectPath(path);
    const len = Number(request.headers.get("content-length") ?? 0);
    if (len > MAX_UPLOAD) throw new ApiError(413, "storage/quota-exceeded", "uploads from the console are limited to 100 MB");
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > MAX_UPLOAD) throw new ApiError(413, "storage/quota-exceeded", "uploads from the console are limited to 100 MB");
    const contentType = request.headers.get("content-type") || "application/octet-stream";
    const file = this.bucket(bucket).file(p);
    await file.save(body, { metadata: { contentType } });
    return this.metadata(bucket, p);
  }

  async delete(bucket: string, path: string) {
    try {
      await this.bucket(bucket).file(objectPath(path)).delete();
    } catch (e) {
      mapErr(e);
    }
  }
}
