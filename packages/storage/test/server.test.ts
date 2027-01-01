// The upload context: what the authorizer returns for a sign request is signed into the upload token and handed to
// runUpload around the storage write (e.g. to run the write as the signer's tenant).
import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { MemoryAdapter } from "../src/adapters/memory";
import { createStorage } from "../src/admin";
import { createStorageHandler, downloadUrlSigner } from "../src/server";
import { verifyUploadToken } from "../src/signing";
import { TEST_UPLOAD_SECRET } from "./helpers";

const SECRET = TEST_UPLOAD_SECRET;

describe("upload context", () => {
  const adapter = new MemoryAdapter();
  const storage = createStorage({ adapter, defaultBucket: "media" });
  const als = new AsyncLocalStorage<string | undefined>();
  const seenDuringWrite: Array<string | undefined> = [];

  function handler() {
    return createStorageHandler({
      secret: SECRET,
      storage,
      authorize: async ({ request, action }) => (action === "upload" ? { context: request.headers.get("x-tenant") || undefined } : true),
      runUpload: (context, write) =>
        als.run(context, async () => {
          seenDuringWrite.push(als.getStore());
          return write();
        }),
    });
  }

  async function sign(h: ReturnType<typeof handler>, tenant?: string) {
    const res = await h(
      new Request("http://x/storage/sign", {
        method: "POST",
        headers: { "content-type": "application/json", ...(tenant ? { "x-tenant": tenant } : {}) },
        body: JSON.stringify({ bucket: "media", path: "widgets/a/f.txt", contentType: "text/plain", size: 5 }),
      })
    );
    expect(res.status).toBe(200);
    return (await res.json()).uploadUrl as string;
  }

  test("the sign request's context is in the token and wraps the write", async () => {
    const h = handler();
    const uploadUrl = await sign(h, "tenant-0001");
    const token = new URL(uploadUrl, "http://x").searchParams.get("t")!;
    expect(verifyUploadToken(SECRET, token)?.cx).toBe("tenant-0001");
    const res = await h(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" }));
    expect(res.status).toBe(200);
    // No public URL and no signer: the upload still succeeds, with no download URL to hand out.
    expect((await res.json()).downloadUrl).toBeNull();
    expect(seenDuringWrite.at(-1)).toBe("tenant-0001");
    expect(adapter.objects.has("media/widgets/a/f.txt")).toBe(true);
  });

  test("no context: runUpload still runs, with undefined", async () => {
    const h = handler();
    const uploadUrl = await sign(h);
    await h(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" }));
    expect(seenDuringWrite.at(-1)).toBeUndefined();
  });

  test("a token whose context was edited fails verification", async () => {
    const h = handler();
    const uploadUrl = await sign(h, "tenant-0001");
    const token = new URL(uploadUrl, "http://x").searchParams.get("t")!;
    const [body, sig] = token.split(".");
    const payload = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"));
    payload.cx = "tenant-9999";
    const forged = `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
    const res = await h(new Request(`http://x/storage/upload?t=${encodeURIComponent(forged)}`, { method: "PUT", body: "hello" }));
    expect(res.status).toBe(403);
  });
});

describe("handler configuration", () => {
  test("short secrets and a shared upload/download secret are refused; /download is off without downloadSecret", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter() });
    expect(() => createStorageHandler({ secret: "short", authorize: async () => true })).toThrow(/32/);
    expect(() => createStorageHandler({ secret: SECRET, downloadSecret: SECRET, authorize: async () => true })).toThrow(/different/);
    expect(() => downloadUrlSigner({ baseUrl: "http://x", secret: "short" })).toThrow(/32/);
    const h = createStorageHandler({ secret: SECRET, storage, authorize: async () => true });
    expect((await h(new Request("http://x/storage/download?t=abc"))).status).toBe(404);
    expect((await h(new Request("http://x/storage/nothing"))).status).toBe(404);
  });

  test("authorize throwing denies", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter() });
    const h = createStorageHandler({
      secret: SECRET,
      storage,
      authorize: async () => {
        throw new Error("auth backend down");
      },
    });
    const quiet = console.error;
    console.error = () => undefined;
    const res = await h(
      new Request("http://x/storage/url", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bucket: "media", path: "a" }) })
    ).finally(() => (console.error = quiet));
    expect(res.status).toBe(403);
  });
});
