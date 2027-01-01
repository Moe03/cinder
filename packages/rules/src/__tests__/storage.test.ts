// storage.rules through @cinderdb/storage's real HTTP handler (memory adapter): sign, upload, read, list, update,
// delete, each authorized by createStorageAuthorize().
import { describe, expect, test } from "bun:test";
import { createStorage, MemoryAdapter } from "@cinderdb/storage";
import { createStorageHandler } from "@cinderdb/storage/server";
import { createStorageAuthorize, metadataReader } from "../storage";

const RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /users/{uid}/{file} {
      allow read: if request.auth != null;
      allow create: if request.auth.uid == uid
        && request.resource.size < 1024
        && request.resource.contentType.matches('image/.*');
      allow update: if request.auth.uid == uid && request.resource.contentType.matches('image/.*');
      allow delete: if request.auth.uid == uid || firestore.get(/databases/(default)/documents/admins/$(request.auth.uid)).data.on == true;
    }
    match /meta/{file} {
      allow create: if request.resource.metadata.owner == request.auth.uid;
      allow update: if request.resource.metadata.owner == request.auth.uid && request.resource.metadata.get('locked', 'no') != 'yes';
    }
    match /chunked/{file} {
      allow create: if request.resource.metadata.owner == request.auth.uid && request.resource.size < 2000000;
    }
  }
}`;

const SECRET = "test-secret-for-rules-storage-0123456789";

function setup() {
  const adapter = new MemoryAdapter();
  const storage = createStorage({ adapter, defaultBucket: "media" });
  const docs = new Map<string, Record<string, unknown>>([["admins/root", { on: true }]]);
  const handler = createStorageHandler({
    secret: SECRET,
    storage,
    authorize: createStorageAuthorize(RULES, {
      auth: (req) => {
        const uid = req.headers.get("x-uid");
        return uid ? { uid, claims: { sub: uid } } : null;
      },
      getMetadata: metadataReader(storage),
      firestore: { getDoc: async (p) => docs.get(p) ?? null },
    }),
  });
  const call = (route: string, uid: string | null, body: unknown) =>
    handler(new Request(`http://x/storage${route}`, { method: "POST", headers: { "content-type": "application/json", ...(uid ? { "x-uid": uid } : {}) }, body: JSON.stringify(body) }));
  const upload = async (uid: string | null, path: string, bytes: string, contentType: string, customMetadata?: Record<string, string>) => {
    const signed = await call("/sign", uid, { bucket: "media", path, contentType, size: bytes.length, ...(customMetadata ? { customMetadata } : {}) });
    if (signed.status !== 200) return signed.status;
    const { uploadUrl } = (await signed.json()) as { uploadUrl: string };
    const put = await handler(new Request(`http://x${uploadUrl}`, { method: "PUT", headers: { "content-type": contentType }, body: bytes }));
    return put.status;
  };
  return { adapter, call, upload, handler };
}

describe("storage rules through createStorageHandler", () => {
  test("uploads: owner, size and type", async () => {
    const s = setup();
    expect(await s.upload("alice", "users/alice/a.png", "png!", "image/png")).toBe(200);
    expect(s.adapter.objects.has("media/users/alice/a.png")).toBe(true);
    expect(await s.upload("bob", "users/alice/b.png", "png!", "image/png")).toBe(403);
    expect(await s.upload(null, "users/alice/b.png", "png!", "image/png")).toBe(403);
    expect(await s.upload("alice", "users/alice/c.txt", "text", "text/plain")).toBe(403);
    expect(await s.upload("alice", "users/alice/big.png", "x".repeat(2000), "image/png")).toBe(403);
  });

  test("reads, lists, metadata updates and deletes", async () => {
    const s = setup();
    await s.upload("alice", "users/alice/a.png", "png!", "image/png");
    expect((await s.call("/metadata", "bob", { bucket: "media", path: "users/alice/a.png" })).status).toBe(200);
    expect((await s.call("/metadata", null, { bucket: "media", path: "users/alice/a.png" })).status).toBe(403);
    expect((await s.call("/list", "bob", { bucket: "media", path: "users/alice" })).status).toBe(200);
    expect((await s.call("/list", null, { bucket: "media", path: "users/alice" })).status).toBe(403);
    expect((await s.call("/update-metadata", "alice", { bucket: "media", path: "users/alice/a.png", metadata: { contentType: "image/webp" } })).status).toBe(200);
    expect((await s.call("/update-metadata", "alice", { bucket: "media", path: "users/alice/a.png", metadata: { contentType: "text/html" } })).status).toBe(403);
    expect((await s.call("/delete", "bob", { bucket: "media", path: "users/alice/a.png" })).status).toBe(403);
    expect((await s.call("/delete", "root", { bucket: "media", path: "users/alice/a.png" })).status).toBe(200);
    expect(s.adapter.objects.has("media/users/alice/a.png")).toBe(false);
  });

  test("upload custom metadata reaches request.resource.metadata", async () => {
    const s = setup();
    expect(await s.upload("alice", "meta/x.png", "png!", "image/png", { owner: "alice" })).toBe(200);
    expect(await s.upload("alice", "meta/y.png", "png!", "image/png", { owner: "bob" })).toBe(403);
    // No custom metadata: request.resource.metadata is empty, so .owner is an error and the rule denies.
    expect(await s.upload("alice", "meta/z.png", "png!", "image/png")).toBe(403);
  });

  test("metadata updates: request.resource.metadata is the stored metadata with the requested changes", async () => {
    const s = setup();
    expect(await s.upload("alice", "meta/doc.png", "png!", "image/png", { owner: "alice" })).toBe(200);
    const update = (uid: string, customMetadata: Record<string, string | null>) =>
      s.call("/update-metadata", uid, { bucket: "media", path: "meta/doc.png", metadata: { customMetadata } }).then((r) => r.status);
    expect(await update("alice", { note: "hi" })).toBe(200);
    expect(await update("bob", { note: "hi" })).toBe(403);
    expect(await update("alice", { owner: "bob" })).toBe(403);
    expect(await update("alice", { locked: "yes" })).toBe(403);
    expect(await update("alice", { owner: null })).toBe(403);
  });

  test("a resumable session is authorized at start with its metadata, which the chunks cannot change", async () => {
    const s = setup();
    const start = (uid: string, customMetadata: Record<string, string>) =>
      s.call("/resumable", uid, { bucket: "media", path: "chunked/big.bin", contentType: "application/octet-stream", size: 300000, customMetadata });
    expect((await start("alice", { owner: "bob" })).status).toBe(403);
    const ok = await start("alice", { owner: "alice" });
    expect(ok.status).toBe(200);
    const { sessionUrl } = (await ok.json()) as { sessionUrl: string };
    const bytes = new Uint8Array(300000);
    const put = (from: number, to: number, extra: Record<string, string> = {}) =>
      s.handler(new Request(`http://x${sessionUrl}`, { method: "PUT", headers: { "content-range": `bytes ${from}-${to - 1}/300000`, ...extra }, body: bytes.subarray(from, to) }));
    expect((await put(0, 262144)).status).toBe(308);
    // A metadata header on the last chunk is not how sessions carry metadata: the authorized metadata is stored.
    const last = await put(262144, 300000, { "x-goog-meta-owner": "mallory" });
    expect(last.status).toBe(200);
    expect(((await last.json()) as { customMetadata: Record<string, string> }).customMetadata).toEqual({ owner: "alice" });
  });
});
