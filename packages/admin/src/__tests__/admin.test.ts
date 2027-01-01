import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import {
  AggregateField,
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  FieldPath,
  FieldValue,
  Filter,
  Firestore,
  GeoPoint,
  QuerySnapshot,
  Timestamp,
  VectorValue,
  WriteResult,
  closeDocstore,
  configureDocstore,
  createFirestore,
  ensureSchema,
  getFirestore,
  setDocstoreHooks,
  setRealtimeProvider,
} from "..";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let fs: Firestore;

async function errOf(p: Promise<unknown> | (() => unknown)): Promise<any> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

beforeAll(async () => {
  db = await createTestDb();
  configureDocstore({ pool: db.pool });
  fs = getFirestore();
  await ensureSchema(fs);
});

afterAll(async () => {
  await closeDocstore();
  await db.drop();
});

describe("entry points", () => {
  test("getFirestore signatures and databaseId mapping", async () => {
    expect(getFirestore()).toBe(fs);
    expect(getFirestore({ name: "app" })).toBe(fs);
    const eu = getFirestore({ name: "app" }, "eu-data");
    expect(getFirestore("eu-data")).toBe(eu);
    expect(eu.databaseId).toBe("eu-data");
    await eu.ensureSchema();
    await eu.doc("x/1").set({ r: "eu" });
    await fs.doc("x/1").set({ r: "na" });
    expect((await eu.doc("x/1").get()).data()).toEqual({ r: "eu" });
    expect((await fs.doc("x/1").get()).data()).toEqual({ r: "na" });
  });

  test("createFirestore with an explicit pool", async () => {
    const own = createFirestore({ pool: db.pool });
    await own.doc("x/own").set({ ok: true });
    expect((await fs.doc("x/own").get()).exists).toBe(true);
  });
});

describe("references and snapshots", () => {
  test("paths, ids, parents", () => {
    const c = fs.collection("users");
    expect(c).toBeInstanceOf(CollectionReference);
    expect(c.id).toBe("users");
    expect(c.parent).toBeNull();
    const d = c.doc("u1");
    expect(d.path).toBe("users/u1");
    expect(d.parent.path).toBe("users");
    const sub = d.collection("posts");
    expect(sub.path).toBe("users/u1/posts");
    expect(sub.parent!.path).toBe("users/u1");
    expect(fs.doc("users/u1").isEqual(d)).toBe(true);
    expect(c.doc().id).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(() => fs.collection("a/b")).toThrow(/odd number/);
    expect(() => fs.doc("a")).toThrow(/even number/);
  });

  test("set / get round-trips every value type", async () => {
    const ref = fs.doc("types/all");
    const when = new Timestamp(1700000000, 123456000);
    const wr = await ref.set({
      s: "x",
      n: 1.5,
      i: 7,
      b: false,
      z: null,
      t: when,
      d: new Date(5000),
      g: new GeoPoint(30, 31),
      r: fs.doc("users/u1"),
      by: Buffer.from([1, 2, 3]),
      v: FieldValue.vector([1, 2]),
      arr: [1, "a", { m: true }],
      map: { deep: { x: 1 } },
    });
    expect(wr).toBeInstanceOf(WriteResult);
    expect(wr.writeTime).toBeInstanceOf(Timestamp);
    const snap = await ref.get();
    expect(snap).toBeInstanceOf(DocumentSnapshot);
    expect(snap.exists).toBe(true);
    expect(snap.id).toBe("all");
    expect(snap.ref.path).toBe("types/all");
    const data = snap.data()!;
    expect(data.t).toBeInstanceOf(Timestamp);
    expect(data.t.isEqual(when)).toBe(true);
    expect(data.d.toMillis()).toBe(5000);
    expect(data.g).toBeInstanceOf(GeoPoint);
    expect(data.g.latitude).toBe(30);
    expect(data.r).toBeInstanceOf(DocumentReference);
    expect(data.r.path).toBe("users/u1");
    expect(Buffer.isBuffer(data.by)).toBe(true);
    expect([...data.by]).toEqual([1, 2, 3]);
    expect(data.v).toBeInstanceOf(VectorValue);
    expect(data.v.toArray()).toEqual([1, 2]);
    expect(snap.get("map.deep.x")).toBe(1);
    expect(snap.get(new FieldPath("map", "deep"))).toEqual({ x: 1 });
    expect(snap.get("nope")).toBeUndefined();
    expect(snap.createTime!.isEqual(wr.writeTime)).toBe(true);
    expect(snap.updateTime!.isEqual(wr.writeTime)).toBe(true);
    expect(snap.readTime).toBeInstanceOf(Timestamp);
    const missing = await fs.doc("types/none").get();
    expect(missing.exists).toBe(false);
    expect(missing.data()).toBeUndefined();
    expect(missing.createTime).toBeUndefined();
  });

  test("undefined handling follows ignoreUndefinedProperties", async () => {
    const e = await errOf(fs.doc("u/x").set({ a: undefined }));
    expect(e.message).toMatch(/undefined/);
    const loose = new Firestore({ pool: db.pool });
    loose.settings({ ignoreUndefinedProperties: true });
    await loose.doc("u/x").set({ a: undefined, b: 1 });
    expect((await fs.doc("u/x").get()).data()).toEqual({ b: 1 });
  });
});

describe("writes", () => {
  test("merge, mergeFields, update forms, FieldPath keys", async () => {
    const ref = fs.doc("w/a");
    await ref.set({ a: { b: 1, c: 1 }, x: 1 });
    await ref.set({ a: { b: 2 } }, { merge: true });
    expect((await ref.get()).data()).toEqual({ a: { b: 2, c: 1 }, x: 1 });
    await ref.set({ a: { c: 9 }, x: 9 }, { mergeFields: ["a.c"] });
    expect((await ref.get()).data()).toEqual({ a: { b: 2, c: 9 }, x: 1 });
    await ref.update({ "a.b": 3, y: FieldValue.increment(2) });
    await ref.update("x", 5, new FieldPath("odd.key"), true);
    await ref.update(new FieldPath("a", "c"), FieldValue.delete());
    expect((await ref.get()).data()).toEqual({ a: { b: 3 }, x: 5, y: 2, "odd.key": true });
  });

  test("errors carry firebase-admin numeric codes", async () => {
    const ref = fs.doc("w/err");
    await ref.create({ a: 1 });
    const exists = await errOf(ref.create({ a: 2 }));
    expect(exists.code).toBe(6);
    expect(exists.message).toMatch(/^6 ALREADY_EXISTS/);
    const missing = await errOf(fs.doc("w/missing").update({ a: 1 }));
    expect(missing.code).toBe(5);
    expect(missing.message).toMatch(/^5 NOT_FOUND/);
    const pre = await errOf(fs.doc("w/missing").delete({ exists: true }));
    expect(pre.code).toBe(5);
    // Server-side validation carries code 3; client-side argument checks are plain Errors.
    expect((await errOf(fs.doc("w/n").set({ a: [[1]] }))).code).toBe(3);
    expect((await errOf(fs.doc("w/__r__").set({ a: 1 }))).code).toBe(3);
    expect((await errOf(fs.doc("w/n").set({ a: undefined }))).code).toBeUndefined();
    expect((await errOf(() => fs.collection("w").startAt(1))).message).toMatch(/Too many cursor values/);
  });

  test("add, delete, listDocuments, listCollections", async () => {
    const c = fs.collection("adds");
    const r = await c.add({ n: 1 });
    expect(r.parent.path).toBe("adds");
    expect((await r.get()).data()).toEqual({ n: 1 });
    await c.doc("p").collection("kids").doc("k").set({});
    expect((await c.listDocuments()).map((d) => d.id).sort()).toEqual([r.id, "p"].sort());
    expect((await c.doc("p").listCollections()).map((x) => x.id)).toEqual(["kids"]);
    expect((await fs.listCollections()).map((x) => x.id)).toContain("adds");
    await r.delete();
    expect((await r.get()).exists).toBe(false);
  });

  test("FieldValue transforms", async () => {
    const ref = fs.doc("w/fv");
    await ref.set({ n: 1, arr: ["a"], at: FieldValue.serverTimestamp() });
    await ref.update({ n: FieldValue.increment(1.5), arr: FieldValue.arrayUnion("b", "a"), gone: FieldValue.delete() });
    await ref.update({ arr: FieldValue.arrayRemove("a") });
    const d = (await ref.get()).data()!;
    expect(d.n).toBe(2.5);
    expect(d.arr).toEqual(["b"]);
    expect(d.at).toBeInstanceOf(Timestamp);
    expect(FieldValue.increment(1).isEqual(FieldValue.increment(1))).toBe(true);
    expect(FieldValue.delete()).toBeInstanceOf(FieldValue);
  });

  test("batch commits atomically", async () => {
    const b = fs.batch();
    b.set(fs.doc("bt/1"), { a: 1 }).set(fs.doc("bt/2"), { a: 2 }, { merge: true });
    b.create(fs.doc("bt/3"), { a: 3 });
    b.update(fs.doc("bt/1"), "a", FieldValue.increment(10));
    b.delete(fs.doc("bt/none"));
    const res = await b.commit();
    expect(res).toHaveLength(5);
    expect(res.every((r) => r.writeTime.isEqual(res[0].writeTime))).toBe(true);
    expect((await fs.doc("bt/1").get()).data()).toEqual({ a: 11 });
    expect(() => b.set(fs.doc("bt/4"), {})).toThrow(/committed/);
    const bad = fs.batch();
    bad.set(fs.doc("bt/5"), { a: 5 });
    bad.update(fs.doc("bt/missing"), { a: 1 });
    expect((await errOf(bad.commit())).code).toBe(5);
    expect((await fs.doc("bt/5").get()).exists).toBe(false);
    expect(await fs.batch().commit()).toEqual([]);
  });

  test("bulkWriter", async () => {
    const bw = fs.bulkWriter();
    for (let i = 0; i < 5; i++) bw.set(fs.doc(`bulk/${i}`), { i });
    await bw.close();
    expect((await fs.collection("bulk").get()).size).toBe(5);
  });
});

describe("transactions", () => {
  test("runTransaction with gets, queries, aggregates and buffered writes", async () => {
    await fs.doc("tx/a").set({ n: 1 });
    await fs.doc("tx/b").set({ n: 2 });
    const result = await fs.runTransaction(async (t) => {
      const a = await t.get(fs.doc("tx/a"));
      const q = await t.get(fs.collection("tx").where("n", ">", 0));
      const agg = await t.get(fs.collection("tx").count());
      const [b, none] = await t.getAll(fs.doc("tx/b"), fs.doc("tx/none"));
      t.update(fs.doc("tx/a"), { n: a.data()!.n + b.data()!.n });
      t.set(fs.doc("tx/c"), { made: true });
      t.delete(fs.doc("tx/b"));
      return { size: q.size, count: agg.data().count, none: none.exists };
    });
    expect(result).toEqual({ size: 2, count: 2, none: false });
    expect((await fs.doc("tx/a").get()).data()).toEqual({ n: 3 });
    expect((await fs.doc("tx/b").get()).exists).toBe(false);
  });

  test("parallel transactions do not lose updates", async () => {
    await fs.doc("tx/ctr").set({ n: 0 });
    await Promise.all(
      Array.from({ length: 6 }, () =>
        fs.runTransaction(async (t) => {
          const s = await t.get(fs.doc("tx/ctr"));
          t.update(fs.doc("tx/ctr"), { n: s.data()!.n + 1 });
        })
      )
    );
    expect((await fs.doc("tx/ctr").get()).data()).toEqual({ n: 6 });
  });

  test("read after write fails", async () => {
    const e = await errOf(
      fs.runTransaction(async (t) => {
        t.set(fs.doc("tx/z"), {});
        await t.get(fs.doc("tx/z"));
      })
    );
    expect(e.message).toMatch(/all reads to be executed before all writes/);
  });
});

describe("queries", () => {
  beforeAll(async () => {
    const b = fs.batch();
    const people = [
      { id: "ann", age: 30, city: "Cairo", tags: ["a", "b"], score: 5 },
      { id: "bob", age: 25, city: "Giza", tags: ["b"], score: 7 },
      { id: "cat", age: 35, city: "Cairo", tags: [], score: 7 },
      { id: "dan", age: 25, city: "Alex", tags: ["c"] },
      { id: "eve", age: 40, city: "Giza", tags: ["a"], score: 1 },
    ];
    for (const p of people) {
      const { id, ...rest } = p;
      b.set(fs.collection("people").doc(id), rest);
    }
    b.set(fs.doc("orgs/o1/people/zed"), { age: 50, city: "Cairo" });
    await b.commit();
  });

  const ids = (s: QuerySnapshot) => s.docs.map((d) => d.id);

  test("where / orderBy / limit / offset", async () => {
    const p = fs.collection("people");
    expect(ids(await p.where("city", "==", "Cairo").get())).toEqual(["ann", "cat"]);
    expect(ids(await p.where("age", ">=", 30).get())).toEqual(["ann", "cat", "eve"]);
    expect(ids(await p.orderBy("age", "desc").limit(2).get())).toEqual(["eve", "cat"]);
    expect(ids(await p.orderBy("age").orderBy("city").offset(1).limit(2).get())).toEqual(["bob", "ann"]);
    expect(ids(await p.orderBy("age").limitToLast(2).get())).toEqual(["cat", "eve"]);
    expect(ids(await p.where("tags", "array-contains", "a").get())).toEqual(["ann", "eve"]);
    expect(ids(await p.where("tags", "array-contains-any", ["c", "b"]).get())).toEqual(["ann", "bob", "dan"]);
    expect(ids(await p.where("city", "in", ["Alex", "Giza"]).get())).toEqual(["bob", "dan", "eve"]);
    expect(ids(await p.where("city", "not-in", ["Cairo"]).get())).toEqual(["dan", "bob", "eve"]);
    expect(ids(await p.orderBy("score").get())).toEqual(["eve", "ann", "bob", "cat"]);
    await expect(p.limitToLast(1).get()).rejects.toThrow(/orderBy/);
  });

  test("server-side query errors surface from get() with gRPC codes", async () => {
    const p = fs.collection("people");
    expect((await errOf(p.where("city", "in", []).get())).code).toBe(3);
    expect((await errOf(p.where("age", "in", Array.from({ length: 31 }, (_, i) => i)).get())).code).toBe(3);
    expect((await errOf(p.where("tags", "array-contains-any", "a" as any).get())).code).toBe(3);
    expect((await errOf(p.limit(-1).get())).code).toBe(3);
    expect((await errOf(p.where("tags", "array-contains", "a").where("tags", "array-contains", "b").get())).code).toBe(9);
    expect((await errOf(() => p.where("city", "like" as any, "x"))).code).toBeUndefined();
  });

  test("Filter.or / Filter.and and documentId", async () => {
    const p = fs.collection("people");
    const q = p.where(Filter.or(Filter.where("age", "==", 40), Filter.and(Filter.where("city", "==", "Cairo"), Filter.where("age", "<", 33))));
    expect(ids(await q.get())).toEqual(["ann", "eve"]);
    expect(ids(await p.where(FieldPath.documentId(), "in", ["bob", "dan"]).get())).toEqual(["bob", "dan"]);
    expect(ids(await p.where(FieldPath.documentId(), ">", "cat").get())).toEqual(["dan", "eve"]);
    expect(ids(await p.orderBy(FieldPath.documentId(), "desc").limit(1).get())).toEqual(["eve"]);
  });

  test("cursors from values and from snapshots", async () => {
    const p = fs.collection("people").orderBy("age");
    expect(ids(await p.startAt(30).get())).toEqual(["ann", "cat", "eve"]);
    expect(ids(await p.startAfter(30).get())).toEqual(["cat", "eve"]);
    expect(ids(await p.endBefore(30).get())).toEqual(["bob", "dan"]);
    expect(ids(await p.endAt(30).get())).toEqual(["bob", "dan", "ann"]);
    const bob = await fs.doc("people/bob").get();
    expect(ids(await p.startAfter(bob).get())).toEqual(["dan", "ann", "cat", "eve"]);
    expect(ids(await fs.collection("people").startAfter(bob).get())).toEqual(["cat", "dan", "eve"]);
    // pagination like the codebase does it
    const page1 = await fs.collection("people").orderBy("age").limit(2).get();
    const page2 = await fs.collection("people").orderBy("age").startAfter(page1.docs[1]).limit(2).get();
    expect([...ids(page1), ...ids(page2)]).toEqual(["bob", "dan", "ann", "cat"]);
  });

  test("select, count, aggregate", async () => {
    const p = fs.collection("people");
    const sel = await p.select("age").where("city", "==", "Giza").get();
    expect(sel.docs.map((d) => d.data())).toEqual([{ age: 25 }, { age: 40 }]);
    const none = await p.select().limit(1).get();
    expect(none.docs[0].data()).toEqual({});
    expect((await p.count().get()).data().count).toBe(5);
    expect((await p.where("city", "==", "Cairo").count().get()).data()).toEqual({ count: 2 });
    const agg = await p.aggregate({ total: AggregateField.sum("score"), avg: AggregateField.average("score"), n: AggregateField.count() }).get();
    // As in Firestore (parity scenario agg_basic): next to sum() / average(), count() only counts documents that
    // have the aggregated field, and one of the five has no score.
    expect(agg.data()).toEqual({ total: 20, avg: 5, n: 4 });
  });

  test("snapshot helpers", async () => {
    const s = await fs.collection("people").where("age", "==", 25).get();
    expect(s.size).toBe(2);
    expect(s.empty).toBe(false);
    const seen: string[] = [];
    s.forEach((d) => seen.push(d.id));
    expect(seen).toEqual(["bob", "dan"]);
    expect(s.docChanges().map((c) => [c.type, c.oldIndex, c.newIndex])).toEqual([
      ["added", -1, 0],
      ["added", -1, 1],
    ]);
    expect((await fs.collection("people").where("age", "==", 99).get()).empty).toBe(true);
  });

  test("collectionGroup", async () => {
    const all = await fs.collectionGroup("people").where("city", "==", "Cairo").get();
    expect(all.docs.map((d) => d.ref.path)).toEqual(["orgs/o1/people/zed", "people/ann", "people/cat"]);
  });

  test("getAll with fieldMask", async () => {
    const [a, b, none] = await fs.getAll(fs.doc("people/ann"), fs.doc("people/bob"), fs.doc("people/none"), { fieldMask: ["city"] });
    expect(a.data()).toEqual({ city: "Cairo" });
    expect(b.id).toBe("bob");
    expect(none.exists).toBe(false);
  });

  test("stream", async () => {
    const out: string[] = [];
    for await (const d of fs.collection("people").where("age", "==", 25).stream() as any) out.push(d.id);
    expect(out).toEqual(["bob", "dan"]);
  });

  test("findNearest", async () => {
    const v = fs.collection("vecs");
    await v.doc("a").set({ e: FieldValue.vector([1, 0]), k: 1 });
    await v.doc("b").set({ e: FieldValue.vector([0, 1]), k: 1 });
    await v.doc("c").set({ e: FieldValue.vector([0.9, 0.1]), k: 2 });
    const r = await v.findNearest("e", FieldValue.vector([1, 0]), { limit: 2, distanceMeasure: "COSINE", distanceResultField: "dist" }).get();
    expect(r.docs.map((d) => d.id)).toEqual(["a", "c"]);
    // As in firebase-admin, the positional form drops distanceResultField (parity scenario vec_find_nearest).
    expect(r.docs[0].get("dist")).toBeUndefined();
    const o = await v.findNearest({ vectorField: "e", queryVector: [1, 0], limit: 2, distanceMeasure: "COSINE", distanceResultField: "m.dist" }).get();
    expect(o.docs[0].get("m.dist")).toBe(0);
    const f = await v.where("k", "==", 1).findNearest({ vectorField: "e", queryVector: [0, 1], limit: 1, distanceMeasure: "EUCLIDEAN" }).get();
    expect(f.docs.map((d) => d.id)).toEqual(["b"]);
  });

  test("withConverter", async () => {
    type P = { name: string };
    const conv = {
      toFirestore: (p: P) => ({ NAME: p.name.toUpperCase() }),
      fromFirestore: (s: any) => ({ name: String(s.data().NAME).toLowerCase() }),
    };
    const ref = fs.collection("conv").doc("x").withConverter(conv);
    await ref.set({ name: "joe" });
    expect((await fs.doc("conv/x").get()).data()).toEqual({ NAME: "JOE" });
    expect((await ref.get()).data()).toEqual({ name: "joe" });
  });
});

describe("value classes", () => {
  test("FieldPath and Timestamp", () => {
    expect(new FieldPath("a", "b.c").toString()).toBe("a.`b.c`");
    expect(FieldPath.documentId().isEqual(new FieldPath("__name__"))).toBe(true);
    const t = Timestamp.now();
    expect(Math.abs(t.toMillis() - Date.now())).toBeLessThan(1000);
    expect(t.toDate()).toBeInstanceOf(Date);
    expect(Timestamp.fromMillis(t.toMillis()).isEqual(Timestamp.fromDate(t.toDate()))).toBe(true);
    expect(new GeoPoint(1, 2).isEqual(new GeoPoint(1, 2))).toBe(true);
  });
});

describe("onSnapshot", () => {
  test("delegates to the realtime provider", () => {
    const calls: string[] = [];
    setRealtimeProvider({
      onDocumentSnapshot: (ref) => {
        calls.push("doc:" + ref.path);
        return () => {};
      },
      onQuerySnapshot: (q) => {
        calls.push("query:" + q._spec().parent);
        return () => {};
      },
    });
    try {
      const u1 = fs.doc("a/b").onSnapshot(() => {});
      const u2 = fs.collection("a").where("x", "==", 1).onSnapshot({ next: () => {} });
      u1();
      u2();
      expect(calls).toEqual(["doc:a/b", "query:a"]);
    } finally {
      setRealtimeProvider(null);
    }
  });
});

describe("hooks", () => {
  test("readTransform post-processes data(), get() and query results; the row keeps the stored value", async () => {
    const open = (v: unknown) => (typeof v === "string" && v.startsWith("enc:") ? v.slice(4).split("").reverse().join("") : v);
    setDocstoreHooks({
      readTransform: (_path, data) => ("token" in data ? { ...data, token: open(data.token) } : data),
    });
    try {
      const ref = fs.collection("pages").doc("p1");
      await ref.set({ owner: "o1", token: "enc:" + "secret".split("").reverse().join("") });
      const snap = await ref.get();
      expect(snap.data()!.token).toBe("secret");
      expect(snap.get("token")).toBe("secret");
      expect(snap.get("owner")).toBe("o1");
      const q = await fs.collection("pages").where("owner", "==", "o1").get();
      expect(q.docs[0]!.data().token).toBe("secret");
      const raw = await db.pool.query("select data->>'token' t from docstore_docs where path = 'pages/p1'");
      expect(raw.rows[0].t).toBe("enc:terces");
    } finally {
      setDocstoreHooks({});
    }
    expect((await fs.collection("pages").doc("p1").get()).data()!.token).toBe("enc:terces");
  });

  test("trace wraps reads and writes with an operation name and a label without values", async () => {
    const seen: string[] = [];
    setDocstoreHooks({
      trace: (op, label, run) => {
        seen.push(`${op} ${label()}`);
        return run;
      },
    });
    try {
      await fs.collection("traced").doc("t1").set({ v: "do-not-log" });
      await fs.collection("traced").doc("t1").get();
      await fs.collection("traced").where("v", "==", "x").get();
    } finally {
      setDocstoreHooks({});
    }
    expect(seen[0]).toBe("db.set (default):traced/t1");
    expect(seen[1]).toBe("db.get (default):traced/t1");
    expect(seen[2]!.startsWith("db.query (default):traced where v==")).toBe(true);
    expect(seen.join(" ")).not.toContain("do-not-log");
  });
});

describe("explain and getPartitions", () => {
  test("Query.explain and AggregateQuery.explain have firebase-admin's shape", async () => {
    const c = fs.collection("explain_items");
    await Promise.all([1, 2, 3].map((n) => c.doc(`d${n}`).set({ n })));
    const plan = await c.where("n", ">", 1).explain();
    expect(plan.snapshot).toBeNull();
    expect(plan.metrics.executionStats).toBeNull();
    expect(Array.isArray(plan.metrics.planSummary.indexesUsed)).toBe(true);
    const run = await c.where("n", ">", 1).explain({ analyze: true });
    expect(run.snapshot!.docs.map((d) => d.id)).toEqual(["d2", "d3"]);
    expect(run.metrics.executionStats!.resultsReturned).toBe(2);
    const agg = await c.aggregate({ s: AggregateField.sum("n") }).explain({ analyze: true });
    expect(agg.snapshot!.data()).toEqual({ s: 6 });
    expect(agg.metrics.executionStats!.resultsReturned).toBe(1);
    expect((await errOf(() => c.explain({ analyze: "yes" } as any))).message).toContain("options.analyze");
    const events: any[] = [];
    await new Promise<void>((res, rej) => c.explainStream({ analyze: true }).on("data", (d: any) => events.push(d)).on("end", res).on("error", rej));
    expect(events.filter((e) => e.document).length).toBe(3);
    expect(events[events.length - 1].metrics.executionStats.resultsReturned).toBe(3);
  });

  test("getPartitions splits a collection group into ranges that cover it exactly once", async () => {
    const paths: string[] = [];
    for (let p = 0; p < 4; p++) for (let i = 0; i < 25; i++) paths.push(`parts${p}/${p % 2 ? "x" : "__id3__"}/pt/${i % 3 ? String(i).padStart(2, "0") : `__id${i * 7 + 1}__`}`);
    const batch = fs.batch();
    for (const p of paths) batch.set(fs.doc(p), { p });
    await batch.commit();
    const g = fs.collectionGroup("pt");
    const parts: any[] = [];
    for await (const part of g.getPartitions(4)) parts.push(part);
    expect(parts.length).toBe(4);
    expect(parts[0].startAt).toBeUndefined();
    expect(parts[parts.length - 1].endBefore).toBeUndefined();
    const seen: string[] = [];
    for (const part of parts) {
      const s = await part.toQuery().get();
      expect(s.size).toBe(25);
      seen.push(...s.docs.map((d: any) => d.ref.path));
    }
    expect(seen.sort()).toEqual([...paths].sort());
    const one: any[] = [];
    for await (const part of g.getPartitions(1)) one.push(part);
    expect(one.length).toBe(1);
    expect((await one[0].toQuery().get()).size).toBe(100);
    const many: any[] = [];
    for await (const part of g.getPartitions(1000)) many.push(part);
    expect(many.length).toBe(100);
    expect((await errOf(async () => { for await (const _ of g.getPartitions(0)); })).message).toContain("desiredPartitionCount");
  });
});

describe("recursiveDelete() update times", () => {
  test("a tombstone is newer than a write that committed while the delete waited for it", async () => {
    // The delete starts, then waits for the row lock of a transaction that writes the document at a later time. A
    // tombstone stamped with the statement's start would be older than the version clients already hold, and the
    // SDKs drop such an update.
    await fs.doc("rd/x").set({ v: 0 });
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from docstore_docs where path = 'rd/x' for update");
      const deleted = fs.recursiveDelete(fs.collection("rd"));
      await Bun.sleep(80);
      const w = await fs._store._apply(c, fs._store._prepare([{ op: "set", path: "rd/x", data: { v: 1 } }]));
      await c.query("commit");
      await deleted;
      const { rows } = await db.pool.query("select deleted, (extract(epoch from update_time) * 1000000)::bigint as us from docstore_docs where path = 'rd/x'");
      expect(rows[0].deleted).toBe(true);
      expect(Number(rows[0].us)).toBeGreaterThan(w.commitTime.seconds * 1e6 + Math.floor(w.commitTime.nanos / 1000));
    } finally {
      c.release();
    }
  });
});
