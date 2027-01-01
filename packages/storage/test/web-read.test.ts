// Browser list / listAll / getMetadata / updateMetadata / getBytes / getBlob / getStream against the handler over
// HTTP on 127.0.0.1 (fs adapter), and getStorage(app) with an app from @cinderdb/web/app.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage, type Storage } from "../src/admin";
import { createStorageHandler, type AuthorizeContext } from "../src/server";
import {
  configureStorageWeb,
  getBlob,
  getBytes,
  getMetadata,
  getStorage,
  getStream,
  list,
  listAll,
  ref,
  updateMetadata,
  uploadBytesResumable,
  uploadString,
} from "../src/web";
import { keysUnder, TEST_UPLOAD_SECRET, tmpDir } from "./helpers";

const BUCKET = "demo-project.appspot.com"; // leak-scan:allow synthetic bucket name in a test fixture

let t: ReturnType<typeof tmpDir>;
let fsa: FsAdapter;
let server: ReturnType<typeof Bun.serve>;
let endpoint: string;
let storage: Storage;
const calls: AuthorizeContext[] = [];
let token = "good-user";

beforeAll(() => {
  t = tmpDir();
  fsa = new FsAdapter({ root: t.dir });
  storage = createStorage({ adapter: fsa, defaultBucket: BUCKET });
  const handler = createStorageHandler({
    secret: TEST_UPLOAD_SECRET,
    storage,
    authorize: async (ctx) => {
      calls.push(ctx);
      if (ctx.request.headers.get("authorization") !== "Bearer good-user") return false;
      if (ctx.action === "list") return !ctx.path.startsWith("secret");
      if (ctx.action === "update") return ctx.path.startsWith("docs/") ? (ctx.contentType === "text/html" && ctx.path.endsWith("trusted.html") ? { allowAnyContentType: true } : true) : false;
      return true;
    },
  });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  endpoint = `http://127.0.0.1:${server.port}/storage`;
});
afterAll(() => {
  server.stop(true);
  t.cleanup();
  configureStorageWeb(null);
});
beforeEach(async () => {
  for (const k of await keysUnder(fsa)) await fsa.delete(k);
  calls.length = 0;
  token = "good-user";
  configureStorageWeb({ endpoint, getAuthToken: () => token, defaultBucket: BUCKET });
});

/** Error code of a call; a thunk also catches synchronous throws (argument errors, as in the Firebase SDK). */
async function codeOf(p: Promise<unknown> | (() => Promise<unknown>)) {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

async function put(path: string, body: string, contentType = "text/plain") {
  await storage.bucket().file(path).save(body, { contentType });
}

describe("list and listAll", () => {
  test("one folder level: items and prefixes as references, with pages", async () => {
    await Promise.all([put("docs/a.txt", "a"), put("docs/b.txt", "b"), put("docs/c.txt", "c"), put("docs/sub/d.txt", "d"), put("docs/sub/deeper/e.txt", "e"), put("top.txt", "t")]);
    const root = ref(getStorage());
    const all = await listAll(ref(root, "docs"));
    expect(all.items.map((r) => r.fullPath)).toEqual(["docs/a.txt", "docs/b.txt", "docs/c.txt"]);
    expect(all.prefixes.map((r) => r.fullPath)).toEqual(["docs/sub"]);
    expect(all.items[0].bucket).toBe(BUCKET);
    expect(all.items[0].name).toBe("a.txt");

    const top = await listAll(root);
    expect(top.items.map((r) => r.fullPath)).toEqual(["top.txt"]);
    expect(top.prefixes.map((r) => r.fullPath)).toEqual(["docs"]);

    const first = await list(ref(root, "docs"), { maxResults: 2 });
    // maxResults counts objects; the page's folders come on top of them.
    expect(first.items.length).toBe(2);
    expect(first.nextPageToken).toBeString();
    const seen = [...first.items.map((r) => r.fullPath)];
    let pageToken = first.nextPageToken;
    while (pageToken) {
      const page = await list(ref(root, "docs"), { maxResults: 2, pageToken });
      seen.push(...page.items.map((r) => r.fullPath));
      pageToken = page.nextPageToken;
    }
    expect(seen).toEqual(["docs/a.txt", "docs/b.txt", "docs/c.txt"]);
    expect((await listAll(ref(root, "nothing-here"))).items).toEqual([]);
  });

  test("authorize sees action 'list' with the folder; refusals and bad arguments get Firebase codes", async () => {
    await put("secret/x.txt", "x");
    const root = ref(getStorage());
    await listAll(ref(root, "docs/sub"));
    expect(calls.at(-1)).toMatchObject({ action: "list", path: "docs/sub", bucket: BUCKET });
    expect(await codeOf(listAll(ref(root, "secret")))).toBe("storage/unauthorized");
    token = "bad";
    expect(await codeOf(list(root))).toBe("storage/unauthorized");
    expect(await codeOf(() => list(root, { maxResults: 0 }))).toBe("storage/invalid-argument");
    expect(await codeOf(() => list(root, { maxResults: 1001 }))).toBe("storage/invalid-argument");
  });
});

describe("getMetadata and updateMetadata", () => {
  test("getMetadata returns Firebase-shaped metadata; missing objects and the root are errors", async () => {
    await storage.bucket().file("docs/m.txt").save("hello", { contentType: "text/plain", metadata: { cacheControl: "max-age=60", metadata: { owner: "u1" } } });
    const md = await getMetadata(ref(getStorage(), "docs/m.txt"));
    expect(md).toMatchObject({ bucket: BUCKET, fullPath: "docs/m.txt", name: "m.txt", size: 5, contentType: "text/plain", cacheControl: "max-age=60", customMetadata: { owner: "u1" } });
    expect(Date.parse(md.timeCreated)).toBeGreaterThan(0);
    expect(calls.at(-1)?.action).toBe("read");
    expect(await codeOf(getMetadata(ref(getStorage(), "docs/missing.txt")))).toBe("storage/object-not-found");
    expect(await codeOf(() => getMetadata(ref(getStorage())))).toBe("storage/invalid-root-operation");
  });

  test("updateMetadata merges custom metadata, null removes, and the action is 'update'", async () => {
    await storage.bucket().file("docs/u.txt").save("x", { contentType: "text/plain", metadata: { metadata: { a: "1", b: "2" } } });
    const r = ref(getStorage(), "docs/u.txt");
    const md = await updateMetadata(r, { cacheControl: "public, max-age=300", customMetadata: { b: null, c: "3" } });
    expect(md.customMetadata).toEqual({ a: "1", c: "3" });
    expect(md.cacheControl).toBe("public, max-age=300");
    expect(md.contentType).toBe("text/plain");
    expect(calls.at(-1)).toMatchObject({ action: "update", path: "docs/u.txt" });
    expect((await getMetadata(r)).customMetadata).toEqual({ a: "1", c: "3" });
    // contentEncoding and contentLanguage are settable now; null clears them again.
    const withLang = await updateMetadata(r, { contentLanguage: "en", contentEncoding: "identity" });
    expect(withLang.contentLanguage).toBe("en");
    expect(withLang.contentEncoding).toBe("identity");
    expect(Number(withLang.metageneration)).toBeGreaterThan(1);
    expect((await updateMetadata(r, { contentLanguage: null })).contentLanguage).toBeUndefined();
    expect(await codeOf(updateMetadata(r, { customMetadata: { "bad key": "x" } }))).toBe("storage/invalid-argument");
    await put("other/u.txt", "x");
    expect(await codeOf(updateMetadata(ref(getStorage(), "other/u.txt"), { cacheControl: "no-cache" }))).toBe("storage/unauthorized");
    expect(await codeOf(updateMetadata(ref(getStorage(), "docs/missing.txt"), { cacheControl: "no-cache" }))).toBe("storage/object-not-found");
  });

  test("the content type policy applies: a page type stays download-only, whatever disposition is asked", async () => {
    await put("docs/page.txt", "<script>alert(1)</script>");
    const r = ref(getStorage(), "docs/page.txt");
    const md = await updateMetadata(r, { contentType: "text/html", contentDisposition: "inline" });
    expect(md.contentType).toBe("text/html");
    expect(md.contentDisposition).toStartWith("attachment");
    // An inline type keeps the disposition the app asks for.
    await put("docs/pic.png", "png", "image/png");
    expect((await updateMetadata(ref(getStorage(), "docs/pic.png"), { contentDisposition: 'inline; filename="p.png"' })).contentDisposition).toBe('inline; filename="p.png"');
    // allowAnyContentType from authorize, for a type it saw.
    await put("docs/trusted.html", "<p>ok</p>");
    const trusted = await updateMetadata(ref(getStorage(), "docs/trusted.html"), { contentType: "text/html" });
    // No stored disposition: reported as Firebase reports an unset one.
    expect(trusted.contentDisposition).toBe("inline");
  });
});

describe("getBytes, getBlob and getStream", () => {
  test("bytes of the object, truncated to maxDownloadSizeBytes", async () => {
    await put("docs/bytes.txt", "0123456789");
    const r = ref(getStorage(), "docs/bytes.txt");
    expect(new TextDecoder().decode(await getBytes(r))).toBe("0123456789");
    expect(new TextDecoder().decode(await getBytes(r, 4))).toBe("0123");
    expect((await getBytes(r, 0)).byteLength).toBe(0);
    const blob = await getBlob(r);
    expect(blob.type).toStartWith("text/plain");
    expect(await blob.text()).toBe("0123456789");
    const stream = await getStream(r, 3);
    expect(await new Response(stream).text()).toBe("012");
    expect(await codeOf(getBytes(ref(getStorage(), "docs/missing.txt")))).toBe("storage/object-not-found");
    token = "bad";
    expect(await codeOf(getBytes(r))).toBe("storage/unauthorized");
  });

  test("a Blob of a type outside the inline list is application/octet-stream", async () => {
    await put("docs/evil.html", "<script>alert(1)</script>", "text/html");
    const blob = await getBlob(ref(getStorage(), "docs/evil.html"));
    expect(blob.type).toBe("application/octet-stream");
    const res = await fetch(`${endpoint}/bytes`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer good-user" },
      body: JSON.stringify({ bucket: BUCKET, path: "docs/evil.html" }),
    });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toStartWith("attachment");
  });
});

describe("app objects", () => {
  test("getStorage(app) uses options.cinder.storageUrl, options.storageBucket and the app's auth token", async () => {
    configureStorageWeb(null);
    // The shape @cinderdb/web/app's initializeApp returns (the `_cinder` hooks are found by shape).
    const app = {
      name: "storage-app",
      options: { storageBucket: BUCKET, cinder: { storageUrl: endpoint } },
      _cinder: { deleted: false, getToken: async () => "good-user", setTokenSource() {}, onDelete() {} },
    };
    const s = getStorage(app);
    expect(s.bucket).toBe(BUCKET);
    await uploadString(ref(s, "docs/from-app.txt"), "via app");
    expect(new TextDecoder().decode(await getBytes(ref(s, "docs/from-app.txt")))).toBe("via app");
    expect((await listAll(ref(s, "docs"))).items.map((r) => r.name)).toEqual(["from-app.txt"]);
    // Without the app's URL and without configureStorageWeb, nothing to talk to.
    expect(await codeOf(getBytes(ref(getStorage({ options: { storageBucket: BUCKET } }), "docs/from-app.txt")))).toBe("storage/no-default-bucket");
  });
});

describe("what authorize sees (request.resource in storage rules)", () => {
  test("uploads: content type, size, custom metadata and the header fields; resumable sessions at start", async () => {
    await uploadString(ref(getStorage(), "docs/a.txt"), "hello", "raw", { contentType: "text/plain", customMetadata: { owner: "u1" }, cacheControl: "no-cache", contentLanguage: "de" });
    expect(calls.at(-1)).toMatchObject({
      action: "upload",
      path: "docs/a.txt",
      contentType: "text/plain",
      size: 5,
      customMetadata: { owner: "u1" },
      cacheControl: "no-cache",
      contentLanguage: "de",
    });
    await uploadString(ref(getStorage(), "docs/b.txt"), "x", "raw", { contentType: "text/plain" });
    expect(calls.at(-1)?.customMetadata).toEqual({});
    calls.length = 0;
    await uploadBytesResumable(ref(getStorage(), "docs/big.bin"), new Uint8Array(300_000), { customMetadata: { take: "2" } });
    // One decision, at session start; the chunks carry only the session token.
    expect(calls.map((c) => c.action)).toEqual(["upload"]);
    expect(calls[0]).toMatchObject({ size: 300_000, customMetadata: { take: "2" } });
  });

  test("metadata updates: the requested custom metadata changes ({} when none), null removals included", async () => {
    await storage.bucket().file("docs/u.txt").save("x", { contentType: "text/plain", metadata: { metadata: { a: "1" } } });
    await updateMetadata(ref(getStorage(), "docs/u.txt"), { customMetadata: { a: null, b: "2" }, contentLanguage: null });
    expect(calls.at(-1)).toMatchObject({ action: "update", customMetadata: { a: null, b: "2" }, contentLanguage: null });
    await updateMetadata(ref(getStorage(), "docs/u.txt"), { cacheControl: "no-cache" });
    expect(calls.at(-1)).toMatchObject({ action: "update", customMetadata: {}, cacheControl: "no-cache" });
  });
});
