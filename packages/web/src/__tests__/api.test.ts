import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  Bytes,
  CollectionReference,
  DocumentReference,
  FieldPath,
  FirestoreError,
  GeoPoint,
  Timestamp,
  addDoc,
  and,
  arrayRemove,
  arrayUnion,
  collection,
  collectionGroup,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  endAt,
  endBefore,
  getCountFromServer,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  getFirestore,
  increment,
  initializeFirestore,
  limit,
  limitToLast,
  or,
  orderBy,
  query,
  queryEqual,
  refEqual,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  startAt,
  updateDoc,
  where,
  writeBatch,
} from "../index";
import * as lite from "../lite";
import { Env, setup } from "./harness";

let env: Env;
beforeEach(() => {
  env = setup();
});
afterEach(async () => {
  await env.cleanup();
});

describe("instances and references", () => {
  test("getFirestore is a per (app, databaseId) singleton; lite shares it", () => {
    const a = getFirestore(env.app, "(default)");
    expect(a).toBe(env.db);
    expect(getFirestore(env.app)).toBe(env.db);
    expect(lite.getFirestore(env.app, "(default)")).toBe(env.db);
    const eu = getFirestore(env.app, "eu-data");
    expect(eu).not.toBe(env.db);
    expect(eu.databaseId).toBe("eu-data");
  });

  test("doc/collection paths, ids, parents and segment validation", () => {
    const { db } = env;
    const r = doc(db, "projects/a1/threads/c1");
    expect(r).toBeInstanceOf(DocumentReference);
    expect(r.id).toBe("c1");
    expect(r.path).toBe("projects/a1/threads/c1");
    expect(r.parent.path).toBe("projects/a1/threads");
    expect(r.parent.parent!.path).toBe("projects/a1");
    expect(doc(db, "projects", "a1", "threads", "c1").path).toBe(r.path);
    expect(doc(db, "/projects/a1/").path).toBe("projects/a1");
    const c = collection(db, `projects/a1/threads`);
    expect(c).toBeInstanceOf(CollectionReference);
    expect(c.type).toBe("collection");
    expect(c.id).toBe("threads");
    expect(doc(c, "x").path).toBe("projects/a1/threads/x");
    expect(collection(doc(db, "projects/a1"), "threads").path).toBe("projects/a1/threads");
    expect(doc(doc(db, "projects/a1"), "threads", "z").path).toBe("projects/a1/threads/z");
    const auto = doc(c);
    expect(auto.id).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(() => doc(db, "projects")).toThrow(FirestoreError);
    expect(() => collection(db, "projects/a1")).toThrow(/odd number of segments/);
    expect(() => doc(db, "")).toThrow(/empty path/);
    expect(refEqual(doc(db, "a/b"), doc(db, "a/b"))).toBe(true);
    expect(refEqual(doc(db, "a/b"), doc(db, "a/c"))).toBe(false);
  });

  test("queryEqual compares structure, not identity", () => {
    const { db } = env;
    const q1 = query(collection(db, "tools"), where("userId", "==", "u1"), orderBy("updatedAt", "desc"), limit(50));
    const q2 = query(collection(db, "tools"), where("userId", "==", "u1"), orderBy("updatedAt", "desc"), limit(50));
    const q3 = query(collection(db, "tools"), where("userId", "==", "u2"), orderBy("updatedAt", "desc"), limit(50));
    expect(queryEqual(q1, q2)).toBe(true);
    expect(queryEqual(q1, q3)).toBe(false);
  });

  test("Timestamp API", () => {
    const t = Timestamp.fromMillis(1_700_000_000_123);
    expect(t.seconds).toBe(1_700_000_000);
    expect(t.nanoseconds).toBe(123_000_000);
    expect(t.toMillis()).toBe(1_700_000_000_123);
    expect(t.toDate().getTime()).toBe(1_700_000_000_123);
    expect(t.isEqual(new Timestamp(1_700_000_000, 123_000_000))).toBe(true);
    expect(Timestamp.fromDate(new Date(5000)).seconds).toBe(5);
    expect(Timestamp.fromMillis(1000) < Timestamp.fromMillis(2000)).toBe(true);
    expect(Math.abs(Timestamp.now().toMillis() - Date.now())).toBeLessThan(1000);
  });
});

describe("writes and reads", () => {
  test("setDoc / getDoc round-trip every value type", async () => {
    const { db } = env;
    const ref = doc(db, "things/t1");
    const other = doc(db, "things/t2");
    const ts = new Timestamp(1_700_000_000, 5);
    await setDoc(ref, {
      s: "x",
      n: 1.5,
      b: true,
      nul: null,
      nan: NaN,
      inf: Infinity,
      arr: [1, "a", { k: 1 }],
      map: { nested: { deep: 1 } },
      ts,
      date: new Date(1_600_000_000_000),
      geo: new GeoPoint(30, 31),
      bytes: Bytes.fromUint8Array(new Uint8Array([1, 2, 3])),
      ref: other,
    });
    // stored in the contract encoding
    const raw = env.gw.docs.get("things/t1")!.data;
    expect(raw.ts).toEqual({ __t: "ts", s: 1_700_000_000, n: 5 });
    expect(raw.ref).toEqual({ __t: "ref", p: "things/t2" });
    expect(raw.nan).toEqual({ __t: "num", v: "NaN" });
    expect(raw.geo).toEqual({ __t: "geo", lat: 30, lng: 31 });

    const snap = await getDoc(ref);
    expect(snap.exists()).toBe(true);
    expect(snap.id).toBe("t1");
    expect(snap.ref.path).toBe("things/t1");
    const d = snap.data()!;
    expect(d.s).toBe("x");
    expect(Number.isNaN(d.nan)).toBe(true);
    expect(d.inf).toBe(Infinity);
    expect(d.ts).toBeInstanceOf(Timestamp);
    expect(d.ts.isEqual(ts)).toBe(true);
    expect(d.date).toBeInstanceOf(Timestamp);
    expect(d.date.toMillis()).toBe(1_600_000_000_000);
    expect(d.geo).toBeInstanceOf(GeoPoint);
    expect(d.bytes.toUint8Array()).toEqual(new Uint8Array([1, 2, 3]));
    expect(d.ref).toBeInstanceOf(DocumentReference);
    expect(d.ref.path).toBe("things/t2");
    expect(d.ref.firestore).toBe(db);
    expect(snap.get("map.nested.deep")).toBe(1);
    expect(snap.get(new FieldPath("map", "nested"))).toEqual({ deep: 1 });
    expect(snap.metadata.hasPendingWrites).toBe(false);
    expect(snap.metadata.fromCache).toBe(false);
    // data() returns a fresh copy each call
    d.map.nested.deep = 99;
    expect(snap.data()!.map.nested.deep).toBe(1);
  });

  test("missing document", async () => {
    const snap = await getDoc(doc(env.db, "things/missing"));
    expect(snap.exists()).toBe(false);
    expect(snap.data()).toBeUndefined();
    expect(snap.get("a")).toBeUndefined();
  });

  test("setDoc merge, mergeFields and deleteField", async () => {
    const ref = doc(env.db, "sites/a1");
    await setDoc(ref, { name: "A", loginPage: { title: "t", logo: "l" }, keep: 1 });
    await setDoc(ref, { loginPage: { title: "t2", logo: deleteField() } }, { merge: true });
    expect(env.gw.read("sites/a1")).toEqual({ name: "A", loginPage: { title: "t2" }, keep: 1 });
    await setDoc(ref, { name: "B", keep: 2 }, { mergeFields: ["name"] });
    expect(env.gw.read("sites/a1")).toEqual({ name: "B", loginPage: { title: "t2" }, keep: 1 });
    await setDoc(ref, { only: true });
    expect(env.gw.read("sites/a1")).toEqual({ only: true });
    expect(() => setDoc(ref, { a: deleteField() })).toThrow(/deleteField/);
  });

  test("updateDoc object form, dotted paths, varargs and transforms", async () => {
    const ref = doc(env.db, "projects/a1");
    await setDoc(ref, { internal: { events: [1], keep: true }, count: 1, tags: ["a", "b"], "dot.key": 0 });
    await updateDoc(ref, {
      "internal.events": deleteField(),
      count: increment(2),
      tags: arrayUnion("c", "a"),
      updatedAt: serverTimestamp(),
    });
    let d = env.gw.read("projects/a1")!;
    expect(d.internal).toEqual({ keep: true });
    expect(d.count).toBe(3);
    expect(d.tags).toEqual(["a", "b", "c"]);
    expect(d.updatedAt).toBeInstanceOf(Timestamp);
    await updateDoc(ref, "tags", arrayRemove("a"), new FieldPath("dot.key"), 5);
    d = env.gw.read("projects/a1")!;
    expect(d.tags).toEqual(["b", "c"]);
    expect(d["dot.key"]).toBe(5);
    // wire form of the varargs update uses backtick quoting for the dotted segment
    const lastWrite = env.gw.messages("write").at(-1)!;
    expect(Object.keys(lastWrite.ops[0].data)).toEqual(["tags", "`dot.key`"]);
  });

  test("updateDoc on a missing doc rejects with not-found", async () => {
    let err: any;
    try {
      await updateDoc(doc(env.db, "projects/nope"), { a: 1 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FirestoreError);
    expect(err.code).toBe("not-found");
    expect(err.name).toBe("FirebaseError");
  });

  test("undefined values throw like firebase unless ignoreUndefinedProperties", async () => {
    expect(() => setDoc(doc(env.db, "x/y"), { a: undefined })).toThrow(/Unsupported field value: undefined/);
    expect(() => query(collection(env.db, "x"), where("a", "==", undefined))).toThrow(/undefined/);
    const db2 = initializeFirestore({ name: "ignore-undef-app" }, { ignoreUndefinedProperties: true });
    await setDoc(doc(db2, "x/y"), { a: undefined, b: 1 });
    expect(env.gw.read("x/y")).toEqual({ b: 1 });
    const { terminate } = await import("../index");
    await terminate(db2);
  });

  test("addDoc and deleteDoc", async () => {
    const ref = await addDoc(collection(env.db, "events"), { a: 1 });
    expect(ref.id).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(env.gw.read(ref.path)).toEqual({ a: 1 });
    await deleteDoc(ref);
    expect(env.gw.read(ref.path)).toBeNull();
    expect((await getDoc(ref)).exists()).toBe(false);
  });

  test("writeBatch commits atomically in one message", async () => {
    const { db, gw } = env;
    await setDoc(doc(db, "b/1"), { v: 1 });
    const before = gw.messages("write").length;
    await writeBatch(db).set(doc(db, "b/2"), { v: 2 }).update(doc(db, "b/1"), { v: 10 }).delete(doc(db, "b/3")).commit();
    expect(gw.messages("write").length).toBe(before + 1);
    expect(gw.messages("write").at(-1)!.ops.map((o: any) => o.op)).toEqual(["set", "update", "delete"]);
    expect(gw.read("b/1")).toEqual({ v: 10 });
    // a failing op aborts the whole batch
    let code = "";
    try {
      await writeBatch(db).set(doc(db, "b/4"), { v: 4 }).update(doc(db, "b/missing"), { v: 1 }).commit();
    } catch (e: any) {
      code = e.code;
    }
    expect(code).toBe("not-found");
    expect(gw.read("b/4")).toBeNull();
    const batch = writeBatch(db);
    await batch.commit();
    expect(() => batch.set(doc(db, "b/5"), {})).toThrow(/after commit/);
  });

  test("runTransaction reads then writes in one atomic message, retries on aborted", async () => {
    const { db, gw } = env;
    await setDoc(doc(db, "acct/1"), { balance: 10 });
    gw.failNextWrite("aborted");
    let attempts = 0;
    const result = await runTransaction(db, async (tx) => {
      attempts++;
      const snap = await tx.get(doc(db, "acct/1"));
      const bal = snap.data()!.balance as number;
      tx.update(doc(db, "acct/1"), { balance: bal - 3 });
      tx.set(doc(db, "acct/log"), { last: -3 });
      return bal - 3;
    });
    expect(attempts).toBe(2);
    expect(result).toBe(7);
    expect(gw.read("acct/1")).toEqual({ balance: 7 });
    const w = gw.messages("write").at(-1)!;
    expect(w.ops.length).toBe(2);
    expect(w.ops[0].ifVersion).toBeGreaterThan(0);
    // reads after writes are rejected
    let msg = "";
    try {
      await runTransaction(db, async (tx) => {
        tx.set(doc(db, "acct/2"), {});
        await tx.get(doc(db, "acct/1"));
      });
    } catch (e: any) {
      msg = e.message;
    }
    expect(msg).toMatch(/all reads to be executed before all writes/);
  });
});

describe("queries", () => {
  async function seed() {
    const { db } = env;
    const rows: Array<[string, Record<string, unknown>]> = [
      ["c1", { ts: 1, state: "open", tags: ["vip", "x"], n: 5, origin: "web", chatAssignedTo: "me" }],
      ["c2", { ts: 2, state: "closed", tags: ["x"], n: 3, origin: "wa", chatAssignedToIds: ["me", "you"] }],
      ["c3", { ts: 3, state: "open", tags: [], n: 8, origin: "web" }],
      ["c4", { ts: 4, state: "open", tags: ["vip"], origin: "sms" }],
      ["c5", { ts: 5, state: null, tags: ["y"], n: "str" }],
    ];
    for (const [id, data] of rows) await setDoc(doc(db, `projects/a1/threads/${id}`), data);
    await setDoc(doc(db, "projects/a2/threads/z1"), { ts: 9, state: "open" });
    return collection(db, "projects/a1/threads");
  }
  const ids = (s: { docs: Array<{ id: string }> }) => s.docs.map((d) => d.id);

  test("where operators", async () => {
    const c = await seed();
    expect(ids(await getDocs(query(c, where("state", "==", "open"))))).toEqual(["c1", "c3", "c4"]);
    expect(ids(await getDocs(query(c, where("state", "==", null))))).toEqual(["c5"]);
    expect(ids(await getDocs(query(c, where("state", "!=", "open"))))).toEqual(["c5", "c2"]);
    expect(ids(await getDocs(query(c, where("n", ">", 3))))).toEqual(["c1", "c3"]);
    expect(ids(await getDocs(query(c, where("n", "<=", 5))))).toEqual(["c2", "c1"]);
    expect(ids(await getDocs(query(c, where("origin", "in", ["wa", "sms"]))))).toEqual(["c2", "c4"]);
    expect(ids(await getDocs(query(c, where("origin", "not-in", ["web"]))))).toEqual(["c4", "c2"]);
    expect(ids(await getDocs(query(c, where("tags", "array-contains", "vip"))))).toEqual(["c1", "c4"]);
    expect(ids(await getDocs(query(c, where("tags", "array-contains-any", ["y", "vip"]))))).toEqual(["c1", "c4", "c5"]);
    expect(() => query(c, where("tags", "in", []))).toThrow(/non-empty array/);
  });

  test("or / and composite filters (assigned-to-me pattern)", async () => {
    const c = await seed();
    const q = query(
      c,
      orderBy("ts", "desc"),
      or(where("chatAssignedTo", "==", "me"), where("chatAssignedToIds", "array-contains", "me")),
      limit(10)
    );
    expect(ids(await getDocs(q))).toEqual(["c2", "c1"]);
    const q2 = query(c, and(where("state", "==", "open"), where("origin", "==", "web")));
    expect(ids(await getDocs(q2))).toEqual(["c1", "c3"]);
    const spec = env.gw.messages("query").at(-2)!.spec;
    expect(spec.where[0].op).toBe("or");
  });

  test("orderBy, limit, limitToLast and implicit __name__ ordering on the wire", async () => {
    const c = await seed();
    expect(ids(await getDocs(query(c, orderBy("ts", "desc"), limit(2))))).toEqual(["c5", "c4"]);
    expect(ids(await getDocs(query(c, orderBy("ts"), limitToLast(2))))).toEqual(["c4", "c5"]);
    // docs without the orderBy field are excluded
    expect(ids(await getDocs(query(c, orderBy("n"))))).toEqual(["c2", "c1", "c3", "c5"]);
    const spec = env.gw.messages("query").at(-1)!.spec;
    expect(spec.orderBy).toEqual([
      { field: "n", dir: "asc" },
      { field: "__name__", dir: "asc" },
    ]);
    await expect(getDocs(query(c, limitToLast(1)))).rejects.toThrow(/orderBy/);
    expect(() => query(c, limit(0))).toThrow(/positive integer/);
  });

  test("cursors from snapshots and values, documentId paging", async () => {
    const c = await seed();
    const page1 = await getDocs(query(c, orderBy("ts", "desc"), limit(2)));
    const last = page1.docs[page1.docs.length - 1];
    const page2 = await getDocs(query(c, orderBy("ts", "desc"), limit(2), startAfter(last)));
    expect(ids(page2)).toEqual(["c3", "c2"]);
    expect(ids(await getDocs(query(c, orderBy("ts"), startAt(2), endAt(3))))).toEqual(["c2", "c3"]);
    expect(ids(await getDocs(query(c, orderBy("ts"), endBefore(3))))).toEqual(["c1", "c2"]);
    // AppCrawlJobView pattern: cursor inserted before limit, id at the documentId position
    const crawl = query(c, orderBy("ts", "desc"), orderBy(documentId(), "desc"), startAfter(4, "c4"), limit(2));
    expect(ids(await getDocs(crawl))).toEqual(["c3", "c2"]);
    const spec = env.gw.messages("query").at(-1)!.spec;
    expect(spec.startAfter).toEqual([4, { __t: "ref", p: "projects/a1/threads/c4" }]);
  });

  test("documentId() in filter and collectionGroup", async () => {
    const c = await seed();
    expect(ids(await getDocs(query(c, where(documentId(), "in", ["c3", "c1"]))))).toEqual(["c1", "c3"]);
    expect(() => query(c, where(documentId(), "==", "a/b"))).toThrow(/plain document ID/);
    const g = await getDocs(query(collectionGroup(env.db, "threads"), where("state", "==", "open")));
    expect(g.docs.map((d) => d.ref.path)).toEqual([
      "projects/a1/threads/c1",
      "projects/a1/threads/c3",
      "projects/a1/threads/c4",
      "projects/a2/threads/z1",
    ]);
    const spec = env.gw.messages("query").at(-1)!.spec;
    expect(spec).toMatchObject({ parent: "", collectionId: "threads", allDescendants: true });
  });

  test("QuerySnapshot shape and getCountFromServer", async () => {
    const c = await seed();
    const snap = await getDocs(query(c, where("state", "==", "open")));
    expect(snap.size).toBe(3);
    expect(snap.empty).toBe(false);
    const seen: string[] = [];
    snap.forEach((d) => seen.push(d.id));
    expect(seen).toEqual(["c1", "c3", "c4"]);
    expect(snap.docChanges().map((ch) => [ch.type, ch.oldIndex, ch.newIndex])).toEqual([
      ["added", -1, 0],
      ["added", -1, 1],
      ["added", -1, 2],
    ]);
    expect(snap.query).toBeDefined();
    const count = await getCountFromServer(c);
    expect(count.data().count).toBe(5);
    const count2 = await getCountFromServer(query(c, where("state", "==", "open")));
    expect(count2.data().count).toBe(3);
    const empty = await getDocs(query(c, where("state", "==", "nope")));
    expect(empty.empty).toBe(true);
  });

  test("getDocFromServer / getDocsFromServer / getDocFromCache", async () => {
    const c = await seed();
    const s = await getDocFromServer(doc(c, "c1"));
    expect(s.data()!.ts).toBe(1);
    expect((await getDocsFromServer(query(c, where("ts", "==", 2)))).size).toBe(1);
    const cached = await getDocFromCache(doc(c, "c1"));
    expect(cached.metadata.fromCache).toBe(true);
    await expect(getDocFromCache(doc(c, "never-read"))).rejects.toMatchObject({ code: "unavailable" });
  });

  test("permission-denied surfaces the firestore error code", async () => {
    env.gw.denyRead = (p) => p.startsWith("secret/");
    await expect(getDoc(doc(env.db, "secret/x"))).rejects.toMatchObject({ code: "permission-denied" });
  });
});
