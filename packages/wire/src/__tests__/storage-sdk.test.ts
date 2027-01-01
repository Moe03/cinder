// The official firebase/storage web SDK against the Storage emulator (WIRE_STORAGE_EMULATOR_HOST, default
// 127.0.0.1:19998, rules open) and against cinder's Firebase Storage endpoints, both connected with
// connectStorageEmulator. Records must be identical. Then per-user rules through cinder's `authorize` with ID
// tokens from firebase/auth. Skips without Postgres; the parity part skips without the emulator.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import * as fa from "firebase/auth";
import * as fs from "firebase/storage";
import { createStorage } from "@cinderdb/storage";
import { MemoryAdapter } from "@cinderdb/storage/adapters/memory";
import { createFirebaseStorageHandler } from "../firebase-storage";
import { startAuthCinder, type AuthCinder } from "./auth-harness";
import { startCinder } from "./harness";

const ST_EMU = process.env.WIRE_STORAGE_EMULATOR_HOST || "127.0.0.1:19998";
// The emulator answers any request (501 on its root), so reachability is the check.
const stUp = await fetch(`http://${ST_EMU}/`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
if (!stUp) console.warn(`[wire tests] Storage emulator not reachable at ${ST_EMU}: storage parity skipped`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const parityTest = stUp ? test : (T.skip as typeof T);
const BUCKET = "demo-wire.appspot.com";
const UPLOAD_SECRET = "wire-storage-upload-secret-0123456789abcdef";

const view = (m: fs.FullMetadata) => ({
  bucket: m.bucket,
  fullPath: m.fullPath,
  name: m.name,
  size: m.size,
  contentType: m.contentType,
  cacheControl: m.cacheControl ?? null,
  customMetadata: m.customMetadata ?? {},
  hasTimes: !!m.timeCreated && !!m.updated,
  hasDownloadToken: !!m.downloadTokens?.length,
});

async function attempt(fn: () => Promise<unknown>) {
  try {
    return { ok: await fn() };
  } catch (e: any) {
    return { error: e?.code ?? String(e) };
  }
}

async function scenario(st: fs.FirebaseStorage, rec: (l: string, v: unknown) => void, p: string) {
  const a = fs.ref(st, `${p}/docs/a.txt`);
  rec("uploadString", view((await fs.uploadString(a, "hello world", "raw", { contentType: "text/plain", customMetadata: { owner: "pat" } })).metadata));
  const big = new Uint8Array(300_000).map((_, i) => i % 251);
  const task = fs.uploadBytesResumable(fs.ref(st, `${p}/docs/sub/big.bin`), big, { contentType: "application/octet-stream" });
  const progress: number[] = [];
  task.on("state_changed", (s) => progress.push(s.bytesTransferred));
  rec("resumable", view((await task).metadata));
  rec("resumable progress reached end", progress.includes(300_000));
  rec("uploadBytes", view((await fs.uploadBytes(fs.ref(st, `${p}/docs/c.json`), new TextEncoder().encode('{"x":1}'), { contentType: "application/json", cacheControl: "max-age=60" })).metadata));
  rec("getBytes", new TextDecoder().decode(await fs.getBytes(a)));
  rec("getBytes big", Buffer.from(await fs.getBytes(fs.ref(st, `${p}/docs/sub/big.bin`))).equals(Buffer.from(big)));
  const url = await fs.getDownloadURL(a);
  rec("download URL works without auth", await (await fetch(url)).text());
  rec("tampered download URL", (await fetch(url.replace(/token=[^&]+/, "token=nope"))).status >= 400);
  rec("getMetadata", view(await fs.getMetadata(a)));
  rec("updateMetadata", view(await fs.updateMetadata(a, { cacheControl: "public, max-age=300", customMetadata: { owner: null as any, tag: "x" } })));
  const listed = await fs.listAll(fs.ref(st, `${p}/docs`));
  rec("listAll", { items: listed.items.map((r) => r.fullPath).sort(), prefixes: listed.prefixes.map((r) => r.fullPath) });
  const page = await fs.list(fs.ref(st, `${p}/docs`), { maxResults: 1 });
  rec("list page", { items: page.items.length, more: !!page.nextPageToken });
  await fs.deleteObject(a);
  rec("deleted metadata", await attempt(() => fs.getMetadata(a)));
  rec("deleted bytes", await attempt(() => fs.getBytes(a)));
  rec("delete missing", await attempt(() => fs.deleteObject(a)));
}

describe("firebase/storage: Storage emulator vs cinder", () => {
  let c: AuthCinder;
  const apps: FirebaseApp[] = [];
  let openReads = true;
  beforeAll(async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    let admin: AuthCinder["admin"] | null = null;
    const handler = createFirebaseStorageHandler({
      storage,
      secret: UPLOAD_SECRET,
      // users/{uid}/... is the owner's; everything else is open (the parity scenarios run there, like the emulator's open rules).
      authorize: async ({ request, path, action }) => {
        const seg = path.split("/");
        if (seg[0] !== "users") return openReads || action !== "read";
        const tok = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
        if (!tok) return false;
        const d = await admin!.verifyIdToken(tok, true).catch(() => null);
        return !!d && d.uid === seg[1];
      },
      onError: (e) => console.error("[storage test]", e),
    });
    c = await startAuthCinder({ http: [handler] });
    admin = c.admin;
  });
  afterAll(async () => {
    for (const a of apps) await deleteApp(a).catch(() => {});
    await c?.close();
  });
  const appFor = (host: string, port: number) => {
    const app = initializeApp({ apiKey: "fake-api-key", projectId: "demo-wire", storageBucket: BUCKET, authDomain: "localhost" }, `st-${Math.random()}`);
    apps.push(app);
    const st = fs.getStorage(app);
    fs.connectStorageEmulator(st, host, port);
    return { app, st };
  };

  parityTest("upload (multipart and resumable), download, URLs, metadata, list, delete", async () => {
    const p = `wire_${Date.now().toString(36)}`;
    const [eh, ep] = ST_EMU.split(":");
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await Promise.all([
      scenario(appFor(eh, Number(ep)).st, (l, v) => out.emulator.push([l, v]), p),
      scenario(appFor("127.0.0.1", c.port).st, (l, v) => out.cinder.push([l, v]), p),
    ]);
    expect(out.cinder).toEqual(out.emulator);
    expect(out.cinder.length).toBe(15);
    expect(out.cinder).toContainEqual(["deleted metadata", { error: "storage/object-not-found" }]);
    expect(out.cinder).toContainEqual(["download URL works without auth", "hello world"]);
  }, 60_000);

  test("per-user paths: the owner's ID token passes authorize, others and anonymous are refused", async () => {
    const { app, st } = appFor("127.0.0.1", c.port);
    const auth = fa.getAuth(app);
    fa.connectAuthEmulator(auth, `http://127.0.0.1:${c.port}`, { disableWarnings: true });
    const u = (await fa.createUserWithEmailAndPassword(auth, `st.${Date.now().toString(36)}@example.com`, "correct-horse-1")).user;
    const mine = fs.ref(st, `users/${u.uid}/avatar.png`);
    await fs.uploadBytes(mine, new Uint8Array([137, 80, 78, 71]), { contentType: "image/png" });
    expect((await fs.getMetadata(mine)).size).toBe(4);
    expect((await attempt(() => fs.uploadBytes(fs.ref(st, "users/someone-else/x.png"), new Uint8Array([1]), { contentType: "image/png" }))).error).toBe("storage/unauthorized");
    const url = await fs.getDownloadURL(mine);
    await fa.signOut(auth);
    expect((await attempt(() => fs.getBytes(mine))).error).toBe("storage/unauthorized");
    expect((await fetch(url)).status).toBe(200);
  }, 30_000);

  test("script-capable uploads are stored download-only, as by cinder's storage handler", async () => {
    const { st } = appFor("127.0.0.1", c.port);
    const r = fs.ref(st, "open/page.html");
    await fs.uploadString(r, "<script>alert(1)</script>", "raw", { contentType: "text/html" });
    const res = await fetch(await fs.getDownloadURL(r));
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
  }, 30_000);
});

describe("firebase/storage resumable sessions", () => {
  test("a session survives a new server (chunks are staged in the backend); offsets are queried and checked", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    const mk = () => createFirebaseStorageHandler({ storage, secret: UPLOAD_SECRET, authorize: async () => true });
    const s1 = await startCinder({ http: [mk()] });
    const path = `/v0/b/${BUCKET}/o?name=${encodeURIComponent("r/two.bin")}`;
    const start = await fetch(`http://127.0.0.1:${s1.port}${path}`, {
      method: "POST",
      headers: {
        "x-goog-upload-protocol": "resumable",
        "x-goog-upload-command": "start",
        "x-goog-upload-header-content-length": "262148",
        "x-goog-upload-header-content-type": "application/octet-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "r/two.bin", contentType: "application/octet-stream", metadata: { a: "1" } }),
    });
    expect(start.headers.get("x-goog-upload-status")).toBe("active");
    const upload = new URL(start.headers.get("x-goog-upload-url")!);
    const send = (port: number, command: string, offset: number, body?: Buffer) => {
      upload.port = String(port);
      return fetch(upload, { method: "POST", headers: { "x-goog-upload-protocol": "resumable", "x-goog-upload-command": command, "x-goog-upload-offset": String(offset) }, ...(body ? { body: new Uint8Array(body) } : {}) });
    };
    expect((await send(s1.port, "upload", 0, Buffer.alloc(262_144, 1))).headers.get("x-goog-upload-status")).toBe("active");
    await s1.close();
    const s2 = await startCinder({ http: [mk()] });
    const q = await send(s2.port, "query", 0);
    expect(q.headers.get("x-goog-upload-size-received")).toBe("262144");
    expect((await send(s2.port, "upload", 5, Buffer.from([2]))).status).toBe(400);
    const fin = await send(s2.port, "upload, finalize", 262_144, Buffer.from([2, 2, 2, 2]));
    expect(fin.headers.get("x-goog-upload-status")).toBe("final");
    const r = (await fin.json()) as any;
    expect([r.name, r.size, r.metadata]).toEqual(["r/two.bin", "262148", { a: "1" }]);
    upload.searchParams.set("upload_id", "forged");
    expect((await send(s2.port, "query", 0)).status).toBe(404);
    await s2.close();
  });

  test("the object may be named in the path, chunks may be sent with PUT, a lone finalize ends the upload; metadata has crc32c and a contentDisposition", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    const s = await startCinder({ http: [createFirebaseStorageHandler({ storage, secret: UPLOAD_SECRET, authorize: async () => true })] });
    const base = `http://127.0.0.1:${s.port}/v0/b/${BUCKET}/o`;
    const cmd = (command: string, h: Record<string, string> = {}) => ({ "x-goog-upload-protocol": "resumable", "x-goog-upload-command": command, ...h });
    const begin = async (name: string, size: number) =>
      (await fetch(`${base}/${encodeURIComponent(name)}?uploadType=resumable`, { method: "POST", headers: cmd("start", { "x-goog-upload-header-content-length": String(size), "x-goog-upload-header-content-type": "text/plain" }) })).headers.get("x-goog-upload-url")!;

    const url = await begin("p/a b.txt", 5);
    expect((await fetch(url, { method: "PUT", headers: cmd("upload", { "x-goog-upload-offset": "0" }), body: "hello" })).status).toBe(200);
    const fin = await fetch(url, { method: "PUT", headers: cmd("finalize") });
    expect([fin.status, fin.headers.get("x-goog-upload-status")]).toEqual([200, "final"]);
    expect((await fin.json()) as any).toMatchObject({ name: "p/a b.txt", size: "5", crc32c: "mnG7TA==", contentDisposition: "inline; filename*=utf-8''a%20b.txt" });

    const gone = await begin("p/gone.txt", 5);
    expect((await fetch(gone, { method: "PUT", headers: cmd("cancel") })).headers.get("x-goog-upload-status")).toBe("cancelled");
    expect((await fetch(`${base}/${encodeURIComponent("p/gone.txt")}`)).status).toBe(404);
    // Naming the object in the path is no way around a missing upload id or an unsupported call.
    expect((await fetch(`${base}/x.txt`, { method: "PUT", body: "x" })).status).toBe(405);
    expect((await fetch(`${base}/x.txt?create_token=true`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/?name=x.txt`, { method: "POST", headers: { "x-goog-upload-protocol": "multipart", "content-type": "foo" } })).status).toBe(400);
    await s.close();
  });
});
