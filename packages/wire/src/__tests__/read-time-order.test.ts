// Listen read times against a transaction that starts early and commits late, written by a second server process.
// The Firestore SDKs drop a watch update whose updateTime is not later than the version they already hold, and for
// a document target that is CURRENT without the document they hold "missing at readTime". So a snapshot whose
// readTime is at or after the updateTime of a write it does not include makes that write invisible to the client
// forever (it logs "Ignoring outdated watch update") when its cache keeps documents (persistence, or an LRU memory
// cache as here). Uses the official web SDK (Node build, gRPC) against cinder.
// Synthetic data only.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { initializeFirestore, memoryLocalCache, memoryLruGarbageCollector, connectFirestoreEmulator, terminate, doc, onSnapshot, type Firestore } from "firebase/firestore";
import { startCinder, type Cinder } from "./harness";
import { spawnWriter, type SlowWriter } from "../../../core/src/__tests__/fixtures/slow-writer-client";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("listen readTime vs. a late-committing transaction in another process", () => {
  let cinder: Cinder;
  let app: FirebaseApp;
  let db: Firestore;
  const writers: SlowWriter[] = [];
  const unsubs: (() => void)[] = [];

  beforeAll(async () => {
    cinder = await startCinder({ allowAnonymousWrites: true });
    app = initializeApp({ projectId: "demo-cinder", apiKey: "fake-api-key", appId: "1:1:web:1" }, `rt-order-${Math.random()}`);
    // An LRU cache keeps documents no target holds (as IndexedDB persistence does), so the client remembers "missing".
    db = initializeFirestore(app, { localCache: memoryLocalCache({ garbageCollector: memoryLruGarbageCollector() }) });
    connectFirestoreEmulator(db, "127.0.0.1", cinder.port);
  });
  afterAll(async () => {
    for (const u of unsubs) u();
    for (const w of writers) await w.close();
    await terminate(db).catch(() => {});
    await deleteApp(app).catch(() => {});
    await cinder?.close();
  });

  /** Listens to one document; resolves `first` with the first server snapshot. */
  function watch(path: string) {
    const seen: (Record<string, unknown> | null)[] = [];
    let first!: () => void;
    const firstSeen = new Promise<void>((r) => (first = r));
    unsubs.push(
      onSnapshot(doc(db, path), { includeMetadataChanges: true }, (s) => {
        if (s.metadata.fromCache) return;
        seen.push(s.exists() ? (s.data() as Record<string, unknown>) : null);
        first();
      })
    );
    return {
      seen,
      first: firstSeen,
      async until(pred: (d: Record<string, unknown> | null) => boolean, ms = 5000) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (seen.some(pred)) return true;
          await sleep(20);
        }
        return false;
      },
    };
  }

  const writer = () => {
    const w = spawnWriter(cinder.db.url);
    writers.push(w);
    return w;
  };

  test("transaction reads first, a listener attaches, then it writes and commits", async () => {
    const p = `rtorder/${Date.now().toString(36)}a`;
    const w = writer();
    await w.send({ op: "begin" });
    await w.send({ op: "read", path: `${p}/docs/x` });
    await sleep(30);
    const l = watch(`${p}/docs/y`);
    await l.first;
    expect(l.seen).toEqual([null]);
    await w.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/y`, data: { v: "late" } }] });
    await w.send({ op: "commit" });
    expect(await l.until((d) => d?.v === "late")).toBe(true);
  }, 20_000);

  test("transaction writes first, a listener attaches, then it writes again and commits", async () => {
    const p = `rtorder/${Date.now().toString(36)}b`;
    const w = writer();
    await w.send({ op: "begin" });
    await w.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/x`, data: { v: "early" } }] });
    await sleep(30);
    const lx = watch(`${p}/docs/x`);
    const ly = watch(`${p}/docs/y`);
    await Promise.all([lx.first, ly.first]);
    expect([lx.seen, ly.seen]).toEqual([[null], [null]]);
    await sleep(30);
    await w.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/y`, data: { v: "late" } }] });
    await w.send({ op: "commit" });
    expect(await ly.until((d) => d?.v === "late")).toBe(true);
    expect(await lx.until((d) => d?.v === "early")).toBe(true);
  }, 20_000);

  test("a listener on a document an older transaction rewrites after a newer one committed it", async () => {
    // Commit order on one document: B commits y, then A (first write earlier) writes y and commits. The client must
    // end on A's value: A's updateTime has to be later than B's although A wrote first.
    const p = `rtorder/${Date.now().toString(36)}c`;
    const a = writer();
    const b = writer();
    await a.send({ op: "begin" });
    await a.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/x`, data: { v: "a" } }] });
    await sleep(20);
    await b.send({ op: "auto", ops: [{ op: "set", path: `${p}/docs/y`, data: { v: "b" } }] });
    const ly = watch(`${p}/docs/y`);
    await ly.first;
    expect(await ly.until((d) => d?.v === "b")).toBe(true);
    await a.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/y`, data: { v: "a" } }] });
    await a.send({ op: "commit" });
    expect(await ly.until((d) => d?.v === "a")).toBe(true);
  }, 20_000);

  test("a write with a later version and an earlier update time than a transaction still in flight", async () => {
    // C holds the lowest version; A fixes its commit time; B takes a higher version and a later time; A writes (above
    // B's version, before B's time) and commits; C commits. The snapshot C's change raises is consistent below B's
    // version, so A's document is not in it yet, and its read time must be before A's update time.
    const p = `rtorder/${Date.now().toString(36)}d`;
    const [a, b, c] = [writer(), writer(), writer()];
    const la = watch(`${p}/docs/a`);
    const lc = watch(`${p}/docs/c`);
    await Promise.all([la.first, lc.first]);
    await c.send({ op: "begin" });
    await c.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/c`, data: { v: "c" } }] });
    await a.send({ op: "begin" });
    await a.send({ op: "sql", text: "select docstore_commit_ts()" });
    await sleep(5);
    await b.send({ op: "begin" });
    await b.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/b`, data: { v: "b" } }] });
    await a.send({ op: "write", ops: [{ op: "set", path: `${p}/docs/a`, data: { v: "a" } }] });
    await a.send({ op: "commit" });
    await c.send({ op: "commit" });
    expect(await lc.until((d) => d?.v === "c")).toBe(true);
    await sleep(50);
    await b.send({ op: "commit" });
    expect(await la.until((d) => d?.v === "a")).toBe(true);
  }, 20_000);
});
