/**
 * Bunny Storage adapter (bunny.net storage zone + optional pull zone in front).
 *
 *   PUT    {endpoint}/{zone}/{path}    upload, with a SHA-256 Checksum header Bunny verifies
 *   GET    {endpoint}/{zone}/{path}    download (Range honoured when the server does)
 *   GET    {endpoint}/{zone}/{dir}/    list one directory (JSON array)
 *   DELETE {endpoint}/{zone}/{path}    delete
 *
 * Limits of the Bunny HTTP API: no custom metadata, Content-Encoding or Content-Language, no server-side copy
 * (copy = download + upload), no conditional writes (so no preconditions), prefix listing walks directories and paging
 * is emulated, `head()` lists the parent directory. Generations are derived from the last-changed time.
 *
 * URLs: `cdnBaseUrl` is the pull zone. With `tokenKey`, `signedUrl()` returns pull zone token-auth URLs
 * (base64url(sha256(tokenKey + path + expires))); without it the pull zone is public.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { StorageApiError, notFound } from "../errors.js";
import { encodeKeyPath } from "../paths.js";
import { paginate, rangeHeader, sliceRange, type ByteRange, type ListOptions, type ListResult, type ObjectInfo, type PutOptions, type StorageAdapter } from "./types.js";

export interface BunnyAdapterOptions {
  /** Storage zone name. */
  storageZone: string;
  /** Storage zone password (the "AccessKey" of the zone, not the account API key). Server-only. */
  accessKey: string;
  /** Storage API host, default "https://storage.bunnycdn.com". Regional zones: "https://ny.storage.bunnycdn.com" etc. */
  endpoint?: string;
  /** Pull zone base URL that serves this storage zone, e.g. "https://cdn.example.com". */
  cdnBaseUrl?: string;
  /** Pull zone URL token authentication key. When set, `signedUrl()` returns token URLs. */
  tokenKey?: string;
  /** Purge the pull zone cache after overwrites and deletes. Needs the account API key. */
  purge?: { apiKey: string; endpoint?: string };
  fetch?: typeof fetch;
}

interface BunnyEntry {
  ObjectName: string;
  Path: string;
  IsDirectory: boolean;
  Length: number;
  LastChanged?: string;
  DateCreated?: string;
  Checksum?: string | null;
  ContentType?: string | null;
}

function parseBunnyDate(s: string | undefined): Date | undefined {
  if (!s) return undefined;
  // Bunny returns ISO without a zone ("2026-01-08T10:00:00.000"); it is UTC.
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Pull zone token for one URL path. `signedPath` is the decoded path, starting with "/". */
export function bunnyToken(tokenKey: string, signedPath: string, expiresUnix: number): string {
  return base64url(createHash("sha256").update(tokenKey + signedPath + String(expiresUnix)).digest());
}

export function signBunnyUrl(cdnBaseUrl: string, key: string, tokenKey: string, expiresUnix: number): string {
  const token = bunnyToken(tokenKey, `/${key}`, expiresUnix);
  return `${cdnBaseUrl.replace(/\/+$/, "")}/${encodeKeyPath(key)}?token=${token}&expires=${expiresUnix}`;
}

/** Verifier with the rules a token-protected pull zone applies (for tests and local fakes). */
export function verifyBunnyUrl(url: string, tokenKey: string, nowUnix = Math.floor(Date.now() / 1000)): boolean {
  const u = new URL(url);
  const token = u.searchParams.get("token");
  const expires = Number(u.searchParams.get("expires"));
  if (!token || !Number.isFinite(expires) || expires < nowUnix) return false;
  const expected = bunnyToken(tokenKey, decodeURIComponent(u.pathname), expires);
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class BunnyAdapter implements StorageAdapter {
  readonly kind = "bunny";
  readonly supportsCustomMetadata = false;
  /** Bunny Storage serves no per-object Content-Disposition. */
  readonly supportsContentDisposition = false;
  readonly supportsContentEncoding = false;
  readonly supportsGenerations = false;
  readonly supportsPreconditions = false;
  private readonly base: string;
  private readonly f: typeof fetch;
  signedUrl?: (key: string, expiresUnix: number) => string;

  constructor(private readonly opts: BunnyAdapterOptions) {
    if (!opts?.storageZone || !opts?.accessKey) throw new Error("cinder storage: bunny adapter needs storageZone and accessKey");
    const endpoint = (opts.endpoint ?? "https://storage.bunnycdn.com").replace(/\/+$/, "");
    this.base = `${endpoint}/${encodeURIComponent(opts.storageZone)}/`;
    this.f = opts.fetch ?? fetch;
    if (opts.tokenKey) {
      if (!opts.cdnBaseUrl) throw new Error("cinder storage: bunny tokenKey needs cdnBaseUrl");
      const { cdnBaseUrl, tokenKey } = opts;
      this.signedUrl = (key, exp) => signBunnyUrl(cdnBaseUrl, key, tokenKey, exp);
    }
  }

  private async fail(res: Response, what: string): Promise<never> {
    const body = await res.text().catch(() => "");
    throw new StorageApiError(res.status || 500, `cinder storage: bunny ${what} failed with ${res.status}: ${body.slice(0, 300)}`, {
      status: res.status,
      body,
    });
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { AccessKey: this.opts.accessKey, ...extra };
  }

  async put(key: string, body: Uint8Array, opts?: PutOptions): Promise<void> {
    if (opts?.metadata && Object.keys(opts.metadata).length) {
      throw new StorageApiError(501, "cinder storage: custom object metadata is not supported by the bunny adapter");
    }
    const headers = this.headers({
      "content-type": opts?.contentType || "application/octet-stream",
      Checksum: createHash("sha256").update(body).digest("hex").toUpperCase(),
    });
    if (opts?.cacheControl) headers["cache-control"] = opts.cacheControl;
    const res = await this.f(this.base + encodeKeyPath(key), { method: "PUT", headers, body: body as BodyInit });
    if (!res.ok) await this.fail(res, `upload ${key}`);
    await res.arrayBuffer().catch(() => undefined);
  }

  async get(key: string, range?: ByteRange) {
    const rh = rangeHeader(range);
    const res = await this.f(this.base + encodeKeyPath(key), { headers: this.headers(rh ? { Range: rh } : {}) });
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    if (!res.ok) await this.fail(res, `download ${key}`);
    const full = new Uint8Array(await res.arrayBuffer());
    const body = res.status === 206 ? full : sliceRange(full, range);
    const info: ObjectInfo = {
      key,
      size: res.status === 206 ? Number(String(res.headers.get("content-range") ?? "").split("/")[1] ?? body.length) : full.length,
      contentType: res.headers.get("content-type") || undefined,
      updated: res.headers.get("last-modified") ? new Date(res.headers.get("last-modified")!) : undefined,
      etag: res.headers.get("etag") || undefined,
    };
    return { body, info };
  }

  private toInfo(e: BunnyEntry): ObjectInfo {
    const zonePrefix = `/${this.opts.storageZone}/`;
    const dir = e.Path.startsWith(zonePrefix) ? e.Path.slice(zonePrefix.length) : e.Path.replace(/^\/+/, "");
    const updated = parseBunnyDate(e.LastChanged) ?? parseBunnyDate(e.DateCreated);
    return {
      key: dir + e.ObjectName,
      size: Number(e.Length) || 0,
      contentType: e.ContentType || undefined,
      created: parseBunnyDate(e.DateCreated),
      updated,
      checksumSha256: e.Checksum || undefined,
      generation: updated ? String(updated.getTime() * 1000) : undefined,
      metageneration: "1",
    };
  }

  /** Lists one directory ("" = zone root). Missing directory -> []. */
  private async listDir(dir: string): Promise<BunnyEntry[]> {
    const path = dir ? `${encodeKeyPath(dir.replace(/\/+$/, ""))}/` : "";
    const res = await this.f(this.base + path, { headers: this.headers({ Accept: "application/json" }) });
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined);
      return [];
    }
    if (!res.ok) await this.fail(res, `list ${dir || "/"}`);
    const data = await res.json().catch(() => null);
    return Array.isArray(data) ? (data as BunnyEntry[]) : [];
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const slash = key.lastIndexOf("/");
    const dir = slash >= 0 ? key.slice(0, slash + 1) : "";
    const name = slash >= 0 ? key.slice(slash + 1) : key;
    const entries = await this.listDir(dir);
    const hit = entries.find((e) => !e.IsDirectory && e.ObjectName === name);
    return hit ? this.toInfo(hit) : null;
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.f(this.base + encodeKeyPath(key), { headers: this.headers({ Range: "bytes=0-0" }) });
    await res.arrayBuffer().catch(() => undefined);
    if (res.status === 404) return false;
    // 416: the object exists but is empty.
    if (res.ok || res.status === 416) return true;
    return this.fail(res, `exists ${key}`);
  }

  async delete(key: string): Promise<void> {
    const res = await this.f(this.base + encodeKeyPath(key), { method: "DELETE", headers: this.headers() });
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined);
      return;
    }
    if (!res.ok) await this.fail(res, `delete ${key}`);
    await res.arrayBuffer().catch(() => undefined);
  }

  /** Cloud Storage-style string prefix listing, walking only directories that can contain matches. */
  private async walk(prefix: string): Promise<ObjectInfo[]> {
    const startDir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "";
    const out: ObjectInfo[] = [];
    let frontier = [startDir];
    while (frontier.length) {
      const results = await Promise.allSettled(frontier.map((d) => this.listDir(d)));
      const next: string[] = [];
      const failures: unknown[] = [];
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          failures.push(r.reason);
          return;
        }
        for (const e of r.value) {
          if (e.IsDirectory) {
            const d = `${frontier[i]}${e.ObjectName}/`;
            if (d.startsWith(prefix) || prefix.startsWith(d)) next.push(d);
          } else {
            const info = this.toInfo(e);
            if (info.key.startsWith(prefix)) out.push(info);
          }
        }
      });
      // A failed listing must not silently drop objects.
      if (failures.length) throw failures[0];
      frontier = next;
    }
    return out;
  }

  async list(opts: ListOptions): Promise<ListResult> {
    return paginate(await this.walk(opts.prefix ?? ""), opts);
  }

  async copy(src: string, dst: string, replace?: PutOptions): Promise<void> {
    const got = await this.get(src);
    if (!got) throw notFound(this.opts.storageZone, src);
    await this.put(dst, got.body, {
      contentType: replace?.contentType ?? got.info.contentType,
      cacheControl: replace?.cacheControl,
      metadata: replace?.metadata,
    });
  }

  publicUrl(key: string): string | null {
    if (!this.opts.cdnBaseUrl) return null;
    return `${this.opts.cdnBaseUrl.replace(/\/+$/, "")}/${encodeKeyPath(key)}`;
  }

  async purge(key: string): Promise<void> {
    const url = this.publicUrl(key);
    if (!this.opts.purge || !url) return;
    const endpoint = (this.opts.purge.endpoint ?? "https://api.bunny.net").replace(/\/+$/, "");
    try {
      const res = await this.f(`${endpoint}/purge?url=${encodeURIComponent(url)}&async=false`, {
        method: "POST",
        headers: { AccessKey: this.opts.purge.apiKey },
      });
      if (!res.ok) console.warn(`[cinder storage] CDN purge of ${url} returned ${res.status}`);
      await res.arrayBuffer().catch(() => undefined);
    } catch (e) {
      console.warn(`[cinder storage] CDN purge of ${url} failed:`, e);
    }
  }
}

export function bunnyAdapter(opts: BunnyAdapterOptions): BunnyAdapter {
  return new BunnyAdapter(opts);
}
