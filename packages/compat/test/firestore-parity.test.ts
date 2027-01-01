// v8 Firestore usage patterns, run on cinder (@cinderdb/compat) and on the Firestore emulator (firebase/compat),
// which must observe the same results. See parity.ts for how the golden file stands in when the emulators are off.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { emulatorsUp } from "./emulator/emulators";
import { codeOf, diffLogs, normalize, openSide, plain, readGolden, until, updateGolden, writeGolden, type Entry, type Side } from "./parity";
import { stackAvailable, startStack, type Stack } from "./stack";

type Scenario = (s: Side, c: string) => Promise<Entry[]>;

/** Steps where cinder is known to differ, with the reason and the owner of the fix. */
const KNOWN: Record<string, string> = {
  badDirection:
    "@cinderdb/web (WP1) accepts any orderBy direction but rejects one other than asc / desc with invalid-argument when the query runs; the Firestore emulator runs it",
};

const scenarios: Record<string, Scenario> = {
  async docChanges({ db }, c) {
    const log: Entry[] = [];
    const col = db.collection(c);
    await col.doc("a").set({ n: 3 });
    await col.doc("b").set({ n: 1 });
    await col.doc("c").set({ n: 2 });
    const events: unknown[][] = [];
    const unsub = col.orderBy("n").onSnapshot((snap: any) => {
      events.push([snap.size, snap.docs.map((d: any) => d.id).join(""), snap.docChanges().map((ch: any) => [ch.type, ch.doc.id, ch.oldIndex, ch.newIndex])]);
    });
    await until(() => events.length === 1, "initial");
    await col.doc("d").set({ n: 0 });
    await until(() => events.length === 2, "added");
    await col.doc("a").update({ n: -1 });
    await until(() => events.length === 3, "modified");
    await col.doc("b").delete();
    await until(() => events.length === 4, "removed");
    await col.doc("c").update({ other: true });
    await until(() => events.length === 5, "modified in place");
    unsub();
    await col.doc("e").set({ n: 9 });
    await new Promise((r) => setTimeout(r, 100));
    log.push(["events", events]);
    return log;
  },

  async references({ fb, db }, c) {
    const log: Entry[] = [];
    const users = db.collection(`${c}-users`);
    const posts = db.collection(c);
    const alice = users.doc("alice");
    const bob = users.doc("bob");
    await posts.doc("p1").set({ author: alice, readers: [alice, bob], meta: { editor: bob } });
    await posts.doc("p2").set({ author: bob, readers: [], meta: { editor: alice } });
    const s = await posts.doc("p1").get();
    const d = s.data();
    log.push(["data", plain(fb, d)]);
    log.push(["types", d.author instanceof fb.firestore.DocumentReference, d.readers[1].isEqual(bob), s.get("meta.editor").path === bob.path, d.author.firestore === db]);
    log.push(["navigate", d.author.collection("x").doc("y").path.endsWith("users/alice/x/y"), d.author.parent.id.endsWith("-users"), d.author.parent.parent]);
    log.push(["eq", (await posts.where("author", "==", alice).get()).docs.map((x: any) => x.id)]);
    log.push(["in", (await posts.where("author", "in", [alice, bob]).orderBy(fb.firestore.FieldPath.documentId()).get()).docs.map((x: any) => x.id)]);
    log.push(["arrayContains", (await posts.where("readers", "array-contains", bob).get()).docs.map((x: any) => x.id)]);
    log.push(["orderByRef", (await posts.orderBy("author", "desc").get()).docs.map((x: any) => x.id)]);
    log.push(["nested", (await posts.where("meta.editor", "==", alice).get()).docs.map((x: any) => x.id)]);
    await posts.doc("p2").update({ readers: fb.firestore.FieldValue.arrayUnion(alice, alice) });
    log.push(["arrayUnionRef", plain(fb, (await posts.doc("p2").get()).get("readers"))]);
    return log;
  },

  async errors({ fb, db }, c) {
    const log: Entry[] = [];
    const col = db.collection(c);
    const FV = fb.firestore.FieldValue;
    await col.doc("x").set({ a: 1 });
    log.push(["updateMissing", await codeOf(() => col.doc("missing").update({ a: 1 }))]);
    log.push(["nestedArray", await codeOf(() => col.doc("x").set({ a: [[1]] }))]);
    log.push(["deleteInSet", await codeOf(() => col.doc("x").set({ a: FV.delete() }))]);
    log.push(["deleteInAdd", await codeOf(() => col.add({ a: FV.delete() }))]);
    log.push(["deleteInSetMerge", await codeOf(() => col.doc("x").set({ a: FV.delete() }, { merge: true }))]);
    log.push(["timestampInArray", await codeOf(() => col.doc("x").set({ a: [FV.serverTimestamp()] }))]);
    log.push(["functionValue", await codeOf(() => col.doc("x").set({ a: () => 1 }))]);
    log.push(["classValue", await codeOf(() => col.doc("x").set({ a: new (class Foo {})() }))]);
    log.push(["evenCollection", await codeOf(() => db.collection(`${c}/x`))]);
    log.push(["oddDoc", await codeOf(() => db.doc(c))]);
    log.push(["emptyCollection", await codeOf(() => db.collection(""))]);
    log.push(["emptyDocId", await codeOf(() => col.doc(""))]);
    log.push(["badOp", await codeOf(() => col.where("a", "~=", 1).get())]);
    log.push(["badDirection", await codeOf(() => col.orderBy("a", "sideways").get())]);
    log.push(["tooManyCursorValues", await codeOf(() => col.orderBy("a").startAt(1, 2))]);
    log.push(["emptyIn", await codeOf(() => col.where("a", "in", []).get())]);
    log.push(["emptyArrayContainsAny", await codeOf(() => col.where("a", "array-contains-any", []).get())]);
    log.push(["limitToLastNoOrder", await codeOf(() => col.limitToLast(1).get())]);
    log.push(["badFieldPath", await codeOf(() => col.doc("x").update({ "a..b": 1 }))]);
    log.push(["emptyFieldPath", await codeOf(() => col.doc("x").update("", 1))]);
    log.push(["badSource", await codeOf(() => col.doc("x").get({ source: "bogus" }))]);
    log.push(["setNotObject", await codeOf(() => col.doc("x").set(5))]);
    log.push(["undefinedValue", await codeOf(() => col.doc("x").set({ a: undefined }))]);
    log.push(["undefinedInArray", await codeOf(() => col.doc("x").set({ a: [undefined] }))]);
    log.push(["mergeAndMergeFields", await codeOf(() => col.doc("x").set({ a: 1 }, { merge: true, mergeFields: ["a"] }))]);
    log.push(["mergeFieldMissing", await codeOf(() => col.doc("x").set({ a: 1 }, { mergeFields: ["b"] }))]);
    log.push(["unchanged", plain(fb, (await col.doc("x").get()).data())]);
    return log;
  },

  async transforms({ fb, db }, c) {
    const log: Entry[] = [];
    const FV = fb.firestore.FieldValue;
    const ref = db.collection(c).doc("t");
    await ref.set({ n: 1, f: 1.5, tags: ["a", { k: 1 }], m: { x: 1, y: 2, deep: { z: 3 } }, "dot.key": 1 });
    await ref.update({
      n: FV.increment(2),
      f: FV.increment(0.25),
      missing: FV.increment(5),
      tags: FV.arrayUnion({ k: 1 }, "b", "a"),
      "m.x": FV.delete(),
      "m.deep.w": 4,
      at: FV.serverTimestamp(),
    });
    log.push(["step1", plain(fb, { ...(await ref.get()).data(), at: null })]);
    await ref.update(new fb.firestore.FieldPath("dot.key"), FV.increment(1), "m.deep", { replaced: true });
    await ref.update({ tags: FV.arrayRemove({ k: 1 }, "zz") });
    await ref.set({ m: { y: 20, added: true }, extra: [1, 2] }, { merge: true });
    await ref.set({ n: 100, f: 0, ignored: true }, { mergeFields: ["n", new fb.firestore.FieldPath("f")] });
    const s = await ref.get();
    log.push(["step2", plain(fb, { ...s.data(), at: s.data().at instanceof fb.firestore.Timestamp })]);
    log.push(["get", s.get("dot.key"), s.get(new fb.firestore.FieldPath("dot.key")), s.get("m.deep.replaced"), s.get("nope.deeper")]);
    await ref.set({ only: "this" });
    log.push(["overwrite", plain(fb, (await ref.get()).data())]);
    await db.collection(c).doc("new").set({ counter: FV.increment(1), list: FV.arrayUnion(1), gone: FV.arrayRemove(1) }, { merge: true });
    log.push(["transformsOnNewDoc", plain(fb, (await db.collection(c).doc("new").get()).data())]);
    log.push(["fieldValueEquality", FV.increment(1).isEqual(FV.increment(1)), FV.increment(1).isEqual(FV.increment(2)), FV.delete().isEqual(FV.delete()), FV.arrayUnion(1, 2).isEqual(FV.arrayUnion(1, 2))]);
    return log;
  },

  async types({ fb, db }, c) {
    const log: Entry[] = [];
    const F = fb.firestore;
    const col = db.collection(c);
    const ref = col.doc("all");
    await ref.set({
      ts: new F.Timestamp(1700000000, 123456789),
      date: new Date(Date.UTC(2021, 0, 2, 3, 4, 5, 678)),
      geo: new F.GeoPoint(-33.8688, 151.2093),
      blob: F.Blob.fromUint8Array(new Uint8Array([0, 255, 1])),
      nul: null,
      big: Number.MAX_SAFE_INTEGER,
      neg: -42,
      float: 0.1 + 0.2,
      nan: NaN,
      inf: -Infinity,
      bool: false,
      str: "héllo \u{1F600} \u0000 nul",
      empty: { list: [], map: {} },
      "key with spaces": 1,
      "ünïcödé": { "nested.dot": [{ a: 1 }] },
    });
    const d = (await ref.get()).data();
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(d).sort()) {
      const v = d[k];
      out[k] = typeof v === "number" && Number.isNaN(v) ? "NaN" : v === -Infinity ? "-Infinity" : plain(fb, v);
    }
    log.push(["roundTrip", out]);
    log.push(["timestamp", d.ts.nanoseconds, d.date.toMillis(), d.ts.isEqual(new F.Timestamp(1700000000, 123456000)), d.blob.toBase64()]);

    // Firestore's total order across types.
    const values: Record<string, unknown> = {
      a_null: null,
      b_false: false,
      c_true: true,
      d_nan: NaN,
      e_neg: -1,
      f_int: 1,
      g_float: 1.5,
      h_ts: new F.Timestamp(1, 0),
      i_str: "a",
      j_str2: "b",
      k_blob: F.Blob.fromUint8Array(new Uint8Array([1])),
      l_ref: col.doc("zzz"),
      m_geo: new F.GeoPoint(0, 0),
      n_arr: [1],
      o_map: { a: 1 },
    };
    const order = db.collection(`${c}-order`);
    const ids = Object.keys(values);
    for (const id of [...ids].reverse()) await order.doc(id).set({ v: values[id] });
    await order.doc("p_missing").set({ other: 1 });
    log.push(["orderAsc", (await order.orderBy("v").get()).docs.map((x: any) => x.id)]);
    log.push(["orderDesc", (await order.orderBy("v", "desc").get()).docs.map((x: any) => x.id)]);
    log.push(["numbersOnly", (await order.where("v", ">=", -100).get()).docs.map((x: any) => x.id)]);
    log.push(["stringsOnly", (await order.where("v", ">", "").get()).docs.map((x: any) => x.id)]);
    log.push(["eqNaN", (await order.where("v", "==", NaN).get()).docs.map((x: any) => x.id)]);
    log.push(["eqNull", (await order.where("v", "==", null).get()).docs.map((x: any) => x.id)]);
    log.push(["notEqNull", (await order.where("v", "!=", null).get()).docs.map((x: any) => x.id)]);
    log.push(["intEqualsFloat", (await order.where("v", "==", 1.0).get()).docs.map((x: any) => x.id)]);
    return log;
  },

  async cursors({ db }, c) {
    const log: Entry[] = [];
    const col = db.collection(c);
    const rows: Array<[string, string, number]> = [
      ["a", "x", 1],
      ["b", "x", 2],
      ["c", "y", 1],
      ["d", "y", 2],
      ["e", "z", 1],
      ["f", "z", 3],
    ];
    for (const [id, g, n] of rows) await col.doc(id).set({ g, n });
    const ids = (q: any) => q.get().then((s: any) => s.docs.map((d: any) => d.id).join(""));
    const c1 = await col.doc("c").get();
    const d1 = await col.doc("d").get();
    log.push(["startAtSnap", await ids(col.orderBy("g").orderBy("n").startAt(c1))]);
    log.push(["startAfterSnap", await ids(col.orderBy("g").orderBy("n").startAfter(c1))]);
    log.push(["endAtSnap", await ids(col.orderBy("g").endAt(d1))]);
    log.push(["endBeforeSnap", await ids(col.orderBy("g").orderBy("n").endBefore(d1))]);
    log.push(["values", await ids(col.orderBy("g").orderBy("n").startAfter("x", 2).endAt("z", 1))]);
    log.push(["desc", await ids(col.orderBy("n", "desc").orderBy("g", "desc").startAfter(2, "y"))]);
    log.push(["partialCursor", await ids(col.orderBy("g").orderBy("n").startAt("y"))]);
    log.push(["limitToLastCursor", await ids(col.orderBy("g").orderBy("n").endBefore("z").limitToLast(3))]);
    log.push(["whereAndCursor", await ids(col.where("n", "==", 1).orderBy("g").startAfter("x"))]);
    log.push(["snapshotImplicitId", await ids(col.where("n", "==", 1).startAfter(c1))]);
    log.push(["inequalityImplicitOrder", await ids(col.where("n", ">", 1))]);
    log.push(["pages", await ids(col.orderBy("n").orderBy("g").limit(4)), await ids(col.orderBy("n").orderBy("g").startAfter(2, "x").limit(4))]);
    return log;
  },

  async batchAndTx({ db, fb }, c) {
    const log: Entry[] = [];
    const col = db.collection(c);
    const counter = col.doc("counter");
    await counter.set({ n: 0 });
    for (let i = 0; i < 5; i++) {
      await db.runTransaction(async (tx: any) => {
        const s = await tx.get(counter);
        tx.update(counter, { n: s.data().n + 1 });
      });
    }
    log.push(["sequentialTx", (await counter.get()).data().n]);
    const created = await db.runTransaction(async (tx: any) => {
      const s = await tx.get(col.doc("fresh"));
      if (!s.exists) tx.set(col.doc("fresh"), { by: "tx" });
      return s.exists ? "existed" : "created";
    });
    log.push(["createInTx", created, (await col.doc("fresh").get()).data()]);
    log.push(["readAfterWrite", await codeOf(() => db.runTransaction(async (tx: any) => {
      tx.set(col.doc("w1"), { a: 1 });
      await tx.get(col.doc("w2"));
    }))]);
    log.push(["notWrittenAfterReadAfterWrite", (await col.doc("w1").get()).exists]);
    log.push(["throwInTx", await codeOf(() => db.runTransaction(async (tx: any) => {
      tx.set(col.doc("w3"), { a: 1 });
      throw Object.assign(new Error("app error"), { code: "app/custom" });
    }))]);
    log.push(["notWrittenAfterThrow", (await col.doc("w3").get()).exists]);
    log.push(["updateMissingInTx", await codeOf(() => db.runTransaction(async (tx: any) => {
      tx.update(col.doc("absent"), { a: 1 });
    }))]);

    const batch = db.batch();
    for (let i = 0; i < 10; i++) batch.set(col.doc(`b${i}`), { i });
    batch.update(counter, { n: fb.firestore.FieldValue.increment(10) });
    batch.delete(col.doc("fresh"));
    batch.set(col.doc("b0"), { merged: true }, { merge: true });
    await batch.commit();
    log.push(["batch", (await col.orderBy("i").get()).docs.map((d: any) => [d.id, d.data().merged ?? null]), (await counter.get()).data().n, (await col.doc("fresh").get()).exists]);
    log.push(["commitTwice", await codeOf(() => batch.commit())]);
    log.push(["useAfterCommit", await codeOf(() => batch.set(col.doc("late"), { a: 1 }))]);
    const failing = db.batch();
    failing.set(col.doc("atomic1"), { a: 1 });
    failing.update(col.doc("absent"), { a: 1 });
    log.push(["atomicFailure", await codeOf(() => failing.commit()), (await col.doc("atomic1").get()).exists]);
    log.push(["emptyBatch", await codeOf(() => db.batch().commit())]);
    return log;
  },

  async listeners({ db }, c) {
    const log: Entry[] = [];
    const col = db.collection(c);
    const ref = col.doc("watched");
    const viaObserver: unknown[] = [];
    const viaOptions: unknown[] = [];
    const u1 = ref.onSnapshot({ next: (s: any) => viaObserver.push([s.exists, s.data()?.v ?? null]), error: () => viaObserver.push("error") });
    const u2 = ref.onSnapshot({ includeMetadataChanges: false }, (s: any) => viaOptions.push([s.exists, s.data()?.v ?? null]));
    await until(() => viaObserver.length === 1 && viaOptions.length === 1, "initial");
    await ref.set({ v: 1 });
    await until(() => viaObserver.length === 2 && viaOptions.length === 2, "set");
    u1();
    await ref.set({ v: 2 });
    await until(() => viaOptions.length === 3, "second set");
    await ref.set({ v: 2 });
    await new Promise((r) => setTimeout(r, 150));
    u2();
    log.push(["observer", viaObserver]);
    log.push(["options", viaOptions]);

    const sizes: number[] = [];
    const counts: number[] = [];
    const uq1 = col.where("v", ">", 0).onSnapshot((s: any) => sizes.push(s.size));
    const uq2 = col.where("v", ">", 0).onSnapshot((s: any) => counts.push(s.docChanges().length));
    await until(() => sizes.length === 1 && counts.length === 1, "query initial");
    await col.doc("other").set({ v: 5 });
    await until(() => sizes.length === 2 && counts.length === 2, "query added");
    await col.doc("other").set({ v: -5 });
    await until(() => sizes.length === 3 && counts.length === 3, "query removed");
    uq1();
    uq2();
    log.push(["twoQueryListeners", sizes, counts]);
    const metaFlags: unknown[] = [];
    const u3 = ref.onSnapshot((s: any) => metaFlags.push(typeof s.metadata.hasPendingWrites === "boolean" && typeof s.metadata.fromCache === "boolean"));
    await until(() => metaFlags.length >= 1, "metadata");
    u3();
    log.push(["metadataShape", metaFlags[0]]);
    return log;
  },

  async converters({ fb, db }, c) {
    const log: Entry[] = [];
    class Point {
      constructor(readonly x: number, readonly y: number) {}
      len() {
        return Math.hypot(this.x, this.y);
      }
    }
    const conv = {
      toFirestore(p: any, options?: any) {
        return options ? { ...p } : { x: p.x, y: p.y, kind: "point" };
      },
      fromFirestore(snap: any, options: any) {
        const d = snap.data(options);
        return new Point(d.x, d.y);
      },
    };
    const col = db.collection(c).withConverter(conv);
    await col.doc("p").set(new Point(3, 4));
    const added = await col.add(new Point(6, 8));
    const s = await col.doc("p").get();
    log.push(["typed", s.data() instanceof Point, s.data().len(), s.get("kind"), (await added.get()).data().len()]);
    log.push(["query", (await col.where("x", ">", 1).orderBy("x").get()).docs.map((d: any) => d.data().len())]);
    await col.doc("p").set({ y: 40 }, { merge: true });
    log.push(["merge", plain(fb, (await db.collection(c).doc("p").get()).data())]);
    log.push(["raw", (await col.doc("p").withConverter(null).get()).data().kind]);
    log.push(["refEquality", col.doc("p").isEqual(col.doc("p")), col.doc("p").isEqual(db.collection(c).doc("p")), col.isEqual(db.collection(c).withConverter(conv))]);
    log.push(["docInheritsConverter", (await col.doc("p").get()).data() instanceof Point, (await added.parent.doc(added.id).get()).data() instanceof Point]);
    const seen: unknown[] = [];
    const unsub = col.orderBy("x").onSnapshot((snap: any) => seen.push(snap.docs.map((d: any) => d.data() instanceof Point)));
    await until(() => seen.length >= 1, "converter listener");
    unsub();
    log.push(["listener", seen[0]]);
    await db.runTransaction(async (tx: any) => {
      const p = (await tx.get(col.doc("p"))).data();
      tx.set(col.doc("q"), new Point(p.x * 2, p.y));
    });
    log.push(["transaction", (await col.doc("q").get()).data().len()]);
    return log;
  },
};

// ---------------------------------------------------------------------------

const pgUp = await stackAvailable();
const emuUp = await emulatorsUp();
const run = `fp${Date.now().toString(36)}`;
const golden = readGolden("firestore") ?? {};
const fresh: Record<string, unknown> = {};

describe("v8 Firestore patterns, cinder vs Firebase", () => {
  let stack: Stack | undefined;
  const sides: Side[] = [];
  beforeAll(async () => {
    if (pgUp) stack = await startStack();
    if (pgUp) sides.push(await openSide("cinder", stack, run));
    if (emuUp) sides.push(await openSide("firebase", undefined, run));
  }, 30000);
  afterAll(async () => {
    await Promise.allSettled(sides.map((s) => s.close()));
    await stack?.close();
    if (emuUp && updateGolden) writeGolden("firestore", { ...golden, ...fresh });
  });

  for (const [name, scenario] of Object.entries(scenarios)) {
    (pgUp || emuUp ? test : test.skip)(
      name,
      async () => {
        const results: Partial<Record<Side["name"], unknown>> = {};
        for (const side of sides) results[side.name] = normalize(await scenario(side, `${run}-${name}`), run);
        if (results.firebase !== undefined) {
          fresh[name] = results.firebase;
          if (!updateGolden && golden[name] !== undefined) expect(results.firebase).toEqual(golden[name]);
        }
        const reference = results.firebase ?? golden[name];
        if (results.cinder !== undefined) {
          expect(reference).toBeDefined();
          expect(diffLogs(results.cinder, reference, KNOWN)).toEqual([]);
        }
      },
      30000
    );
  }
});
