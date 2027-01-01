// End-to-end: this browser client (real WebSocket) against workstream C's gateway, backed by
// workstream A's core engine on a throwaway local Postgres database. Skipped when local
// Postgres is not reachable. Synthetic data only; never points at production.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import {
  FieldPath,
  FirestoreError,
  QuerySnapshot,
  Timestamp,
  arrayUnion,
  collection,
  collectionGroup,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  getFirestore,
  increment,
  limit,
  onSnapshot,
  or,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  setDocstoreAuthTokenProvider,
  startAfter,
  terminate,
  updateDoc,
  where,
  writeBatch,
} from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";
import { waitFor } from "./harness";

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

let cleanup: Array<() => Promise<void> | void> = [];
let db: ReturnType<typeof getFirestore>;
let gwHandle: { gateway: { wss: { clients: Set<{ terminate(): void }> }; stats: { sessions: number } } };

d("e2e against the realtime gateway + core engine", () => {
  beforeAll(async () => {
    const { createTestDb } = await import("@cinderdb/realtime/__tests__/helpers");
    const { ChangeFeed } = await import("@cinderdb/realtime/changefeed");
    const { SubscriptionHub } = await import("@cinderdb/realtime/subscriptions");
    const { createPgGatewayStore, startStandaloneGateway } = await import("@cinderdb/realtime/gateway");
    const { loadCoreEngine } = await import("@cinderdb/realtime/engine");
    const core = await import("@cinderdb/core");

    const tdb = await createTestDb(20);
    cleanup.push(() => tdb.drop());
    const store = new core.DocStore(tdb.pool);
    await store.ensureSchema();
    const engine = await loadCoreEngine();
    const feed = new ChangeFeed({ pool: tdb.pool, listen: tdb.url, onError: () => {} });
    await feed.start();
    cleanup.unshift(() => feed.stop());
    const hub = new SubscriptionHub({ feed, engine, debounceMs: 10 });
    cleanup.unshift(() => hub.close());
    const gw = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: tdb.pool, engine, commitWrites: (ops) => core.commitWireOps(store, ops as any) as any }),
      authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
      policy: { check: async (ctx, _a, target) => !!ctx.uid && !(typeof target === "string" ? target : target.parent).startsWith("secret") },
      sessionTtlMs: 5000,
      // The queries test runs collection-group queries from the browser, which the gateway only passes to the policy when opted in.
      allowCollectionGroupList: true,
      onError: () => {},
    });
    cleanup.unshift(() => gw.close());
    gwHandle = gw as any;

    _resetDocstoreWebConfig();
    configureDocstoreWeb({
      url: gw.url,
      reconnectInitialMs: 10,
      reconnectMaxMs: 100,
      unsubscribeDelayMs: 0,
      releaseTimeoutMs: 500,
      requestTimeoutMs: 4000,
      heartbeatMs: 0,
    });
    setDocstoreAuthTokenProvider(() => "user:tester");
    db = getFirestore({ name: "e2e-app" }, "(default)");
    cleanup.unshift(() => terminate(db));
  }, 20000);

  afterAll(async () => {
    for (const fn of cleanup) {
      try {
        await fn();
      } catch {
        // keep cleaning up
      }
    }
    cleanup = [];
    _resetDocstoreWebConfig();
  }, 20000);

  test("CRUD with transforms, merge, dotted and quoted update keys", async () => {
    const ref = doc(db, "projects/e2e");
    await setDoc(ref, { name: "Agent", n: 1, tags: ["a"], nested: { keep: 1, drop: 2 }, at: new Date(1_700_000_000_000) });
    await updateDoc(ref, { n: increment(4), tags: arrayUnion("b"), "nested.drop": deleteField(), stamp: serverTimestamp() });
    await setDoc(ref, { nested: { added: true } }, { merge: true });
    await updateDoc(ref, new FieldPath("dot.key"), 7, "path.nested", 8);
    const snap = await getDoc(ref);
    const data = snap.data()!;
    expect(data.n).toBe(5);
    expect(data.tags).toEqual(["a", "b"]);
    expect(data.nested).toEqual({ keep: 1, added: true });
    expect(data.at).toBeInstanceOf(Timestamp);
    expect(data.at.toMillis()).toBe(1_700_000_000_000);
    expect(data.stamp).toBeInstanceOf(Timestamp);
    expect(data["dot.key"]).toBe(7);
    expect(data.path).toEqual({ nested: 8 });
    let err: any;
    await updateDoc(doc(db, "projects/missing"), { a: 1 }).catch((e) => (err = e));
    expect(err).toBeInstanceOf(FirestoreError);
    expect(err.code).toBe("not-found");
    await deleteDoc(ref);
    expect((await getDoc(ref)).exists()).toBe(false);
  }, 10000);

  test("queries: filters, or, ordering, cursors, documentId, collectionGroup, count", async () => {
    const col = collection(db, "projects/a1/threads");
    const batch = writeBatch(db);
    for (let i = 1; i <= 6; i++) {
      batch.set(doc(col, `c${i}`), { ts: i, state: i % 2 ? "open" : "closed", tags: i === 2 ? ["vip"] : [], who: i === 3 ? "me" : "x" });
    }
    batch.set(doc(db, "projects/a2/threads/z"), { ts: 99, state: "open" });
    await batch.commit();
    const ids = (s: QuerySnapshot) => s.docs.map((x) => x.id);
    expect(ids(await getDocs(query(col, where("state", "==", "open"), orderBy("ts", "desc"))))).toEqual(["c5", "c3", "c1"]);
    expect(ids(await getDocs(query(col, or(where("who", "==", "me"), where("tags", "array-contains", "vip")), orderBy("ts"))))).toEqual(["c2", "c3"]);
    const p1 = await getDocs(query(col, orderBy("ts", "desc"), limit(2)));
    expect(ids(p1)).toEqual(["c6", "c5"]);
    const p2 = await getDocs(query(col, orderBy("ts", "desc"), limit(2), startAfter(p1.docs[1])));
    expect(ids(p2)).toEqual(["c4", "c3"]);
    expect(ids(await getDocs(query(col, orderBy("ts", "desc"), orderBy(documentId(), "desc"), startAfter(3, "c3"), limit(5))))).toEqual(["c2", "c1"]);
    expect(ids(await getDocs(query(col, where(documentId(), "in", ["c4", "c1"]))))).toEqual(["c1", "c4"]);
    expect(ids(await getDocs(query(col, where("ts", ">", 4))))).toEqual(["c5", "c6"]);
    const g = await getDocs(query(collectionGroup(db, "threads"), where("state", "==", "open")));
    expect(g.size).toBe(4);
    expect((await getCountFromServer(col)).data().count).toBe(6);
    await expect(getDoc(doc(db, "secret/x"))).rejects.toMatchObject({ code: "permission-denied" });
  }, 10000);

  test("live query: optimistic insert, server confirmation, other-writer changes, docChanges", async () => {
    const col = collection(db, "projects/live/threads");
    await setDoc(doc(col, "a"), { ts: 1 });
    const snaps: QuerySnapshot[] = [];
    const unsub = onSnapshot(query(col, orderBy("ts", "desc")), { includeMetadataChanges: true }, (s) => snaps.push(s));
    await waitFor(() => snaps.some((s) => !s.metadata.fromCache), 3000);
    const p = setDoc(doc(col, "b"), { ts: 2 });
    await waitFor(() => snaps.some((s) => s.size === 2 && s.metadata.hasPendingWrites), 1000, "optimistic");
    await p;
    await waitFor(() => snaps.some((s) => s.size === 2 && !s.metadata.hasPendingWrites), 3000, "confirmed");
    const db2 = getFirestore({ name: "e2e-other-writer" }, "(default)");
    await setDoc(doc(db2, "projects/live/threads/c"), { ts: 3 });
    await waitFor(() => snaps.some((s) => s.docs[0]?.id === "c"), 3000, "other writer");
    const last = snaps.find((s) => s.docs[0]?.id === "c")!;
    expect(last.docChanges().map((c) => `${c.type}:${c.doc.id}:${c.newIndex}`)).toEqual(["added:c:0"]);
    await deleteDoc(doc(db2, "projects/live/threads/a"));
    await waitFor(() => snaps[snaps.length - 1].docs.map((x) => x.id).join() === "c,b", 3000, "delete");
    unsub();
    await terminate(db2);
  }, 15000);

  test("dropped socket: session resumes, missed changes arrive, pending write completes", async () => {
    const col = collection(db, "projects/resume/threads");
    await setDoc(doc(col, "a"), { ts: 1 });
    const snaps: QuerySnapshot[] = [];
    const unsub = onSnapshot(query(col, orderBy("ts")), { includeMetadataChanges: true }, (s) => snaps.push(s));
    await waitFor(() => snaps.some((s) => !s.metadata.fromCache && s.size === 1), 3000);
    for (const c of gwHandle.gateway.wss.clients) c.terminate();
    await waitFor(() => snaps[snaps.length - 1].metadata.fromCache, 2000, "offline metadata");
    const db2 = getFirestore({ name: "e2e-resume-writer" }, "(default)");
    await setDoc(doc(db2, "projects/resume/threads/b"), { ts: 2 });
    const mine = setDoc(doc(col, "c"), { ts: 3 });
    await waitFor(() => snaps[snaps.length - 1].docs.map((x) => x.id).join() === "a,b,c" && !snaps[snaps.length - 1].metadata.fromCache, 4000, "resumed");
    await mine;
    await waitFor(() => !snaps[snaps.length - 1].metadata.hasPendingWrites, 3000, "confirmed");
    unsub();
    await terminate(db2);
  }, 15000);

  test("doc listener and transaction", async () => {
    const ref = doc(db, "counters/c1");
    await setDoc(ref, { n: 0 });
    const seen: number[] = [];
    const unsub = onSnapshot(ref, (s) => seen.push(s.data()?.n));
    await waitFor(() => seen.length >= 1, 3000);
    await runTransaction(db, async (tx) => {
      const s = await tx.get(ref);
      tx.update(ref, { n: (s.data()!.n as number) + 10 });
    });
    await waitFor(() => seen[seen.length - 1] === 10, 3000);
    unsub();
  }, 10000);
});

if (!enabled) {
  test.skip("e2e skipped: local Postgres not reachable", () => {});
}
