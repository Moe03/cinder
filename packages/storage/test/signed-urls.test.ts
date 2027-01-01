// Signed write, resumable and delete URLs (File.getSignedUrl) against the storage handler over HTTP, including the
// CORS preflight a browser on another origin sends before its PUT, and expiry.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage, type Storage } from "../src/admin";
import { crc32c, crc32cToBase64 } from "../src/crc32c";
import type { StorageEvent } from "../src/events";
import { createStorageHandler, writeUrlSigner } from "../src/server";
import { keysUnder, text, TEST_UPLOAD_SECRET, tmpDir } from "./helpers";

const ORIGIN = "http://app.localhost:5173";

const ctx: { t: ReturnType<typeof tmpDir>; fsa: FsAdapter; storage: Storage; api: ReturnType<typeof Bun.serve>; events: StorageEvent[] } = {} as any;

beforeAll(() => {
  ctx.t = tmpDir();
  ctx.fsa = new FsAdapter({ root: ctx.t.dir });
  ctx.events = [];
  let base = "";
  ctx.storage = createStorage({
    adapter: ctx.fsa,
    defaultBucket: "app.appspot.com",
    onEvent: (e) => void ctx.events.push(e),
    writeUrlSigner: (req) => writeUrlSigner({ baseUrl: base, secret: TEST_UPLOAD_SECRET })(req),
  });
  const handler = createStorageHandler({
    secret: TEST_UPLOAD_SECRET,
    storage: ctx.storage,
    authorize: async () => false,
    cors: { origins: [ORIGIN] },
  });
  ctx.api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  base = `http://127.0.0.1:${ctx.api.port}/storage`;
});
afterAll(() => {
  ctx.api.stop(true);
  ctx.t.cleanup();
});
beforeEach(async () => {
  for (const k of await keysUnder(ctx.fsa)) await ctx.fsa.delete(k);
  ctx.events.length = 0;
});

const file = (name: string) => ctx.storage.bucket().file(name);
const inMinutes = (m: number) => Date.now() + m * 60_000;

describe("write signed URLs", () => {
  test("a browser on another origin: preflight, then PUT with the signed Content-Type", async () => {
    const [url] = await file("up/photo.png").getSignedUrl({ version: "v4", action: "write", expires: inMinutes(5), contentType: "image/png" });
    const pre = await fetch(url, {
      method: "OPTIONS",
      headers: { origin: ORIGIN, "access-control-request-method": "PUT", "access-control-request-headers": "content-type,x-goog-meta-owner" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(pre.headers.get("access-control-allow-methods")).toContain("PUT");
    expect(pre.headers.get("access-control-allow-headers")).toBe("content-type,x-goog-meta-owner");
    const res = await fetch(url, { method: "PUT", headers: { origin: ORIGIN, "content-type": "image/png", "x-goog-meta-owner": "ana" }, body: "png bytes" });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const [md] = await file("up/photo.png").getMetadata();
    expect(md.contentType).toBe("image/png");
    expect(md.metadata).toEqual({ owner: "ana" });
    expect(md.crc32c).toBe(crc32cToBase64(crc32c(new TextEncoder().encode("png bytes"))));
    expect(ctx.events.map((e) => e.kind)).toEqual(["storage.object.finalized"]);
    // Other origins get no CORS grant.
    const other = await fetch(url, { method: "OPTIONS", headers: { origin: "http://evil.localhost", "access-control-request-method": "PUT" } });
    expect(other.status).toBe(403);
  });

  test("a different Content-Type than the signed one is refused, as is a read or delete with a write URL", async () => {
    const [url] = await file("up/doc.pdf").getSignedUrl({ action: "write", expires: inMinutes(5), contentType: "application/pdf" });
    expect((await fetch(url, { method: "PUT", headers: { "content-type": "text/html" }, body: "<script>" })).status).toBe(403);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(403);
    expect((await file("up/doc.pdf").exists())[0]).toBe(false);
  });

  test("the URL expires", async () => {
    const [url] = await file("up/late.txt").getSignedUrl({ action: "write", expires: Date.now() + 1100 });
    await Bun.sleep(2100);
    const res = await fetch(url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "late" });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("storage/unauthorized");
    expect((await file("up/late.txt").exists())[0]).toBe(false);
  });

  test("a tampered URL is refused; past and over-7-day expiries are refused at signing", async () => {
    const [url] = await file("up/a.txt").getSignedUrl({ action: "write", expires: inMinutes(5) });
    const forged = url.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect((await fetch(forged, { method: "PUT", body: "x" })).status).toBe(403);
    expect(((await file("x").getSignedUrl({ action: "write", expires: Date.now() - 1000 }).catch((e) => e)) as any).code).toBe(400);
    expect(((await file("x").getSignedUrl({ action: "write", expires: inMinutes(8 * 24 * 60) }).catch((e) => e)) as any).code).toBe(400);
  });

  test("delete URLs delete once, then answer 404", async () => {
    await file("up/gone.txt").save("bye");
    const [url] = await file("up/gone.txt").getSignedUrl({ action: "delete", expires: inMinutes(5) });
    expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(403);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(204);
    expect((await file("up/gone.txt").exists())[0]).toBe(false);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(404);
    expect(ctx.events.map((e) => e.kind)).toEqual(["storage.object.finalized", "storage.object.deleted"]);
  });
});

describe("resumable signed URLs", () => {
  test("POST x-goog-resumable: start answers 201 with a Location session; chunks PUT there", async () => {
    const data = new Uint8Array(700_000).map((_, i) => (i * 7) & 0xff);
    const [url] = await file("big/v.mp4").getSignedUrl({ action: "resumable", expires: inMinutes(5), contentType: "video/mp4" });
    expect((await fetch(url, { method: "POST", headers: { "content-type": "video/mp4" } })).status).toBe(400);
    const start = await fetch(url, {
      method: "POST",
      headers: { origin: ORIGIN, "x-goog-resumable": "start", "content-type": "video/mp4", "x-upload-content-length": String(data.byteLength), "x-goog-meta-take": "2" },
    });
    expect(start.status).toBe(201);
    expect(start.headers.get("access-control-expose-headers")).toContain("Location");
    const session = start.headers.get("location")!;
    expect(session).toStartWith(`http://127.0.0.1:${ctx.api.port}/storage/session?u=`);
    let res = await fetch(session, { method: "PUT", headers: { "content-range": `bytes 0-262143/${data.byteLength}` }, body: data.subarray(0, 262144) });
    expect(res.status).toBe(308);
    expect(res.headers.get("range")).toBe("bytes=0-262143");
    res = await fetch(session, { method: "PUT", headers: { "content-range": `bytes 262144-${data.byteLength - 1}/${data.byteLength}` }, body: data.subarray(262144) });
    expect(res.status).toBe(200);
    const [md] = await file("big/v.mp4").getMetadata();
    expect(md.size).toBe(String(data.byteLength));
    expect(md.contentType).toBe("video/mp4");
    expect(md.metadata).toEqual({ take: "2" });
    expect(md.crc32c).toBe(crc32cToBase64(crc32c(data)));
  });

  test("a signed Content-Type mismatch is refused at start", async () => {
    const [url] = await file("big/w.mp4").getSignedUrl({ action: "resumable", expires: inMinutes(5), contentType: "video/mp4" });
    const res = await fetch(url, { method: "POST", headers: { "x-goog-resumable": "start", "content-type": "text/html" } });
    expect(res.status).toBe(403);
  });

  test("the @google-cloud/storage shaped flow: a write URL from the admin API works with plain fetch and no auth", async () => {
    const [url] = await file("plain.txt").getSignedUrl({ action: "write", expires: inMinutes(1) });
    expect((await fetch(url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hi" })).status).toBe(200);
    expect(text((await file("plain.txt").download())[0])).toBe("hi");
  });
});
