// Uploaded content types (active content is stored download-only), single-use exact-size upload tokens, download URL
// lifetime and secret rotation.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { BunnyAdapter } from "../src/adapters/bunny";
import { FsAdapter } from "../src/adapters/fs";
import { MemoryAdapter } from "../src/adapters/memory";
import { createStorage, getDownloadURL, type Storage } from "../src/admin";
import { decideContentType, isInlineContentType } from "../src/content-policy";
import { createStorageHandler, downloadUrlSigner, type StorageHandlerOptions } from "../src/server";
import { verifyDownloadToken } from "../src/signing";
import { FakeBunny } from "./fakes/fake-bunny";
import { keysUnder, serveFsAdapter, TEST_DOWNLOAD_SECRET, TEST_UPLOAD_SECRET, tmpDir } from "./helpers";

const SECRET = TEST_UPLOAD_SECRET;
const OLD_DOWNLOAD_SECRET = "an-older-download-secret-0123456789abcdef";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>';
const HTML = "<script>alert(document.domain)</script>";

function handlerFor(storage: Storage, extra: Partial<StorageHandlerOptions> = {}) {
  return createStorageHandler({ secret: SECRET, storage, authorize: async () => true, ...extra });
}

async function sign(h: (r: Request) => Promise<Response>, path: string, contentType: string, size: number) {
  return h(
    new Request("http://x/storage/sign", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bucket: "media", path, contentType, size }),
    })
  );
}

async function upload(h: (r: Request) => Promise<Response>, path: string, contentType: string, body: string, sentType = contentType) {
  const signed = await sign(h, path, contentType, Buffer.byteLength(body));
  if (signed.status !== 200) return signed;
  const { uploadUrl } = await signed.json();
  return h(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: sentType ? { "content-type": sentType } : {}, body }));
}

describe("content type policy", () => {
  test("images, media, PDF and plain text are inline; HTML, SVG, XML, JavaScript and malformed types are not", () => {
    for (const t of ["image/png", "IMAGE/JPEG", "audio/ogg", "video/mp4", "application/pdf", "text/plain; charset=utf-8", "font/woff2"]) {
      expect(isInlineContentType(t)).toBe(true);
    }
    for (const t of ["text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml", "text/javascript", "application/javascript", "", "html", "x/y z"]) {
      expect(isInlineContentType(t)).toBe(false);
    }
    expect(isInlineContentType("image/svg+xml", ["image/*"])).toBe(true);
    expect(isInlineContentType("text/markdown", [/^text\/markdown$/])).toBe(true);
  });

  test("decisions per mode, with and without a stored disposition", () => {
    expect(decideContentType("image/png", "a.png", undefined, true)).toEqual({ contentType: "image/png" });
    expect(decideContentType("text/plain;charset=UTF-8;x=1", "a.txt", undefined, true)).toEqual({ contentType: "text/plain; charset=UTF-8" });
    expect(decideContentType("text/html", "dir/p a.html", undefined, true)).toEqual({
      contentType: "text/html",
      contentDisposition: "attachment; filename*=UTF-8''p%20a.html",
    });
    expect(decideContentType("text/html", "p.html", undefined, false)).toEqual({ contentType: "application/octet-stream" });
    expect(decideContentType("image/svg+xml", "a.svg", { other: "octet-stream" }, true)).toEqual({
      contentType: "application/octet-stream",
      contentDisposition: "attachment; filename*=UTF-8''a.svg",
    });
    expect(decideContentType("image/svg+xml", "a.svg", { other: "reject" }, true)).toEqual({ rejected: "image/svg+xml" });
    // No type given: guessed from the name, then judged the same way.
    expect(decideContentType("", "x.jpeg", undefined, true)).toEqual({ contentType: "image/jpeg" });
    expect("contentDisposition" in decideContentType("", "x.svg", undefined, true)).toBe(true);
    expect(decideContentType("", "noext", undefined, true)).toEqual({ contentType: "application/octet-stream" });
    expect(decideContentType("text/html", "p.html", undefined, true, true)).toEqual({ contentType: "text/html" });
  });
});

describe("uploads through the handler: active content is download-only on the public origin", () => {
  let t: ReturnType<typeof tmpDir>;
  let fsa: FsAdapter;
  let cdn: ReturnType<typeof serveFsAdapter>;
  let storage: Storage;
  beforeAll(() => {
    t = tmpDir();
    fsa = new FsAdapter({ root: t.dir });
    cdn = serveFsAdapter(fsa);
    storage = createStorage({ adapter: fsa, publicBaseUrl: cdn.origin });
  });
  afterAll(() => {
    cdn.stop();
    t.cleanup();
  });
  beforeEach(async () => {
    for (const k of await keysUnder(fsa)) await fsa.delete(k);
  });

  test("HTML and SVG keep their type but are served as attachments; images stay inline", async () => {
    const h = handlerFor(storage);
    for (const [path, type, body] of [
      ["u/page.html", "text/html", HTML],
      ["u/pic.svg", "image/svg+xml", SVG],
    ] as const) {
      const res = await upload(h, path, type, body);
      expect(res.status).toBe(200);
      const { downloadUrl } = await res.json();
      const served = await fetch(downloadUrl);
      expect(served.headers.get("content-disposition")).toStartWith("attachment");
      expect((await fsa.head(`media/${path}`))!.contentDisposition).toStartWith("attachment");
    }
    const png = await upload(h, "u/ok.png", "image/png", "png");
    const served = await fetch((await png.json()).downloadUrl);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("content-disposition")).toBeNull();
  });

  test("a token signed without a type: the PUT Content-Type is ignored, the type comes from the signed name", async () => {
    const h = handlerFor(storage);
    expect((await upload(h, "u/untyped", "", HTML, "text/html")).status).toBe(200);
    const untyped = await fsa.head("media/u/untyped");
    expect([untyped!.contentType, untyped!.contentDisposition]).toEqual(["application/octet-stream", "attachment; filename*=UTF-8''untyped"]);
    expect((await upload(h, "u/photo.png", "", "png", "text/html")).status).toBe(200);
    expect((await fsa.head("media/u/photo.png"))!.contentType).toBe("image/png");
    expect((await upload(h, "u/page.html", "", HTML, "text/html")).status).toBe(200);
    expect((await fsa.head("media/u/page.html"))!.contentDisposition).toStartWith("attachment");
  });

  test("allowAnyContentType only applies to a type the authorizer saw", async () => {
    const lax = handlerFor(storage, { authorize: async () => ({ allowAnyContentType: true }) });
    expect((await upload(lax, "u/sneaky", "", HTML, "text/html")).status).toBe(200);
    const info = await fsa.head("media/u/sneaky");
    expect(info!.contentType).toBe("application/octet-stream");
    expect(info!.contentDisposition).toStartWith("attachment");
    expect((await upload(lax, "u/sneaky.html", "", HTML, "text/html")).status).toBe(200);
    expect((await fsa.head("media/u/sneaky.html"))!.contentDisposition).toStartWith("attachment");
  });

  test("reject mode refuses at sign time with 415; octet-stream mode rewrites the type", async () => {
    const strict = handlerFor(storage, { contentTypes: { other: "reject" } });
    const refused = await sign(strict, "u/p.html", "text/html", 5);
    expect(refused.status).toBe(415);
    expect((await refused.json()).error.code).toBe("storage/invalid-argument");
    expect((await sign(strict, "u/p.html", "", 5)).status).toBe(415); // no type: judged by the name
    expect(await keysUnder(fsa)).toEqual([]);
    const octet = handlerFor(storage, { contentTypes: { other: "octet-stream" } });
    expect((await upload(octet, "u/p.svg", "image/svg+xml", SVG)).status).toBe(200);
    expect((await fsa.head("media/u/p.svg"))!.contentType).toBe("application/octet-stream");
  });

  test("a custom inline allowlist, and authorize can allow a type explicitly", async () => {
    const md = handlerFor(storage, { contentTypes: { inline: ["text/markdown"] } });
    await upload(md, "u/r.md", "text/markdown", "# hi");
    expect((await fsa.head("media/u/r.md"))!.contentDisposition).toBeUndefined();
    await upload(md, "u/r.png", "image/png", "png"); // not on the custom list any more
    expect((await fsa.head("media/u/r.png"))!.contentDisposition).toStartWith("attachment");
    const trusted = handlerFor(storage, { authorize: async () => ({ allowAnyContentType: true }) });
    await upload(trusted, "u/site.html", "text/html", HTML);
    const info = await fsa.head("media/u/site.html");
    expect([info!.contentType, info!.contentDisposition]).toEqual(["text/html", undefined]);
  });

  test("the /download route sends attachment for active types even for objects written by server code", async () => {
    const signer = downloadUrlSigner({ baseUrl: "http://x/storage", secret: TEST_DOWNLOAD_SECRET });
    const signed = createStorage({ adapter: fsa, urlSigner: signer });
    await signed.bucket("media").file("srv/page.html").save(HTML, { contentType: "text/html" });
    await signed.bucket("media").file("srv/a.png").save("png", { contentType: "image/png" });
    const h = handlerFor(signed, { downloadSecret: TEST_DOWNLOAD_SECRET });
    const html = await h(new Request((await signed.bucket("media").file("srv/page.html").getSignedUrl({ action: "read", expires: Date.now() + 60_000 }))[0]));
    expect(html.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''page.html");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    const png = await h(new Request((await signed.bucket("media").file("srv/a.png").getSignedUrl({ action: "read", expires: Date.now() + 60_000 }))[0]));
    expect(png.headers.get("content-disposition")).toBeNull();
  });

  test("Content-Disposition survives copy, move and setMetadata", async () => {
    const f = storage.bucket("media").file("c/x.html");
    await f.save(HTML, { metadata: { contentType: "text/html", contentDisposition: "attachment" } });
    await f.copy("c/y.html");
    expect((await fsa.head("media/c/y.html"))!.contentDisposition).toBe("attachment");
    await f.setMetadata({ cacheControl: "no-store" });
    expect((await f.getMetadata())[0].contentDisposition).toBe("attachment");
  });
});

describe("Bunny cannot store a disposition: active uploads become application/octet-stream", () => {
  test("HTML upload is stored and served as octet-stream", async () => {
    const fake = new FakeBunny();
    try {
      const zone = fake.addZone("zone", "zone-password");
      const cdn = fake.addCdn(zone);
      const storage = createStorage({ adapter: new BunnyAdapter({ storageZone: "zone", accessKey: "zone-password", endpoint: fake.origin, cdnBaseUrl: cdn }) });
      const res = await upload(handlerFor(storage), "u/page.html", "text/html", HTML);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.contentType).toBe("application/octet-stream");
      expect(zone.objects.get("media/u/page.html")!.contentType).toBe("application/octet-stream");
    } finally {
      fake.stop();
    }
  });
});

describe("upload tokens are single use and bound to the exact size", () => {
  const storage = createStorage({ adapter: new MemoryAdapter() });

  test("a second PUT with the same token is refused; a refused attempt does not use the token up", async () => {
    const h = handlerFor(storage);
    const { uploadUrl } = await (await sign(h, "u/once.txt", "text/plain", 4)).json();
    const put = (body: string) => h(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": "text/plain" }, body }));
    expect((await put("too long")).status).toBe(413);
    expect((await put("abc")).status).toBe(400); // smaller than signed
    expect((await put("four")).status).toBe(200);
    const again = await put("evil");
    expect(again.status).toBe(403);
    expect((await again.json()).error.message).toContain("already used");
  });

  test("parallel PUTs with one token: exactly one wins", async () => {
    const h = handlerFor(storage);
    const { uploadUrl } = await (await sign(h, "u/race.txt", "text/plain", 1)).json();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => h(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": "text/plain" }, body: "x" })))
    );
    const statuses = results.map((r) => (r.status === "fulfilled" ? r.value.status : 0)).sort();
    expect(statuses).toEqual([200, 403, 403, 403, 403]);
  });

  test("a shared token store is used when given", async () => {
    const seen: string[] = [];
    const h = handlerFor(storage, {
      uploadTokenStore: {
        consume: async (id) => {
          if (seen.includes(id)) return false;
          seen.push(id);
          return true;
        },
      },
    });
    const { uploadUrl } = await (await sign(h, "u/shared.txt", "text/plain", 1)).json();
    const put = () => h(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": "text/plain" }, body: "x" }));
    expect((await put()).status).toBe(200);
    expect(seen.length).toBe(1);
    // Another handler instance sharing the store also refuses it.
    const h2 = handlerFor(storage, { uploadTokenStore: { consume: async (id) => !seen.includes(id) } });
    expect((await h2(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": "text/plain" }, body: "x" }))).status).toBe(403);
  });
});

describe("download URL lifetime and secret rotation", () => {
  const expOf = (url: string) => verifyDownloadToken(TEST_DOWNLOAD_SECRET, new URL(url).searchParams.get("t")!)!.exp;
  const now = () => Math.floor(Date.now() / 1000);

  test("default lifetime is 7 days for getDownloadURL and the handler; both are configurable", async () => {
    const urlSigner = downloadUrlSigner({ baseUrl: "http://x/storage", secret: TEST_DOWNLOAD_SECRET });
    const storage = createStorage({ adapter: new MemoryAdapter(), urlSigner });
    const f = storage.bucket("media").file("a.txt");
    await f.save("a");
    expect(Math.abs(expOf(await getDownloadURL(f)) - (now() + 7 * 86400))).toBeLessThan(5);
    const h = handlerFor(storage);
    const res = await upload(h, "b.txt", "text/plain", "b");
    expect(Math.abs(expOf((await res.json()).downloadUrl) - (now() + 7 * 86400))).toBeLessThan(5);
    const short = handlerFor(storage, { downloadUrlTtlSec: 600 });
    const r2 = await short(new Request("http://x/storage/url", { method: "POST", body: JSON.stringify({ bucket: "media", path: "a.txt" }) }));
    expect(Math.abs(expOf((await r2.json()).url) - (now() + 600))).toBeLessThan(5);
    const longer = createStorage({ adapter: new MemoryAdapter(), urlSigner, downloadUrlTtlSec: 365 * 86400 });
    await longer.bucket("media").file("c.txt").save("c");
    expect(Math.abs(expOf(await getDownloadURL(longer.bucket("media").file("c.txt"))) - (now() + 365 * 86400))).toBeLessThan(5);
  });

  test("rotation: URLs from the old secret work while it is listed, and stop when it is dropped", async () => {
    const adapter = new MemoryAdapter();
    const oldStorage = createStorage({ adapter, urlSigner: downloadUrlSigner({ baseUrl: "http://x/storage", secret: OLD_DOWNLOAD_SECRET }) });
    await oldStorage.bucket("media").file("r.txt").save("r");
    const [oldUrl] = await oldStorage.bucket("media").file("r.txt").getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    const both = handlerFor(oldStorage, { downloadSecret: [TEST_DOWNLOAD_SECRET, OLD_DOWNLOAD_SECRET] });
    expect((await both(new Request(oldUrl))).status).toBe(200);
    const rotated = handlerFor(oldStorage, { downloadSecret: TEST_DOWNLOAD_SECRET });
    expect((await rotated(new Request(oldUrl))).status).toBe(403);
    expect(() => handlerFor(oldStorage, { downloadSecret: [TEST_DOWNLOAD_SECRET, "short"] })).toThrow(/32/);
    expect(() => handlerFor(oldStorage, { downloadSecret: [TEST_DOWNLOAD_SECRET, SECRET] })).toThrow(/different/);
  });
});
