import { afterEach, describe, expect, test } from "bun:test";
import {
  DocumentSnapshot,
  FirestoreError,
  QuerySnapshot,
  collection,
  deleteDoc,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  getDocs,
  increment,
  limit,
  notifyDocstoreAuthChanged,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  setDocstoreAuthTokenProvider,
  updateDoc,
  waitForPendingWrites,
  where,
  Timestamp,
  getDocsFromCache,
  snapshotEqual,
  limitToLast,
} from "../index";
import { Env, setup, tick, waitFor } from "./harness";

let env: Env;
afterEach(async () => {
  await env?.cleanup();
});

function collectDocs(ref: any, opts?: any) {
  const snaps: DocumentSnapshot[] = [];
  const errors: FirestoreError[] = [];
  const unsub = opts
    ? onSnapshot(ref, opts, (s: any) => snaps.push(s), (e: any) => errors.push(e))
    : onSnapshot(ref, (s: any) => snaps.push(s), (e: any) => errors.push(e));
  return { snaps, errors, unsub };
}

function collectQuery(q: any, opts?: any) {
  const snaps: QuerySnapshot[] = [];
  const errors: FirestoreError[] = [];
  const unsub = opts
    ? onSnapshot(q, opts, (s: any) => snaps.push(s), (e: any) => errors.push(e))
    : onSnapshot(q, (s: any) => snaps.push(s), (e: any) => errors.push(e));
  return { snaps, errors, unsub };
}

const changeList = (s: QuerySnapshot) => s.docChanges().map((c) => `${c.type}:${c.doc.id}:${c.oldIndex}>${c.newIndex}`);

describe("onSnapshot", () => {
  test("document listener: initial, modify, delete (callback, observer and options forms)", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("projects/a1/threads/c1", { msg: "hi" });
    const ref = doc(db, "projects/a1/threads/c1");
    const a = collectDocs(ref);
    const obs: DocumentSnapshot[] = [];
    const unsubObs = onSnapshot(ref, { next: (s) => obs.push(s) });
    const withOpts = collectDocs(ref, { includeMetadataChanges: false });
    await waitFor(() => a.snaps.length === 1 && obs.length === 1 && withOpts.snaps.length === 1);
    expect(a.snaps[0].data()).toEqual({ msg: "hi" });
    expect(a.snaps[0].metadata.fromCache).toBe(false);
    // all three share one server subscription
    expect(gw.messages("sub").length).toBe(1);
    gw.serverSet("projects/a1/threads/c1", { msg: "hello" });
    await waitFor(() => a.snaps.length === 2);
    expect(a.snaps[1].data()).toEqual({ msg: "hello" });
    gw.serverDelete("projects/a1/threads/c1");
    await waitFor(() => a.snaps.length === 3);
    expect(a.snaps[2].exists()).toBe(false);
    a.unsub();
    unsubObs();
    withOpts.unsub();
    await waitFor(() => gw.messages("unsub").length === 1);
  });

  test("listener on a missing doc gets exists() false, then the created doc", async () => {
    env = setup();
    const a = collectDocs(doc(env.db, "x/new"));
    await waitFor(() => a.snaps.length === 1);
    expect(a.snaps[0].exists()).toBe(false);
    env.gw.serverSet("x/new", { a: 1 });
    await waitFor(() => a.snaps.length === 2);
    expect(a.snaps[1].data()).toEqual({ a: 1 });
    a.unsub();
  });

  test("query listener change sequence with indices (notifications listener pattern)", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("n/1", { ts: 1, kind: "zoho" });
    gw.serverSet("n/2", { ts: 2, kind: "zoho" });
    const q = query(collection(db, "n"), where("kind", "==", "zoho"), orderBy("ts", "desc"), limit(3));
    const l = collectQuery(q);
    await waitFor(() => l.snaps.length === 1);
    expect(l.snaps[0].docs.map((d) => d.id)).toEqual(["2", "1"]);
    expect(changeList(l.snaps[0])).toEqual(["added:2:-1>0", "added:1:-1>1"]);
    gw.serverSet("n/3", { ts: 3, kind: "zoho" });
    await waitFor(() => l.snaps.length === 2);
    expect(changeList(l.snaps[1])).toEqual(["added:3:-1>0"]);
    gw.serverSet("n/1", { ts: 4, kind: "zoho" }); // moves to the top
    await waitFor(() => l.snaps.length === 3);
    expect(l.snaps[2].docs.map((d) => d.id)).toEqual(["1", "3", "2"]);
    expect(changeList(l.snaps[2])).toEqual(["modified:1:2>0"]);
    gw.serverSet("n/4", { ts: 5, kind: "zoho" }); // pushes "2" out of the limit
    await waitFor(() => l.snaps.length === 4);
    expect(changeList(l.snaps[3])).toEqual(["removed:2:2>-1", "added:4:-1>0"]);
    gw.serverSet("n/3", { ts: 3, kind: "other" }); // no longer matches
    await waitFor(() => l.snaps.length === 5);
    expect(l.snaps[4].docs.map((d) => d.id)).toEqual(["4", "1", "2"]);
    expect(changeList(l.snaps[4])).toEqual(["removed:3:2>-1", "added:2:-1>2"]);
    l.unsub();
  });

  test("subscription errors reach the error callback (resource-exhausted, permission-denied)", async () => {
    env = setup();
    env.gw.maxSubs = 1;
    const a = collectDocs(doc(env.db, "a/1"));
    const b = collectDocs(doc(env.db, "a/2"));
    await waitFor(() => b.errors.length === 1);
    expect(b.errors[0].code).toBe("resource-exhausted");
    env.gw.denyRead = (p) => p === "a/3";
    env.gw.maxSubs = 10;
    const c = collectDocs(doc(env.db, "a/3"));
    await waitFor(() => c.errors.length === 1);
    expect(c.errors[0].code).toBe("permission-denied");
    a.unsub();
  });
});

describe("latency compensation", () => {
  test("local write shows immediately with hasPendingWrites, then confirms", async () => {
    env = setup({ releaseTimeoutMs: 1000 });
    const { db, gw } = env;
    gw.serverSet("v/1", { count: 1, label: "a" });
    const ref = doc(db, "v/1");
    const meta = collectDocs(ref, { includeMetadataChanges: true });
    const plain = collectDocs(ref);
    await waitFor(() => meta.snaps.length === 1 && plain.snaps.length === 1);
    gw.latencyMs = 30; // slow server so the optimistic state is observable
    const p = updateDoc(ref, { count: increment(5), at: serverTimestamp() });
    await waitFor(() => meta.snaps.length === 2, 200);
    const local = meta.snaps[1];
    expect(local.metadata.hasPendingWrites).toBe(true);
    expect(local.data()!.count).toBe(6);
    expect(local.data()!.at).toBeNull(); // pending server timestamp, default behaviour
    expect(local.data({ serverTimestamps: "estimate" })!.at).toBeInstanceOf(Timestamp);
    expect(gw.read("v/1")!.count).toBe(1); // server has not applied it yet
    await p;
    await waitFor(() => meta.snaps.some((s, i) => i >= 2 && !s.metadata.hasPendingWrites));
    const confirmed = meta.snaps[meta.snaps.length - 1];
    expect(confirmed.data()!.count).toBe(6);
    expect(confirmed.data()!.at).toBeInstanceOf(Timestamp);
    // the server snapshot (which already includes the increment) must not get the overlay again
    expect(meta.snaps.map((s) => s.data()!.count).filter((c) => c !== 1 && c !== 6)).toEqual([]);
    // without includeMetadataChanges: one snapshot for the local change, one for the server timestamp value
    expect(plain.snaps.length).toBeLessThanOrEqual(3);
    expect(plain.snaps[1].metadata.hasPendingWrites).toBe(true);
    meta.unsub();
    plain.unsub();
  });

  test("failed write rolls back listeners and rejects with the server code", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("v/1", { label: "orig" });
    const ref = doc(db, "v/1");
    const l = collectDocs(ref, { includeMetadataChanges: true });
    await waitFor(() => l.snaps.length === 1);
    gw.latencyMs = 20;
    gw.failNextWrite("permission-denied", "Missing or insufficient permissions.");
    const p = setDoc(ref, { label: "mine" }, { merge: true });
    await waitFor(() => l.snaps.length >= 2, 200);
    expect(l.snaps[1].data()!.label).toBe("mine");
    expect(l.snaps[1].metadata.hasPendingWrites).toBe(true);
    let err: any;
    await p.catch((e) => (err = e));
    expect(err).toBeInstanceOf(FirestoreError);
    expect(err.code).toBe("permission-denied");
    await waitFor(() => l.snaps[l.snaps.length - 1].data()!.label === "orig");
    expect(l.snaps[l.snaps.length - 1].metadata.hasPendingWrites).toBe(false);
    l.unsub();
  });

  test("new doc appears in a live query immediately and disappears on rollback", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("tools/t1", { userId: "u", updatedAt: 1 });
    const q = query(collection(db, "tools"), where("userId", "==", "u"), orderBy("updatedAt", "desc"));
    const l = collectQuery(q);
    await waitFor(() => l.snaps.length === 1);
    gw.latencyMs = 20;
    const ok = setDoc(doc(db, "tools/t2"), { userId: "u", updatedAt: 2 });
    await waitFor(() => l.snaps.length === 2, 200);
    expect(l.snaps[1].docs.map((d) => d.id)).toEqual(["t2", "t1"]);
    expect(l.snaps[1].metadata.hasPendingWrites).toBe(true);
    expect(changeList(l.snaps[1])).toEqual(["added:t2:-1>0"]);
    await ok;
    gw.failNextWrite("invalid-argument");
    const bad = setDoc(doc(db, "tools/t3"), { userId: "u", updatedAt: 3 });
    await waitFor(() => l.snaps.some((s) => s.docs[0]?.id === "t3"), 300);
    await bad.catch(() => {});
    await waitFor(() => l.snaps[l.snaps.length - 1].docs.map((d) => d.id).join() === "t2,t1");
    const last = l.snaps[l.snaps.length - 1];
    expect(changeList(last)).toEqual(["removed:t3:0>-1"]);
    // deleting removes it locally at once
    const del = deleteDoc(doc(db, "tools/t1"));
    await waitFor(() => l.snaps[l.snaps.length - 1].docs.map((d) => d.id).join() === "t2", 200);
    await del;
    l.unsub();
  });

  test("getDoc reflects pending writes; waitForPendingWrites resolves after acks", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("v/1", { a: 1 });
    const l = collectDocs(doc(db, "v/1"));
    await waitFor(() => l.snaps.length === 1);
    gw.latencyMs = 15;
    const p = updateDoc(doc(db, "v/1"), { a: 2 });
    const snap = await getDoc(doc(db, "v/1")); // live synced target: served from memory
    expect(snap.data()!.a).toBe(2);
    expect(snap.metadata.hasPendingWrites).toBe(true);
    await waitForPendingWrites(db);
    await p;
    expect(gw.read("v/1")!.a).toBe(2);
    l.unsub();
  });
});

describe("cache", () => {
  test("repeat reads of a live doc or query do not hit the server", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("c/1", { a: 1 });
    const q = query(collection(db, "c"));
    // Wait until both listeners are synced with the server. The query's result can reach the doc listener first as a
    // fromCache snapshot, and a getDoc then (doc target not synced yet) rightly asks the server (flaky before).
    const meta = { includeMetadataChanges: true };
    const lq = collectQuery(q, meta);
    const ld = collectDocs(doc(db, "c/1"), meta);
    await waitFor(() => lq.snaps.some((x) => !x.metadata.fromCache) && ld.snaps.some((x) => !x.metadata.fromCache));
    const gets = gw.messages("get").length;
    const queries = gw.messages("query").length;
    const s = await getDoc(doc(db, "c/1"));
    const qs = await getDocs(q);
    expect(s.data()).toEqual({ a: 1 });
    expect(qs.size).toBe(1);
    expect(gw.messages("get").length).toBe(gets);
    expect(gw.messages("query").length).toBe(queries);
    lq.unsub();
    ld.unsub();
  });

  test("re-mounting a listener emits cached data first (fromCache), then the server state", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("c/1", { a: 1 });
    gw.serverSet("c/2", { a: 2 });
    const q = query(collection(db, "c"), orderBy("a"));
    const first = collectQuery(q);
    await waitFor(() => first.snaps.length === 1);
    first.unsub();
    await waitFor(() => gw.messages("unsub").length === 1);
    gw.latencyMs = 25;
    const second = collectQuery(q, { includeMetadataChanges: true });
    await waitFor(() => second.snaps.length === 1, 20); // before the server could answer
    expect(second.snaps[0].metadata.fromCache).toBe(true);
    expect(second.snaps[0].docs.map((d) => d.id)).toEqual(["1", "2"]);
    await waitFor(() => second.snaps.length === 2, 500);
    expect(second.snaps[1].metadata.fromCache).toBe(false);
    second.unsub();
  });

  test("unsubscribe delay keeps the server subscription for quick re-mounts", async () => {
    env = setup({ unsubscribeDelayMs: 100 });
    const { db, gw } = env;
    const a = collectDocs(doc(db, "k/1"));
    await waitFor(() => a.snaps.length === 1);
    a.unsub();
    const b = collectDocs(doc(db, "k/1"));
    await waitFor(() => b.snaps.length === 1);
    expect(gw.messages("sub").length).toBe(1);
    b.unsub();
    await waitFor(() => gw.messages("unsub").length === 1, 500);
  });
});

describe("connection", () => {
  test("reconnect resumes the session: subs continue without re-subscribing, missed changes replayed", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("r/1", { v: 1 });
    const l = collectQuery(query(collection(db, "r")), { includeMetadataChanges: true });
    await waitFor(() => l.snaps.length === 1);
    gw.acceptConnections = false;
    gw.dropAll(1006);
    await waitFor(() => l.snaps[l.snaps.length - 1].metadata.fromCache === true);
    gw.serverSet("r/2", { v: 2 }); // parked for the session
    gw.acceptConnections = true;
    await waitFor(() => l.snaps[l.snaps.length - 1].docs.length === 2, 1500);
    const hello = gw.messages("hello").at(-1)!;
    expect(hello.sessionId).toBeTruthy();
    expect(Object.keys(hello.resume).length).toBe(1);
    expect(gw.messages("sub").length).toBe(1); // resumed, not re-sent
    await waitFor(() => !l.snaps[l.snaps.length - 1].metadata.fromCache);
    expect(changeList(l.snaps[l.snaps.length - 1]).filter((c) => c.startsWith("added")).length).toBeLessThanOrEqual(1);
    l.unsub();
  });

  test("reconnect without a session re-subscribes and diffs the fresh initial snapshot", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("r/1", { v: 1 });
    gw.serverSet("r/2", { v: 2 });
    const l = collectQuery(query(collection(db, "r"), orderBy("v")));
    await waitFor(() => l.snaps.length === 1);
    gw.acceptConnections = false;
    gw.dropAll(1013, true); // slow consumer: session dropped
    await tick(10);
    gw.serverDelete("r/1");
    gw.serverSet("r/3", { v: 3 });
    gw.acceptConnections = true;
    await waitFor(() => l.snaps.length === 2, 2000);
    expect(l.snaps[1].docs.map((d) => d.id)).toEqual(["2", "3"]);
    expect(changeList(l.snaps[1])).toEqual(["removed:1:0>-1", "added:3:-1>1"]);
    expect(gw.messages("sub").length).toBe(2);
    expect(gw.messages("hello").at(-1)!.sessionId).toBeUndefined(); // 1013 starts a fresh session
    l.unsub();
  });

  test("writes made while offline are queued, shown locally, and sent on reconnect", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("o/1", { v: 1 });
    const l = collectDocs(doc(db, "o/1"));
    await waitFor(() => l.snaps.length === 1);
    gw.acceptConnections = false;
    gw.dropAll(1006, true);
    await tick(10);
    let done = false;
    const p = updateDoc(doc(db, "o/1"), { v: 2 }).then(() => (done = true));
    await waitFor(() => l.snaps.length === 2);
    expect(l.snaps[1].data()!.v).toBe(2);
    expect(l.snaps[1].metadata.hasPendingWrites).toBe(true);
    await tick(30);
    expect(done).toBe(false);
    expect(gw.read("o/1")!.v).toBe(1);
    gw.acceptConnections = true;
    await p;
    expect(gw.read("o/1")!.v).toBe(2);
    await waitFor(() => !l.snaps[l.snaps.length - 1].metadata.hasPendingWrites || l.snaps.length === 2);
    l.unsub();
  });

  test("reads while offline wait for the connection, or use cache after having been online", async () => {
    // Reconnect attempts far enough apart that the cached read lands between two of them ("offline"). With 5 ms
    // apart it sometimes landed while an attempt was in flight ("connecting"), where a read waits for the server
    // like firebase's does, and the test timed out (flaky).
    env = setup({ reconnectInitialMs: 200, reconnectMaxMs: 200 });
    const { db, gw } = env;
    gw.serverSet("o/1", { v: 1 });
    await getDoc(doc(db, "o/1"));
    gw.acceptConnections = false;
    gw.dropAll(1006);
    await tick(10);
    const cached = await getDoc(doc(db, "o/1"));
    expect(cached.metadata.fromCache).toBe(true);
    expect(cached.data()).toEqual({ v: 1 });
    const pending = getDoc(doc(db, "o/never"));
    await tick(20);
    gw.acceptConnections = true;
    expect((await pending).exists()).toBe(false);
  });

  test("auth token provider: token in hello, refresh after 4401, new token sent on the open socket", async () => {
    env = setup();
    const { db, gw } = env;
    gw.validTokens = new Set(["good", "good2"]);
    const calls: Array<{ appName: string; databaseId: string; forceRefresh: boolean }> = [];
    let token = "expired";
    setDocstoreAuthTokenProvider((ctx) => {
      calls.push(ctx);
      const t = token;
      if (token === "expired") token = "good";
      return t;
    });
    gw.serverSet("au/1", { a: 1 });
    const snap = await getDoc(doc(db, "au/1"));
    expect(snap.data()).toEqual({ a: 1 });
    expect(calls[0]).toEqual({ appName: env.app.name, databaseId: "(default)", forceRefresh: false });
    expect(calls.some((c) => c.forceRefresh)).toBe(true);
    const hellos = gw.messages("hello").length;
    // Same user, new token: an `auth` message, no reconnect.
    notifyDocstoreAuthChanged();
    await waitFor(() => gw.messages("auth").length === 1);
    expect(gw.messages("auth")[0].token).toBe("good");
    // The server asks for a fresh one: forceRefresh.
    gw.askReauth();
    await waitFor(() => gw.messages("auth").length === 2);
    expect(calls.at(-1)!.forceRefresh).toBe(true);
    await tick(50);
    expect(gw.messages("hello").length).toBe(hellos);
    expect((await getDoc(doc(db, "au/1"))).data()).toEqual({ a: 1 });
    // A token for another user is refused on the socket: the client reconnects with it.
    token = "good2";
    notifyDocstoreAuthChanged();
    await waitFor(() => gw.messages("hello").length === hellos + 1);
    expect(gw.messages("hello").at(-1)!.token).toBe("good2");
    expect(gw.messages("hello").at(-1)!.db).toBe("(default)");
  });

  test("heartbeat recycles a silent socket", async () => {
    env = setup({ heartbeatMs: 15 });
    const { db, gw } = env;
    await getDoc(doc(db, "h/1"));
    const attempts = gw.connectAttempts;
    gw.silent = true;
    await waitFor(() => gw.connectAttempts > attempts, 1000);
    gw.silent = false;
    expect(gw.messages("ping").length).toBeGreaterThan(0);
    gw.serverSet("h/1", { ok: true });
    await waitFor(async () => true);
    expect((await getDoc(doc(db, "h/1"))).data()).toEqual({ ok: true });
  });

  test("disableNetwork / enableNetwork", async () => {
    env = setup();
    const { db, gw } = env;
    await getDoc(doc(db, "d/1"));
    await disableNetwork(db);
    const p = setDoc(doc(db, "d/1"), { a: 1 });
    await tick(20);
    expect(gw.read("d/1")).toBeNull();
    await enableNetwork(db);
    await p;
    expect(gw.read("d/1")).toEqual({ a: 1 });
  });
});

describe("misc API surface", () => {
  test("withConverter on refs, collections and snapshots", async () => {
    env = setup();
    const { db, gw } = env;
    class Agent {
      constructor(readonly id: string, readonly name: string) {}
    }
    const conv = {
      toFirestore: (a: Agent) => ({ name: a.name }),
      fromFirestore: (snap: any) => new Agent(snap.id, snap.data().name),
    };
    const col = collection(db, "agents").withConverter(conv);
    await setDoc(doc(col, "a1"), new Agent("a1", "Luna"));
    expect(gw.read("agents/a1")).toEqual({ name: "Luna" });
    const s = await getDoc(doc(col, "a1"));
    expect(s.data()).toBeInstanceOf(Agent);
    expect(s.data()!.name).toBe("Luna");
    const qs = await getDocs(col);
    expect(qs.docs[0].data().id).toBe("a1");
  });

  test("getDocsFromCache after a server read; snapshotEqual", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("cc/1", { a: 1 });
    const q = query(collection(db, "cc"));
    const s1 = await getDocs(q);
    const s2 = await getDocsFromCache(q);
    expect(s2.metadata.fromCache).toBe(true);
    expect(s2.docs.map((d) => d.id)).toEqual(["1"]);
    expect(snapshotEqual(s1, await getDocs(q))).toBe(true);
    await expect(getDocsFromCache(query(collection(db, "never")))).rejects.toMatchObject({ code: "unavailable" });
  });

  test("limitToLast live query with an optimistic insert", async () => {
    env = setup();
    const { db, gw } = env;
    for (const i of [1, 2, 3]) gw.serverSet(`msgs/m${i}`, { at: i });
    const l = collectQuery(query(collection(db, "msgs"), orderBy("at"), limitToLast(2)));
    await waitFor(() => l.snaps.length === 1);
    expect(l.snaps[0].docs.map((d) => d.id)).toEqual(["m2", "m3"]);
    gw.latencyMs = 15;
    const p = setDoc(doc(db, "msgs/m4"), { at: 4 });
    await waitFor(() => l.snaps.length === 2, 200);
    expect(l.snaps[1].docs.map((d) => d.id)).toEqual(["m3", "m4"]);
    expect(changeList(l.snaps[1])).toEqual(["removed:m2:0>-1", "added:m4:-1>1"]);
    await p;
    l.unsub();
  });

  test("docChanges with includeMetadataChanges reports pending -> confirmed as modified", async () => {
    env = setup();
    const { db, gw } = env;
    const l = collectQuery(query(collection(db, "md")), { includeMetadataChanges: true });
    await waitFor(() => l.snaps.length === 1);
    gw.latencyMs = 10;
    await setDoc(doc(db, "md/1"), { a: 1 });
    await waitFor(() => l.snaps.some((s) => s.size === 1 && !s.metadata.hasPendingWrites));
    const last = l.snaps[l.snaps.length - 1];
    expect(last.docChanges({ includeMetadataChanges: true }).map((c) => c.type)).toEqual(["modified"]);
    expect(last.docChanges()).toEqual([]);
    expect(() => l.snaps[0].docChanges({ includeMetadataChanges: true })).not.toThrow();
    l.unsub();
  });
});
