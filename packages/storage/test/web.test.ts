// Browser facade + storage handler, end to end over HTTP on 127.0.0.1, with the fs adapter as the backend.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage, type Storage } from "../src/admin";
import { createStorageHandler, downloadUrlSigner } from "../src/server";
import { signUploadToken } from "../src/signing";
import {
  child,
  configureStorageWeb,
  deleteObject,
  getDownloadURL,
  getStorage,
  publicUrlForGoogleUrl,
  ref,
  StorageError,
  uploadBytes,
  uploadBytesResumable,
  uploadString,
  type UploadTaskSnapshot,
} from "../src/web";
import { keysUnder, serveFsAdapter, TEST_DOWNLOAD_SECRET, TEST_UPLOAD_SECRET, text, tmpDir } from "./helpers";

const SECRET = TEST_UPLOAD_SECRET;
const app = { options: { storageBucket: "media" } }; // leak-scan:allow synthetic bucket name in a test fixture

/** mode "public": a static server fronts the fs root. mode "signed": no public URL, downloads go through the handler. */
function withMode(mode: "public" | "signed") {
  const ctx: {
    t: ReturnType<typeof tmpDir>;
    fsa: FsAdapter;
    cdn: ReturnType<typeof serveFsAdapter>;
    api: ReturnType<typeof Bun.serve>;
    endpoint: string;
    storage: Storage;
    token: string;
  } = {} as any;
  beforeAll(() => {
    ctx.t = tmpDir();
    ctx.fsa = new FsAdapter({ root: ctx.t.dir });
    ctx.cdn = serveFsAdapter(ctx.fsa);
    let storage: Storage | undefined;
    const handler = createStorageHandler({
      secret: SECRET,
      downloadSecret: TEST_DOWNLOAD_SECRET,
      maxBytes: 1024,
      storage: { bucket: (n?: string) => storage!.bucket(n) } as Storage,
      authorize: async ({ request, action, path }) => {
        if (request.headers.get("authorization") !== "Bearer good-user") return false;
        if (action === "upload") return path.startsWith("widgets/") ? { maxBytes: 512 } : false;
        return true;
      },
    });
    ctx.api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
    ctx.endpoint = `http://127.0.0.1:${ctx.api.port}/storage`;
    storage = ctx.storage = createStorage({
      adapter: ctx.fsa,
      defaultBucket: "my-app.appspot.com",
      blockedBuckets: ["backups"],
      ...(mode === "public" ? { publicBaseUrl: ctx.cdn.origin } : { urlSigner: downloadUrlSigner({ baseUrl: ctx.endpoint, secret: TEST_DOWNLOAD_SECRET }) }),
    });
    ctx.token = "good-user";
    configureStorageWeb({
      endpoint: ctx.endpoint,
      getAuthToken: () => ctx.token,
      defaultBucket: "my-app.appspot.com",
      ...(mode === "public" ? { publicBaseUrl: ctx.cdn.origin, migratedBuckets: ["assets", "media"] } : {}),
    });
  });
  afterAll(() => {
    ctx.api.stop(true);
    ctx.cdn.stop();
    ctx.t.cleanup();
    configureStorageWeb(null);
  });
  beforeEach(async () => {
    for (const k of await keysUnder(ctx.fsa)) await ctx.fsa.delete(k);
    ctx.token = "good-user";
  });
  return ctx;
}

describe("web facade + handler, public backend", () => {
  const ctx = withMode("public");

  test("uploadBytes stores under <bucket>/ and getDownloadURL serves it from the public URL", async () => {
    const r = ref(getStorage(app), "widgets/agent1/uploads/1.png");
    const res = await uploadBytes(r, new Uint8Array([1, 2, 3]), { contentType: "image/png" });
    expect(res.ref).toBe(r);
    expect(res.metadata.size).toBe(3);
    expect(res.metadata.fullPath).toBe("widgets/agent1/uploads/1.png");
    expect(res.metadata.contentType).toBe("image/png");
    expect((await ctx.fsa.head("media/widgets/agent1/uploads/1.png"))!.contentType).toBe("image/png");
    const url = await getDownloadURL(r);
    expect(url).toBe(`${ctx.cdn.origin}/media/widgets/agent1/uploads/1.png`);
    expect([...new Uint8Array(await (await fetch(url)).arrayBuffer())]).toEqual([1, 2, 3]);
  });

  test("uploadBytesResumable with a Blob: observers, snapshot, thenable", async () => {
    const r = ref(getStorage(app), "widgets/a/doc.pdf");
    const task = uploadBytesResumable(r, new Blob(["%PDF-1.4"], { type: "application/pdf" }));
    const states: string[] = [];
    let completed = false;
    task.on(
      "state_changed",
      (s: UploadTaskSnapshot) => states.push(s.state),
      (e) => {
        throw e;
      },
      () => {
        completed = true;
      }
    );
    const snap = await task;
    expect(snap.state).toBe("success");
    expect(snap.bytesTransferred).toBe(8);
    expect(task.snapshot.totalBytes).toBe(8);
    // Firebase semantics: `next` sees running (at subscribe time, then on progress), success goes to `complete` only.
    expect(states).toEqual(["running", "running"]);
    expect(completed).toBe(true);
    expect((await ctx.fsa.head("media/widgets/a/doc.pdf"))!.contentType).toBe("application/pdf");
    expect(await getDownloadURL(snap.ref)).toContain("/media/widgets/a/doc.pdf");
    const late = await new Promise<string>((resolve) => task.on("state_changed", { complete: () => resolve("done") }));
    expect(late).toBe("done");
    expect(task.pause()).toBe(false);
  });

  test("getStorage returns one instance per app and bucket", () => {
    const s = getStorage(app);
    expect(getStorage(app)).toBe(s);
    expect(getStorage(app, "gs://other-bucket")).not.toBe(s);
    expect(getStorage(app, "gs://other-bucket")).toBe(getStorage(app, "gs://other-bucket"));
    expect(getStorage({ options: { storageBucket: s.bucket } })).not.toBe(s);
  });

  test("an observer hears 'running' as soon as it subscribes, before any byte is sent", async () => {
    const task = uploadBytesResumable(ref(getStorage(app), "widgets/a/early.bin"), new Uint8Array(300));
    const first = await new Promise<UploadTaskSnapshot>((resolve) => {
      const off = task.on("state_changed", (s) => {
        off();
        resolve(s);
      });
    });
    expect(first.state).toBe("running");
    expect(first.bytesTransferred).toBe(0);
    expect(first.totalBytes).toBe(300);
    await task;
  });

  test("XHR path reports upload progress", async () => {
    const progress: number[] = [];
    class FakeXHR {
      upload: any = {};
      status = 0;
      responseText = "";
      onload: any;
      onerror: any;
      onabort: any;
      private method = "";
      private url = "";
      private headers: Record<string, string> = {};
      open(m: string, u: string) {
        this.method = m;
        this.url = u;
      }
      setRequestHeader(k: string, v: string) {
        this.headers[k] = v;
      }
      abort() {
        this.onabort?.();
      }
      send(body: any) {
        this.upload.onprogress?.({ loaded: 2 });
        fetch(this.url, { method: this.method, headers: this.headers, body }).then(
          async (res) => {
            this.upload.onprogress?.({ loaded: 4 });
            this.status = res.status;
            this.responseText = await res.text();
            this.onload?.();
          },
          () => this.onerror?.()
        );
      }
    }
    (globalThis as any).XMLHttpRequest = FakeXHR;
    try {
      const task = uploadBytesResumable(ref(getStorage(app), "widgets/x/p.bin"), new Uint8Array(4));
      task.on("state_changed", (s) => {
        if (s.state === "running") progress.push(s.bytesTransferred);
      });
      await task;
      // The observer gets the current state when it subscribes (0), then XHR progress.
      expect(progress).toEqual([0, 2, 4]);
    } finally {
      delete (globalThis as any).XMLHttpRequest;
    }
  });

  test("uploadString data_url carries the content type; custom metadata is stored", async () => {
    await uploadString(ref(getStorage(app), "widgets/s/hello.txt"), "data:text/plain;base64,aGVsbG8=", "data_url", { customMetadata: { owner: "u1" } });
    const got = await ctx.fsa.get("media/widgets/s/hello.txt");
    expect(text(got!.body)).toBe("hello");
    expect(got!.info.contentType).toBe("text/plain");
    expect(got!.info.metadata).toEqual({ owner: "u1" });
    await uploadString(ref(getStorage(app), "widgets/s/raw.txt"), "raw text");
    expect(text((await ctx.fsa.get("media/widgets/s/raw.txt"))!.body)).toBe("raw text");
  });

  test("denied uploads reject with storage/unauthorized (rejection and observer)", async () => {
    ctx.token = "someone-else";
    const task = uploadBytesResumable(ref(getStorage(app), "widgets/a/x.png"), new Uint8Array(1));
    const observed = new Promise((resolve) => task.on("state_changed", null, resolve));
    const err: any = await task.then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(StorageError);
    expect(err.code).toBe("storage/unauthorized");
    expect(err.status).toBe(403);
    expect(((await observed) as any).code).toBe("storage/unauthorized");
    expect(task.snapshot.state).toBe("error");
    ctx.token = "good-user";
    const outside: any = await uploadBytes(ref(getStorage(app), "kb/x.png"), new Uint8Array(1)).catch((e) => e);
    expect(outside.code).toBe("storage/unauthorized");
    expect(await keysUnder(ctx.fsa)).toEqual([]);
  });

  test("files over the authorised size are refused before any bytes move", async () => {
    const err: any = await uploadBytes(ref(getStorage(app), "widgets/a/big.bin"), new Uint8Array(600)).catch((e) => e);
    expect(err.code).toBe("storage/quota-exceeded");
    expect(await keysUnder(ctx.fsa)).toEqual([]);
  });

  test("upload route rejects tampered tokens, wrong content type and bodies over the signed size", async () => {
    const origin = new URL(ctx.endpoint).origin;
    const exp = Math.floor(Date.now() / 1000) + 60;
    const good = signUploadToken(SECRET, { b: "media", p: "widgets/t/1.txt", ct: "text/plain", max: 4, sz: 4, n: "n-good", exp });
    const forged = signUploadToken("another-secret-another-secret-another-secret", { b: "media", p: "static/bundle.js", ct: "", max: 99, sz: 1, n: "n-forged", exp });
    const expired = signUploadToken(SECRET, { b: "media", p: "widgets/t/2.txt", ct: "", max: 4, sz: 1, n: "n-expired", exp: exp - 120 });
    const legacy = signUploadToken(SECRET, { b: "media", p: "widgets/t/3.txt", ct: "", max: 4, exp }); // no id / exact size
    const put = (t: string, body: string, ct = "text/plain") => fetch(`${origin}/storage/upload?t=${encodeURIComponent(t)}`, { method: "PUT", headers: { "content-type": ct }, body });
    expect((await put(forged, "x")).status).toBe(403);
    expect((await put(expired, "x")).status).toBe(403);
    expect((await put(legacy, "x")).status).toBe(403);
    expect((await put(good, "x", "image/png")).status).toBe(400);
    expect((await put(good, "too long body")).status).toBe(413);
    expect(await keysUnder(ctx.fsa)).toEqual([]);
    const ok = await put(good, "four");
    expect(ok.status).toBe(200);
    expect((await ok.json()).downloadUrl).toContain("/media/widgets/t/1.txt");
  });

  test("handler refuses blocked buckets and bad paths", async () => {
    const r1: any = await uploadBytes(ref(getStorage(app, "gs://backups"), "widgets/b.json"), new Uint8Array(1)).catch((e) => e);
    expect(r1.code).toBe("storage/unauthorized");
    const res = await fetch(`${ctx.endpoint}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer good-user", "content-type": "application/json" },
      body: JSON.stringify({ bucket: "media", path: "widgets/../static/x.js", size: 1 }),
    });
    expect(res.status).toBe(400);
  });

  test("deleteObject removes the object; deleting again is storage/object-not-found", async () => {
    const r = ref(getStorage(app), "widgets/d/1.txt");
    await uploadString(r, "bye");
    await deleteObject(r);
    expect(await keysUnder(ctx.fsa)).toEqual([]);
    const err: any = await deleteObject(r).catch((e) => e);
    expect(err.code).toBe("storage/object-not-found");
  });

  test("cancel() rejects with storage/canceled", async () => {
    const task = uploadBytesResumable(ref(getStorage(app), "widgets/c/1.bin"), new Uint8Array(10));
    expect(task.cancel()).toBe(true);
    const err: any = await task.catch((e) => e);
    expect(err.code).toBe("storage/canceled");
    expect(task.snapshot.state).toBe("canceled");
  });

  test("ref() forms: path, child, parent, root, gs://, firebasestorage URL, our own public URL", () => {
    const storage = getStorage(app);
    expect(storage.bucket).toBe("media");
    const r = ref(storage, "/a//b/c.png");
    expect(r.fullPath).toBe("a/b/c.png");
    expect(r.name).toBe("c.png");
    expect(r.parent!.fullPath).toBe("a/b");
    expect(r.root.fullPath).toBe("");
    expect(child(r.parent!, "d.png").fullPath).toBe("a/b/d.png");
    expect(ref(r).fullPath).toBe("a/b/c.png");
    expect(r.toString()).toBe("gs://media/a/b/c.png");
    const g = ref(storage, "gs://my-app.appspot.com/x/y.png");
    expect([g.bucket, g.fullPath]).toEqual(["my-app.appspot.com", "x/y.png"]);
    const f = ref(storage, "https://firebasestorage.googleapis.com/v0/b/media/o/widgets%2Fa%2Fb%20c.png?alt=media&token=abc");
    expect([f.bucket, f.fullPath]).toEqual(["media", "widgets/a/b c.png"]);
    const c = ref(storage, `${ctx.cdn.origin}/my-app.appspot.com/p/q%20r.png`);
    expect([c.bucket, c.fullPath]).toEqual(["my-app.appspot.com", "p/q r.png"]);
    expect(() => ref(storage, "https://example.com/nope.png")).toThrow(StorageError);
    expect(getStorage({ options: {} }).bucket).toBe("my-app.appspot.com");
    expect(getStorage(app, "gs://(default)").bucket).toBe("my-app.appspot.com");
  });

  test("root reference operations are refused", async () => {
    const root = ref(getStorage(app));
    // Synchronous throws, like the Firebase SDK's argument checks.
    for (const call of [() => uploadBytes(root, new Uint8Array(1)), () => getDownloadURL(root), () => deleteObject(root)]) {
      expect(call).toThrow(expect.objectContaining({ code: "storage/invalid-root-operation" }));
    }
  });

  test("publicUrlForGoogleUrl maps stored links of migrated buckets, leaves everything else", () => {
    const stored = "https://firebasestorage.googleapis.com/v0/b/assets/o/clients%2Fabc%2Flogo%20v2.png?alt=media&token=t-1";
    expect(publicUrlForGoogleUrl(stored)).toBe(`${ctx.cdn.origin}/assets/clients/abc/logo%20v2.png`);
    expect(publicUrlForGoogleUrl("https://storage.googleapis.com/assets/clients/abc/logo.png")).toBe(`${ctx.cdn.origin}/assets/clients/abc/logo.png`);
    for (const u of [
      "",
      "https://cdn.example.com/logo.png",
      "https://firebasestorage.googleapis.com/v0/b/someone-else.appspot.com/o/logo.png?alt=media",
      "gs://assets/clients/abc/logo.png",
    ]) {
      expect(publicUrlForGoogleUrl(u)).toBe(u);
    }
  });
});

describe("web facade + handler, no public URL (downloads through the handler's token route)", () => {
  const ctx = withMode("signed");

  test("download URLs come from the server, are signed, and work", async () => {
    const r = ref(getStorage(app), "widgets/p/1.txt");
    const res = await uploadString(r, "private");
    expect(res.metadata.size).toBe(7);
    const cached = await getDownloadURL(r);
    expect(cached.startsWith(`${ctx.endpoint}/download?t=`)).toBe(true);
    expect(await (await fetch(cached)).text()).toBe("private");
    // an object written elsewhere: URL via POST /storage/url
    await ctx.storage.bucket("media").file("other/2.txt").save("two");
    const url = await getDownloadURL(ref(getStorage(app), "other/2.txt"));
    expect(await (await fetch(url)).text()).toBe("two");
    // the handler URL parses back to a ref
    const back = ref(getStorage(app), url);
    expect([back.bucket, back.fullPath]).toEqual(["media", "other/2.txt"]);
    const missing: any = await getDownloadURL(ref(getStorage(app), "other/none.txt")).catch((e) => e);
    expect(missing.code).toBe("storage/object-not-found");
  });

  test("download route: Range, HEAD, safe headers, tampered and expired tokens", async () => {
    await ctx.storage.bucket("media").file("page.html").save("<script>alert(1)</script>", { contentType: "text/html" });
    const [url] = await ctx.storage.bucket("media").file("page.html").getSignedUrl({ action: "read", expires: Date.now() + 60_000 });
    const full = await fetch(url);
    expect(full.headers.get("x-content-type-options")).toBe("nosniff");
    expect(full.headers.get("content-security-policy")).toContain("sandbox");
    expect(await full.text()).toBe("<script>alert(1)</script>");
    const part = await fetch(url, { headers: { range: "bytes=1-6" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 1-6/25");
    expect(await part.text()).toBe("script");
    expect((await fetch(url, { headers: { range: "bytes=-1" } })).status).toBe(206);
    expect((await fetch(url, { headers: { range: "bytes=99-" } })).status).toBe(416);
    const head = await fetch(url, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe("25");
    const t = new URL(url).searchParams.get("t")!;
    expect((await fetch(`${ctx.endpoint}/download?t=${encodeURIComponent(t.slice(0, -2) + "xx")}`)).status).toBe(403);
    const [old] = await ctx.storage.bucket("media").file("page.html").getSignedUrl({ action: "read", expires: Date.now() - 1000 });
    expect((await fetch(old)).status).toBe(403);
    // An upload token never works as a download token.
    const up = signUploadToken(SECRET, { b: "media", p: "page.html", ct: "", max: 1, exp: Math.floor(Date.now() / 1000) + 60 });
    expect((await fetch(`${ctx.endpoint}/download?t=${encodeURIComponent(up)}`)).status).toBe(403);
  });
});
