import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { BunnyAdapter } from "../src/adapters/bunny";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage, type Storage } from "../src/admin";
import { crc32c } from "../src/crc32c";
import { copyBucket, rewriteStorageUrl, rewriteUrlsInString, rewriteUrlsInValue, type SourceBucket } from "../src/migrate";
import { parseGoogleStorageUrl } from "../src/urls";
import { verifyBunnyUrl } from "../src/adapters/bunny";
import { FakeBunny } from "./fakes/fake-bunny";
import { keysUnder, serveFsAdapter, TEST_CAP_SECRET, text, tmpDir } from "./helpers";

type SrcObj = { body: Buffer; contentType?: string; cacheControl?: string; contentEncoding?: string; metadata?: Record<string, string>; md5?: string | null; acl?: any[] };

/** In-memory stand-in for a @google-cloud/storage Bucket (synthetic data only). */
class FakeGcsBucket implements SourceBucket {
  objects = new Map<string, SrcObj>();
  failDownloads = new Set<string>();
  corrupt = new Set<string>();
  listCalls = 0;
  lastQuery: any;
  constructor(public name: string) {}

  private meta(o: SrcObj) {
    const md5 = o.md5 === null ? undefined : (o.md5 ?? new Bun.CryptoHasher("md5").update(o.body).digest("base64"));
    return {
      size: String(o.body.length),
      contentType: o.contentType,
      cacheControl: o.cacheControl,
      contentEncoding: o.contentEncoding,
      metadata: o.metadata,
      md5Hash: md5,
      acl: o.acl,
    };
  }

  private fileFor(name: string) {
    const o = this.objects.get(name);
    const self = this;
    return {
      name,
      metadata: o ? this.meta(o) : undefined,
      async download(): Promise<[Buffer]> {
        if (self.failDownloads.has(name)) throw new Error(`injected download failure for ${name}`);
        const cur = self.objects.get(name);
        if (!cur) throw Object.assign(new Error("not found"), { code: 404 });
        if (self.corrupt.has(name)) return [Buffer.from(cur.body.map((b) => b ^ 1))];
        // Like @google-cloud/storage's default decompress: true.
        if (/gzip/.test(cur.contentEncoding ?? "")) return [gunzipSync(cur.body)];
        return [cur.body];
      },
      async getMetadata(): Promise<[any]> {
        const cur = self.objects.get(name);
        if (!cur) throw Object.assign(new Error("not found"), { code: 404 });
        return [self.meta(cur)];
      },
    };
  }

  async getFiles(q: { prefix?: string; maxResults?: number; pageToken?: string; autoPaginate: false }): Promise<[any[], any]> {
    this.listCalls++;
    this.lastQuery = q;
    const names = [...this.objects.keys()].filter((n) => n.startsWith(q.prefix ?? "")).sort();
    const start = q.pageToken ? Number(q.pageToken) : 0;
    const end = start + (q.maxResults ?? 1000);
    return [names.slice(start, end).map((n) => this.fileFor(n)), end < names.length ? { pageToken: String(end) } : null];
  }

  file(name: string) {
    return this.fileFor(name) as any;
  }
}

describe("copyBucket to the fs adapter", () => {
  let t: ReturnType<typeof tmpDir>;
  let fsa: FsAdapter;
  let storage: Storage;
  let dir: string;
  const objectsOf = (b: string) => keysUnder(fsa, `${b}/`).then((ks) => ks.map((k) => k.slice(b.length + 1)));
  beforeEach(() => {
    t = tmpDir();
    fsa = new FsAdapter({ root: join(t.dir, "store") });
    storage = createStorage({ adapter: fsa, blockedBuckets: ["backups"] });
    dir = join(t.dir, "cp");
  });
  afterEach(() => t.cleanup());

  function source(n: number, name = "media") {
    const src = new FakeGcsBucket(name);
    for (let i = 0; i < n; i++) src.objects.set(`img/${String(i).padStart(3, "0")}.jpeg`, { body: Buffer.from(`img-${i}`), contentType: "image/jpeg" });
    return src;
  }

  test("copies every object with paths, content type, cache control and custom metadata, page by page", async () => {
    const src = source(12);
    src.objects.set("folder/", { body: Buffer.alloc(0) }); // folder placeholder
    src.objects.set("docs/a b/r.pdf", {
      body: Buffer.from("%PDF"),
      contentType: "application/pdf",
      cacheControl: "public, max-age=60",
      metadata: { firebaseStorageDownloadTokens: "tok-1", owner: "u1" },
    });
    const cp = await copyBucket({ source: src, storage, checkpointPath: join(dir, "cp.json"), pageSize: 5, concurrency: 3 });
    expect(cp.done).toBe(true);
    expect(cp.pages).toBe(3);
    expect(cp.copied).toBe(13);
    expect(cp.skipped).toBe(1);
    expect(cp.failed).toEqual([]);
    expect(cp.metadataDropped).toBe(0);
    expect((await objectsOf("media")).length).toBe(13);
    const img = await fsa.get("media/img/007.jpeg");
    expect(img!.info.contentType).toBe("image/jpeg");
    expect(text(img!.body)).toBe("img-7");
    const [md] = await storage.bucket("media").file("docs/a b/r.pdf").getMetadata();
    expect(md.contentType).toBe("application/pdf");
    expect(md.cacheControl).toBe("public, max-age=60");
    expect(md.metadata).toEqual({ firebaseStorageDownloadTokens: "tok-1", owner: "u1" });
    expect(JSON.parse(readFileSync(join(dir, "cp.json"), "utf8")).done).toBe(true);
  });

  test("resumes from the checkpoint after a stop, without re-listing finished pages", async () => {
    const src = source(10);
    const cpPath = join(dir, "cp.json");
    const first = await copyBucket({ source: src, storage, checkpointPath: cpPath, pageSize: 4, maxPages: 1 });
    expect(first.done).toBe(false);
    expect(first.copied).toBe(4);
    expect(first.pageToken).toBe("4");
    src.listCalls = 0;
    const second = await copyBucket({ source: src, storage, checkpointPath: cpPath, pageSize: 4 });
    expect(second.done).toBe(true);
    expect(second.copied).toBe(10);
    expect(src.listCalls).toBe(2);
    expect((await objectsOf("media")).length).toBe(10);
  });

  test("re-runs skip objects already copied with the same size; overwrite re-copies", async () => {
    const src = source(3);
    await copyBucket({ source: src, storage, checkpointPath: join(dir, "a.json") });
    const again = await copyBucket({ source: src, storage, checkpointPath: join(dir, "b.json") });
    expect([again.copied, again.skipped]).toEqual([0, 3]);
    src.objects.set("img/000.jpeg", { body: Buffer.from("changed-size"), contentType: "image/jpeg" });
    expect((await copyBucket({ source: src, storage, checkpointPath: join(dir, "c.json") })).copied).toBe(1);
    expect((await copyBucket({ source: src, storage, checkpointPath: join(dir, "d.json"), overwrite: true })).copied).toBe(3);
  });

  test("failures (download errors, checksum mismatches) are recorded per object; retryFailed copies them later", async () => {
    const src = source(4);
    src.failDownloads.add("img/002.jpeg");
    src.corrupt.add("img/003.jpeg");
    const cpPath = join(dir, "cp.json");
    const cp = await copyBucket({ source: src, storage, checkpointPath: cpPath, attempts: 2 });
    expect(cp.done).toBe(true);
    expect(cp.copied).toBe(2);
    expect(cp.failed.map((f) => f.name).sort()).toEqual(["img/002.jpeg", "img/003.jpeg"]);
    expect(cp.failed.find((f) => f.name === "img/002.jpeg")!.error).toContain("injected");
    expect(cp.failed.find((f) => f.name === "img/003.jpeg")!.error).toContain("md5 mismatch");
    expect(await fsa.exists("media/img/003.jpeg")).toBe(false); // corrupt bytes are never written
    src.failDownloads.clear();
    src.corrupt.clear();
    const retried = await copyBucket({ source: src, storage, checkpointPath: cpPath, retryFailed: true });
    expect(retried.failed).toEqual([]);
    expect((await objectsOf("media")).length).toBe(4);
  });

  test("CRC32C is checked when there is no MD5 (composite objects)", async () => {
    const src = new FakeGcsBucket("media");
    const body = Buffer.from("composite object");
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32c(body));
    src.objects.set("c.bin", { body, md5: null });
    const good = src.file("c.bin");
    expect((await copyBucket({ source: { ...src, name: "media", getFiles: async () => [[{ ...good, metadata: { ...good.metadata, crc32c: c.toString("base64") } }], null], file: src.file.bind(src) } as SourceBucket, storage, checkpointPath: join(dir, "c1.json") })).copied).toBe(1);
    const bad = await copyBucket({
      source: { name: "media", getFiles: async () => [[{ ...good, name: "d.bin", metadata: { ...good.metadata, crc32c: "AAAAAA==" } }], null], file: src.file.bind(src) } as SourceBucket,
      storage,
      checkpointPath: join(dir, "c2.json"),
      attempts: 1,
    });
    expect(bad.failed[0].error).toContain("crc32c mismatch");
    // Known CRC-32C check value.
    expect(crc32c(new TextEncoder().encode("123456789")).toString(16)).toBe("e3069283");
  });

  test("gzip-encoded objects are stored decompressed and counted", async () => {
    const src = new FakeGcsBucket("media");
    src.objects.set("data.json", { body: gzipSync(Buffer.from('{"a":1}')), contentType: "application/json", contentEncoding: "gzip" });
    const cp = await copyBucket({ source: src, storage, checkpointPath: join(dir, "g.json") });
    expect([cp.copied, cp.decompressed, cp.failed.length]).toEqual([1, 1, 0]);
    expect(text((await fsa.get("media/data.json"))!.body)).toBe('{"a":1}');
  });

  test("dry run writes nothing; a checkpoint from another run is refused; sourceQuery is passed on", async () => {
    const src = source(3);
    const cp = await copyBucket({ source: src, storage, checkpointPath: join(dir, "dry.json"), dryRun: true, sourceQuery: { projection: "full" } });
    expect(cp.copied).toBe(3);
    expect(src.lastQuery.projection).toBe("full");
    expect(await keysUnder(fsa)).toEqual([]);
    await expect(copyBucket({ source: new FakeGcsBucket("other"), storage, checkpointPath: join(dir, "dry.json") })).rejects.toThrow(/belongs to/);
  });

  test("a blocked destination bucket is refused before anything is listed", async () => {
    const src = new FakeGcsBucket("backups");
    src.objects.set("db_01.json", { body: Buffer.from("{}") });
    await expect(copyBucket({ source: src, storage, checkpointPath: join(dir, "p.json") })).rejects.toThrow(/blocked/);
    expect(src.listCalls).toBe(0);
    expect(existsSync(join(dir, "p.json"))).toBe(false);
  });

  test("private destination: objects public on Google (ACL allUsers) go to the public key, the rest to capability keys", async () => {
    const srv = serveFsAdapter(fsa);
    try {
      const priv = createStorage({ adapter: fsa, publicBaseUrl: srv.origin, privateBuckets: ["media"], capabilitySecret: TEST_CAP_SECRET });
      const src = new FakeGcsBucket("media");
      src.objects.set("public/logo.png", { body: Buffer.from("logo"), acl: [{ entity: "allUsers", role: "READER" }] });
      src.objects.set("private/doc.pdf", { body: Buffer.from("doc"), acl: [{ entity: "user-x", role: "OWNER" }] });
      await copyBucket({ source: src, storage: priv, checkpointPath: join(dir, "acl.json") });
      const keys = await keysUnder(fsa);
      expect(keys).toContain("media/public/logo.png");
      expect(keys.some((k) => /^_cap\/media\/private\/[A-Za-z0-9_-]{32}_doc\.pdf$/.test(k))).toBe(true);
      expect(keys).not.toContain("media/private/doc.pdf");
    } finally {
      srv.stop();
    }
  });
});

describe("copyBucket to Bunny (no custom metadata)", () => {
  test("custom metadata is dropped and counted, never silently", async () => {
    const fake = new FakeBunny();
    const t = tmpDir();
    try {
      fake.addZone("zone", "zone-password");
      const storage = createStorage({ adapter: new BunnyAdapter({ storageZone: "zone", accessKey: "zone-password", endpoint: fake.origin }) });
      const src = new FakeGcsBucket("media");
      src.objects.set("a.txt", { body: Buffer.from("a"), contentType: "text/plain", metadata: { owner: "u1" } });
      src.objects.set("b.txt", { body: Buffer.from("b") });
      const cp = await copyBucket({ source: src, storage, checkpointPath: join(t.dir, "cp.json") });
      expect([cp.copied, cp.metadataDropped, cp.failed.length]).toEqual([2, 1, 0]);
      expect(fake.zones.get("zone")!.objects.get("media/a.txt")!.contentType).toBe("text/plain");
    } finally {
      fake.stop();
      t.cleanup();
    }
  });
});

describe("URL parsing and rewriting", () => {
  let t: ReturnType<typeof tmpDir>;
  let storage: Storage;
  const base = "https://files.example.test";
  beforeEach(() => {
    t = tmpDir();
    storage = createStorage({ adapter: new FsAdapter({ root: t.dir }), publicBaseUrl: base, blockedBuckets: ["backups"] });
  });
  afterEach(() => t.cleanup());

  test("parses every stored Google URL shape", () => {
    const cases: [string, string, string][] = [
      ["gs://media/a/b.png", "media", "a/b.png"],
      ["https://firebasestorage.googleapis.com/v0/b/my-app.appspot.com/o/rounded_blue.png?alt=media", "my-app.appspot.com", "rounded_blue.png"],
      ["https://firebasestorage.googleapis.com/v0/b/media/o/widgets%2Fa%2Fx%20y.pdf?alt=media&token=t", "media", "widgets/a/x y.pdf"],
      ["https://storage.googleapis.com/assets/public/chat_icon.png", "assets", "public/chat_icon.png"],
      ["https://storage.googleapis.com/media/public/123/a%20b.jpeg?GoogleAccessId=x&Expires=1900000000&Signature=s", "media", "public/123/a b.jpeg"],
      ["https://assets.storage.googleapis.com/sounds/sfx-2.mp3", "assets", "sounds/sfx-2.mp3"],
      ["https://storage.cloud.google.com/media/x.txt", "media", "x.txt"],
      ["https://storage.googleapis.com/download/storage/v1/b/media/o/a%2Fb.txt?alt=media", "media", "a/b.txt"],
      ["https://www.googleapis.com/storage/v1/b/media/o/a%2Fc.txt?alt=media", "media", "a/c.txt"],
    ];
    for (const [url, bucket, path] of cases) {
      const p = parseGoogleStorageUrl(url);
      expect(p && [p.bucket, p.path]).toEqual([bucket, path]);
    }
    const v2 = parseGoogleStorageUrl(cases[4][0])!;
    expect([v2.signed, v2.signedExpires]).toEqual([true, 1900000000]);
    const v4 = parseGoogleStorageUrl(
      "https://storage.googleapis.com/media/a.txt?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Date=20261201T000000Z&X-Goog-Expires=604800&X-Goog-Signature=ab"
    )!;
    expect(v4.signedExpires).toBe(Date.UTC(2026, 11, 1) / 1000 + 604800);
    for (const bad of ["https://example.com/a.png", "not a url", "https://storage.googleapis.com/", "https://firebasestorage.googleapis.com/v0/b/x/o/%E0%A4%A"]) {
      expect(parseGoogleStorageUrl(bad)).toBeNull();
    }
  });

  test("rewrites to the public base under <bucket>/; blocked buckets, foreign URLs and bare gs:// stay", async () => {
    const o = { storage };
    expect(await rewriteStorageUrl("https://storage.googleapis.com/assets/public/chat_icon.png", o)).toBe(`${base}/assets/public/chat_icon.png`);
    expect(await rewriteStorageUrl("https://firebasestorage.googleapis.com/v0/b/media/o/widgets%2Fa%2Fx%20y.pdf?alt=media&token=t", o)).toBe(`${base}/media/widgets/a/x%20y.pdf`);
    expect(await rewriteStorageUrl("https://storage.googleapis.com/backups/db_01.json", o)).toBeNull();
    expect(await rewriteStorageUrl("https://example.com/x.png", o)).toBeNull();
    expect(await rewriteStorageUrl("gs://media/a.png", o)).toBeNull();
    expect(await rewriteStorageUrl("gs://media/a.png", { ...o, rewriteGsUris: true })).toBe(`${base}/media/a.png`);
    // `buckets` limits rewriting to the buckets you copied.
    const report = { rewritten: 0, unmappedBuckets: new Set<string>() };
    expect(await rewriteStorageUrl("https://storage.googleapis.com/someone-else/x.png", { ...o, buckets: ["media"] }, report)).toBeNull();
    expect([...report.unmappedBuckets]).toEqual(["someone-else"]);
  });

  test("rewrites inside text (markdown, HTML with &amp;, trailing punctuation) and reports unmapped buckets", async () => {
    const report = { rewritten: 0, unmappedBuckets: new Set<string>() };
    const input =
      "See ![x](https://storage.googleapis.com/assets/a.png). " +
      '<img src="https://firebasestorage.googleapis.com/v0/b/media/o/b.png?alt=media&amp;token=1"> ' +
      "backup https://storage.googleapis.com/backups/x.json, done.";
    expect(await rewriteUrlsInString(input, { storage }, report)).toBe(
      `See ![x](${base}/assets/a.png). <img src="${base}/media/b.png"> backup https://storage.googleapis.com/backups/x.json, done.`
    );
    expect(report.rewritten).toBe(2);
    expect([...report.unmappedBuckets]).toEqual(["backups"]);
  });

  test("deep-rewrites document values without mutating them or touching non-plain objects", async () => {
    const ts = new Date(0);
    const doc = {
      avatar: "https://firebasestorage.googleapis.com/v0/b/my-app.appspot.com/o/rounded_blue.png?alt=media",
      untouched: "plain",
      when: ts,
      turns: [{ text: "photo: https://storage.googleapis.com/media/public/1/2.jpeg" }, 3, null],
    };
    const { value, report } = await rewriteUrlsInValue(doc, { storage });
    expect(value.avatar).toBe(`${base}/my-app.appspot.com/rounded_blue.png`);
    expect((value.turns[0] as any).text).toBe(`photo: ${base}/media/public/1/2.jpeg`);
    expect(value.when).toBe(ts);
    expect(value.turns[1]).toBe(3);
    expect(doc.avatar.startsWith("https://firebasestorage")).toBe(true);
    expect(report.rewritten).toBe(2);
    const same = { a: "nothing here", b: [1] };
    expect((await rewriteUrlsInValue(same, { storage })).value).toBe(same);
  });
});

describe("URL rewriting with a signing backend (Bunny token auth)", () => {
  test("signed URLs keep their expiry, Firebase token URLs get a long-lived token, unsigned links stay", async () => {
    const tokenKey = "synthetic-pull-zone-token-key";
    const storage = createStorage({
      adapter: new BunnyAdapter({ storageZone: "zone", accessKey: "pw", endpoint: "http://127.0.0.1:9", cdnBaseUrl: "https://cdn.example.test", tokenKey }),
    });
    const signed = (await rewriteStorageUrl("https://storage.googleapis.com/media/public/1.jpeg?GoogleAccessId=x&Expires=1900000000&Signature=s", { storage }))!;
    expect(new URL(signed).searchParams.get("expires")).toBe("1900000000");
    expect(verifyBunnyUrl(signed, tokenKey, 1800000000)).toBe(true);
    const fb = (await rewriteStorageUrl("https://firebasestorage.googleapis.com/v0/b/media/o/a.png?alt=media&token=t", { storage, nowUnix: 1_000_000 }))!;
    expect(Number(new URL(fb).searchParams.get("expires"))).toBe(1_000_000 + 10 * 365 * 24 * 3600);
    expect(verifyBunnyUrl(fb, tokenKey, 1_000_001)).toBe(true);
    expect(await rewriteStorageUrl("https://storage.googleapis.com/media/x.txt", { storage })).toBeNull();
  });
});
