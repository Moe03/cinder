// Private buckets on a public backend: per-object capability keys (_cap/<bucket>/<dir>/<token>_<base>).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage, type Storage } from "../src/admin";
import { rewriteStorageUrl, rewriteUrlsInValue } from "../src/migrate";
import { capabilityKey, capabilityToken, CAP_TOKEN_LEN, nameFromCapabilityKey } from "../src/signing";
import { configureStorageWeb, getDownloadURL as webGetDownloadURL, getStorage as webGetStorage, ref } from "../src/web";
import { keysUnder, serveFsAdapter, TEST_CAP_SECRET, text, tmpDir } from "./helpers";

const SECRET = TEST_CAP_SECRET;
const CAP = (bucket: string) => `_cap/${bucket}/`;
const encKey = (k: string) => k.split("/").map(encodeURIComponent).join("/");

describe("capability keys", () => {
  test("deterministic, 32 base64url chars (192 bits), specific to bucket and name", () => {
    const k1 = capabilityKey(SECRET, "media", "voice/a1/201555/m1.jpg", CAP("media"));
    expect(k1).toBe(capabilityKey(SECRET, "media", "voice/a1/201555/m1.jpg", CAP("media")));
    expect(k1).toMatch(new RegExp(`^_cap/media/voice/a1/201555/[A-Za-z0-9_-]{${CAP_TOKEN_LEN}}_m1\\.jpg$`));
    const tokens = new Set([
      capabilityToken(SECRET, "media", "voice/a1/201555/m1.jpg"),
      capabilityToken(SECRET, "media", "voice/a1/201555/m2.jpg"),
      capabilityToken(SECRET, "media", "voice/a1/201556/m1.jpg"),
      capabilityToken(SECRET, "other-bucket", "voice/a1/201555/m1.jpg"),
      capabilityToken(`${SECRET}x`, "media", "voice/a1/201555/m1.jpg"),
    ]);
    expect(tokens.size).toBe(5);
    // Leading slash / backslashes are the same object, so the same key.
    expect(capabilityKey(SECRET, "media", "/voice\\a", CAP("media"))).toBe(capabilityKey(SECRET, "media", "voice/a", CAP("media")));
  });

  test("refuses short secrets", () => {
    expect(() => capabilityToken("short", "b", "n")).toThrow(/at least 32/);
  });

  test("name round trip; a wrong token is rejected when the secret is given", () => {
    const rel = capabilityKey(SECRET, "media", "kb/doc 1.pdf", CAP("media")).slice(CAP("media").length);
    expect(nameFromCapabilityKey(rel, "media", SECRET)).toBe("kb/doc 1.pdf");
    expect(nameFromCapabilityKey(rel.replace(/\/[^/]{4}/, "/AAAA"), "media", SECRET)).toBeNull();
    expect(nameFromCapabilityKey("kb/plain.pdf", "media", SECRET)).toBeNull();
    expect(nameFromCapabilityKey(rel, "other-bucket", SECRET)).toBeNull();
  });
});

describe("admin with private buckets", () => {
  let t: ReturnType<typeof tmpDir>;
  let fsa: FsAdapter;
  let srv: ReturnType<typeof serveFsAdapter>;
  let storage: Storage;
  const B = "media";
  const opts = () => ({
    adapter: fsa,
    publicBaseUrl: srv.origin,
    defaultBucket: "my-app.appspot.com",
    privateBuckets: [B, "my-app.appspot.com"],
    capabilitySecret: SECRET,
    publicPaths: /^static_build\//,
  });

  beforeAll(() => {
    t = tmpDir();
    fsa = new FsAdapter({ root: t.dir });
    srv = serveFsAdapter(fsa);
    storage = createStorage(opts());
  });
  afterAll(() => {
    srv.stop();
    t.cleanup();
  });
  beforeEach(async () => {
    for (const k of await keysUnder(fsa)) await fsa.delete(k);
  });

  test("a private object is stored only under its capability key; its plain path is not served", async () => {
    const name = "voice/agent1/201000000000/media-1.jpg";
    await storage.bucket(B).file(name).save(Buffer.from("secret photo"), { contentType: "image/jpeg" });
    const key = capabilityKey(SECRET, B, name, CAP(B));
    expect(await keysUnder(fsa)).toEqual([key]);

    const [url] = await storage.bucket(B).file(name).getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    expect(url).toBe(`${srv.origin}/${encKey(key)}`);
    const ok = await fetch(url);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("secret photo");

    // Guessing from the name: the plain path and publicUrl() answer 404.
    expect((await fetch(`${srv.origin}/${B}/${name}`)).status).toBe(404);
    expect((await fetch(`${srv.origin}/_cap/${B}/${name}`)).status).toBe(404);
    expect((await fetch(storage.bucket(B).file(name).publicUrl())).status).toBe(404);

    // A leaked URL does not give the URL of a sibling.
    await storage.bucket(B).file("voice/agent1/201000000000/media-2.jpg").save(Buffer.from("other"));
    expect((await fetch(url.replace("media-1.jpg", "media-2.jpg"))).status).toBe(404);

    expect(text((await storage.bucket(B).file(name).download())[0])).toBe("secret photo");
    expect((await storage.bucket(B).file(name).getMetadata())[0].contentType).toBe("image/jpeg");
  });

  test("objects that were public before (at the public key) are read and linked there", async () => {
    await fsa.put(`${B}/public/logo.png`, new TextEncoder().encode("logo"), { contentType: "image/png" });
    const f = storage.bucket(B).file("public/logo.png");
    expect((await f.exists())[0]).toBe(true);
    expect(text((await f.download())[0])).toBe("logo");
    const [url] = await f.getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    expect(url).toBe(`${srv.origin}/${B}/public/logo.png`);
    expect((await f.isPublic())[0]).toBe(true);
  });

  test("a missing private object still gets its capability URL (like signing a missing object)", async () => {
    const [url] = await storage.bucket(B).file("x/missing.txt").getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    expect(url).toContain(`/_cap/${B}/x/`);
    expect((await fetch(url)).status).toBe(404);
  });

  test("publicPaths stay public in a private bucket", async () => {
    await storage.bucket("my-app.appspot.com").file("static_build/main.js").save("js");
    expect(await keysUnder(fsa)).toEqual(["my-app.appspot.com/static_build/main.js"]);
  });

  test("getFiles merges capability and public keys, with prefix, delimiter and paging", async () => {
    const b = storage.bucket(B);
    await b.file("kb/a1/one.pdf").save("1");
    await b.file("kb/a1/two.pdf").save("2");
    await b.file("kb/a1/sub/three.pdf").save("3");
    await b.file("kb/a2/four.pdf").save("4");
    await fsa.put(`${B}/kb/a1/legacy.pdf`, new TextEncoder().encode("L"), { contentType: "application/pdf" });
    // A stray file in the capability tree whose token does not match its name is ignored.
    await fsa.put(`_cap/${B}/kb/a1/${"A".repeat(CAP_TOKEN_LEN)}_stray.pdf`, new TextEncoder().encode("S"));

    const [all] = await b.getFiles({ prefix: "kb/a1/" });
    expect(all.map((f) => f.name)).toEqual(["kb/a1/legacy.pdf", "kb/a1/one.pdf", "kb/a1/sub/three.pdf", "kb/a1/two.pdf"]);
    expect((await b.getFiles({ prefix: "kb/a1/t" }))[0].map((f) => f.name)).toEqual(["kb/a1/two.pdf"]);
    const [top, , api] = await b.getFiles({ prefix: "kb/a1/", delimiter: "/" });
    expect(top.map((f) => f.name)).toEqual(["kb/a1/legacy.pdf", "kb/a1/one.pdf", "kb/a1/two.pdf"]);
    expect(api.prefixes).toEqual(["kb/a1/sub/"]);
    const [p1, next] = await b.getFiles({ prefix: "kb/", maxResults: 2, autoPaginate: false });
    expect(p1.map((f) => f.name)).toEqual(["kb/a1/legacy.pdf", "kb/a1/one.pdf"]);
    const [p2] = await b.getFiles(next!);
    expect(p2.map((f) => f.name)).toEqual(["kb/a1/sub/three.pdf", "kb/a1/two.pdf"]);
    expect(all[1].metadata.size).toBe("1");
  });

  test("makePublic / makePrivate / delete handle both copies", async () => {
    const f = storage.bucket(B).file("widgets/x/report.pdf");
    const cap = capabilityKey(SECRET, B, "widgets/x/report.pdf", CAP(B));
    await f.save("r");
    await f.makePublic();
    expect(await keysUnder(fsa)).toEqual([cap, `${B}/widgets/x/report.pdf`].sort());
    expect((await f.isPublic())[0]).toBe(true);
    await f.makePrivate();
    expect(await keysUnder(fsa)).toEqual([cap]);
    await f.makePublic();
    await f.delete();
    expect(await keysUnder(fsa)).toEqual([]);
    await expect(f.delete()).rejects.toMatchObject({ code: 404 });
  });

  test("copy and move keep objects private", async () => {
    const b = storage.bucket(B);
    await b.file("a/src.txt").save("s", { contentType: "text/plain" });
    await b.file("a/src.txt").move("b/dst.txt");
    expect(await keysUnder(fsa)).toEqual([capabilityKey(SECRET, B, "b/dst.txt", CAP(B))]);
  });

  test("without the secret nothing private is written or linked", async () => {
    const noSecret = createStorage({ ...opts(), capabilitySecret: undefined });
    await expect(noSecret.bucket(B).file("voice/x").save("x")).rejects.toThrow(/capabilitySecret/);
    await expect(noSecret.bucket(B).file("voice/x").getSignedUrl({ action: "read", expires: Date.now() + 1000 })).rejects.toThrow(/capabilitySecret/);
    expect(await keysUnder(fsa)).toEqual([]);
  });

  test("rewriteStorageUrl: links that granted access become the capability URL, never the guessable path", async () => {
    const name = "voice/a1/2010/m 1.ogg";
    const [signedNow] = await storage.bucket(B).file(name).getSignedUrl({ action: "read", expires: Date.now() + 1000 });
    const cap = `${srv.origin}/${encKey(capabilityKey(SECRET, B, name, CAP(B)))}`;
    expect(signedNow).toBe(cap);
    const enc = "voice/a1/2010/m%201.ogg";
    const o = { storage };
    expect(
      await rewriteStorageUrl(
        `https://storage.googleapis.com/${B}/${enc}?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Date=20261201T000000Z&X-Goog-Expires=604800&X-Goog-Signature=ab`,
        o
      )
    ).toBe(cap);
    expect(await rewriteStorageUrl(`https://storage.googleapis.com/${B}/${enc}?GoogleAccessId=x&Expires=1&Signature=s`, o)).toBe(cap);
    expect(await rewriteStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${B}/o/${encodeURIComponent(name)}?alt=media&token=t`, o)).toBe(cap);
    expect(await rewriteStorageUrl(`gs://${B}/${name}`, { ...o, rewriteGsUris: true })).toBe(cap);

    // Unsigned links never granted access: left untouched, and counted.
    const report = { rewritten: 0, unmappedBuckets: new Set<string>(), unsignedPrivate: 0 };
    expect(await rewriteStorageUrl(`https://storage.googleapis.com/${B}/${enc}`, o, report)).toBeNull();
    expect(await rewriteStorageUrl(`https://firebasestorage.googleapis.com/v0/b/${B}/o/${encodeURIComponent(name)}?alt=media`, o, report)).toBeNull();
    expect(report).toMatchObject({ rewritten: 0, unsignedPrivate: 2 });

    // Objects that were public on Google keep plain links.
    const isPublicObject = (b: string, p: string) => b === B && p === "public/logo.png";
    expect(await rewriteStorageUrl(`https://storage.googleapis.com/${B}/public/logo.png`, { ...o, isPublicObject })).toBe(`${srv.origin}/${B}/public/logo.png`);
    // Public buckets and publicPaths: plain links.
    expect(await rewriteStorageUrl("https://storage.googleapis.com/assets/public/x.png", o)).toBe(`${srv.origin}/assets/public/x.png`);
    expect(await rewriteStorageUrl("https://storage.googleapis.com/my-app.appspot.com/static_build/main.js", o)).toBe(
      `${srv.origin}/my-app.appspot.com/static_build/main.js`
    );

    const doc = { msg: `see ![x](https://storage.googleapis.com/${B}/${enc}?Expires=1&Signature=s).` };
    expect((await rewriteUrlsInValue(doc, o)).value.msg).toBe(`see ![x](${cap}).`);
  });

  test("browser: download URLs of private buckets come from the server; capability URLs parse back to refs", async () => {
    const name = "uploads/u1/photo.png";
    await storage.bucket(B).file(name).save("p");
    const cap = (await storage.bucket(B).file(name).getSignedUrl({ action: "read", expires: Date.now() + 1000 }))[0];
    const calls: string[] = [];
    configureStorageWeb({
      endpoint: "https://api.test/storage",
      publicBaseUrl: srv.origin,
      privateBuckets: [B],
      fetch: (async (input: string) => {
        calls.push(input);
        return Response.json({ url: cap });
      }) as any,
    });
    try {
      const st = webGetStorage(undefined, `gs://${B}`);
      expect(await webGetDownloadURL(ref(st, name))).toBe(cap);
      expect(calls).toEqual(["https://api.test/storage/url"]);
      const back = ref(st, cap);
      expect([back.bucket, back.fullPath]).toEqual([B, name]);
      // Public buckets: built locally, no server call.
      const pub = webGetStorage(undefined, "gs://assets");
      expect(await webGetDownloadURL(ref(pub, "public/a.png"))).toBe(`${srv.origin}/assets/public/a.png`);
      expect(calls.length).toBe(1);
    } finally {
      configureStorageWeb(null);
    }
  });
});
