// `cinder-storage serve` as a separate process: env configuration, a config module with authorize, health,
// uploads with the web client, downloads, signed write URLs from admin code sharing the secret, and a graceful
// SIGTERM that lets an in-flight upload finish.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { serveMain } from "../src/cli/serve";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage } from "../src/admin";
import { writeUrlSigner } from "../src/server";
import { configureStorageWeb, connectStorageEmulator, getBytes, getDownloadURL, getStorage, ref, uploadBytesResumable } from "../src/web";
import { TEST_DOWNLOAD_SECRET, TEST_UPLOAD_SECRET, text, tmpDir } from "./helpers";

const BIN = join(import.meta.dir, "../src/cli/storage.ts");
const CONFIG = join(import.meta.dir, "fixtures/serve.config.ts");
const app = { options: { storageBucket: "my-app.appspot.com" } };

function spawnServer(root: string, extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", BIN, "serve", "--config", CONFIG, "--port", "0", "--host", "127.0.0.1"], {
    env: {
      PATH: process.env.PATH ?? "",
      CINDER_STORAGE_SECRET: TEST_UPLOAD_SECRET,
      CINDER_STORAGE_DOWNLOAD_SECRET: TEST_DOWNLOAD_SECRET,
      CINDER_STORAGE_BACKEND: "fs",
      CINDER_STORAGE_FS_ROOT: root,
      CINDER_STORAGE_BUCKET: "my-app.appspot.com",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const url = (async () => {
    const reader = proc.stdout.getReader();
    let out = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`server exited: ${out}${await new Response(proc.stderr).text()}`);
      out += new TextDecoder().decode(value);
      const m = /routes under (http:\/\/127\.0\.0\.1:\d+)\/storage/.exec(out);
      if (m) {
        reader.releaseLock();
        void proc.stdout.pipeTo(new WritableStream()).catch(() => undefined);
        return m[1];
      }
    }
  })();
  return { proc, url };
}

describe("cinder-storage serve", () => {
  const t = tmpDir();
  let server: ReturnType<typeof spawnServer>;
  let origin = "";
  beforeAll(async () => {
    server = spawnServer(t.dir);
    origin = await server.url;
    configureStorageWeb({ endpoint: `${origin}/storage`, getAuthToken: () => "good-user", defaultBucket: "my-app.appspot.com" });
  });
  afterAll(() => {
    server?.proc.kill("SIGKILL");
    configureStorageWeb(null);
    t.cleanup();
  });

  test("health answers, unknown paths 404", async () => {
    expect(await (await fetch(`${origin}/healthz`)).json()).toEqual({ ok: true });
    expect((await fetch(`${origin}/nope`)).status).toBe(404);
  });

  test("the web client uploads (resumable) and downloads; the config module's authorize applies", async () => {
    const data = new Uint8Array(600_000).map((_, i) => i & 0xff);
    const snap = await uploadBytesResumable(ref(getStorage(app), "u/a.bin"), data, { contentType: "application/octet-stream" });
    expect(snap.state).toBe("success");
    const url = await getDownloadURL(ref(getStorage(app), "u/a.bin"));
    expect(url).toStartWith(`${origin}/storage/download?t=`);
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(data);
    expect(new Uint8Array(await getBytes(ref(getStorage(app), "u/a.bin")))).toEqual(data);
    configureStorageWeb({ endpoint: `${origin}/storage`, getAuthToken: () => "someone-else", defaultBucket: "my-app.appspot.com" });
    const err: any = await uploadBytesResumable(ref(getStorage(app), "u/b.bin"), new Uint8Array(10)).then(
      () => null,
      (e) => e
    );
    expect(err.code).toBe("storage/unauthorized");
    configureStorageWeb({ endpoint: `${origin}/storage`, getAuthToken: () => "good-user", defaultBucket: "my-app.appspot.com" });
  });

  test("connectStorageEmulator points an instance at the server, with mockUserToken as the bearer token", async () => {
    configureStorageWeb(null);
    try {
      const s = getStorage({ options: { storageBucket: "my-app.appspot.com" } });
      connectStorageEmulator(s, "127.0.0.1", Number(new URL(origin).port), { mockUserToken: "good-user" });
      await cinderUpload(s);
    } finally {
      configureStorageWeb({ endpoint: `${origin}/storage`, getAuthToken: () => "good-user", defaultBucket: "my-app.appspot.com" });
    }
  });

  async function cinderUpload(s: ReturnType<typeof getStorage>) {
    const snap = await uploadBytesResumable(ref(s, "emu/hello.txt"), new TextEncoder().encode("hello"), { contentType: "text/plain" });
    expect(snap.state).toBe("success");
    expect(text(new Uint8Array(await getBytes(ref(s, "emu/hello.txt"))))).toBe("hello");
  }

  test("admin code in another process signs write URLs the server accepts", async () => {
    const admin = createStorage({
      adapter: new FsAdapter({ root: t.dir }),
      defaultBucket: "my-app.appspot.com",
      writeUrlSigner: writeUrlSigner({ baseUrl: `${origin}/storage`, secret: TEST_UPLOAD_SECRET }),
    });
    const [url] = await admin.bucket().file("signed/x.txt").getSignedUrl({ action: "write", expires: Date.now() + 60_000, contentType: "text/plain" });
    expect((await fetch(url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "from a signed URL" })).status).toBe(200);
    expect(text((await admin.bucket().file("signed/x.txt").download())[0])).toBe("from a signed URL");
  });

  test("SIGTERM lets an in-flight upload finish, then exits 0", async () => {
    const t2 = tmpDir();
    const s2 = spawnServer(t2.dir);
    try {
      const o2 = await s2.url;
      const [url] = await createStorage({
        adapter: new FsAdapter({ root: t2.dir }),
        defaultBucket: "my-app.appspot.com",
        writeUrlSigner: writeUrlSigner({ baseUrl: `${o2}/storage`, secret: TEST_UPLOAD_SECRET }),
      })
        .bucket()
        .file("slow.bin")
        .getSignedUrl({ action: "write", expires: Date.now() + 60_000 });
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (sent === 1) s2.proc.kill("SIGTERM");
          if (sent >= 6) return c.close();
          await Bun.sleep(80);
          c.enqueue(new Uint8Array(64 * 1024).fill(sent));
          sent++;
        },
      });
      const res = await fetch(url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body, duplex: "half" } as RequestInit);
      expect(res.status).toBe(200);
      expect((await res.json()).size).toBe(6 * 64 * 1024);
      expect(await s2.proc.exited).toBe(0);
      expect((await fetch(`${o2}/healthz`).catch(() => null))?.status).toBeUndefined();
    } finally {
      s2.proc.kill("SIGKILL");
      t2.cleanup();
    }
  });

  test("--dev (every request allowed) is refused with NODE_ENV=production", async () => {
    await expect(serveMain(["--dev", "--port", "0"], { NODE_ENV: "production" })).rejects.toThrow(/NODE_ENV=production/);
  });

  test("a missing secret fails at start with a clear message", async () => {
    const proc = Bun.spawn(["bun", BIN, "serve", "--port", "0"], { env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("CINDER_STORAGE_SECRET is not set");
  });
});
