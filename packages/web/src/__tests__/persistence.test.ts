// IndexedDB persistence (persistentLocalCache / enableIndexedDbPersistence) against the mock
// gateway, with an in-memory IndexedDB and Web Locks. A "reload" is terminate() followed by a
// new instance with the same app name; a "tab" is another live instance over the same store.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  DocumentSnapshot,
  Firestore,
  QuerySnapshot,
  clearAllDocstorePersistence,
  clearIndexedDbPersistence,
  collection,
  disableNetwork,
  doc,
  enableIndexedDbPersistence,
  enableNetwork,
  getDoc,
  getDocFromCache,
  getDocsFromCache,
  getFirestore,
  increment,
  initializeFirestore,
  memoryLocalCache,
  onSnapshot,
  orderBy,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  setDoc,
  terminate,
  updateDoc,
  waitForPendingWrites,
} from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb, setDocstoreAuthTokenProvider } from "../config";
import type { Persistence } from "../persistence";
import { FaultProxy } from "./faultProxy";
import { FakeIDBBackend, FakeIDBFactory, FakeLockManager, installFakeIndexedDb } from "./fakeIndexedDb";
import { MockGateway } from "./mockGateway";
import { tick, waitFor } from "./harness";

let gw: MockGateway;
let proxy: FaultProxy;
let restore: (() => void) | null = null;
let open: Firestore[] = [];
let appSeq = 0;

function configure(locks: boolean) {
  _resetDocstoreWebConfig();
  gw = new MockGateway();
  proxy = new FaultProxy(gw.WebSocket as any);
  configureDocstoreWeb({
    url: "ws://mock/docstore/ws",
    WebSocket: proxy.WebSocket as any,
    reconnectInitialMs: 5,
    reconnectMaxMs: 30,
    unsubscribeDelayMs: 0,
    releaseTimeoutMs: 150,
    requestTimeoutMs: 1500,
    heartbeatMs: 0,
  });
  restore?.();
  restore = installFakeIndexedDb(new FakeIDBFactory(new FakeIDBBackend()), locks ? new FakeLockManager() : false);
}

/** A tab: its own instance over the shared store (same app name = same IndexedDB database). */
function tab(appName: string, cacheSizeBytes?: number): Firestore {
  const db = new Firestore(undefined, appName, "(default)");
  db._settings = { localCache: persistentLocalCache({ cacheSizeBytes, tabManager: persistentMultipleTabManager() }) };
  open.push(db);
  return db;
}

function store(db: Firestore): Persistence {
  return (db._c as any).persist as Persistence;
}

async function ready(db: Firestore): Promise<Persistence> {
  expect(await db._c.persistenceReady()).toBe(true);
  return store(db);
}

async function claim(db: Firestore): Promise<void> {
  await (db._c as any).claimStoredWrites();
}

beforeEach(() => configure(true));

afterEach(async () => {
  for (const d of open) await terminate(d);
  open = [];
  gw.close();
  restore?.();
  restore = null;
  setDocstoreAuthTokenProvider(null);
  _resetDocstoreWebConfig();
});

describe("persistence: reload", () => {
  test("initializeFirestore(persistentLocalCache) serves a reloaded page from IndexedDB, marked fromCache", async () => {
    const app = { name: `p-app-${++appSeq}` };
    gw.serverSet("threads/a", { ts: 1, title: "first" });
    gw.serverSet("threads/b", { ts: 2, title: "second" });
    gw.serverSet("agents/x", { name: "Agent X" });
    const db1 = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
    open.push(db1);
    const q1 = query(collection(db1, "threads"), orderBy("ts"));
    const first: QuerySnapshot[] = [];
    const un = onSnapshot(q1, (s) => first.push(s));
    await waitFor(() => first.some((s) => !s.metadata.fromCache && s.size === 2), 1000, "synced");
    expect((await getDoc(doc(db1, "agents/x"))).data()).toEqual({ name: "Agent X" });
    un();
    await terminate(db1); // pagehide: flushes the batched cache writes

    // Reloaded page, server unreachable: the listener fires at once from IndexedDB.
    proxy.rules.refuse = true;
    const db2 = initializeFirestore(app, { localCache: persistentLocalCache() });
    open.push(db2);
    expect(getFirestore(app)).toBe(db2);
    const snaps: QuerySnapshot[] = [];
    onSnapshot(query(collection(db2, "threads"), orderBy("ts")), { includeMetadataChanges: true }, (s) => snaps.push(s));
    await waitFor(() => snaps.length > 0, 1000, "cached snapshot");
    expect(snaps[0].metadata.fromCache).toBe(true);
    expect(snaps[0].metadata.hasPendingWrites).toBe(false);
    expect(snaps[0].docs.map((d) => d.data().title)).toEqual(["first", "second"]);
    const x = await getDocFromCache(doc(db2, "agents/x"));
    expect(x.data()).toEqual({ name: "Agent X" });
    expect(x.metadata.fromCache).toBe(true);
    // getDoc() while the first connection attempts fail also answers from the store.
    expect((await getDoc(doc(db2, "agents/x"))).metadata.fromCache).toBe(true);

    // Network back: the server state replaces the stored one.
    gw.serverSet("threads/c", { ts: 3, title: "third" });
    proxy.rules.refuse = false;
    await waitFor(() => {
      const s = snaps[snaps.length - 1];
      return !s.metadata.fromCache && s.size === 3;
    }, 2000, "server sync");
  });

  test("a write made offline survives a reload and is applied exactly once", async () => {
    const name = `p-w-${++appSeq}`;
    gw.serverSet("counters/c", { n: 10 });
    const db1 = tab(name);
    const p1 = await ready(db1);
    await getDoc(doc(db1, "counters/c"));
    proxy.rules.refuse = true;
    proxy.killAll();
    const w = updateDoc(doc(db1, "counters/c"), { n: increment(5) });
    w.catch(() => {});
    await waitFor(async () => (await p1._stats()).mutations === 1, 1000, "stored write");
    const s1 = await p1._stats();
    expect(s1.mutations).toBe(1);
    await terminate(db1);
    await expect(w).rejects.toMatchObject({ code: "cancelled" });

    // Reloaded page, still offline: the restored write is shown optimistically.
    const db2 = tab(name);
    await ready(db2);
    const seen: DocumentSnapshot[] = [];
    onSnapshot(doc(db2, "counters/c"), { includeMetadataChanges: true }, (s) => seen.push(s));
    await waitFor(() => seen.some((s) => s.metadata.hasPendingWrites && s.data()?.n === 15), 1000, "optimistic restored write");
    expect(seen[0].metadata.fromCache).toBe(true);
    expect(gw.applied).toBe(0);

    proxy.rules.refuse = false;
    await waitFor(() => gw.read("counters/c")?.n === 15, 2000, "applied");
    await waitForPendingWrites(db2);
    await waitFor(() => {
      const s = seen[seen.length - 1];
      return s.data()?.n === 15 && !s.metadata.hasPendingWrites && !s.metadata.fromCache;
    }, 2000, "confirmed");
    await tick(100);
    expect(gw.applied).toBe(1);
    expect(gw.read("counters/c")?.n).toBe(15);
    expect((await store(db2)._stats()).mutations).toBe(0);
  });

  test("the reply was lost and the page reloaded: the same key is re-sent and de-duplicated", async () => {
    const name = `p-lost-${++appSeq}`;
    gw.serverSet("counters/c", { n: 0 });
    const db1 = tab(name);
    const p1 = await ready(db1);
    await getDoc(doc(db1, "counters/c"));
    // The write commits on the server, then the link dies with its reply in flight, and the
    // page is closed before it can reconnect.
    proxy.rules.loseIn = (m) => m.t === "res" && String(m.id).startsWith("w");
    proxy.rules.refuse = true;
    const w = updateDoc(doc(db1, "counters/c"), { n: increment(1) });
    w.catch(() => {});
    await waitFor(() => proxy.lostIn === 1, 1000, "reply lost");
    expect(gw.applied).toBe(1);
    expect((await p1._stats()).mutations).toBe(1);
    await terminate(db1);

    proxy.rules.loseIn = () => false;
    proxy.rules.refuse = false;
    const db2 = tab(name);
    await ready(db2);
    await waitFor(() => gw.messages("write").length === 2, 2000, "re-sent");
    await waitForPendingWrites(db2);
    const sent = gw.messages("write");
    expect(sent[1].key).toBe(sent[0].key);
    expect(gw.applied).toBe(1);
    expect(gw.read("counters/c")?.n).toBe(1);
    expect((await getDoc(doc(db2, "counters/c"))).data()?.n).toBe(1);
    expect((await store(db2)._stats()).mutations).toBe(0);
  });
});

describe("persistence: tabs", () => {
  for (const locks of [true, false]) {
    const how = locks ? "Web Locks" : "leases (no Web Locks)";
    test(`a live tab's writes are never sent by another tab; a closed tab's writes are adopted once (${how})`, async () => {
      configure(locks);
      const name = `p-tabs-${++appSeq}`;
      gw.serverSet("counters/c", { n: 0 });
      const a = tab(name);
      const b = tab(name);
      await Promise.all([ready(a), ready(b)]);
      await disableNetwork(a);
      const w = updateDoc(doc(a, "counters/c"), { n: increment(1) });
      w.catch(() => {});
      await waitFor(async () => (await store(b)._stats()).mutations === 1, 1000, "stored");
      await getDoc(doc(b, "counters/c")); // b is online
      await claim(b);
      await tick(50);
      expect(gw.messages("write").length).toBe(0);

      await terminate(a); // closing the tab releases its lock / lease
      await claim(b);
      await waitFor(() => gw.read("counters/c")?.n === 1, 2000, "adopted and applied");
      await waitForPendingWrites(b);
      await claim(b);
      await tick(50);
      expect(gw.applied).toBe(1);
      expect((await store(b)._stats()).mutations).toBe(0);
    });
  }

  test("two tabs racing to adopt the same orphaned writes: exactly one sends them", async () => {
    const name = `p-race-${++appSeq}`;
    gw.serverSet("counters/c", { n: 0 });
    proxy.rules.refuse = true;
    const dead = tab(name);
    await ready(dead);
    for (let i = 0; i < 3; i++) updateDoc(doc(dead, "counters/c"), { n: increment(1) }).catch(() => {});
    await waitFor(async () => (await store(dead)._stats()).mutations === 3, 1000, "stored");
    await terminate(dead);
    proxy.rules.refuse = false;
    const a = tab(name);
    const b = tab(name);
    await Promise.all([ready(a), ready(b)]);
    await Promise.all([claim(a), claim(b), claim(a), claim(b)]);
    await waitFor(() => gw.read("counters/c")?.n === 3, 2000, "applied");
    await Promise.all([waitForPendingWrites(a), waitForPendingWrites(b)]);
    await tick(50);
    expect(gw.applied).toBe(3);
    expect(gw.messages("write").length).toBe(3);
  });

  test("restored writes keep their order", async () => {
    const name = `p-order-${++appSeq}`;
    proxy.rules.refuse = true;
    const db1 = tab(name);
    await ready(db1);
    for (let i = 1; i <= 5; i++) setDoc(doc(db1, "seq/x"), { v: i }).catch(() => {});
    await waitFor(async () => (await store(db1)._stats()).mutations === 5, 1000, "stored");
    await terminate(db1);
    proxy.rules.refuse = false;
    const db2 = tab(name);
    await ready(db2);
    await waitFor(() => gw.messages("write").length === 5, 2000, "sent");
    await waitForPendingWrites(db2);
    expect(gw.messages("write").map((m) => m.ops[0].data.v)).toEqual([1, 2, 3, 4, 5]);
    expect(gw.read("seq/x")).toEqual({ v: 5 });
  });
});

describe("persistence: limits and fallbacks", () => {
  test("the document cache is capped (LRU), documents with pending writes are kept", async () => {
    const name = `p-cap-${++appSeq}`;
    const big = "x".repeat(50_000);
    for (let i = 0; i < 40; i++) gw.serverSet(`blobs/b${String(i).padStart(2, "0")}`, { big, i });
    const db = tab(name, 1 << 20); // 1 MiB (the minimum, as in firebase)
    const p = await ready(db);
    for (let i = 0; i < 40; i++) await getDoc(doc(db, `blobs/b${String(i).padStart(2, "0")}`));
    await disableNetwork(db);
    setDoc(doc(db, "blobs/b00"), { big, i: 0, pinned: true }).catch(() => {});
    await waitFor(async () => (await p._stats()).mutations === 1, 1000, "stored write");
    p.flush();
    await waitFor(async () => (await p._stats()).bytes > 0, 1000, "flushed");
    await p.gc();
    const st = await p._stats();
    expect(st.bytes).toBeLessThanOrEqual(1 << 20);
    expect(st.docs).toBeLessThan(40);
    expect(st.docs).toBeGreaterThan(5);
    expect(await p.readDoc("blobs/b39")).toBeTruthy(); // most recent kept
    expect(await p.readDoc("blobs/b00")).toBeTruthy(); // pinned by the pending write
    expect(await p.readDoc("blobs/b01")).toBeUndefined(); // oldest evicted
  });

  test("no IndexedDB (SSR, some private modes): enableIndexedDbPersistence rejects, the instance keeps working", async () => {
    restore?.();
    restore = null;
    expect((globalThis as any).indexedDB).toBeUndefined();
    const db = getFirestore({ name: `p-ssr-${++appSeq}` });
    open.push(db);
    await expect(enableIndexedDbPersistence(db)).rejects.toMatchObject({ code: "unimplemented" });
    await setDoc(doc(db, "a/b"), { ok: true });
    expect((await getDoc(doc(db, "a/b"))).data()).toEqual({ ok: true });

    const db2 = initializeFirestore({ name: `p-ssr-${++appSeq}` }, { localCache: persistentLocalCache() });
    open.push(db2);
    expect(await db2._c.persistenceReady()).toBe(false);
    expect((await getDoc(doc(db2, "a/b"))).data()).toEqual({ ok: true });
  });

  test("enableIndexedDbPersistence after first use is rejected like firebase", async () => {
    const db = getFirestore({ name: `p-late-${++appSeq}` });
    open.push(db);
    await getDoc(doc(db, "a/b"));
    await expect(enableIndexedDbPersistence(db)).rejects.toMatchObject({ code: "failed-precondition" });
  });

  test("clearIndexedDbPersistence after terminate removes the cache and pending writes", async () => {
    const app = { name: `p-clear-${++appSeq}` };
    gw.serverSet("a/b", { v: 1 });
    const db = getFirestore(app);
    await enableIndexedDbPersistence(db);
    await getDoc(doc(db, "a/b"));
    await expect(clearIndexedDbPersistence(db)).rejects.toMatchObject({ code: "failed-precondition" });
    await terminate(db);
    await clearIndexedDbPersistence(db);
    proxy.rules.refuse = true;
    const db2 = getFirestore(app);
    open.push(db2);
    await enableIndexedDbPersistence(db2);
    await expect(getDocFromCache(doc(db2, "a/b"))).rejects.toMatchObject({ code: "unavailable" });
  });

  test("a different signed-in user does not see the previous user's cache or send their writes", async () => {
    const name = `p-user-${++appSeq}`;
    let who = "alice";
    setDocstoreAuthTokenProvider(() => ({ token: who, uid: who }));
    gw.serverSet("private/a", { secret: 1 });
    const db1 = tab(name);
    await ready(db1);
    await getDoc(doc(db1, "private/a"));
    await disableNetwork(db1);
    setDoc(doc(db1, "private/a"), { secret: 2 }).catch(() => {});
    await waitFor(async () => (await store(db1)._stats()).mutations === 1, 1000, "stored");
    await terminate(db1);

    who = "bob";
    const db2 = tab(name);
    await ready(db2);
    await getDoc(doc(db2, "other/x")); // connects as bob
    await claim(db2);
    await tick(50);
    expect(gw.messages("write").length).toBe(0);
    await expect(getDocFromCache(doc(db2, "private/a"))).rejects.toMatchObject({ code: "unavailable" });
    await expect(getDocsFromCache(query(collection(db2, "private")))).rejects.toMatchObject({ code: "unavailable" });
    await terminate(db2);

    // Alice comes back: her write is still there and goes out.
    who = "alice";
    const db3 = tab(name);
    await ready(db3);
    await getDoc(doc(db3, "other/x"));
    await claim(db3);
    await waitFor(() => gw.read("private/a")?.secret === 2, 2000, "alice's write sent");
    expect(gw.applied).toBe(1);
  });
});

describe("persistence: documents-only default (configureDocstoreWeb({ defaultPersistence }))", () => {
  const isUserDoc = (p: string) => /^users\/[^/]+$/.test(p);
  const docsOnly = () => configureDocstoreWeb({ defaultPersistence: () => ({ include: isUserDoc }) });

  test("a reload serves the included document from IndexedDB; other documents, queries and writes stay in memory", async () => {
    docsOnly();
    const app = { name: `p-only-${++appSeq}` };
    gw.serverSet("users/u1", { apiToken: "s1" });
    gw.serverSet("users/u1/sub/x", { n: 1 });
    gw.serverSet("agents/a", { name: "A" });
    const db1 = getFirestore(app);
    open.push(db1);
    const seen: DocumentSnapshot[] = [];
    const un = onSnapshot(doc(db1, "users/u1"), (s) => seen.push(s));
    await waitFor(() => seen.some((s) => !s.metadata.fromCache), 1000, "user doc synced");
    await getDoc(doc(db1, "agents/a"));
    await getDoc(doc(db1, "users/u1/sub/x"));
    const qs: QuerySnapshot[] = [];
    const unq = onSnapshot(collection(db1, "agents"), (s) => qs.push(s));
    await waitFor(() => qs.some((s) => !s.metadata.fromCache), 1000, "query synced");
    // Writes are sent at once, never stored.
    await setDoc(doc(db1, "agents/b"), { name: "B" });
    const st1 = await ready(db1);
    st1.flush();
    await waitFor(async () => (await st1._stats()).docs === 1, 1000, "user doc stored");
    expect(await st1._stats()).toMatchObject({ docs: 1, queries: 0, mutations: 0 });
    un();
    unq();
    await terminate(db1);

    proxy.rules.refuse = true;
    const db2 = getFirestore(app);
    open.push(db2);
    const snaps: DocumentSnapshot[] = [];
    onSnapshot(doc(db2, "users/u1"), (s) => snaps.push(s));
    await waitFor(() => snaps.length > 0, 1000, "cached user doc");
    expect(snaps[0].metadata.fromCache).toBe(true);
    expect(snaps[0].data()).toEqual({ apiToken: "s1" });
    const st = await ready(db2);
    expect(await st._stats()).toMatchObject({ docs: 1, queries: 0, mutations: 0 });
    await expect(getDocFromCache(doc(db2, "agents/a"))).rejects.toMatchObject({ code: "unavailable" });
    await expect(getDocFromCache(doc(db2, "users/u1/sub/x"))).rejects.toMatchObject({ code: "unavailable" });
    await expect(getDocsFromCache(query(collection(db2, "agents")))).rejects.toMatchObject({ code: "unavailable" });

    proxy.rules.refuse = false;
    gw.serverSet("users/u1", { apiToken: "s2" });
    await waitFor(() => {
      const s = snaps[snaps.length - 1];
      return !s.metadata.fromCache && s.data()?.apiToken === "s2";
    }, 2000, "server state replaces the stored one");
  });

  test("an instance with its own localCache ignores the default; the widget-style memory default stores nothing", async () => {
    const app = { name: `p-only-mem-${++appSeq}` };
    gw.serverSet("users/u1", { a: 1 });
    const db = getFirestore(app);
    open.push(db);
    await getDoc(doc(db, "users/u1"));
    expect(await db._c.persistenceReady()).toBe(false);
    docsOnly();
    const db2 = initializeFirestore({ name: `p-only-mem-${++appSeq}` }, { localCache: memoryLocalCache() });
    open.push(db2);
    expect(await db2._c.persistenceReady()).toBe(false);
  });

  test("a different signed-in user's ready clears the stored documents", async () => {
    docsOnly();
    const name = `p-only-user-${++appSeq}`;
    let who = "alice";
    setDocstoreAuthTokenProvider(() => ({ token: who, uid: who }));
    gw.serverSet("users/alice", { apiToken: "a" });
    const db1 = getFirestore({ name });
    open.push(db1);
    await getDoc(doc(db1, "users/alice"));
    await terminate(db1);

    who = "bob";
    const db2 = getFirestore({ name });
    open.push(db2);
    await getDoc(doc(db2, "other/x")); // connects as bob
    const st = await ready(db2);
    await waitFor(async () => (await st._stats()).docs === 0, 1000, "alice's documents cleared");
  });

  test("clearAllDocstorePersistence (sign-out) deletes the stores, open ones included", async () => {
    docsOnly();
    const app = { name: `p-only-clear-${++appSeq}` };
    gw.serverSet("users/u1", { apiToken: "s1" });
    const db1 = getFirestore(app);
    open.push(db1);
    await getDoc(doc(db1, "users/u1"));
    await ready(db1);
    await clearAllDocstorePersistence();
    await terminate(db1);
    proxy.rules.refuse = true;
    const db2 = getFirestore(app);
    open.push(db2);
    await ready(db2);
    await expect(getDocFromCache(doc(db2, "users/u1"))).rejects.toMatchObject({ code: "unavailable" });
  });
});
