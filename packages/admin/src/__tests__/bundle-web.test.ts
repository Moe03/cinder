// loadBundle / namedQuery: a bundle built by @cinderdb/admin (same bytes as firebase-admin) seeds the cache, and
// getDocsFromCache(namedQuery(...)) answers with no server at all. The real firebase web SDK loads the same bundle.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { Firestore as AdminFirestore, FieldValue, Timestamp as AdminTimestamp, ensureSchema } from "..";
import * as shim from "@cinderdb/web";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "@cinderdb/web/config";
import { _resetApps, initializeApp } from "@cinderdb/web/app";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const PROJECT = "demo-bundle";
let db: TestDb;
let admin: AdminFirestore;
let bundle: Buffer;

beforeAll(async () => {
  db = await createTestDb();
  admin = new AdminFirestore({ pool: db.pool, projectId: PROJECT });
  await ensureSchema(admin);
  const c = admin.collection("cities");
  await Promise.all([
    c.doc("sf").set({ name: "SF", pop: 870, at: AdminTimestamp.fromMillis(1500), loc: { lat: 1 }, tags: ["a", "b"], v: FieldValue.vector([1, 2]), ref: admin.doc("x/y") }),
    c.doc("la").set({ name: "LA", pop: 3900 }),
    c.doc("ny").set({ name: "NY", pop: 8400 }),
    c.doc("tiny").set({ name: "Tiny", pop: 1 }),
  ]);
  const big = await c.where("pop", ">", 500).orderBy("pop", "desc").limit(2).get();
  const last = await c.orderBy("pop").limitToLast(1).get();
  const missing = await c.doc("nowhere").get();
  bundle = admin.bundle("cities-1").add("big-cities", big).add("largest-last", last).add(missing).add(await c.doc("sf").get()).build();
});

afterAll(async () => {
  await db?.drop();
});

/** A web Firestore pointed at a port nothing listens on: every answer must come from the cache. */
function offlineDb(name: string): shim.Firestore {
  _resetDocstoreWebConfig();
  configureDocstoreWeb({ url: "ws://127.0.0.1:9/docstore/ws", reconnectInitialMs: 60_000, requestTimeoutMs: 500 });
  const app = initializeApp({ projectId: PROJECT }, name);
  return shim.getFirestore(app as any);
}

describe("loadBundle", () => {
  test("an admin-built bundle serves getDocsFromCache(namedQuery(...)) offline", async () => {
    const fs = offlineDb("bundle-offline");
    const progress: shim.LoadBundleTaskProgress[] = [];
    const task = shim.loadBundle(fs, bundle.toString("utf8"));
    task.onProgress((p) => progress.push(p));
    const final = await task;
    expect(final).toEqual({ taskState: "Success", documentsLoaded: 4, totalDocuments: 4, bytesLoaded: bundle.length, totalBytes: bundle.length - Number(/^\d+/.exec(bundle.toString())![0]) - /^\d+/.exec(bundle.toString())![0].length });
    expect(progress[progress.length - 1].taskState).toBe("Success");
    expect(progress.every((p, i) => i === 0 || p.documentsLoaded >= progress[i - 1].documentsLoaded)).toBe(true);

    const q = await shim.namedQuery(fs, "big-cities");
    expect(q).not.toBeNull();
    const snap = await shim.getDocsFromCache(q!);
    expect(snap.docs.map((d) => d.id)).toEqual(["ny", "la"]);
    expect(snap.metadata.fromCache).toBe(true);
    // The same query written by hand finds the same cached result.
    const byHand = await shim.getDocsFromCache(shim.query(shim.collection(fs, "cities"), shim.where("pop", ">", 500), shim.orderBy("pop", "desc"), shim.limit(2)));
    expect(byHand.docs.map((d) => d.id)).toEqual(["ny", "la"]);
    const last = await shim.getDocsFromCache((await shim.namedQuery(fs, "largest-last"))!);
    expect(last.docs.map((d) => d.id)).toEqual(["ny"]);
    expect(await shim.namedQuery(fs, "unknown")).toBeNull();

    const sf = await shim.getDocFromCache(shim.doc(fs, "cities/sf"));
    expect(sf.get("name")).toBe("SF");
    expect(sf.get("at")).toBeInstanceOf(shim.Timestamp);
    expect((sf.get("at") as shim.Timestamp).toMillis()).toBe(1500);
    expect(sf.get("v")).toBeInstanceOf(shim.VectorValue);
    expect(sf.get("ref").path).toBe("x/y");
    const nowhere = await shim.getDocFromCache(shim.doc(fs, "cities/nowhere"));
    expect(nowhere.exists()).toBe(false);

    // Loading the same bundle again is a no-op that still reports success.
    const again = await shim.loadBundle(fs, new Uint8Array(bundle).buffer);
    expect(again.taskState).toBe("Success");
    await shim.terminate(fs);
    _resetApps();
  });

  test("a ReadableStream source and listeners fed from the bundle", async () => {
    const fs = offlineDb("bundle-stream");
    const bytes = new Uint8Array(bundle);
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (let i = 0; i < bytes.length; i += 37) ctrl.enqueue(bytes.subarray(i, i + 37));
        ctrl.close();
      },
    });
    await shim.loadBundle(fs, stream);
    const q = (await shim.namedQuery(fs, "big-cities"))!;
    const ids = await new Promise<string[]>((res) => {
      const off = shim.onSnapshot(q, (s) => {
        off();
        res(s.docs.map((d) => d.id));
      });
    });
    expect(ids).toEqual(["ny", "la"]);
    await shim.terminate(fs);
    _resetApps();
  });

  test("broken bundles reject with invalid-argument and report Error", async () => {
    const fs = offlineDb("bundle-bad");
    const states: string[] = [];
    const t = shim.loadBundle(fs, "12{not json}");
    t.onProgress((p) => states.push(p.taskState));
    const e: any = await t.then(() => null, (x) => x);
    expect(e.code).toBe("invalid-argument");
    expect(states).toContain("Error");
    const cut = await shim.loadBundle(fs, bundle.toString("utf8").slice(0, bundle.length - 20)).catch((x) => x);
    expect((cut as any).code).toBe("invalid-argument");
    await shim.terminate(fs);
    _resetApps();
  });

  test("the real firebase web SDK loads a Cinder-built bundle", async () => {
    const fb = await import("firebase/app");
    const fbfs = await import("firebase/firestore");
    const app = fb.initializeApp({ projectId: PROJECT, apiKey: "test" }, "real-sdk-bundle");
    const fs = fbfs.initializeFirestore(app, { localCache: fbfs.memoryLocalCache() });
    fbfs.setLogLevel("silent");
    const p = await fbfs.loadBundle(fs, bundle.toString("utf8"));
    expect(p.taskState).toBe("Success");
    expect(p.documentsLoaded).toBe(4);
    const q = await fbfs.namedQuery(fs, "big-cities");
    const snap = await fbfs.getDocsFromCache(q!);
    expect(snap.docs.map((d) => d.id)).toEqual(["ny", "la"]);
    const sf = await fbfs.getDocFromCache(fbfs.doc(fs, "cities/sf"));
    expect(sf.get("name")).toBe("SF");
    expect(sf.get("at").toMillis()).toBe(1500);
    await fbfs.terminate(fs);
    await fb.deleteApp(app);
  });
});

describe("cache index stubs and setLogLevel", () => {
  test("persistentCacheIndexManager is null for a memory cache; the index calls are accepted", async () => {
    const fs = offlineDb("idx");
    expect(shim.persistentCacheIndexManager(fs)).toBeNull();
    await shim.setIndexConfiguration(fs, { indexes: [{ collectionGroup: "c", fields: [{ fieldPath: "a", order: "ASCENDING" }] }] });
    await shim.setIndexConfiguration(fs, JSON.stringify({ indexes: [] }));
    expect(((await shim.setIndexConfiguration(fs, "{bad").catch((e) => e)) as any).code).toBe("invalid-argument");
    expect(() => shim.setLogLevel("verbose" as any)).toThrow();
    shim.setLogLevel("silent");
    shim.setLogLevel("error");
    await shim.terminate(fs);
    _resetApps();
  });
});
