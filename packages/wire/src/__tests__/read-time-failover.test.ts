// A client that moves from one server process to another (a rolling deploy, a load balancer) keeps getting snapshots.
// The Firestore SDKs do not raise a watch snapshot whose read time is older than the last one they saw, and each
// process has a change feed with a read time of its own. An idle feed only refreshes it on its safety poll, so the
// first snapshot of a new target must not go out with the feed's last known read time: a client that saw a later one
// from the other process would drop it, and its new listener would stay empty.
// Uses the official web SDK (Node build, gRPC) through a TCP proxy that switches servers. Synthetic data only.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { createServer, connect, type Server, type Socket } from "node:net";
import { pgGate } from "@cinderdb/core/testing";
import { ChangeFeed, SubscriptionHub, loadCoreEngine } from "@cinderdb/realtime";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { initializeFirestore, connectFirestoreEmulator, terminate, collection, doc, onSnapshot, setDoc, type Firestore } from "firebase/firestore";
import { createWireServer, type WireServer } from "../index";
import { ADMIN_TOKEN, allowAll, startCinder, type Cinder } from "./harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

describe("a client moves to another server process", () => {
  let one: Cinder;
  let feed2: ChangeFeed;
  let hub2: SubscriptionHub;
  let wire2: WireServer;
  let proxy: Server;
  let app: FirebaseApp;
  let db: Firestore;
  let target = 0;
  let port2 = 0;
  const sockets = new Set<Socket>();
  const unsubs: (() => void)[] = [];

  beforeAll(async () => {
    one = await startCinder({ allowAnonymousWrites: true });
    proxy = createServer((c) => {
      const up = connect(target, "127.0.0.1");
      for (const s of [c, up]) {
        sockets.add(s);
        s.on("error", () => {});
        s.on("close", () => (sockets.delete(s), c.destroy(), up.destroy()));
      }
      c.pipe(up).pipe(c);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    target = one.port;
    app = initializeApp({ projectId: "demo-cinder", apiKey: "fake-api-key", appId: "1:1:web:1" }, `rt-failover-${Math.random()}`);
    db = initializeFirestore(app, {});
    connectFirestoreEmulator(db, "127.0.0.1", (proxy.address() as any).port);
    await setDoc(doc(db, "failover/a"), { v: 1 });
    await setDoc(doc(db, "failover/b"), { v: 1 });
    // The second process: started now, then idle (no writes, and no safety poll within the test).
    feed2 = new ChangeFeed({ pool: one.db.pool, listen: one.db.url, install: false, pollIntervalMs: 600_000, onError: () => {} });
    await feed2.start();
    hub2 = new SubscriptionHub({ feed: feed2, engine: await loadCoreEngine(), debounceMs: 5, onError: () => {} } as any);
    wire2 = createWireServer({ pool: one.db.pool, policy: allowAll, authenticate: async () => null, adminTokens: [ADMIN_TOKEN], realtime: { hub: hub2 }, onError: () => {} });
    target = one.port;
    port2 = (await wire2.listen(0, "127.0.0.1")).port;
  }, 30_000);
  afterAll(async () => {
    for (const u of unsubs) u();
    await terminate(db).catch(() => {});
    await deleteApp(app).catch(() => {});
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => proxy.close(() => r()));
    await wire2?.close();
    hub2?.close();
    await feed2?.stop().catch(() => {});
    await one?.close();
  });

  const fromServer = (attach: (cb: (s: any) => void) => () => void, ms: number) =>
    new Promise<any>((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      unsubs.push(
        attach((s) => {
          if (s.metadata.fromCache) return;
          clearTimeout(timer);
          resolve(s);
        })
      );
    });

  test("new document and query listeners get their first snapshot from the second process", async () => {
    await Bun.sleep(600);
    const first = await fromServer((cb) => onSnapshot(doc(db, "failover/a"), { includeMetadataChanges: true }, cb), 5000);
    expect(first?.data()).toEqual({ v: 1 });
    for (const u of unsubs.splice(0)) u();
    target = port2;
    for (const s of sockets) s.destroy();
    // One listener at a time: each attach makes the feed catch up, which would hide a stale first snapshot.
    const d = await fromServer((cb) => onSnapshot(doc(db, "failover/b"), { includeMetadataChanges: true }, cb), 5000);
    expect(d?.data()).toEqual({ v: 1 });
    const q = await fromServer((cb) => onSnapshot(collection(db, "failover"), { includeMetadataChanges: true }, cb), 5000);
    expect(q?.docs.map((x: any) => x.id)).toEqual(["a", "b"]);
    // A second query on the same result joins the hub's live view; it gets a usable read time too.
    const again = await fromServer((cb) => onSnapshot(collection(db, "failover"), { includeMetadataChanges: true }, cb), 5000);
    expect(again?.size).toBe(2);
  }, 30_000);
});
