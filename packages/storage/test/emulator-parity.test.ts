// Parity with the real Firebase web SDK (firebase/storage) against the Firebase Storage emulator: the same scenario
// runs through both stacks (Firebase SDK + emulator, Cinder's web client + handler) and the observable traces must
// match: upload task event sequences and progress, pause / resume / cancel answers, list paging, metadata fields,
// error codes. `bun run test` starts a Storage emulator on a free port (scripts/with-emulators.ts sets
// CINDER_TEST_STORAGE_EMULATOR and CINDER_TEST_REQUIRE_SERVICES=1, so a missing emulator fails the run). Run alone, it
// uses CINDER_STORAGE_EMULATOR (default 127.0.0.1:19498) and skips when nothing answers there:
//   firebase emulators:start --only storage --project demo-wp4   (rules: allow read, write: if true)
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import * as fb from "firebase/storage";
import { MemoryAdapter } from "../src/adapters/memory";
import { createStorage } from "../src/admin";
import { createStorageHandler } from "../src/server";
import * as cinder from "../src/web";
import { TEST_UPLOAD_SECRET } from "./helpers";

const EMULATOR = process.env.CINDER_STORAGE_EMULATOR ?? process.env.CINDER_TEST_STORAGE_EMULATOR ?? "127.0.0.1:19498";
const PROJECT = "demo-wp4";
const BUCKET = `${PROJECT}.appspot.com`;
const reachable = await fetch(`http://${EMULATOR}/v0/b/${BUCKET}/o`, { signal: AbortSignal.timeout(1000) }).then(
  (r) => r.ok,
  () => false
);
if (!reachable && process.env.CINDER_TEST_REQUIRE_SERVICES === "1") throw new Error(`[cinder tests] no Firebase Storage emulator at ${EMULATOR} and CINDER_TEST_REQUIRE_SERVICES=1`);
if (!reachable) console.warn(`[cinder tests] no Firebase Storage emulator at ${EMULATOR}: parity tests skipped`);
const d = reachable ? describe : describe.skip;

/** The calls a scenario needs, from either SDK. */
interface Api {
  name: string;
  root(): any;
  ref(path: string): any;
  uploadBytesResumable(r: any, data: Uint8Array, md?: any): any;
  uploadBytes(r: any, data: Uint8Array, md?: any): Promise<any>;
  list(r: any, o?: any): Promise<any>;
  listAll(r: any): Promise<any>;
  getMetadata(r: any): Promise<any>;
  updateMetadata(r: any, md: any): Promise<any>;
  deleteObject(r: any): Promise<void>;
  getBytes(r: any, max?: number): Promise<ArrayBuffer>;
}

let app: FirebaseApp;
let api: { firebase: Api; cinder: Api };
let server: ReturnType<typeof Bun.serve> | null = null;
let run = 0;

beforeAll(async () => {
  if (!reachable) return;
  app = initializeApp({ projectId: PROJECT, storageBucket: BUCKET, apiKey: "synthetic-api-key" }, `parity-${Date.now()}`);
  const fbs = fb.getStorage(app);
  const [host, port] = EMULATOR.split(":");
  fb.connectStorageEmulator(fbs, host, Number(port));
  const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET });
  const handler = createStorageHandler({ secret: TEST_UPLOAD_SECRET, storage, authorize: async () => true, maxBytes: 64 * 1024 * 1024 });
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  cinder.configureStorageWeb({ endpoint: `http://127.0.0.1:${server.port}/storage`, defaultBucket: BUCKET });
  const cs = cinder.getStorage({ options: { storageBucket: BUCKET } });
  api = {
    firebase: {
      name: "firebase",
      root: () => fb.ref(fbs),
      ref: (p) => fb.ref(fbs, p),
      uploadBytesResumable: (r, data, md) => fb.uploadBytesResumable(r, data, md),
      uploadBytes: (r, data, md) => fb.uploadBytes(r, data, md),
      list: (r, o) => fb.list(r, o),
      listAll: (r) => fb.listAll(r),
      getMetadata: (r) => fb.getMetadata(r),
      updateMetadata: (r, md) => fb.updateMetadata(r, md),
      deleteObject: (r) => fb.deleteObject(r),
      getBytes: (r, max) => fb.getBytes(r, max),
    },
    cinder: {
      name: "cinder",
      root: () => cinder.ref(cs),
      ref: (p) => cinder.ref(cs, p),
      uploadBytesResumable: (r, data, md) => cinder.uploadBytesResumable(r, data, md),
      uploadBytes: (r, data, md) => cinder.uploadBytes(r, data, md),
      list: (r, o) => cinder.list(r, o),
      listAll: (r) => cinder.listAll(r),
      getMetadata: (r) => cinder.getMetadata(r),
      updateMetadata: (r, md) => cinder.updateMetadata(r, md),
      deleteObject: (r) => cinder.deleteObject(r),
      getBytes: (r, max) => cinder.getBytes(r, max),
    },
  };
});

afterAll(async () => {
  server?.stop(true);
  cinder.configureStorageWeb(null);
  if (app) await deleteApp(app);
});

/** Runs `scenario` on both stacks, each under its own fresh folder, and expects equal traces. */
async function parity<T>(scenario: (a: Api, dir: string) => Promise<T>): Promise<T> {
  const dir = `parity-${Date.now()}-${run++}`;
  const [want, got] = await Promise.all([scenario(api.firebase, dir), scenario(api.cinder, dir)]);
  expect(got).toEqual(want);
  return want;
}

const bytes = (n: number) => new Uint8Array(n).map((_, i) => (i * 31) & 0xff);
/** Outcome of a call: a synchronous throw, a rejection (with its code) or a value. */
async function settle<T>(call: () => Promise<T>): Promise<{ threw: string } | { rejected: string } | { ok: unknown }> {
  let p: Promise<T>;
  try {
    p = call();
  } catch (e: any) {
    return { threw: e?.code };
  }
  return p.then(
    (v) => ({ ok: v as unknown }),
    (e) => ({ rejected: e?.code })
  );
}

/** Observer trace: every next() state and byte count, and whether error / complete ran. */
function trace(task: any): Promise<string[]> {
  const out: string[] = [];
  return new Promise((resolve) => {
    task.on(
      "state_changed",
      (s: any) => out.push(`next ${s.state} ${s.bytesTransferred}/${s.totalBytes}`),
      (e: any) => resolve([...out, `error ${e.code}`]),
      () => resolve([...out, "complete"])
    );
  });
}

d("parity with the Firebase SDK and the Storage emulator", () => {
  test("a small upload: one request, the same observer events", async () => {
    const t = await parity(async (a, dir) => {
      const task = a.uploadBytesResumable(a.ref(`${dir}/small.txt`), bytes(1000), { contentType: "text/plain" });
      const events = await trace(task);
      const snap = await task;
      return { events, state: snap.state, final: task.snapshot.state, bytes: snap.bytesTransferred };
    });
    expect(t.events.at(-1)).toBe("complete");
  });

  test("a chunked upload: the same progress steps (256 KiB, then doubling)", async () => {
    const t = await parity(async (a, dir) => {
      const task = a.uploadBytesResumable(a.ref(`${dir}/big.bin`), bytes(3 * 1024 * 1024 + 17));
      const events = await trace(task);
      await task;
      return events;
    });
    expect(t.length).toBeGreaterThan(4);
  }, 30_000);

  test("pause / resume / cancel answer the same in every state", async () => {
    await parity(async (a, dir) => {
      const task = a.uploadBytesResumable(a.ref(`${dir}/p.bin`), bytes(2 * 1024 * 1024));
      const answers: Array<string | boolean> = [];
      const events = trace(task);
      answers.push(task.pause(), task.pause(), task.snapshot.state);
      await new Promise<void>((r) => {
        const off = task.on("state_changed", (s: any) => {
          if (s.state === "paused") {
            off();
            r();
          }
        });
      });
      answers.push(task.snapshot.state, task.cancel(), task.resume(), task.resume(), task.snapshot.state);
      await task;
      answers.push(task.pause(), task.resume(), task.cancel(), task.snapshot.state);
      const ev = await events;
      // Bytes at pause depend on timing; the shape of the sequence does not.
      return { answers, states: ev.map((e) => e.split(" ").slice(0, 2).join(" ")).filter((e, i, all) => e !== all[i - 1]) };
    });
  }, 30_000);

  test("cancel rejects with storage/canceled", async () => {
    await parity(async (a, dir) => {
      const task = a.uploadBytesResumable(a.ref(`${dir}/c.bin`), bytes(1024 * 1024));
      const events = trace(task);
      const first = task.cancel();
      const outcome = await settle(() => task);
      return { first, outcome, state: task.snapshot.state, last: (await events).at(-1), again: task.cancel() };
    });
  });

  test("list paging: every entry exactly once across pages, page tokens continue, the same argument errors", async () => {
    // The emulator counts only items against maxResults and repeats every prefix on each page. Production Firebase
    // Storage lists through Cloud Storage, whose maxResults is the "maximum combined number of entries in items[]
    // and prefixes[]" in name order; Cinder does that. So pages are compared by what they add up to.
    const pageSizes: Record<string, number[]> = {};
    await parity(async (a, dir) => {
      const names = ["a.txt", "b.txt", "c.txt", "sub1/x.txt", "sub2/y.txt", "sub2/deeper/z.txt"];
      await Promise.all(names.map((n) => a.uploadBytes(a.ref(`${dir}/${n}`), bytes(3))));
      const items: string[] = [];
      const prefixes = new Set<string>();
      let pageToken: string | undefined;
      let pages = 0;
      pageSizes[a.name] = [];
      do {
        const res = await a.list(a.ref(dir), { maxResults: 2, pageToken });
        items.push(...res.items.map((i: any) => i.name));
        for (const p of res.prefixes) prefixes.add(p.name);
        pageSizes[a.name].push(res.items.length + res.prefixes.length);
        pageToken = res.nextPageToken;
        pages++;
      } while (pageToken && pages < 10);
      const all = await a.listAll(a.ref(dir));
      const bad = [await settle(() => a.list(a.ref(dir), { maxResults: 0 })), await settle(() => a.list(a.ref(dir), { maxResults: 1001 }))];
      return {
        items,
        prefixes: [...prefixes].sort(),
        all: { items: all.items.map((i: any) => i.fullPath.slice(dir.length)), prefixes: all.prefixes.map((p: any) => p.name) },
        bad,
      };
    });
    expect(pageSizes.cinder).toEqual([2, 2, 1]);
  });

  test("metadata: the same fields, content language and encoding, null clears, metageneration counts", async () => {
    await parity(async (a, dir) => {
      const r = a.ref(`${dir}/m.txt`);
      await a.uploadBytes(r, bytes(10), { contentType: "text/plain", customMetadata: { owner: "ana" }, contentLanguage: "de", cacheControl: "no-cache" });
      const shape = (m: any) => ({
        keys: Object.keys(m)
          .filter((k) => m[k] !== undefined && k !== "ref" && k !== "downloadTokens")
          .sort(),
        name: m.name,
        fullPath: m.fullPath,
        bucket: m.bucket,
        size: m.size,
        contentType: m.contentType,
        contentLanguage: m.contentLanguage,
        cacheControl: m.cacheControl,
        customMetadata: m.customMetadata,
        metageneration: m.metageneration,
        generationIsNumber: /^\d+$/.test(m.generation),
        md5: typeof m.md5Hash,
      });
      const first = shape(await a.getMetadata(r));
      const updated = shape(await a.updateMetadata(r, { contentLanguage: null, customMetadata: { owner: "bo", team: "x" } }));
      const removedKey = shape(await a.updateMetadata(r, { customMetadata: { team: null } }));
      return { first, updated, removedKey };
    });
  });

  test("error codes: missing objects, size limits, root operations", async () => {
    await parity(async (a, dir) => {
      const missing = a.ref(`${dir}/nope.txt`);
      await a.uploadBytes(a.ref(`${dir}/ten.bin`), bytes(10));
      let rootUpload: string | undefined;
      try {
        a.uploadBytesResumable(a.root(), bytes(1));
      } catch (e: any) {
        rootUpload = e.code;
      }
      return {
        getMetadata: await settle(() => a.getMetadata(missing)),
        deleteObject: await settle(() => a.deleteObject(missing)),
        getBytes: await settle(() => a.getBytes(missing)),
        updateMissing: await settle(() => a.updateMetadata(missing, { cacheControl: "x" })),
        truncated: await settle(() => a.getBytes(a.ref(`${dir}/ten.bin`), 5).then((b) => b.byteLength)),
        rootUpload,
        rootDelete: await settle(() => a.deleteObject(a.root())),
        rootMetadata: await settle(() => a.getMetadata(a.root())),
        rootUploadBytes: await settle(() => a.uploadBytes(a.root(), bytes(1))),
      };
    });
  });
});
