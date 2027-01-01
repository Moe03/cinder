/**
 * In-memory adapter for unit tests. Nothing survives the process.
 * Writes are atomic with their precondition checks (no await between check and write).
 */
import { createHash } from "node:crypto";
import { notFound } from "../errors.js";
import {
  checkPreconditions,
  collect,
  paginate,
  putOptionsOf,
  sliceRange,
  type ByteRange,
  type DeleteOptions,
  type ListOptions,
  type ListResult,
  type ObjectInfo,
  type PutOptions,
  type StorageAdapter,
} from "./types.js";

interface Entry {
  body: Uint8Array;
  info: ObjectInfo;
}

export interface MemoryAdapterOptions {
  /** Base URL for `publicUrl()`, if your tests serve the objects somewhere. */
  publicBaseUrl?: string;
}

export class MemoryAdapter implements StorageAdapter {
  readonly kind = "memory";
  readonly supportsCustomMetadata = true;
  readonly supportsContentDisposition = true;
  readonly supportsContentEncoding = true;
  readonly supportsGenerations = true;
  readonly supportsPreconditions = true;
  readonly objects = new Map<string, Entry>();

  constructor(private readonly opts: MemoryAdapterOptions = {}) {}

  /** Synchronous write: the precondition check and the write cannot interleave with another write. */
  private write(key: string, body: Uint8Array, opts?: PutOptions): void {
    const prev = this.objects.get(key);
    checkPreconditions(prev ? prev.info : null, opts?.preconditions);
    const now = new Date();
    const copy = new Uint8Array(body);
    this.objects.set(key, {
      body: copy,
      info: {
        key,
        size: copy.byteLength,
        contentType: opts?.contentType || "application/octet-stream",
        cacheControl: opts?.cacheControl,
        contentDisposition: opts?.contentDisposition,
        contentEncoding: opts?.contentEncoding,
        contentLanguage: opts?.contentLanguage,
        metadata: opts?.metadata && Object.keys(opts.metadata).length ? { ...opts.metadata } : undefined,
        created: prev?.info.created ?? now,
        updated: now,
        md5Hash: createHash("md5").update(copy).digest("base64"),
        etag: `"${createHash("md5").update(copy).digest("hex")}"`,
        crc32c: opts?.crc32c,
        generation: opts?.generation,
        metageneration: opts?.generation ? (opts.metageneration ?? "1") : undefined,
      },
    });
  }

  async put(key: string, body: Uint8Array, opts?: PutOptions): Promise<void> {
    this.write(key, body, opts);
  }

  async putStream(key: string, source: AsyncIterable<Uint8Array>, opts?: PutOptions): Promise<void> {
    this.write(key, await collect(source), opts);
  }

  async get(key: string, range?: ByteRange) {
    const e = this.objects.get(key);
    if (!e) return null;
    return { body: new Uint8Array(sliceRange(e.body, range)), info: { ...e.info } };
  }

  async getStream(key: string, range?: ByteRange) {
    const got = await this.get(key, range);
    if (!got) return null;
    return { stream: new Blob([got.body as BlobPart]).stream(), info: got.info };
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const e = this.objects.get(key);
    return e ? { ...e.info } : null;
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async delete(key: string, opts?: DeleteOptions): Promise<void> {
    if (opts?.preconditions) checkPreconditions(this.objects.get(key)?.info ?? null, opts.preconditions);
    this.objects.delete(key);
  }

  async list(opts: ListOptions): Promise<ListResult> {
    return paginate(
      [...this.objects.values()].map((e) => ({ ...e.info })),
      opts
    );
  }

  async copy(src: string, dst: string, replace?: PutOptions): Promise<void> {
    const e = this.objects.get(src);
    if (!e) throw notFound("memory", src);
    this.write(dst, e.body, replace ?? putOptionsOf(e.info));
  }

  publicUrl(key: string): string | null {
    if (!this.opts.publicBaseUrl) return null;
    return `${this.opts.publicBaseUrl.replace(/\/+$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }
}

export function memoryAdapter(opts?: MemoryAdapterOptions): MemoryAdapter {
  return new MemoryAdapter(opts);
}
