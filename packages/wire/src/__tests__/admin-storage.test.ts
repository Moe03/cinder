// firebase-admin's getStorage() (@google-cloud/storage underneath, unmodified) against the Storage emulator
// (WIRE_STORAGE_EMULATOR_HOST) and against cinder's Cloud Storage JSON API, each reached through
// FIREBASE_STORAGE_EMULATOR_HOST the way firebase-admin documents it. Records must be identical. Then the admin gate:
// no credentials from an untrusted address, wrong tokens, and session URIs as the only capability.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pgGate } from "@cinderdb/core/testing";
import { cert, initializeApp as adminApp, deleteApp as deleteAdminApp, type App } from "firebase-admin/app";
import { getStorage } from "firebase-admin/storage";
import { createStorage } from "@cinderdb/storage";
import { MemoryAdapter } from "@cinderdb/storage/adapters/memory";
import { createGcsJsonApiHandler } from "../gcs";
import { startCinder, type Cinder } from "./harness";

const ST_EMU = process.env.WIRE_STORAGE_EMULATOR_HOST || "127.0.0.1:19998";
const stUp = await fetch(`http://${ST_EMU}/`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
if (!stUp) console.warn(`[wire tests] Storage emulator not reachable at ${ST_EMU}: firebase-admin storage parity skipped`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const parityTest = stUp ? test : (T.skip as typeof T);
const BUCKET = "demo-wire.appspot.com";
const SECRET = "wire-gcs-session-secret-0123456789abcdefghij";
const ADMIN_TOKEN = "gcs-admin-token-0123456789abcdefghijklmnopqrs";

/** A firebase-admin bucket bound to `host` (@google-cloud/storage reads STORAGE_EMULATOR_HOST when it is created). */
function adminBucket(host: string, apps: App[]) {
  delete process.env.STORAGE_EMULATOR_HOST;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = host;
  const app = adminApp({ projectId: "demo-wire", storageBucket: BUCKET }, `admin-st-${Math.random()}`);
  apps.push(app);
  const bucket = getStorage(app).bucket();
  delete process.env.STORAGE_EMULATOR_HOST;
  delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  return bucket;
}

const view = (m: any) => ({
  name: m.name,
  bucket: m.bucket,
  size: String(m.size),
  contentType: m.contentType ?? null,
  cacheControl: m.cacheControl ?? null,
  contentDisposition: m.contentDisposition ?? null,
  metadata: m.metadata ?? null,
  md5Hash: m.md5Hash ?? null,
  crc32c: m.crc32c ?? null,
  hasGeneration: /^\d+$/.test(String(m.generation ?? "")),
  metageneration: String(m.metageneration),
  hasTimes: !!m.timeCreated && !!m.updated,
});

async function attempt(fn: () => Promise<unknown>) {
  try {
    await fn();
    return { ok: true };
  } catch (e: any) {
    return { error: e?.code ?? String(e) };
  }
}

async function scenario(bucket: any, rec: (l: string, v: unknown) => void, p: string) {
  const a = bucket.file(`${p}/docs/a.txt`);
  await a.save("hello world", { resumable: false, contentType: "text/plain", metadata: { cacheControl: "max-age=60", metadata: { owner: "pat" } } });
  rec("save multipart", view((await a.getMetadata())[0]));
  const big = Buffer.alloc(700_000).map((_, i) => i % 251);
  const b = bucket.file(`${p}/docs/sub/big.bin`);
  await b.save(big, { resumable: true, contentType: "application/octet-stream", metadata: { metadata: { kind: "blob" } } });
  rec("save resumable", view((await b.getMetadata())[0]));
  // One streamed resumable request (chunkSize mode stalls inside @google-cloud/storage on Bun, against the emulator
  // too; chunked sessions are covered by the raw protocol test below).
  const parts = Array.from({ length: 40 }, (_, i) => Buffer.alloc(16_384, 97 + (i % 26)));
  await pipeline(Readable.from(parts), bucket.file(`${p}/docs/stream.txt`).createWriteStream({ resumable: true, metadata: { contentType: "text/plain" } }));
  rec("stream resumable", view((await bucket.file(`${p}/docs/stream.txt`).getMetadata())[0]));
  const media = bucket.file(`${p}/docs/c.json`);
  await media.save('{"x":1}', { resumable: false, contentType: "application/json" });
  rec("download", (await a.download())[0].toString());
  rec("download big", createHash("sha256").update((await b.download())[0]).digest("hex") === createHash("sha256").update(big).digest("hex"));
  rec("download range", (await a.download({ start: 2, end: 6 }))[0].toString());
  rec("download tail range", (await b.download({ start: 699_990 }))[0].length);
  rec("exists", (await a.exists())[0]);
  rec("exists missing", (await bucket.file(`${p}/nope`).exists())[0]);
  rec("getMetadata missing", await attempt(() => bucket.file(`${p}/nope`).getMetadata()));
  rec("download missing", await attempt(() => bucket.file(`${p}/nope`).download()));
  const [patched] = await a.setMetadata({ cacheControl: "public, max-age=300", metadata: { owner: null, tag: "x" } });
  rec("setMetadata", view(patched));
  const [files] = await bucket.getFiles({ prefix: `${p}/docs/` });
  rec("getFiles prefix", files.map((f: any) => f.name).sort());
  const [top, , apiResp] = await bucket.getFiles({ prefix: `${p}/docs/`, delimiter: "/", autoPaginate: false });
  rec("getFiles delimiter", { items: top.map((f: any) => f.name).sort(), prefixes: apiResp.prefixes });
  const seen: string[] = [];
  let query: any = { prefix: `${p}/docs/`, maxResults: 2, autoPaginate: false };
  let pages = 0;
  while (query && pages < 20) {
    const [page, next] = await bucket.getFiles(query);
    seen.push(...page.map((f: any) => f.name));
    query = next;
    pages++;
  }
  rec("getFiles paged", { names: seen.sort(), pages });
  const [copied] = await a.copy(`${p}/copies/a-copy.txt`);
  rec("copy", view((await copied.getMetadata())[0]));
  const [moved] = await bucket.file(`${p}/copies/a-copy.txt`).move(`${p}/copies/moved.txt`);
  rec("move", { dest: view((await moved.getMetadata())[0]), sourceGone: !(await bucket.file(`${p}/copies/a-copy.txt`).exists())[0] });
  await a.delete();
  rec("deleted", (await a.exists())[0]);
  rec("delete missing", await attempt(() => a.delete()));
  rec("delete missing ignoreNotFound", await attempt(() => a.delete({ ignoreNotFound: true })));
}

describe("firebase-admin storage", () => {
  let c: Cinder;
  let open: Cinder;
  const apps: App[] = [];
  beforeAll(async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    open = await startCinder({ http: [createGcsJsonApiHandler({ storage, secret: SECRET, access: { emulatorMode: true }, onError: (e) => console.error("[gcs test]", e) })] });
    c = await startCinder({
      http: [createGcsJsonApiHandler({ storage, secret: SECRET, access: { tokens: [ADMIN_TOKEN], ownerFrom: ["10.0.0.0/8"] }, onError: (e) => console.error("[gcs test]", e) })],
    });
  });
  afterAll(async () => {
    for (const a of apps) await deleteAdminApp(a).catch(() => {});
    await open?.close();
    await c?.close();
  });

  parityTest("Storage emulator vs cinder: save, download, ranges, metadata, list, copy, move, delete", async () => {
    const p = `adm_${Date.now().toString(36)}`;
    const emu = adminBucket(ST_EMU, apps);
    const cin = adminBucket(`127.0.0.1:${open.port}`, apps);
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await scenario(emu, (l, v) => (process.env.GCS_DEBUG && console.log("emu", l), out.emulator.push([l, v])), p);
    await scenario(cin, (l, v) => (process.env.GCS_DEBUG && console.log("cin", l), out.cinder.push([l, v])), p);
    expect(out.cinder).toEqual(out.emulator);
  }, 120_000);

  test("admin gate: no credentials from an untrusted address, wrong or user tokens are refused; the admin token works", async () => {
    const base = `http://127.0.0.1:${c.port}/storage/v1/b/${BUCKET}`;
    const up = `http://127.0.0.1:${c.port}/upload/storage/v1/b/${BUCKET}/o`;
    expect((await fetch(`${base}/o`)).status).toBe(401);
    const wrong = await fetch(`${base}/o`, { headers: { authorization: "Bearer not-the-admin-token-0000000000000000" } });
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as any).error.errors[0].reason).toBe("forbidden");
    expect((await fetch(`${base}/o`, { headers: { authorization: "Bearer owner" } })).status).toBe(403);
    expect((await fetch(`${up}?uploadType=media&name=x.txt`, { method: "POST", body: "x" })).status).toBe(401);
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
    const put = await fetch(`${up}?uploadType=media&name=gate/x.txt`, { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "hi" });
    expect(put.status).toBe(200);
    expect(((await put.json()) as any).name).toBe("gate/x.txt");
    const got = await fetch(`${base}/o/${encodeURIComponent("gate/x.txt")}?alt=media`, { headers: auth });
    expect(await got.text()).toBe("hi");
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    // A resumable session URI is the capability for its chunks, and only for them.
    const start = await fetch(`${up}?uploadType=resumable&name=gate/r.bin`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    const loc = start.headers.get("location")!;
    expect(start.status).toBe(200);
    const chunk = await fetch(loc, { method: "PUT", headers: { "content-range": "bytes 0-2/3" }, body: "abc" });
    expect(chunk.status).toBe(200);
    expect(((await chunk.json()) as any).size).toBe("3");
    const forged = loc.replace(/upload_id=[^&]+/, "upload_id=forged");
    expect((await fetch(forged, { method: "PUT", headers: { "content-range": "bytes 0-2/3" }, body: "abc" })).status).toBe(404);
    // The Go client (cloud.google.com/go/storage) sends its chunks with POST.
    const go = await fetch(`${up}?uploadType=resumable&name=gate/go.bin`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    const goLoc = go.headers.get("location")!;
    const first = await fetch(goLoc, { method: "POST", headers: { "content-range": `bytes 0-${256 * 1024 - 1}/*` }, body: "a".repeat(256 * 1024), redirect: "manual" });
    expect([first.status, first.headers.get("range")]).toEqual([308, `bytes=0-${256 * 1024 - 1}`]);
    // It also asks for 200 with the real status in a header.
    const no308 = await fetch(goLoc, { method: "POST", headers: { "content-range": "bytes */*", "x-guploader-no-308": "yes" }, redirect: "manual" });
    expect([no308.status, no308.headers.get("x-http-status-code-override"), no308.headers.get("range")]).toEqual([200, "308", `bytes=0-${256 * 1024 - 1}`]);
    const last = await fetch(goLoc, { method: "POST", headers: { "content-range": `bytes ${256 * 1024}-${256 * 1024 + 2}/${256 * 1024 + 3}` }, body: "end" });
    expect(last.status).toBe(200);
    const goMd = (await last.json()) as any;
    expect(goMd).toMatchObject({ name: "gate/go.bin", size: String(256 * 1024 + 3), timeFinalized: goMd.timeCreated });
    // The protocol may be named in a header instead of the query.
    const boundary = { ...auth, "x-goog-upload-protocol": "multipart" };
    const parts = `--b\r\ncontent-type: application/json\r\n\r\n{"name":"gate/m.txt"}\r\n--b\r\ncontent-type: text/plain\r\n\r\nmulti\r\n--b--`;
    const multi = await fetch(up, { method: "POST", headers: { ...boundary, "content-type": "multipart/related; boundary=b" }, body: parts });
    expect((await multi.json()) as any).toMatchObject({ name: "gate/m.txt", contentType: "text/plain", size: "5" });
    expect((await fetch(`${up}?name=gate/m.txt`, { method: "POST", headers: { ...boundary, "content-type": "foo" }, body: parts })).status).toBe(400);
    // Unsupported fields are refused rather than dropped.
    const bad = await fetch(`${base}/o/${encodeURIComponent("gate/x.txt")}`, { method: "PATCH", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ temporaryHold: true }) });
    expect(bad.status).toBe(501);
  });

  test("bucket.exists(): the default bucket and buckets holding objects exist, a never-written bucket does not (404)", async () => {
    // firebase-admin-node test/integration/storage.spec.ts: bucket('non.existing').exists() is false.
    const app = adminApp({ projectId: "demo-wire", storageBucket: BUCKET }, `admin-st-exists-${Math.random()}`);
    apps.push(app);
    process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${open.port}`;
    const st = getStorage(app);
    const missing = st.bucket("non.existing");
    const other = st.bucket(`other-${Date.now().toString(36)}.appspot.com`);
    const dflt = st.bucket();
    delete process.env.STORAGE_EMULATOR_HOST;
    delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    expect((await missing.exists())[0]).toBe(false);
    expect(((await missing.getMetadata().catch((e) => e)) as any).code).toBe(404);
    expect((await dflt.exists())[0]).toBe(true);
    expect((await other.exists())[0]).toBe(false);
    await other.file("deep/one.txt").save("x", { resumable: false });
    expect((await other.exists())[0]).toBe(true);
    expect((await other.getMetadata())[0].name).toBe(other.name);
  });

  // cloud.google.com/go/storage downloads through the XML API, and retries a 501 forever.
  test("GET|HEAD /{bucket}/{object}, the XML API read of the Go client: bytes, ranges, conditions, metadata; admin only", async () => {
    const bucket = adminBucket(`127.0.0.1:${open.port}`, apps);
    const name = `xml_${Date.now().toString(36)}/a b/ü.txt`;
    await bucket.file(name).save("hello world", { resumable: false, contentType: "text/plain", metadata: { metadata: { Owner: "pat" } } });
    const [md] = await bucket.file(name).getMetadata();
    const path = `/${BUCKET}/${encodeURIComponent(name)}`;
    const get = (headers: Record<string, string> = {}, init: RequestInit = {}, q = "") => fetch(`http://127.0.0.1:${open.port}${path}${q}`, { headers, ...init });
    const r = await get();
    expect([r.status, await r.text()]).toEqual([200, "hello world"]);
    expect(["content-type", "x-goog-generation", "x-goog-metageneration", "x-goog-meta-owner", "x-goog-hash"].map((h) => r.headers.get(h))).toEqual(["text/plain", String(md.generation), "1", "pat", `crc32c=${md.crc32c},md5=${md.md5Hash}`]);
    expect(Date.parse(r.headers.get("last-modified")!)).toBeGreaterThan(0);
    const part = await get({ range: "bytes=6-" });
    expect([part.status, await part.text(), part.headers.get("content-range")]).toEqual([206, "world", "bytes 6-10/11"]);
    const head = await get({}, { method: "HEAD" });
    expect([head.status, head.headers.get("content-length")]).toEqual([200, "11"]);
    expect((await get({ "x-goog-if-generation-match": "1" })).status).toBe(412);
    expect((await get({}, {}, "?generation=1")).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${open.port}/${BUCKET}/nope.txt`)).status).toBe(404);
    // Without the admin's credentials the path is nobody's: no bytes.
    for (const headers of [{}, { authorization: "Bearer not-the-admin-token-0000000000000000" }] as Record<string, string>[]) {
      const no = await fetch(`http://127.0.0.1:${c.port}${path}`, { headers });
      expect(no.status).toBeGreaterThanOrEqual(400);
      expect(await no.text()).not.toContain("hello");
    }
  });

  // nodejs-storage "should set custom encryption during the upload": the key used to be ignored, and the object kept without it.
  test("an upload, copy or read with the caller's encryption key is refused, not stored in the clear", async () => {
    const bucket = adminBucket(`127.0.0.1:${open.port}`, apps);
    const name = `csek_${Date.now().toString(36)}.txt`;
    for (const resumable of [false, true]) {
      const e: any = await bucket.file(name, { encryptionKey: Buffer.alloc(32, 1) }).save("secret", { resumable }).catch((e: any) => e);
      expect(Number(e.status ?? e.code)).toBe(400);
    }
    const e: any = await bucket.file(name, { kmsKeyName: "projects/p/locations/l/keyRings/r/cryptoKeys/k" }).save("secret", { resumable: false }).catch((e: any) => e);
    expect(Number(e.status ?? e.code)).toBe(400);
    expect((await bucket.file(name).exists())[0]).toBe(false);
  });

  test("devBuckets: a dev stack makes plain buckets; without it POST /b is not served", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    const dev = await startCinder({ http: [createGcsJsonApiHandler({ storage, secret: SECRET, access: { ownerFrom: ["127.0.0.1"] }, devBuckets: true })] } as any);
    try {
      const b = `http://127.0.0.1:${dev.port}/storage/v1/b`;
      const post = (body: object, base = b) => fetch(`${base}?project=demo`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ name: "made-here", lifecycle: {}, versioning: { enabled: false } })).status).toBe(200);
      expect((await post({ name: "made-here" })).status).toBe(409);
      expect((await post({ name: "locked-here", versioning: { enabled: true } })).status).toBe(501);
      expect(((await (await fetch(`${b}?project=demo`)).json()) as any).items.map((i: any) => i.name)).toEqual(["made-here"]);
      await fetch(`http://127.0.0.1:${dev.port}/upload/storage/v1/b/made-here/o?uploadType=media&name=x`, { method: "POST", body: "x" });
      expect((await fetch(`${b}/made-here`, { method: "DELETE" })).status).toBe(409);
      expect((await fetch(`${b}/made-here/o/x`, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(`${b}/made-here`, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(`${b}/made-here`)).status).toBe(404);
    } finally {
      await dev.close();
    }
    expect((await post404()).status).toBeGreaterThanOrEqual(400);
    function post404() {
      return fetch(`http://127.0.0.1:${open.port}/storage/v1/b?project=demo`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"made-here"}' });
    }
  });

  test("combine (compose; the Storage emulator does not implement it) and makePublic / makePrivate", async () => {
    process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${open.port}`;
    const bucket = adminBucket(`127.0.0.1:${open.port}`, apps);
    const p = `cmp_${Date.now().toString(36)}`;
    await bucket.file(`${p}/1.txt`).save("one,", { resumable: false, contentType: "text/plain" });
    await bucket.file(`${p}/2.txt`).save("two", { resumable: false, contentType: "text/plain" });
    const [combined] = await bucket.combine([`${p}/1.txt`, `${p}/2.txt`], `${p}/all.txt`);
    expect((await combined.download())[0].toString()).toBe("one,two");
    const [md] = await combined.getMetadata();
    expect([md.size, md.contentType]).toEqual(["7", "text/plain"]);
    const missing = await bucket.combine([`${p}/1.txt`, `${p}/nope.txt`], `${p}/x.txt`).then(() => "ok", (e: any) => e.code);
    expect(missing).toBe(404);
    // The memory backend has no public URL, so publishing is refused (as cinder's own File.makePublic does).
    expect(await bucket.file(`${p}/1.txt`).makePublic().then(() => "ok", (e: any) => e.code)).toBe(501);
    expect((await bucket.exists())[0]).toBe(true);
  });

  // The Storage emulator ignores preconditions; these are Cloud Storage's semantics.
  test("preconditions: create-only, metageneration, source generation", async () => {
    const bucket = adminBucket(`127.0.0.1:${open.port}`, apps);
    const p = `pre_${Date.now().toString(36)}`;
    const a = bucket.file(`${p}/a.txt`);
    await a.save("v1", { resumable: false, contentType: "text/plain", preconditionOpts: { ifGenerationMatch: 0 } });
    const code = (pr: Promise<unknown>) => pr.then(() => "ok", (e: any) => e.code);
    expect(await code(a.save("v2", { resumable: false, preconditionOpts: { ifGenerationMatch: 0 } }))).toBe(412);
    // The resumable path fails with a GaxiosError (status, no code), as against Cloud Storage.
    expect(await a.save("v2", { resumable: true, preconditionOpts: { ifGenerationMatch: 0 } }).then(() => "ok", (e: any) => e.status)).toBe(412);
    const [md] = await a.getMetadata();
    expect(await code(a.setMetadata({ contentLanguage: "en" }, { ifMetagenerationMatch: 7 }))).toBe(412);
    expect(await code(a.setMetadata({ contentLanguage: "en" }, { ifMetagenerationMatch: Number(md.metageneration) }))).toBe("ok");
    expect(await code(a.save("v3", { resumable: false, preconditionOpts: { ifGenerationMatch: Number(md.generation) } }))).toBe("ok");
    expect((await a.download())[0].toString()).toBe("v3");
    expect(await code(a.delete({ ifGenerationMatch: Number(md.generation) }))).toBe(412);
    expect(await code(bucket.file(`${p}/a.txt`, { generation: Number(md.generation) }).download())).toBe(404);
  });

  test("resumable sessions survive a new handler (state is in the backend) and answer offset queries", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    const mk = () => createGcsJsonApiHandler({ storage, secret: SECRET, access: { tokens: [ADMIN_TOKEN] } });
    const s1 = await startCinder({ http: [mk()] });
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
    const start = await fetch(`http://127.0.0.1:${s1.port}/upload/storage/v1/b/${BUCKET}/o?uploadType=resumable&name=r/two.bin`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "x-upload-content-type": "application/octet-stream" },
      body: JSON.stringify({ metadata: { a: "1" }, cacheControl: "no-cache" }),
    });
    const loc = new URL(start.headers.get("location")!);
    const first = await fetch(loc, { method: "PUT", headers: { "content-range": "bytes 0-262143/*" }, body: Buffer.alloc(262_144, 1) });
    expect(first.status).toBe(308);
    expect(first.headers.get("range")).toBe("bytes=0-262143");
    await s1.close();
    const s2 = await startCinder({ http: [mk()] });
    loc.port = String(s2.port);
    const q = await fetch(loc, { method: "PUT", headers: { "content-range": "bytes */*" } });
    expect(q.status).toBe(308);
    expect(q.headers.get("range")).toBe("bytes=0-262143");
    const last = await fetch(loc, { method: "PUT", headers: { "content-range": "bytes 262144-262147/262148" }, body: Buffer.from([2, 2, 2, 2]) });
    expect(last.status).toBe(200);
    const r = (await last.json()) as any;
    expect([r.size, r.metadata, r.cacheControl]).toEqual(["262148", { a: "1" }, "no-cache"]);
    await s2.close();
  });

  test("V4 signed URLs: firebase-admin getSignedUrl read / write / delete; tampered, expired, unknown signers refused", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const clientEmail = "signer@demo-wire.example.com";
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
    // No admin access at all: only signed URLs get through.
    const server = await startCinder({
      http: [createGcsJsonApiHandler({ storage, secret: SECRET, urlSigners: [{ clientEmail, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() }] })],
    });
    const signedBucket = (key: string) => {
      delete process.env.STORAGE_EMULATOR_HOST;
      process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${server.port}`;
      const app = adminApp({ projectId: "demo-wire", storageBucket: BUCKET, credential: cert({ projectId: "demo-wire", clientEmail, privateKey: key }) }, `admin-signed-${Math.random()}`);
      apps.push(app);
      const b = getStorage(app).bucket();
      delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
      delete process.env.STORAGE_EMULATOR_HOST;
      return b;
    };
    try {
      const bucket = signedBucket(pem);
      const file = bucket.file("signed/hello world (1).txt");
      const soon = Date.now() + 10 * 60_000;
      const [put] = await file.getSignedUrl({ version: "v4", action: "write", expires: soon, contentType: "text/plain" });
      expect((await fetch(put, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hi there" })).status).toBe(200);
      // The content type is signed: another one does not match.
      expect((await fetch(put, { method: "PUT", headers: { "content-type": "text/html" }, body: "<b>x</b>" })).status).toBe(403);
      const [get] = await file.getSignedUrl({ version: "v4", action: "read", expires: soon, responseDisposition: "attachment; filename=hello.txt" });
      const r = await fetch(get);
      expect([r.status, await r.text(), r.headers.get("content-type"), r.headers.get("content-disposition"), r.headers.get("x-content-type-options")]).toEqual([
        200,
        "hi there",
        "text/plain",
        "attachment; filename=hello.txt",
        "nosniff",
      ]);
      expect((await fetch(get, { headers: { range: "bytes=3-" } })).status).toBe(206);
      // Without the signature the same path is not an API call and nothing is served.
      const bare = new URL(get);
      bare.search = "";
      expect((await fetch(bare)).status).toBe(404);
      // A changed path, method, query or signature is refused.
      const other404 = new URL(get);
      other404.pathname = other404.pathname.replace("hello", "jello");
      expect((await fetch(other404)).status).toBe(403);
      expect((await fetch(get, { method: "DELETE" })).status).toBe(403);
      const extra = new URL(get);
      extra.searchParams.set("generation", "1");
      expect((await fetch(extra)).status).toBe(403);
      const flipped = new URL(get);
      const sig = flipped.searchParams.get("X-Goog-Signature")!;
      flipped.searchParams.set("X-Goog-Signature", (sig[0] === "a" ? "b" : "a") + sig.slice(1));
      expect((await fetch(flipped)).status).toBe(403);
      // Expired, and signed by a key the server does not trust.
      const [old] = await file.getSignedUrl({ version: "v4", action: "read", accessibleAt: Date.now() - 3 * 60_000, expires: Date.now() + 1000 });
      await Bun.sleep(1500);
      const expired = await fetch(old);
      expect([expired.status, ((await expired.json()) as any).error.errors[0].reason]).toEqual([400, "ExpiredToken"]);
      const [forged] = await signedBucket(other).file("signed/hello world (1).txt").getSignedUrl({ version: "v4", action: "read", expires: soon });
      expect((await fetch(forged)).status).toBe(403);
      // Admin API calls stay closed (no access configured).
      expect(await attempt(() => file.download())).toEqual({ error: 401 });
      const [del] = await file.getSignedUrl({ version: "v4", action: "delete", expires: soon });
      expect((await fetch(del, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(get)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
