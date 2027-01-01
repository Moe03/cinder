// Resumable uploads end to end: the web UploadTask against the storage handler over HTTP on 127.0.0.1, with the fs
// adapter as the backend, a TCP fault proxy that cuts connections, pause / resume / cancel, and resume after reload.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FsAdapter } from "../src/adapters/fs";
import { createStorage, type Storage } from "../src/admin";
import { crc32c, crc32cToBase64 } from "../src/crc32c";
import type { StorageEvent } from "../src/events";
import { createStorageHandler } from "../src/server";
import { configureStorageWeb, getMetadata, getStorage, ref, StorageError, uploadBytesResumable, type UploadTask, type UploadTaskSnapshot } from "../src/web";
import { FaultProxy } from "./fakes/fault-proxy";
import { keysUnder, TEST_UPLOAD_SECRET, tmpDir } from "./helpers";

const MiB = 1024 * 1024;
const app = { options: { storageBucket: "media" } }; // leak-scan:allow synthetic bucket name in a test fixture

/** Deterministic pseudo-random bytes (xorshift32), so every run uploads the same data. */
export function testBytes(size: number, seed = 0x9e3779b9): Uint8Array {
  const out = new Uint8Array(size);
  const words = new Uint32Array(out.buffer, 0, Math.floor(size / 4));
  let x = seed >>> 0 || 1;
  for (let i = 0; i < words.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    words[i] = x >>> 0;
  }
  for (let i = words.length * 4; i < size; i++) out[i] = i & 0xff;
  return out;
}

interface Logged {
  method: string;
  route: string;
  range: string | null;
}

const ctx: {
  t: ReturnType<typeof tmpDir>;
  fsa: FsAdapter;
  storage: Storage;
  api: ReturnType<typeof Bun.serve>;
  endpoint: string;
  log: Logged[];
  events: StorageEvent[];
  /** Runs before the handler on each request; may answer instead of it. */
  hook: ((req: Request, route: string) => Promise<Response | undefined> | Response | undefined) | null;
} = {} as any;

beforeAll(() => {
  ctx.t = tmpDir();
  ctx.fsa = new FsAdapter({ root: ctx.t.dir });
  ctx.events = [];
  ctx.storage = createStorage({ adapter: ctx.fsa, defaultBucket: "my-app.appspot.com", onEvent: (e) => void ctx.events.push(e) });
  const handler = createStorageHandler({
    secret: TEST_UPLOAD_SECRET,
    storage: ctx.storage,
    maxBytes: 4 * 1024 * MiB,
    authorize: async ({ request }) => request.headers.get("authorization") === "Bearer good-user",
  });
  ctx.log = [];
  ctx.hook = null;
  ctx.api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 128 * MiB,
    async fetch(req) {
      const route = new URL(req.url).pathname.replace(/^\/storage/, "");
      ctx.log.push({ method: req.method, route, range: req.headers.get("content-range") });
      const early = await ctx.hook?.(req, route);
      if (early) return early;
      return handler(req);
    },
  });
  ctx.endpoint = `http://127.0.0.1:${ctx.api.port}/storage`;
});

afterAll(() => {
  ctx.api.stop(true);
  ctx.t.cleanup();
  configureStorageWeb(null);
});

beforeEach(async () => {
  for (const k of await keysUnder(ctx.fsa)) await ctx.fsa.delete(k);
  ctx.log.length = 0;
  ctx.events.length = 0;
  ctx.hook = null;
  configureStorageWeb({ endpoint: ctx.endpoint, getAuthToken: () => "good-user", defaultBucket: "my-app.appspot.com" });
});

/** Resolves when an observer sees `state`. */
function waitForState(task: UploadTask, state: string): Promise<UploadTaskSnapshot> {
  return new Promise((resolve) => {
    const off = task.on("state_changed", (s) => {
      if (s.state === state) {
        off();
        resolve(s);
      }
    });
  });
}

/** Resolves on the first progress event at or past `bytes`. */
function waitForProgress(task: UploadTask, bytes: number): Promise<UploadTaskSnapshot> {
  return new Promise((resolve) => {
    const off = task.on("state_changed", (s) => {
      if (s.bytesTransferred >= bytes) {
        off();
        resolve(s);
      }
    });
  });
}

async function storedCrc(key: string): Promise<{ crc: string; size: number }> {
  const got = await ctx.fsa.getStream(key);
  let crc = 0;
  let size = 0;
  for await (const c of got!.stream as unknown as AsyncIterable<Uint8Array>) {
    crc = crc32c(c, crc);
    size += c.byteLength;
  }
  return { crc: crc32cToBase64(crc), size };
}

const chunkStarts = (entries: Logged[]) =>
  entries.filter((e) => e.route === "/session" && e.method === "PUT" && e.range && !e.range.startsWith("bytes */")).map((e) => Number(/bytes (\d+)-/.exec(e.range!)![1]));

describe("resumable uploads", () => {
  test("data up to 256 KiB is one request, larger data goes chunked with chunks doubling from 256 KiB", async () => {
    await uploadBytesResumable(ref(getStorage(app), "small.bin"), testBytes(256 * 1024));
    expect(ctx.log.map((e) => e.route)).toEqual(["/sign", "/upload"]);
    ctx.log.length = 0;
    const data = testBytes(3 * MiB + 5);
    const snap = await uploadBytesResumable(ref(getStorage(app), "big.bin"), data);
    expect(snap.state).toBe("success");
    expect(ctx.log[0].route).toBe("/resumable");
    const sizes = ctx.log
      .filter((e) => e.route === "/session")
      .map((e) => {
        const m = /bytes (\d+)-(\d+)\//.exec(e.range!)!;
        return Number(m[2]) - Number(m[1]) + 1;
      });
    expect(sizes).toEqual([256 * 1024, 512 * 1024, MiB, 3 * MiB + 5 - 256 * 1024 - 512 * 1024 - MiB]);
    expect(snap.metadata.size).toBe(data.byteLength);
    expect(snap.metadata.generation).toMatch(/^\d{16,}$/);
    expect(snap.metadata.metageneration).toBe("1");
    expect(await storedCrc("media/big.bin")).toEqual({ crc: crc32cToBase64(crc32c(data)), size: data.byteLength });
    // The chunks are gone; only the session's result marker stays until the session expires.
    expect((await keysUnder(ctx.fsa, "_uploads/")).every((k) => k.endsWith("/done.json"))).toBe(true);
    expect(ctx.events.filter((e) => e.kind === "storage.object.finalized")).toHaveLength(2);
  });

  test("a 64 MiB upload survives connections cut at 30% and 70% and ends with the right CRC-32C", async () => {
    const size = 64 * MiB;
    const data = testBytes(size, 7);
    const proxy = new FaultProxy(ctx.api.port as number, [Math.floor(size * 0.3), Math.floor(size * 0.7)]);
    try {
      // No connection reuse: Bun's fetch silently resends a request whose reused connection dies, which would hide
      // the cut from the task (browsers do not do that for uploads).
      configureStorageWeb({
        endpoint: `http://127.0.0.1:${proxy.port}/storage`,
        getAuthToken: () => "good-user",
        defaultBucket: "my-app.appspot.com",
        fetch: (input, init) => fetch(input, { ...init, keepalive: false }),
      });
      const task = uploadBytesResumable(ref(getStorage(app), "video/huge.bin"), data, { contentType: "video/mp4", customMetadata: { take: "3" } });
      const progress: number[] = [];
      task.on("state_changed", (s) => void progress.push(s.bytesTransferred));
      const snap = await task;
      expect(proxy.cuts).toBe(2);
      expect(snap.state).toBe("success");
      expect(snap.bytesTransferred).toBe(size);
      const want = crc32cToBase64(crc32c(data));
      expect(await storedCrc("media/video/huge.bin")).toEqual({ crc: want, size });
      const md = await getMetadata(ref(getStorage(app), "video/huge.bin"));
      expect(md.contentType).toBe("video/mp4");
      expect(md.customMetadata).toEqual({ take: "3" });
      expect((await ctx.storage.bucket("media").file("video/huge.bin").getMetadata())[0].crc32c).toBe(want);
      // After each cut the client asked for the offset and went on from there: one session, no restart from 0.
      expect(ctx.log.filter((e) => e.route === "/resumable")).toHaveLength(1);
      expect(chunkStarts(ctx.log).filter((s) => s === 0)).toHaveLength(1);
      expect(ctx.log.filter((e) => e.range?.startsWith("bytes */")).length).toBeGreaterThanOrEqual(2);
      expect(ctx.events.filter((e) => e.kind === "storage.object.finalized" && e.subject === "media/video/huge.bin")).toHaveLength(1);
      expect(progress.at(-1)).toBe(size);
    } finally {
      proxy.stop();
    }
  }, 60_000);

  // The WP4 acceptance run: 2 GiB from a file on disk (a Blob, read lazily as in a browser), connections cut at 30%
  // and 70%. Not part of `bun run test` (it writes about 6 GiB of temporary files and takes minutes), so it is only
  // defined when asked for: `bun run test:big-upload` (CINDER_BIG_UPLOAD=1 bun test test/resumable.test.ts).
  if (process.env.CINDER_BIG_UPLOAD === "1") test(
    "a 2 GiB upload from a file survives connections cut at 30% and 70% with the right CRC-32C",
    async () => {
      const size = 2 * 1024 * MiB;
      const src = `${ctx.t.dir}-big-source.bin`;
      const writer = Bun.file(src).writer();
      let crc = 0;
      const block = testBytes(16 * MiB, 99);
      for (let off = 0; off < size; off += block.byteLength) {
        block[0] = off / block.byteLength; // every block a little different
        crc = crc32c(block, crc);
        writer.write(block);
        await writer.flush();
      }
      await writer.end();
      const proxy = new FaultProxy(ctx.api.port as number, [Math.floor(size * 0.3), Math.floor(size * 0.7)]);
      try {
        configureStorageWeb({
          endpoint: `http://127.0.0.1:${proxy.port}/storage`,
          getAuthToken: () => "good-user",
          defaultBucket: "my-app.appspot.com",
          fetch: (input, init) => fetch(input, { ...init, keepalive: false }),
        });
        const started = Date.now();
        const snap = await uploadBytesResumable(ref(getStorage(app), "video/2gib.bin"), Bun.file(src, { type: "video/mp4" }));
        console.log(`2 GiB upload with 2 cuts: ${((Date.now() - started) / 1000).toFixed(1)} s`);
        expect(proxy.cuts).toBe(2);
        expect(snap.bytesTransferred).toBe(size);
        expect(ctx.log.filter((e) => e.route === "/resumable")).toHaveLength(1);
        expect(chunkStarts(ctx.log).filter((s) => s === 0)).toHaveLength(1);
        expect(await storedCrc("media/video/2gib.bin")).toEqual({ crc: crc32cToBase64(crc), size });
        expect((await ctx.storage.bucket("media").file("video/2gib.bin").getMetadata())[0].crc32c).toBe(crc32cToBase64(crc));
      } finally {
        proxy.stop();
        await Bun.file(src).delete();
      }
    },
    20 * 60_000
  );

  test("pause() aborts the chunk in flight; resume() asks for the server offset and continues from it", async () => {
    const size = 6 * MiB;
    const data = testBytes(size, 11);
    // The third chunk is held at the server, so the pause lands while it is in flight.
    let arrived!: () => void;
    const inFlight = new Promise<void>((r) => (arrived = r));
    ctx.hook = async (req, route) => {
      if (route === "/session" && req.headers.get("content-range")?.startsWith(`bytes ${768 * 1024}-`)) {
        arrived();
        await Bun.sleep(200);
      }
      return undefined;
    };
    const task = uploadBytesResumable(ref(getStorage(app), "p/resume.bin"), data);
    const states: string[] = [];
    task.on("state_changed", (s) => void states.push(s.state));
    await inFlight;
    expect(task.pause()).toBe(true);
    expect(task.pause()).toBe(false);
    // Pausing shows as running until the aborted request has settled.
    expect(task.snapshot.state).toBe("running");
    const paused = await waitForState(task, "paused");
    expect(paused.bytesTransferred).toBe(768 * 1024);
    // Firebase rules: a paused task cannot be cancelled, only resumed.
    expect(task.cancel()).toBe(false);
    await Bun.sleep(300);
    const before = ctx.log.length;
    expect(task.resume()).toBe(true);
    expect(task.resume()).toBe(false);
    const snap = await task;
    expect(snap.state).toBe("success");
    const after = ctx.log.slice(before);
    expect(after[0].range).toBe(`bytes */${size}`);
    expect(after.some((e) => e.route === "/resumable")).toBe(false);
    // The held chunk may or may not have been kept by the server; either way the upload goes on from its offset.
    expect([768 * 1024, 1792 * 1024]).toContain(chunkStarts(after)[0]);
    expect(chunkStarts(after)).not.toContain(0);
    expect(states.indexOf("paused")).toBeGreaterThan(0);
    expect(states.indexOf("paused")).toBeLessThan(states.lastIndexOf("running"));
    expect(await storedCrc("media/p/resume.bin")).toEqual({ crc: crc32cToBase64(crc32c(data)), size });
  }, 30_000);

  test("pause() between chunks continues at the known offset on resume()", async () => {
    const data = testBytes(2 * MiB, 12);
    const task = uploadBytesResumable(ref(getStorage(app), "p/between.bin"), data);
    const first = await waitForProgress(task, 1);
    expect(task.pause()).toBe(true);
    await waitForState(task, "paused");
    const before = ctx.log.length;
    expect(task.resume()).toBe(true);
    await task;
    expect(chunkStarts(ctx.log.slice(before))[0]).toBe(first.bytesTransferred);
    expect(await storedCrc("media/p/between.bin")).toEqual({ crc: crc32cToBase64(crc32c(data)), size: data.byteLength });
  });

  test("cancel() rejects with storage/canceled, drops the session and stores nothing", async () => {
    const task = uploadBytesResumable(ref(getStorage(app), "c/cancel.bin"), testBytes(4 * MiB));
    let observed: StorageError | null = null;
    task.on("state_changed", null, (e) => {
      observed = e;
    });
    await waitForProgress(task, 1);
    expect(task.cancel()).toBe(true);
    expect(task.cancel()).toBe(false);
    const err: any = await task.then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(StorageError);
    expect(err.code).toBe("storage/canceled");
    expect(observed!.code).toBe("storage/canceled");
    expect(task.snapshot.state).toBe("canceled");
    expect(task.resume()).toBe(false);
    for (let i = 0; i < 50 && (await keysUnder(ctx.fsa, "_uploads/")).length; i++) await Bun.sleep(20);
    expect(await keysUnder(ctx.fsa, "_uploads/")).toEqual([]);
    expect(await ctx.fsa.exists("media/c/cancel.bin")).toBe(false);
    expect(ctx.events).toHaveLength(0);
  });

  test("with uploadSessions, a new task for the same data resumes the saved session after a reload", async () => {
    const saved = new Map<string, string>();
    const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) };
    configureStorageWeb({ endpoint: ctx.endpoint, getAuthToken: () => "good-user", defaultBucket: "my-app.appspot.com", uploadSessions: store });
    const size = 5 * MiB;
    const data = testBytes(size, 21);
    const first = uploadBytesResumable(ref(getStorage(app), "r/reload.bin"), data);
    await waitForProgress(first, 768 * 1024);
    first.pause();
    const at = (await waitForState(first, "paused")).bytesTransferred;
    expect(saved.size).toBe(1);
    // "Reload": the old task is gone, a new one starts for the same file.
    const before = ctx.log.length;
    const second = uploadBytesResumable(ref(getStorage(app), "r/reload.bin"), data);
    const snap = await second;
    expect(snap.state).toBe("success");
    const after = ctx.log.slice(before);
    expect(after.some((e) => e.route === "/resumable")).toBe(false);
    expect(after[0].range).toBe(`bytes */${size}`);
    expect(chunkStarts(after)[0]).toBe(at);
    expect(saved.size).toBe(0);
    expect(await storedCrc("media/r/reload.bin")).toEqual({ crc: crc32cToBase64(crc32c(data)), size });
  });

  test("a saved session the server no longer knows falls back to a fresh session", async () => {
    const saved = new Map<string, string>();
    const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) };
    configureStorageWeb({ endpoint: ctx.endpoint, getAuthToken: () => "good-user", defaultBucket: "my-app.appspot.com", uploadSessions: store });
    const data = testBytes(MiB, 5);
    const first = uploadBytesResumable(ref(getStorage(app), "r/stale.bin"), data);
    await waitForProgress(first, 1);
    first.pause();
    await waitForState(first, "paused");
    for (const k of saved.keys()) saved.set(k, `${ctx.endpoint}/session?u=not-a-valid-session.token`);
    const snap = await uploadBytesResumable(ref(getStorage(app), "r/stale.bin"), data);
    expect(snap.state).toBe("success");
    expect(await storedCrc("media/r/stale.bin")).toEqual({ crc: crc32cToBase64(crc32c(data)), size: MiB });
  });

  test("retryable failures back off and end in storage/retry-limit-exceeded after maxUploadRetryTime", async () => {
    ctx.hook = (req, route) => (route === "/session" ? new Response("busy", { status: 503 }) : undefined);
    const storage = getStorage(app);
    storage.maxUploadRetryTime = 1500;
    const started = Date.now();
    const err: any = await uploadBytesResumable(ref(storage, "x/retry.bin"), testBytes(300 * 1024))
      .then(
        () => null,
        (e) => e
      )
      .finally(() => (storage.maxUploadRetryTime = 600000));
    expect(err.code).toBe("storage/retry-limit-exceeded");
    // Sleeps of 1 s and 2 s: the second one is past 1.5 s, so the task gives up after about 3 s.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  }, 15_000);

  test("non-retryable errors fail the task at once (authorization)", async () => {
    configureStorageWeb({ endpoint: ctx.endpoint, getAuthToken: () => "bad-user", defaultBucket: "my-app.appspot.com" });
    const err: any = await uploadBytesResumable(ref(getStorage(app), "x/denied.bin"), testBytes(300 * 1024)).then(
      () => null,
      (e) => e
    );
    expect(err.code).toBe("storage/unauthorized");
    expect(err.status).toBe(403);
  });
});

describe("the session protocol", () => {
  async function startSession(path: string, size: number): Promise<string> {
    const res = await fetch(`${ctx.endpoint}/resumable`, {
      method: "POST",
      headers: { authorization: "Bearer good-user", "content-type": "application/json" },
      body: JSON.stringify({ bucket: "my-app.appspot.com", path, contentType: "application/octet-stream", size }),
    });
    expect(res.status).toBe(200);
    return new URL((await res.json()).sessionUrl, ctx.endpoint).toString();
  }

  const put = (url: string, range: string, body?: Uint8Array, extra: Record<string, string> = {}) =>
    fetch(url, { method: "PUT", headers: { "content-range": range, ...extra }, body: body as BodyInit | undefined, redirect: "manual" });

  test("308 with Range and {committed}; out-of-order chunks are refused with the current offset; query answers", async () => {
    const data = testBytes(1000);
    const url = await startSession("proto/a.bin", 1000);
    let res = await put(url, "bytes */1000");
    expect(res.status).toBe(308);
    expect(res.headers.get("range")).toBeNull();
    expect(await res.json()).toEqual({ committed: 0 });
    res = await put(url, "bytes 0-399/1000", data.subarray(0, 400));
    expect(res.status).toBe(308);
    expect(res.headers.get("range")).toBe("bytes=0-399");
    res = await put(url, "bytes 600-999/1000", data.subarray(600));
    expect(res.status).toBe(308);
    expect(await res.json()).toEqual({ committed: 400 });
    res = await put(url, "bytes 400-999/2000", data.subarray(400));
    expect(res.status).toBe(400);
    res = await put(url, "bytes 400-999/1000", data.subarray(400), { "x-goog-hash": `crc32c=${crc32cToBase64(crc32c(data))}` });
    expect(res.status).toBe(200);
    const done = await res.json();
    expect(done.size).toBe(1000);
    expect(done.crc32c).toBe(crc32cToBase64(crc32c(data)));
    // Every later request on a finished session answers with the result.
    res = await put(url, "bytes */1000");
    expect(res.status).toBe(200);
    expect((await res.json()).generation).toBe(done.generation);
  });

  test("a final chunk with the wrong x-goog-hash stores nothing and drops the session", async () => {
    const data = testBytes(5000);
    const url = await startSession("proto/bad.bin", 5000);
    const res = await put(url, "bytes 0-4999/5000", data, { "x-goog-hash": `crc32c=${crc32cToBase64(crc32c(data) ^ 1)}` });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("storage/invalid-checksum");
    expect(await ctx.fsa.exists("media/proto/bad.bin")).toBe(false);
    expect(await keysUnder(ctx.fsa, "_uploads/")).toEqual([]);
  });

  test("two requests finishing the same session at once write one object and one event", async () => {
    const data = testBytes(4096);
    const url = await startSession("proto/race.bin", 4096);
    // Both carry the final chunk: both stage it, both see the session complete, only one may assemble it.
    const [a, b] = await Promise.all([put(url, "bytes 0-4095/4096", data), put(url, "bytes 0-4095/4096", data)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const [ja, jb] = [await a.json(), await b.json()];
    expect(ja.generation).toBe(jb.generation);
    expect(ctx.events.filter((e) => e.kind === "storage.object.finalized")).toHaveLength(1);
  });

  test("invalid and expired sessions answer 404; DELETE answers 499 and removes the chunks", async () => {
    expect((await put(`${ctx.endpoint}/session?u=nope`, "bytes */10")).status).toBe(404);
    const url = await startSession("proto/del.bin", 2000);
    await put(url, "bytes 0-999/2000", testBytes(1000));
    expect((await keysUnder(ctx.fsa, "_uploads/")).length).toBe(1);
    const res = await fetch(url, { method: "DELETE" });
    expect(res.status).toBe(499);
    expect(await keysUnder(ctx.fsa, "_uploads/")).toEqual([]);
  });
});
