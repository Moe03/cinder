// Backend-specific behaviour through the full Storage API: Bunny (public and token-protected pull zones, purge,
// checksums, auth errors) and S3 (presigned URLs, metadata, server-side copy), both against local fakes.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { BunnyAdapter, verifyBunnyUrl } from "../src/adapters/bunny";
import { S3Adapter } from "../src/adapters/s3";
import { createStorage, getDownloadURL, StorageApiError, type Storage } from "../src/admin";
import { installForFirebaseAdmin } from "../src/firebase-admin";
import { FakeBunny, type FakeZone } from "./fakes/fake-bunny";
import { FakeS3 } from "./fakes/fake-s3";
import { text } from "./helpers";

const TOKEN_KEY = "synthetic-pull-zone-token-key";

describe("Bunny backend", () => {
  let fake: FakeBunny;
  let zone: FakeZone;
  let publicCdn: string;
  let tokenCdn: string;
  let storage: Storage;
  let tokenStorage: Storage;
  const adapterOpts = () => ({ storageZone: "synthetic-zone", accessKey: "synthetic-zone-password", endpoint: fake.origin });

  beforeAll(() => {
    fake = new FakeBunny();
    zone = fake.addZone("synthetic-zone", "synthetic-zone-password");
    publicCdn = fake.addCdn(zone);
    tokenCdn = fake.addCdn(zone, TOKEN_KEY);
    storage = createStorage({
      adapter: new BunnyAdapter({ ...adapterOpts(), cdnBaseUrl: publicCdn, purge: { apiKey: fake.purgeApiKey, endpoint: fake.origin } }),
    });
    tokenStorage = createStorage({ adapter: new BunnyAdapter({ ...adapterOpts(), cdnBaseUrl: tokenCdn, tokenKey: TOKEN_KEY }) });
  });
  afterAll(() => fake.stop());
  beforeEach(() => {
    zone.objects.clear();
    fake.purged = [];
    fake.requests = [];
    fake.failNext = 0;
  });

  test("uploads carry the AccessKey and a SHA-256 Checksum; public pull zone serves getSignedUrl", async () => {
    const f = storage.bucket("media").file("public/wa 1/img.jpeg");
    await f.save(Buffer.from("jpeg bytes"), { contentType: "image/jpeg" });
    const put = fake.requests.find((r) => r.method === "PUT")!;
    expect(put.path).toBe("/synthetic-zone/media/public/wa%201/img.jpeg");
    expect(put.headers.checksum).toBe(new Bun.CryptoHasher("sha256").update("jpeg bytes").digest("hex").toUpperCase());
    const [url] = await f.getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    expect(url).toBe(`${publicCdn}/media/public/wa%201/img.jpeg`);
    expect(await (await fetch(url)).text()).toBe("jpeg bytes");
    expect((await f.getMetadata())[0].checksumSha256).toMatch(/^[0-9A-F]{64}$/);
  });

  test("writes and deletes purge the CDN URL when a purge key is configured", async () => {
    const f = storage.bucket("assets").file("public/logo.png");
    await f.save("v1");
    await f.delete();
    expect(fake.purged).toEqual([f.publicUrl(), f.publicUrl()]);
  });

  test("custom metadata is refused with 501 (Bunny cannot store it)", async () => {
    await expect(storage.bucket("media").file("m.txt").save("x", { metadata: { metadata: { a: "1" } } })).rejects.toMatchObject({ code: 501 });
    await storage.bucket("media").file("m.txt").save("x");
    await expect(storage.bucket("media").file("m.txt").setMetadata({ metadata: { a: "b" } })).rejects.toMatchObject({ code: 501 });
  });

  test("a wrong zone password surfaces as a 401 StorageApiError; server errors as 500", async () => {
    const wrong = createStorage({ adapter: new BunnyAdapter({ ...adapterOpts(), accessKey: "wrong" }) });
    const err: any = await wrong.bucket("media").file("x").save("x").catch((e) => e);
    expect(err).toBeInstanceOf(StorageApiError);
    expect(err.code).toBe(401);
    fake.failNext = 1;
    await expect(storage.bucket("media").file("x").save("x")).rejects.toMatchObject({ code: 500 });
  });

  test("token-protected pull zone: getSignedUrl is a token URL the zone accepts; tampered, expired, unsigned refused", async () => {
    const f = tokenStorage.bucket("media").file("public/wa 1/img.jpeg");
    await f.save(Buffer.from("jpeg bytes"));
    const [url] = await f.getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    expect(url.startsWith(`${tokenCdn}/media/public/wa%201/img.jpeg?token=`)).toBe(true);
    expect(verifyBunnyUrl(url, TOKEN_KEY)).toBe(true);
    expect(await (await fetch(url)).text()).toBe("jpeg bytes");
    expect((await fetch(url.replace("img.jpeg", "img2.jpeg"))).status).toBe(403);
    const [old] = await f.getSignedUrl({ action: "read", expires: Date.now() - 1000 });
    expect((await fetch(old)).status).toBe(403);
    expect((await fetch(f.publicUrl())).status).toBe(403);
    await expect(f.makePublic()).rejects.toMatchObject({ code: 501 });
    await expect(f.save("x", { public: true })).rejects.toMatchObject({ code: 501 });
    const dl = await getDownloadURL(f);
    expect(verifyBunnyUrl(dl, TOKEN_KEY)).toBe(true);
    expect(text(new Uint8Array(await (await fetch(dl)).arrayBuffer()))).toBe("jpeg bytes");
  });
});

describe("S3 backend", () => {
  let fake: FakeS3;
  let storage: Storage;
  let adapter: S3Adapter;
  beforeAll(() => {
    fake = new FakeS3();
    adapter = new S3Adapter({ bucket: "synthetic-bucket", endpoint: fake.origin, accessKeyId: fake.accessKeyId, secretAccessKey: fake.secretAccessKey });
    storage = createStorage({ adapter, defaultBucket: "my-app.appspot.com" });
  });
  afterAll(() => fake.stop());
  beforeEach(() => fake.bucket("synthetic-bucket").clear());

  test("getSignedUrl / getDownloadURL are presigned GET URLs the server accepts (max 7 days)", async () => {
    const f = storage.bucket("media").file("photos/a b+c.jpg");
    await f.save("photo", { contentType: "image/jpeg" });
    const [url] = await f.getSignedUrl({ action: "read", expires: Date.now() + 3600_000 });
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("3600");
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("photo");
    const long = await getDownloadURL(f);
    expect(new URL(long).searchParams.get("X-Amz-Expires")).toBe("604800");
    expect((await fetch(url.replace("photos", "other"))).status).toBe(403);
    // Not publicly readable: makePublic says so.
    await expect(f.makePublic()).rejects.toMatchObject({ code: 501 });
  });

  test("custom metadata, cache control and setMetadata (server-side copy with REPLACE)", async () => {
    const f = storage.bucket("media").file("doc.pdf");
    await f.save("pdf", { metadata: { contentType: "application/pdf", cacheControl: "no-store", metadata: { owner: "u1", tag: "x" } } });
    const [md] = await f.getMetadata();
    expect(md).toMatchObject({ contentType: "application/pdf", cacheControl: "no-store", metadata: { owner: "u1", tag: "x" }, size: "3" });
    await f.setMetadata({ metadata: { tag: null, extra: "y" } });
    expect((await f.getMetadata())[0].metadata).toEqual({ owner: "u1", extra: "y" });
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(true);
    await expect(f.save("x", { metadata: { metadata: { bad: "caf\u00e9" } } })).rejects.toMatchObject({ code: 400 });
  });

  test("listing pages through ListObjectsV2 continuation tokens", async () => {
    const b = storage.bucket("media");
    await Promise.all(Array.from({ length: 5 }, (_, i) => b.file(`p/${i}.txt`).save(String(i))));
    const [p1, next] = await b.getFiles({ prefix: "p/", maxResults: 2, autoPaginate: false });
    expect(p1.map((f) => f.name)).toEqual(["p/0.txt", "p/1.txt"]);
    const [p2] = await b.getFiles(next!);
    expect(p2.map((f) => f.name)).toEqual(["p/2.txt", "p/3.txt"]);
    expect((await b.getFiles({ prefix: "p/" }))[0].length).toBe(5);
    expect(fake.requests.filter((r) => r.query.includes("list-type=2")).length).toBeGreaterThanOrEqual(3);
  });

  test("S3 error bodies become StorageApiError with the S3 code", async () => {
    fake.failNext = 1;
    const err: any = await storage.bucket("media").file("x").save("x").catch((e) => e);
    expect(err).toBeInstanceOf(StorageApiError);
    expect(err.code).toBe(500);
    expect(err.message).toContain("InternalError");
    const wrong = createStorage({ adapter: new S3Adapter({ bucket: "synthetic-bucket", endpoint: fake.origin, accessKeyId: fake.accessKeyId, secretAccessKey: "wrong-secret" }) });
    await expect(wrong.bucket("media").file("x").save("x")).rejects.toMatchObject({ code: 403 });
  });

  test("URL styles: path style for custom endpoints, virtual-hosted on AWS", () => {
    expect(adapter.url("a b/c").toString()).toBe(`${fake.origin}/synthetic-bucket/a%20b/c`);
    const aws = new S3Adapter({ bucket: "my-bucket", region: "eu-central-1", accessKeyId: "k", secretAccessKey: "s" });
    expect(aws.url("x/y.txt").toString()).toBe("https://my-bucket.s3.eu-central-1.amazonaws.com/x/y.txt");
    const noPresign = new S3Adapter({ bucket: "b", endpoint: "https://r2.example.test", accessKeyId: "k", secretAccessKey: "s", presign: false, publicBaseUrl: "https://pub.example.test" });
    expect(noPresign.signedUrl).toBeUndefined();
    expect(noPresign.publicUrl("a b.png")).toBe("https://pub.example.test/a%20b.png");
  });
});

describe("installForFirebaseAdmin", () => {
  test("swaps getStorage / getDownloadURL in the firebase-admin/storage module object, once", () => {
    const storage = createStorage({ adapter: new S3Adapter({ bucket: "b", endpoint: "http://127.0.0.1:9", accessKeyId: "k", secretAccessKey: "s" }) });
    const mod: any = { getStorage: () => "google", getDownloadURL: () => "google" };
    const req = (id: string) => {
      if (id !== "firebase-admin/storage") throw new Error("unexpected module");
      return mod;
    };
    expect(installForFirebaseAdmin({ storage, require: req })).toBe(true);
    expect(mod.getStorage()).toBe(storage);
    expect(installForFirebaseAdmin({ storage, require: req })).toBe(true);
    expect(installForFirebaseAdmin({ require: () => { throw new Error("not installed"); } })).toBe(false);
    const frozen = Object.freeze({ getStorage: () => "google" });
    expect(installForFirebaseAdmin({ require: () => frozen })).toBe(false);
  });
});
