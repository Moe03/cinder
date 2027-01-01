import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FsAdapter } from "../src/adapters/fs";
import type { StorageAdapter } from "../src/adapters/types";
import { configureStorage, createStorage, getDownloadURL, getStorage, Storage, StorageApiError } from "../src/admin";
import { keysUnder, serveFsAdapter, text, tmpDir } from "./helpers";

/** An adapter that fails the next N writes or deletes (for error paths). */
function flaky(inner: StorageAdapter): StorageAdapter & { failNext: number } {
  const w = Object.create(inner) as StorageAdapter & { failNext: number };
  w.failNext = 0;
  const fail = () => {
    if (w.failNext > 0) {
      w.failNext--;
      throw new StorageApiError(500, "injected failure");
    }
  };
  w.put = async (...args) => (fail(), inner.put(...args));
  if (inner.putStream) w.putStream = async (...args) => (fail(), inner.putStream!(...args));
  w.delete = async (...args) => (fail(), inner.delete(...args));
  return w;
}

describe("admin on the fs adapter with a public URL in front", () => {
  let t: ReturnType<typeof tmpDir>;
  let fsa: FsAdapter;
  let adapter: ReturnType<typeof flaky>;
  let srv: ReturnType<typeof serveFsAdapter>;
  let storage: Storage;
  const objectsOf = (bucket: string) => keysUnder(fsa, `${bucket}/`).then((ks) => ks.map((k) => k.slice(bucket.length + 1)));

  beforeAll(() => {
    t = tmpDir();
    fsa = new FsAdapter({ root: t.dir });
    adapter = flaky(fsa);
    srv = serveFsAdapter(fsa);
    storage = createStorage({ adapter, publicBaseUrl: srv.origin, defaultBucket: "my-app.appspot.com", blockedBuckets: ["backups"] });
    configureStorage({ adapter, publicBaseUrl: srv.origin, defaultBucket: "my-app.appspot.com" });
  });
  afterAll(() => {
    srv.stop();
    t.cleanup();
    configureStorage(null);
  });
  beforeEach(async () => {
    adapter.failNext = 0;
    for (const k of await keysUnder(fsa)) await fsa.delete(k);
  });

  test("objects land under <bucket>/ in the backend", async () => {
    await storage.bucket("media").file("voice/a1/m1").save(Buffer.from("x"), { metadata: { contentType: "audio/ogg" } });
    expect(await keysUnder(fsa)).toEqual(["media/voice/a1/m1"]);
    expect((await fsa.head("media/voice/a1/m1"))!.contentType).toBe("audio/ogg");
  });

  test("save + download + exists + delete", async () => {
    const file = storage.bucket("media").file("voice/agent1/2010000/media 1");
    expect((await file.exists())[0]).toBe(false);
    await file.save(Buffer.from("hello voice note"), { metadata: { contentType: "audio/ogg" } });
    expect((await file.exists())[0]).toBe(true);
    const [buf] = await file.download();
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.toString()).toBe("hello voice note");
    expect(file.metadata.size).toBe("16");
    await file.delete();
    expect((await file.exists())[0]).toBe(false);
  });

  test("save accepts string / Uint8Array / ArrayBuffer and top-level contentType", async () => {
    const b = storage.bucket("media");
    await b.file("a.txt").save("text body", { contentType: "text/plain" });
    await b.file("b.bin").save(new Uint8Array([1, 2, 3]));
    await b.file("c.bin").save(new Uint8Array([4, 5]).buffer);
    expect((await fsa.head("media/a.txt"))!.contentType).toBe("text/plain");
    expect([...(await fsa.get("media/b.bin"))!.body]).toEqual([1, 2, 3]);
    expect([...(await fsa.get("media/c.bin"))!.body]).toEqual([4, 5]);
  });

  test("content type is guessed from the extension when not given", async () => {
    await storage.bucket("media").file("public/x/y.jpeg").save(Buffer.from([0xff, 0xd8]));
    expect((await fsa.head("media/public/x/y.jpeg"))!.contentType).toBe("image/jpeg");
  });

  test("save with a callback waits and reports", async () => {
    let called: unknown = "not called";
    await storage.bucket("media").file("img/cb.jpeg").save(Buffer.from("img"), (err: unknown) => {
      called = err;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(called).toBeNull();
    expect(await objectsOf("media")).toEqual(["img/cb.jpeg"]);
  });

  test("upload errors reach the callback as StorageApiError, no unhandled rejection", async () => {
    adapter.failNext = 1;
    const err = await new Promise<any>((resolve) => storage.bucket("media").file("x.txt").save("x", (e: unknown) => resolve(e)));
    expect(err).toBeInstanceOf(StorageApiError);
    expect(err.code).toBe(500);
  });

  test("download of a missing object throws a 404 StorageApiError", async () => {
    const err: any = await storage.bucket("media").file("nope.json").download().catch((e) => e);
    expect(err).toBeInstanceOf(StorageApiError);
    expect(err.code).toBe(404);
  });

  test("delete missing: 404 unless ignoreNotFound; a failed delete is an error", async () => {
    const f = storage.bucket("media").file("missing");
    expect(((await f.delete().catch((e) => e)) as any).code).toBe(404);
    expect(await f.delete({ ignoreNotFound: true })).toEqual([{}]);
    await f.save("y");
    adapter.failNext = 1;
    const err: any = await f.delete({ ignoreNotFound: true }).catch((e) => e);
    expect(err).toBeInstanceOf(StorageApiError);
  });

  test("download byte range (start/end inclusive) and to a destination file", async () => {
    const f = storage.bucket("media").file("range.txt");
    await f.save("0123456789");
    expect((await f.download({ start: 2, end: 5 }))[0].toString()).toBe("2345");
    expect((await f.download({ start: 7 }))[0].toString()).toBe("789");
    await f.download({ destination: join(t.dir, "out.txt") });
    expect(readFileSync(join(t.dir, "out.txt"), "utf8")).toBe("0123456789");
  });

  test("getSignedUrl and publicUrl are the plain public URL, and it serves the file", async () => {
    const f = storage.bucket("media").file("public/wa 1/img.jpeg");
    await f.save(Buffer.from("jpeg bytes"), { metadata: { contentType: "image/jpeg" } });
    const [url] = await f.getSignedUrl({ action: "read", expires: Date.now() + 90 * 24 * 3600 * 1000 });
    expect(url).toBe(`${srv.origin}/media/public/wa%201/img.jpeg`);
    expect(url).toBe(f.publicUrl());
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("jpeg bytes");
    expect((await f.getSignedUrl({ action: "read", expires: new Date(Date.now() + 1000) }))[0]).toBe(url);
    expect((await f.getSignedUrl({ action: "read", expires: new Date(Date.now() + 1000).toISOString() }))[0]).toBe(url);
    const cbUrl = await new Promise<string>((resolve) => f.getSignedUrl({ action: "read", expires: Date.now() + 1000 }, (_e: unknown, u: string) => resolve(u)));
    expect(cbUrl).toBe(url);
  });

  test("getSignedUrl write actions are refused (browsers use the upload handler)", async () => {
    const err: any = await storage.bucket("media").file("x").getSignedUrl({ action: "write", expires: Date.now() + 1000 }).catch((e) => e);
    expect(err.code).toBe(501);
  });

  test("makePublic / isPublic on a public bucket; makePrivate is refused", async () => {
    const f = storage.bucket("assets").file("public/chat_icon.png");
    await f.save(Buffer.from("png"));
    expect(await f.makePublic()).toEqual([{}]);
    expect(await f.isPublic()).toEqual([true]);
    expect((await fetch(f.publicUrl())).status).toBe(200);
    expect(((await f.makePrivate().catch((e) => e)) as any).code).toBe(501);
  });

  test("blocked buckets are refused instead of being published", async () => {
    const f = storage.bucket("backups").file("db_backup_01.json");
    const err: any = await f.save("{}").catch((e) => e);
    expect(err.code).toBe(403);
    expect(String(err.message)).toMatch(/blocked/);
    expect(await keysUnder(fsa)).toEqual([]);
    expect(() => f.createWriteStream()).not.toThrow(); // fails on write, not at construction
  });

  test("createWriteStream emits finish after the upload", async () => {
    const ws = storage.bucket("media").file("public/123/abc.jpeg").createWriteStream({ metadata: { contentType: "image/jpeg" } });
    ws.end(Buffer.from("jpg"));
    await new Promise((r, j) => {
      ws.on("finish", r);
      ws.on("error", j);
    });
    expect((await fsa.head("media/public/123/abc.jpeg"))!.contentType).toBe("image/jpeg");
  });

  test("createWriteStream with several writes, cacheControl, and pipeline", async () => {
    const stream = storage.bucket("media").file("data.json").createWriteStream({ metadata: { contentType: "application/json", cacheControl: "no-store" } });
    stream.write('{"a"');
    stream.write(":1}");
    stream.end();
    await new Promise((resolve, reject) => {
      stream.on("finish", resolve);
      stream.on("error", reject);
    });
    const got = await fsa.get("media/data.json");
    expect(text(got!.body)).toBe('{"a":1}');
    expect(got!.info.cacheControl).toBe("no-store");
    await pipeline(Readable.from([Buffer.from("a"), Buffer.from("b")]), storage.bucket("media").file("piped.txt").createWriteStream());
    expect(text((await fsa.get("media/piped.txt"))!.body)).toBe("ab");
  });

  test("createWriteStream surfaces upload errors as 'error'", async () => {
    const ws = storage.bucket("media").file("fail.txt").createWriteStream();
    adapter.failNext = 1;
    const err = await new Promise((resolve) => {
      ws.on("error", resolve);
      ws.end("x");
    });
    expect(err).toBeInstanceOf(StorageApiError);
  });

  test("createReadStream with range, and 404 as a stream error", async () => {
    const f = storage.bucket("media").file("stream.txt");
    await f.save("abcdefgh");
    const chunks: Buffer[] = [];
    for await (const c of f.createReadStream({ start: 1, end: 3 })) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("bcd");
    const missing = storage.bucket("media").file("missing").createReadStream();
    const err: any = await new Promise((resolve) => {
      missing.on("error", resolve);
      missing.resume();
    });
    expect(err.code).toBe(404);
  });

  test("bucket.upload from a local file", async () => {
    const local = join(t.dir, "voice.ogg");
    writeFileSync(local, "ogg-bytes");
    const b = storage.bucket("media");
    const [file, md] = await b.upload(local, { destination: "transcriptions/abc", metadata: { contentType: "audio/ogg" } });
    expect(file.name).toBe("transcriptions/abc");
    expect(md.contentType).toBe("audio/ogg");
    expect((await fsa.head("media/transcriptions/abc"))!.contentType).toBe("audio/ogg");
    const [defaultName] = await b.upload(local);
    expect(defaultName.name).toBe("voice.ogg");
  });

  test("getFiles with a string prefix, metadata.timeCreated/name, then delete", async () => {
    const b = storage.bucket("media");
    await Promise.all([
      b.file("widgets/a1/uploads/1.png").save("1"),
      b.file("widgets/a2/uploads/2.png").save("22"),
      b.file("widgetsX/3.png").save("333"),
      b.file("other/4.png").save("4"),
      storage.bucket("my-app.appspot.com").file("widgets/na.png").save("na"),
    ]);
    const [files] = await b.getFiles({ prefix: "widgets" });
    expect(files.map((f) => f.name).sort()).toEqual(["widgets/a1/uploads/1.png", "widgets/a2/uploads/2.png", "widgetsX/3.png"]);
    for (const f of files) {
      expect(Number.isNaN(Date.parse(f.metadata.timeCreated!))).toBe(false);
      expect(f.metadata.name).toBe(f.name);
    }
    const [slashed] = await b.getFiles({ prefix: "widgets/" });
    expect(slashed.length).toBe(2);
    await Promise.allSettled(slashed.map((f) => b.file(f.metadata.name ?? "").delete()));
    expect(await objectsOf("media")).toEqual(["other/4.png", "widgetsX/3.png"]);
    expect(await objectsOf("my-app.appspot.com")).toEqual(["widgets/na.png"]);
  });

  test("getFiles pagination (autoPaginate false + nextQuery), maxResults, whole bucket", async () => {
    const b = storage.bucket("media");
    await Promise.all(Array.from({ length: 7 }, (_, i) => b.file(`p/f${i}.txt`).save(String(i))));
    const seen: string[] = [];
    let q: any = { prefix: "p/", maxResults: 3, autoPaginate: false };
    let pages = 0;
    while (q) {
      const [files, next] = await b.getFiles(q);
      seen.push(...files.map((f) => f.name));
      q = next;
      pages++;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(Array.from({ length: 7 }, (_, i) => `p/f${i}.txt`));
    expect((await b.getFiles({ prefix: "p/", maxResults: 4 }))[0].length).toBe(4);
    await fsa.put("media-other/x.txt", new TextEncoder().encode("not media"));
    const [all] = await b.getFiles();
    expect(all.length).toBe(7); // never sees objects outside media/
  });

  test("getFiles with delimiter returns prefixes; callback form", async () => {
    const b = storage.bucket("media");
    await Promise.all([b.file("d/a/1").save("1"), b.file("d/b/2").save("2"), b.file("d/3").save("3")]);
    const [files, , resp] = await b.getFiles({ prefix: "d/", delimiter: "/" });
    expect(files.map((f) => f.name)).toEqual(["d/3"]);
    expect(resp.prefixes.sort()).toEqual(["d/a/", "d/b/"]);
    const names = await new Promise<string[]>((resolve) => b.getFiles({ prefix: "d/a/" }, (_e: unknown, fs: any[]) => resolve(fs.map((f) => f.name))));
    expect(names).toEqual(["d/a/1"]);
  });

  test("deleteFiles by prefix", async () => {
    const b = storage.bucket("media");
    await Promise.all([b.file("tmp/1").save("1"), b.file("tmp/2").save("2"), b.file("keep").save("k")]);
    await b.deleteFiles({ prefix: "tmp/" });
    expect(await objectsOf("media")).toEqual(["keep"]);
  });

  test("getMetadata and setMetadata: content type and custom metadata merge", async () => {
    const f = storage.bucket("media").file("meta.bin");
    await f.save("abc", { metadata: { contentType: "application/octet-stream", metadata: { a: "1", b: "2" } } });
    const [md] = await f.getMetadata();
    expect(md.size).toBe("3");
    expect(md.contentType).toBe("application/octet-stream");
    expect(md.bucket).toBe("media");
    expect(md.md5Hash).toBe(new Bun.CryptoHasher("md5").update("abc").digest("base64"));
    expect(md.metadata).toEqual({ a: "1", b: "2" });
    await f.setMetadata({ contentType: "image/png", metadata: { b: null, c: "3" } });
    const [after] = await f.getMetadata();
    expect(after.contentType).toBe("image/png");
    expect(after.metadata).toEqual({ a: "1", c: "3" });
    expect(text((await fsa.get("media/meta.bin"))!.body)).toBe("abc");
    expect(((await storage.bucket("media").file("nope").getMetadata().catch((e) => e)) as any).code).toBe(404);
  });

  test("copy / move / rename within and across buckets", async () => {
    const src = storage.bucket("media").file("src.txt");
    await src.save("copy me", { contentType: "text/plain" });
    const [c1] = await src.copy("dst.txt");
    expect(c1.name).toBe("dst.txt");
    expect(text((await fsa.get("media/dst.txt"))!.body)).toBe("copy me");
    await src.copy(storage.bucket("assets"));
    expect((await fsa.head("assets/src.txt"))!.contentType).toBe("text/plain");
    await storage.bucket("media").file("dst.txt").move("moved.txt");
    expect(await fsa.exists("media/dst.txt")).toBe(false);
    await storage.bucket("media").file("moved.txt").rename(storage.bucket("(default)").file("renamed.txt"));
    expect(await objectsOf("my-app.appspot.com")).toEqual(["renamed.txt"]);
    expect(await fsa.exists("media/moved.txt")).toBe(false);
  });

  test("default bucket, (default) and gs:// names", async () => {
    await getStorage().bucket().file("n.txt").save("1");
    await storage.bucket("(default)").file("n2.txt").save("2");
    await storage.bucket("gs://my-app.appspot.com").file("n3.txt").save("3");
    await new Storage({ keyFilename: "ignored.json" }).bucket().file("n4.txt").save("4");
    expect(await objectsOf("my-app.appspot.com")).toEqual(["n.txt", "n2.txt", "n3.txt", "n4.txt"]);
    expect(storage.bucket().name).toBe("my-app.appspot.com");
  });

  test("getDownloadURL returns a working URL; 404 for missing", async () => {
    const f = storage.bucket("my-app.appspot.com").file("dl/x.txt");
    await f.save("dl");
    expect(await (await fetch(await getDownloadURL(f))).text()).toBe("dl");
    expect(((await getDownloadURL(storage.bucket("media").file("missing")).catch((e) => e)) as any).code).toBe(404);
  });

  test("bucket.exists() and path safety", async () => {
    expect(await storage.bucket("media").exists()).toEqual([true]);
    expect(() => storage.bucket("media").file("../etc/passwd")).toThrow();
    expect(storage.bucket("media").file("/leading/slash").name).toBe("leading/slash");
    expect(() => storage.bucket("../x").resolved).toThrow(/invalid bucket name/);
  });
});

describe("admin without any public URL or signer", () => {
  let t: ReturnType<typeof tmpDir>;
  beforeAll(() => {
    t = tmpDir();
  });
  afterAll(() => t.cleanup());

  test("reads and writes work; URL calls say what to configure", async () => {
    const storage = createStorage({ adapter: new FsAdapter({ root: t.dir }) });
    const f = storage.bucket("media").file("a.txt");
    await f.save("a");
    expect(text((await f.download())[0])).toBe("a");
    await expect(f.getSignedUrl({ action: "read", expires: Date.now() + 1000 })).rejects.toMatchObject({ code: 501 });
    expect(() => f.publicUrl()).toThrow(/publicBaseUrl/);
    expect(await f.isPublic()).toEqual([false]);
    await expect(f.makePublic()).rejects.toMatchObject({ code: 501 });
  });

  test("configuration errors are explicit", () => {
    expect(() => createStorage({} as any)).toThrow(/adapter is required/);
    expect(() => createStorage({ adapter: new FsAdapter({ root: t.dir }), capabilitySecret: "short" })).toThrow(/32 characters/);
    expect(() => createStorage({ adapter: new FsAdapter({ root: t.dir }), prefix: "" })).toThrow(/defaultBucket/);
    configureStorage(null);
    expect(() => getStorage().bucket("x").resolved).toThrow(/not configured/);
  });

  test("allowedBuckets, and a prefix without {bucket} allows only the default bucket", async () => {
    const adapter = new FsAdapter({ root: join(t.dir, "single") });
    const single = createStorage({ adapter, prefix: "", defaultBucket: "only-one" });
    await single.bucket().file("root.txt").save("r");
    expect(await adapter.exists("root.txt")).toBe(true);
    expect(() => single.bucket("another").resolved).toThrow(/only bucket "only-one"/);
    const allowed = createStorage({ adapter, allowedBuckets: ["media"] });
    expect(allowed.bucket("media").resolved.prefix).toBe("media/");
    expect(() => allowed.bucket("other").resolved).toThrow(/allowedBuckets/);
    const aliased = createStorage({ adapter, aliases: { "my-app.firebasestorage.app": "my-app.appspot.com" } });
    expect(aliased.bucket("my-app.firebasestorage.app").resolved.bucket).toBe("my-app.appspot.com");
  });
});
