// Network resilience: the browser client behind a fault-injecting proxy (faultProxy.ts) in front
// of the in-process realtime gateway, backed by the core engine on a throwaway local Postgres
// database. Skipped when local Postgres is not reachable. Synthetic data only.
//
// Checks: no duplicate writes when links die with writes or replies in flight (gateway + core
// de-duplicate by key, also across a page reload with IndexedDB persistence); no lost or
// out-of-order snapshots under link kills and latency (and docChanges indexes replay exactly),
// also for a writer that commits out of version order; a same-user token refresh after a resumed
// reconnect keeps the listeners; reconnect backoff is capped; hung handshakes are recycled; access lost on re-auth reaches the
// listener's error callback.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import {
  DocumentSnapshot,
  FirestoreError,
  QuerySnapshot,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  increment,
  initializeFirestore,
  notifyDocstoreAuthChanged,
  onSnapshot,
  orderBy,
  persistentLocalCache,
  query,
  setDoc,
  setDocstoreAuthTokenProvider,
  terminate,
  updateDoc,
  waitForPendingWrites,
  writeBatch,
} from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";
import { FaultProxy, prng } from "./faultProxy";
import { FakeIDBBackend, FakeIDBFactory, FakeLockManager, installFakeIndexedDb } from "./fakeIndexedDb";
import { tick, waitFor } from "./harness";

import { requireService, TEST_PG_URL as PG } from "@cinderdb/core/testing";

async function pgAvailable(): Promise<boolean> {
  const c = new Client({ connectionString: PG, connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

const enabled = requireService(await pgAvailable(), `a local Postgres at ${PG}`);
const d = enabled ? describe : describe.skip;

const RECONNECT_MAX_MS = 100;
let cleanup: Array<() => Promise<void> | void> = [];
let proxy: FaultProxy;
let gwUrl = "";
let store: any;
let core: any;
/** The test database's pool, for writers that must stay in flight (raw SQL, see heldInsert). */
let pool: import("pg").Pool;
const denied = new Set<string>();
let appSeq = 0;
/** Instances made by the current test, terminated after it (no stray reconnects into the next one). */
let perTest: Array<ReturnType<typeof getFirestore>> = [];

function configure(extra: Record<string, unknown> = {}) {
  _resetDocstoreWebConfig();
  configureDocstoreWeb({
    url: gwUrl,
    WebSocket: proxy.WebSocket as any,
    reconnectInitialMs: 10,
    reconnectMaxMs: RECONNECT_MAX_MS,
    unsubscribeDelayMs: 0,
    releaseTimeoutMs: 500,
    requestTimeoutMs: 0,
    heartbeatMs: 0,
    ...extra,
  });
  setDocstoreAuthTokenProvider(() => "user:tester");
}

function calm() {
  proxy.rules.refuse = false;
  proxy.rules.blackhole = false;
  proxy.rules.delayInMs = 0;
  proxy.rules.loseIn = () => false;
  proxy.rules.loseOut = () => false;
}

/** Server state of one document, read through core (not through the client under test). */
async function serverDoc(path: string): Promise<Record<string, any> | null> {
  const r = await store.get(path);
  return r ? r.data : null;
}

/**
 * Inserts `path` as a copy of the committed document `from` inside a transaction that stays open until commit() is
 * called: its version is taken now, so a later write that commits first gets a higher version (writers committing
 * out of version order, as concurrent backends do).
 */
async function heldInsert(path: string, from: string) {
  const c = await pool.connect();
  await c.query("begin");
  const parent = path.slice(0, path.lastIndexOf("/"));
  const r = await c.query(
    `insert into docstore_docs (path, parent, coll_id, doc_id, data) select $1, $2, $3, $4, data from docstore_docs where path = $5 returning version`,
    [path, parent, parent.split("/").pop(), path.split("/").pop(), from]
  );
  return {
    version: Number(r.rows[0].version),
    async commit() {
      try {
        await c.query("commit");
      } finally {
        c.release();
      }
    },
  };
}

/** Applies a server-side write as another backend would (change feed, no proxy). */
function serverWrite(ops: unknown[]) {
  return core.commitWireOps(store, ops);
}

/**
 * A minimal browser page for the transport's window listeners (visibilitychange, online, focus, pageshow). Install it
 * before the Firestore instance is created: the connection installs its listeners when it starts.
 */
function installFakePage(initial: "visible" | "hidden") {
  const g = globalThis as any;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const doc = Object.assign(new EventTarget(), { visibilityState: initial });
  const win = Object.assign(new EventTarget(), { document: doc });
  g.window = win;
  g.document = doc;
  return {
    show() {
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    hide() {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    fire(type: string) {
      win.dispatchEvent(new Event(type));
    },
    restore() {
      g.window = prevWindow;
      g.document = prevDocument;
    },
  };
}

d("resilience behind a fault-injecting proxy", () => {
  beforeAll(async () => {
    const { createTestDb } = await import("@cinderdb/realtime/__tests__/helpers");
    const { ChangeFeed } = await import("@cinderdb/realtime/changefeed");
    const { SubscriptionHub } = await import("@cinderdb/realtime/subscriptions");
    const { createPgGatewayStore, startStandaloneGateway } = await import("@cinderdb/realtime/gateway");
    const { loadCoreEngine } = await import("@cinderdb/realtime/engine");
    core = await import("@cinderdb/core");

    const tdb = await createTestDb(20);
    cleanup.push(() => tdb.drop());
    pool = tdb.pool;
    store = new core.DocStore(tdb.pool);
    await store.ensureSchema();
    const engine = await loadCoreEngine();
    const feed = new ChangeFeed({ pool: tdb.pool, listen: tdb.url, onError: () => {} });
    await feed.start();
    cleanup.unshift(() => feed.stop());
    const hub = new SubscriptionHub({ feed, engine, debounceMs: 5 });
    cleanup.unshift(() => hub.close());
    const gw = await startStandaloneGateway({
      hub,
      // Same adapter as /server (durable key de-dup in core).
      store: createPgGatewayStore({ pool: tdb.pool, engine, commitWrites: (ops, meta) => core.commitWireOps(store, ops as any, meta ? { idempotency: meta } : {}) as any }),
      authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
      policy: { check: async (ctx) => !!ctx.uid && !denied.has(ctx.uid) },
      sessionTtlMs: 5000,
      onError: () => {},
    });
    cleanup.unshift(() => gw.close());
    gwUrl = gw.url;
    proxy = new FaultProxy((globalThis as any).WebSocket);
    configure();
  }, 20000);

  afterEach(async () => {
    calm();
    for (const x of perTest) await terminate(x);
    perTest = [];
    denied.clear();
    setDocstoreAuthTokenProvider(() => "user:tester");
  });

  afterAll(async () => {
    for (const fn of cleanup) {
      try {
        await fn();
      } catch {
        // keep cleaning up
      }
    }
    cleanup = [];
    setDocstoreAuthTokenProvider(null);
    _resetDocstoreWebConfig();
  }, 20000);

  test("no duplicate writes: replies and writes lost with dying links, increments applied exactly once", async () => {
    configure();
    const db = getFirestore({ name: `res-w-${++appSeq}` });
    perTest.push(db);
    const ref = doc(db, "res/counter");
    await setDoc(ref, { n: 0, ids: [] });
    const rnd = prng(7);
    // Every lost frame also kills the link, and a reconnect re-sends every unacknowledged write,
    // so per-frame odds stay low enough for a burst of N writes to get through eventually.
    proxy.rules.loseIn = (m) => m.t === "res" && String(m.id).startsWith("w") && rnd() < 0.05;
    proxy.rules.loseOut = (m) => m.t === "write" && rnd() < 0.03;
    const chaos = setInterval(() => {
      if (rnd() < 0.3) proxy.killAll();
    }, 15);
    const N = 40;
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < N; i++) {
      if (i % 2) writes.push(updateDoc(ref, { n: increment(1), ids: arrayUnion(`w${i}`) }));
      else {
        const b = writeBatch(db);
        b.update(ref, { n: increment(1), ids: arrayUnion(`w${i}`) });
        writes.push(b.commit());
      }
      if (i % 5 === 0) await tick(3);
    }
    let settled: PromiseSettledResult<unknown>[];
    try {
      settled = await Promise.race([
        Promise.allSettled(writes),
        tick(15000).then(() => {
          const c = db._c as any;
          console.log("DEBUG", c.connection.state, c.mutations.map((m: any) => `${m.batchId}:${m.state}:${m.reqId}:${!!m.retryTimer}`).join(" "), proxy.lostIn, proxy.lostOut, proxy.kills);
          throw new Error("writes did not settle");
        }),
      ]);
    } finally {
      clearInterval(chaos);
      calm();
    }
    expect(settled.filter((r) => r.status === "rejected")).toEqual([]);
    expect(proxy.lostIn + proxy.lostOut).toBeGreaterThan(3);
    const server = await serverDoc("res/counter");
    expect(server!.n).toBe(N);
    expect([...server!.ids].sort()).toEqual(Array.from({ length: N }, (_, i) => `w${i}`).sort());
    expect((await getDocFromServer(ref)).data()!.n).toBe(N);
  }, 30000);

  test("no duplicate writes across a reload: reply lost, page closed, persisted write re-sent on a fresh session", async () => {
    configure();
    const restoreIdb = installFakeIndexedDb(new FakeIDBFactory(new FakeIDBBackend()), new FakeLockManager());
    try {
      const app = { name: `res-reload-${++appSeq}` };
      await serverWrite([{ op: "set", path: "res/reload", data: { n: 0 } }]);
      const db1 = initializeFirestore(app, { localCache: persistentLocalCache() });
      expect(await db1._c.persistenceReady()).toBe(true);
      await getDoc(doc(db1, "res/reload"));
      proxy.rules.loseIn = (m) => m.t === "res" && String(m.id).startsWith("w");
      proxy.rules.refuse = false;
      const w = updateDoc(doc(db1, "res/reload"), { n: increment(1) });
      w.catch(() => {});
      await waitFor(() => proxy.lostIn > 0, 3000, "reply lost");
      proxy.rules.refuse = true; // the page closes before it can reconnect
      await waitFor(async () => (await serverDoc("res/reload"))?.n === 1, 3000, "committed");
      await terminate(db1);
      calm();
      const db2 = initializeFirestore(app, { localCache: persistentLocalCache() });
      perTest.push(db2);
      expect(await db2._c.persistenceReady()).toBe(true);
      await waitForPendingWrites(db2);
      await tick(200);
      expect((await serverDoc("res/reload"))!.n).toBe(1);
      expect((await getDocFromServer(doc(db2, "res/reload"))).data()!.n).toBe(1);
    } finally {
      calm();
      restoreIdb();
    }
  }, 20000);

  test("no lost snapshots: a live query under link kills and latency converges, never goes back, docChanges replay exactly", async () => {
    configure();
    const db = getFirestore({ name: `res-snap-${++appSeq}` });
    perTest.push(db);
    const col = "res/live/items";
    const snaps: QuerySnapshot[] = [];
    const errors: FirestoreError[] = [];
    const unsub = onSnapshot(query(collection(db, col), orderBy("rank"), orderBy("rev")), { includeMetadataChanges: true }, (s) => snaps.push(s), (e) => errors.push(e));
    await waitFor(() => snaps.some((s) => !s.metadata.fromCache), 3000, "synced");

    const rnd = prng(42);
    proxy.rules.delayInMs = 3;
    const chaos = setInterval(() => {
      if (rnd() < 0.25) proxy.killAll();
    }, 20);
    const live = new Map<string, number>(); // id -> rev
    let rev = 0;
    // At least 200 steps, and more on a loaded machine until the link was really killed often enough (kills only
    // count while a link is up, so slow reconnects under load used to leave the run short of chaos).
    for (let i = 0; i < 200 || (proxy.kills <= 15 && i < 1000); i++) {
      if (i % 9 === 4) proxy.killAll(); // also kill mid-stream at fixed points, not just on the timer
      const ids = [...live.keys()];
      const r = rnd();
      rev++;
      if (r < 0.5 || ids.length < 3) {
        const id = `d${i}`;
        live.set(id, rev);
        await serverWrite([{ op: "set", path: `${col}/${id}`, data: { rank: Math.floor(rnd() * 10), rev } }]);
      } else if (r < 0.8) {
        const id = ids[Math.floor(rnd() * ids.length)];
        live.set(id, rev);
        await serverWrite([{ op: "set", path: `${col}/${id}`, data: { rank: Math.floor(rnd() * 10), rev } }]);
      } else {
        const id = ids[Math.floor(rnd() * ids.length)];
        live.delete(id);
        await serverWrite([{ op: "delete", path: `${col}/${id}` }]);
      }
      if (i % 3 === 0) await tick(4 + Math.floor(rnd() * 8));
    }
    clearInterval(chaos);
    calm();

    const want = (await store.query({ parent: col, where: [], orderBy: [{ field: "rank", dir: "asc" }, { field: "rev", dir: "asc" }, { field: "__name__", dir: "asc" }] })).map(
      (r: any) => `${r.path.split("/").pop()}@${r.data.rev}`
    );
    await waitFor(() => {
      const s = snaps[snaps.length - 1];
      return !s.metadata.fromCache && s.docs.map((x) => `${x.id}@${x.data().rev}`).join() === want.join();
    }, 5000, "converged").catch((e) => {
      const s = snaps[snaps.length - 1];
      console.log("WANT", want.join());
      console.log("GOT ", s.metadata.fromCache, s.docs.map((x) => `${x.id}@${x.data().rev}`).join());
      throw e;
    });
    unsub();
    expect(errors).toEqual([]);
    expect(proxy.kills).toBeGreaterThan(15);

    // Never back in time: a document's rev never decreases from one snapshot to the next.
    const seen = new Map<string, number>();
    for (const s of snaps) {
      for (const x of s.docs) {
        const r = x.data().rev as number;
        expect(r).toBeGreaterThanOrEqual(seen.get(x.id) ?? 0);
        seen.set(x.id, r);
      }
    }
    // docChanges indexes replayed on the previous result rebuild every snapshot exactly.
    let cur: string[] = [];
    for (const s of snaps) {
      for (const c of s.docChanges()) {
        if (c.type === "removed" || c.type === "modified") {
          expect(cur[c.oldIndex]).toBe(c.doc.id);
          cur.splice(c.oldIndex, 1);
        }
        if (c.type !== "removed") cur.splice(c.newIndex, 0, c.doc.id);
      }
      expect(cur).toEqual(s.docs.map((x) => x.id));
    }
  }, 30000);

  test("a writer that commits out of version order: its snapshot, lost with the link, is replayed on resume", async () => {
    configure();
    const col = "res/ooo/items";
    await serverWrite([{ op: "set", path: `${col}/seed`, data: { n: 0 } }]);
    // Version vA is taken and stays in flight; vB > vA commits first. A listener that starts now sees b (not a).
    const a = await heldInsert(`${col}/a`, `${col}/seed`);
    let held = true;
    try {
      const b = await serverWrite([{ op: "set", path: `${col}/b`, data: { n: 2 } }]);
      expect(b.version).toBeGreaterThan(a.version);
      const db = getFirestore({ name: `res-ooo-${++appSeq}` });
      perTest.push(db);
      const snaps: QuerySnapshot[] = [];
      const errors: FirestoreError[] = [];
      onSnapshot(collection(db, col), (s) => snaps.push(s), (e) => errors.push(e));
      await waitFor(() => snaps.some((s) => !s.metadata.fromCache && s.docs.length === 2), 3000, "initial with seed and b");
      // The snapshot that brings a is lost with the link, which dies on it; the client resumes the session.
      const from = proxy.attempts.length;
      const lost = proxy.lostIn;
      proxy.rules.loseIn = (m) => m.t === "snap" && JSON.stringify(m.changes ?? []).includes(`${col}/a"`);
      held = false;
      await a.commit();
      await waitFor(() => proxy.lostIn > lost, 3000, "snapshot of a lost");
      proxy.rules.loseIn = () => false;
      await waitFor(() => proxy.attempts.length > from && db._c.connection.isOnline(), 3000, "reconnected");
      await waitFor(() => {
        const s = snaps[snaps.length - 1];
        return !s.metadata.fromCache && s.docs.map((d) => d.id).sort().join() === "a,b,seed";
      }, 3000, "a replayed on resume");
      expect(errors).toEqual([]);
    } finally {
      if (held) await a.commit();
    }
  }, 15000);

  test("a same-user token refresh after a resumed reconnect keeps every listener (no duplicate subscribe)", async () => {
    configure();
    const col = "res/refresh/items";
    await serverWrite([{ op: "set", path: `${col}/x`, data: { n: 0 } }]);
    const db = getFirestore({ name: `res-refresh-${++appSeq}` });
    perTest.push(db);
    const snaps: QuerySnapshot[] = [];
    const errors: FirestoreError[] = [];
    onSnapshot(collection(db, col), (s) => snaps.push(s), (e) => errors.push(e));
    await waitFor(() => snaps.some((s) => !s.metadata.fromCache), 3000, "synced");
    // The link dies; the session (and its subscription) is resumed, not re-sent.
    const subs = proxy.sent.filter((m) => m.t === "sub").length;
    proxy.killAll();
    await waitFor(() => db._c.connection.isOnline(), 3000, "resumed");
    await tick(30);
    expect(proxy.sent.filter((m) => m.t === "sub").length).toBe(subs);
    // The hourly ID token refresh (onIdTokenChanged -> notifyDocstoreAuthChanged), same user, on the open socket.
    notifyDocstoreAuthChanged();
    await waitFor(() => proxy.sent.some((m) => m.t === "auth"), 3000, "token sent on the open socket");
    await tick(50);
    await serverWrite([{ op: "set", path: `${col}/x`, data: { n: 1 } }]);
    await waitFor(() => snaps[snaps.length - 1].docs[0]?.data().n === 1, 3000, "update after the refresh");
    expect(errors).toEqual([]);
    expect(proxy.sent.filter((m) => m.t === "sub").length).toBe(subs);
  }, 15000);

  test("capped backoff while the gateway is unreachable, then a prompt reconnect", async () => {
    configure();
    proxy.rules.refuse = true;
    const db = getFirestore({ name: `res-backoff-${++appSeq}` });
    perTest.push(db);
    const from = proxy.attempts.length;
    const pending = getDoc(doc(db, "res/backoff"));
    await tick(1500);
    const times = proxy.attempts.slice(from);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    // Exponential start (10, 20, 40, 80 ms +-25%), then at most one attempt per RECONNECT_MAX_MS.
    expect(Math.max(...gaps)).toBeLessThanOrEqual(RECONNECT_MAX_MS + 25);
    const late = gaps.slice(6);
    expect(late.length).toBeGreaterThan(5);
    for (const g of late) expect(g).toBeGreaterThanOrEqual(RECONNECT_MAX_MS * 0.75 - 5);
    expect(times.length).toBeLessThanOrEqual(1500 / (RECONNECT_MAX_MS * 0.75) + 8);
    const t0 = Date.now();
    proxy.rules.refuse = false;
    await pending;
    expect(Date.now() - t0).toBeLessThan(RECONNECT_MAX_MS + 200);
  }, 10000);

  // Half-open links: the phone slept, the laptop changed networks, a NAT forgot the connection. The socket still looks
  // open, nothing gets through and no close event ever comes. Customer report (PK Central, 2026-12-04): a human agent's
  // reply reached the visitor 20-60 s late, sometimes. Times below are the production defaults scaled down 100x
  // (heartbeat 20 s -> 200 ms).

  /** Listens to one document and resolves the time from `t0` until the listener shows `n`. */
  function listenFor(db: ReturnType<typeof getFirestore>, path: string) {
    const seen: number[] = [];
    const unsub = onSnapshot(doc(db, path), (s) => {
      if (s.exists() && !s.metadata.hasPendingWrites) seen.push(Number(s.data()?.n));
    });
    return {
      seen,
      unsub,
      async until(n: number, t0: number, timeoutMs: number): Promise<number> {
        await waitFor(() => seen.includes(n), timeoutMs, `n=${n}`);
        return Date.now() - t0;
      },
    };
  }

  test("half-open link while the page is visible: a server write arrives within one heartbeat plus the ping timeout", async () => {
    configure({ heartbeatMs: 200, pingTimeoutMs: 50 });
    const times: number[] = [];
    // The link dies right after the last frame, half way to the next ping, or just before it.
    for (const offset of [0, 100, 170]) {
      const path = `halfopen/visible-${offset}`;
      await serverWrite([{ op: "set", path, data: { n: 0 } }]);
      const db = getFirestore({ name: `res-halfopen-${++appSeq}` });
      perTest.push(db);
      const l = listenFor(db, path);
      await waitFor(() => l.seen.includes(0), 3000, "initial");
      await tick(offset);
      const from = proxy.attempts.length;
      proxy.stallAll();
      const t0 = Date.now();
      await serverWrite([{ op: "set", path, data: { n: 1 } }]);
      times.push(await l.until(1, t0, 3000));
      l.unsub();
      expect(proxy.attempts.length - from).toBe(1);
      await terminate(db);
    }
    // At most one heartbeat until the ping goes out, then the ping timeout, then a reconnect that resumes the session.
    // Before the fix an unanswered ping was only judged on the next tick: 1 to 3 heartbeats (20 to 60 s live).
    for (const ms of times) expect(ms).toBeLessThan(200 + 50 + 70);
  }, 15000);

  test("half-open link, then the page comes back to the foreground: the wake probe reconnects at once", async () => {
    const path = "halfopen/wake";
    await serverWrite([{ op: "set", path, data: { n: 0 } }]);
    const page = installFakePage("hidden");
    try {
      // Heartbeat far away: only the wake probe can find the dead link in time.
      configure({ heartbeatMs: 60_000, wakeProbeTimeoutMs: 80 });
      const db = getFirestore({ name: `res-wake-${++appSeq}` });
      perTest.push(db);
      const l = listenFor(db, path);
      await waitFor(() => l.seen.includes(0), 3000, "initial");
      proxy.stallAll(); // the tab sat in the background and the OS dropped the connection
      await serverWrite([{ op: "set", path, data: { n: 1 } }]); // the agent replies meanwhile
      await tick(100);
      expect(l.seen.includes(1)).toBe(false);
      const t0 = Date.now();
      page.show(); // the visitor comes back to the tab
      const ms = await l.until(1, t0, 3000);
      l.unsub();
      expect(ms).toBeLessThan(80 + 200);
    } finally {
      page.restore();
    }
  }, 10000);

  test("going offline and back online probes the link the same way", async () => {
    const path = "halfopen/online";
    await serverWrite([{ op: "set", path, data: { n: 0 } }]);
    const page = installFakePage("visible");
    try {
      configure({ heartbeatMs: 60_000, wakeProbeTimeoutMs: 80 });
      const db = getFirestore({ name: `res-online-${++appSeq}` });
      perTest.push(db);
      const l = listenFor(db, path);
      await waitFor(() => l.seen.includes(0), 3000, "initial");
      proxy.stallAll(); // wifi -> cellular: the old connection is gone, nobody told the socket
      await serverWrite([{ op: "set", path, data: { n: 1 } }]);
      const t0 = Date.now();
      page.fire("online");
      const ms = await l.until(1, t0, 3000);
      l.unsub();
      expect(ms).toBeLessThan(80 + 200);
    } finally {
      page.restore();
    }
  }, 10000);

  test("a wake probe on a healthy link changes nothing (no reconnect, no resubscribe)", async () => {
    const path = "halfopen/healthy";
    await serverWrite([{ op: "set", path, data: { n: 0 } }]);
    const page = installFakePage("hidden");
    try {
      configure({ heartbeatMs: 60_000, wakeProbeTimeoutMs: 80 });
      const db = getFirestore({ name: `res-healthy-${++appSeq}` });
      perTest.push(db);
      const l = listenFor(db, path);
      await waitFor(() => l.seen.includes(0), 3000, "initial");
      const from = proxy.attempts.length;
      for (let i = 0; i < 5; i++) {
        page.show();
        page.fire("focus");
        await tick(30);
        page.hide();
      }
      page.show();
      await tick(200);
      expect(proxy.attempts.length - from).toBe(0);
      const t0 = Date.now();
      await serverWrite([{ op: "set", path, data: { n: 2 } }]);
      const ms = await l.until(2, t0, 3000);
      l.unsub();
      expect(ms).toBeLessThan(200);
    } finally {
      page.restore();
    }
  }, 10000);

  test("a hung handshake is recycled after connectTimeoutMs", async () => {
    configure({ connectTimeoutMs: 150 });
    proxy.rules.blackhole = true;
    const db = getFirestore({ name: `res-hang-${++appSeq}` });
    perTest.push(db);
    const from = proxy.attempts.length;
    const pending = getDoc(doc(db, "res/hang"));
    await tick(100);
    proxy.rules.blackhole = false; // later sockets work; the first one stays hung
    await pending;
    expect(proxy.attempts.length - from).toBeGreaterThanOrEqual(2);
  }, 5000);

  test("signed out against the real gateway: anonymous session, per-listener permission-denied, no reconnect loop", async () => {
    configure();
    setDocstoreAuthTokenProvider(() => null);
    const db = getFirestore({ name: `res-anon-${++appSeq}` });
    perTest.push(db);
    const from = proxy.attempts.length;
    const errs: string[] = [];
    onSnapshot(doc(db, "shared/d1"), () => errs.push("snap"), (e) => errs.push(e.code));
    await waitFor(() => errs.length === 1, 3000, "denied");
    expect(errs).toEqual(["permission-denied"]);
    await tick(500);
    expect(proxy.attempts.length - from).toBe(1);
  }, 10000);

  test("access lost on re-auth: the listener's error callback gets permission-denied, once", async () => {
    configure();
    let token = "user:alice";
    setDocstoreAuthTokenProvider(() => token);
    await serverWrite([{ op: "set", path: "shared/d1", data: { v: 1 } }]);
    const db = getFirestore({ name: `res-revoke-${++appSeq}` });
    perTest.push(db);
    const docSnaps: DocumentSnapshot[] = [];
    const qSnaps: QuerySnapshot[] = [];
    const errs: string[] = [];
    onSnapshot(doc(db, "shared/d1"), (s) => docSnaps.push(s), (e) => errs.push(`doc:${e.code}`));
    onSnapshot(collection(db, "shared"), (s) => qSnaps.push(s), (e) => errs.push(`query:${e.code}`));
    await waitFor(() => docSnaps.length > 0 && qSnaps.length > 0, 3000, "listening");
    denied.add("mallory");
    token = "user:mallory";
    notifyDocstoreAuthChanged();
    await waitFor(() => errs.length === 2, 3000, "errors");
    await tick(100);
    expect(errs.sort()).toEqual(["doc:permission-denied", "query:permission-denied"]);
    // The refused data is not served from cache afterwards.
    await expect(getDoc(doc(db, "shared/d1"))).rejects.toMatchObject({ code: "permission-denied" });
    denied.delete("mallory");
  }, 10000);
});

if (!enabled) {
  test.skip("resilience skipped: local Postgres not reachable", () => {});
}
