/**
 * In-process fake of Bunny for tests (synthetic data, 127.0.0.1 only):
 *   - Storage HTTP API   (AccessKey header)          {origin}/{zone}/{path}
 *   - CDN pull zones     (one origin per zone, optional URL token auth)
 *   - Purge API          POST {origin}/purge?url=
 */
import { verifyBunnyUrl } from "../../src/adapters/bunny";

export interface FakeObject {
  body: Uint8Array;
  contentType: string;
  cacheControl?: string;
  created: Date;
  updated: Date;
}

export interface FakeZone {
  password: string;
  objects: Map<string, FakeObject>;
  cdns: { origin: string; tokenKey?: string; server: ReturnType<typeof Bun.serve> }[];
}

function bunnyDate(d: Date): string {
  // Bunny returns ISO without a zone suffix.
  return d.toISOString().replace("Z", "");
}

const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex").toUpperCase();

export class FakeBunny {
  zones = new Map<string, FakeZone>();
  purged: string[] = [];
  requests: { api: "http" | "cdn" | "purge"; method: string; path: string; headers: Record<string, string> }[] = [];
  purgeApiKey = "synthetic-account-api-key";
  /** Make the next N storage requests fail with 500 (for retry / failure tests). */
  failNext = 0;
  private server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.handleStorage(req) });
  }

  get origin(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  addZone(name: string, password: string): FakeZone {
    const zone: FakeZone = { password, objects: new Map(), cdns: [] };
    this.zones.set(name, zone);
    return zone;
  }

  /** A pull zone in front of `zone`. Returns its origin. */
  addCdn(zone: FakeZone, tokenKey?: string): string {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.handleCdn(tokenKey, zone, req) });
    const origin = `http://127.0.0.1:${server.port}`;
    zone.cdns.push({ origin, tokenKey, server });
    return origin;
  }

  stop(): void {
    this.server.stop(true);
    for (const z of this.zones.values()) for (const c of z.cdns) c.server.stop(true);
  }

  private async handleCdn(tokenKey: string | undefined, zone: FakeZone, req: Request): Promise<Response> {
    const url = new URL(req.url);
    this.requests.push({ api: "cdn", method: req.method, path: url.pathname, headers: {} });
    if (tokenKey && !verifyBunnyUrl(req.url, tokenKey)) return new Response("403 Forbidden", { status: 403 });
    const key = decodeURIComponent(url.pathname.slice(1));
    const obj = zone.objects.get(key);
    if (!obj) return new Response("Not found", { status: 404 });
    return new Response(obj.body as BodyInit, { headers: { "content-type": obj.contentType } });
  }

  private async handleStorage(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => (headers[k] = v));
    if (url.pathname === "/purge") {
      this.requests.push({ api: "purge", method: req.method, path: url.pathname, headers });
      if (req.headers.get("AccessKey") !== this.purgeApiKey) return new Response("unauthorized", { status: 401 });
      this.purged.push(url.searchParams.get("url") || "");
      return new Response(null, { status: 200 });
    }
    this.requests.push({ api: "http", method: req.method, path: url.pathname, headers });
    if (this.failNext > 0) {
      this.failNext--;
      return new Response("boom", { status: 500 });
    }
    const parts = url.pathname.split("/");
    const zoneName = decodeURIComponent(parts[1] || "");
    const zone = this.zones.get(zoneName);
    const rawKey = parts.slice(2).join("/");
    if (!zone || req.headers.get("AccessKey") !== zone.password) {
      return Response.json({ HttpCode: 401, Message: "Unauthorized" }, { status: 401 });
    }
    const isDir = rawKey === "" || rawKey.endsWith("/");
    const key = rawKey
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");

    if (req.method === "GET" && isDir) {
      const files: any[] = [];
      const dirs = new Set<string>();
      for (const [k, o] of zone.objects) {
        if (!k.startsWith(key)) continue;
        const rest = k.slice(key.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) dirs.add(rest.slice(0, slash));
        else
          files.push({
            ObjectName: rest,
            Path: `/${zoneName}/${key}`,
            IsDirectory: false,
            Length: o.body.byteLength,
            LastChanged: bunnyDate(o.updated),
            DateCreated: bunnyDate(o.created),
            Checksum: sha256(o.body),
            ContentType: o.contentType,
          });
      }
      if (key && !files.length && !dirs.size) return Response.json({ HttpCode: 404, Message: "Object Not Found" }, { status: 404 });
      const dirEntries = [...dirs].map((d) => ({
        ObjectName: d,
        Path: `/${zoneName}/${key}`,
        IsDirectory: true,
        Length: 0,
        LastChanged: bunnyDate(new Date()),
        DateCreated: bunnyDate(new Date()),
      }));
      return Response.json([...dirEntries, ...files]);
    }
    if (req.method === "PUT") {
      const body = new Uint8Array(await req.arrayBuffer());
      const checksum = req.headers.get("Checksum");
      if (checksum && checksum !== sha256(body)) return Response.json({ HttpCode: 400, Message: "Checksum mismatch" }, { status: 400 });
      const prev = zone.objects.get(key);
      const now = new Date();
      zone.objects.set(key, {
        body,
        contentType: req.headers.get("content-type") || "application/octet-stream",
        cacheControl: req.headers.get("cache-control") || undefined,
        created: prev?.created ?? now,
        updated: now,
      });
      return Response.json({ HttpCode: 201, Message: "File uploaded." }, { status: 201 });
    }
    if (req.method === "GET") {
      const o = zone.objects.get(key);
      if (!o) return Response.json({ HttpCode: 404, Message: "Object Not Found" }, { status: 404 });
      // The fake ignores Range on purpose so the client-side slicing path is exercised.
      return new Response(o.body as BodyInit, { headers: { "content-type": o.contentType, "last-modified": o.updated.toUTCString() } });
    }
    if (req.method === "DELETE") {
      if (!zone.objects.delete(key)) return Response.json({ HttpCode: 404, Message: "Object Not Found" }, { status: 404 });
      return Response.json({ HttpCode: 200, Message: "File deleted successfully." });
    }
    return new Response("method not allowed", { status: 405 });
  }
}
