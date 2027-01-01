// admin/ over the docstore HTTP API (rest/remote-store.ts) against a real REST server on a
// throwaway local Postgres database. Same results as the direct Postgres store.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { DocStore } from "@cinderdb/core/store";
import { AggregateField, FieldValue, Filter, Firestore, Timestamp, closeDocstore, configureDocstore } from "..";
import { createDocstoreHandler } from "@cinderdb/rest/server";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const KEY = "k".repeat(40);
let db: TestDb;
let server: ReturnType<typeof Bun.serve>;
let fs: Firestore;
let direct: DocStore;

beforeAll(async () => {
  db = await createTestDb();
  direct = new DocStore(db.pool);
  await direct.ensureSchema();
  const handler = createDocstoreHandler({ serverKey: KEY, stores: { "(default)": direct as any } });
  server = Bun.serve({ port: 0, fetch: handler });
  configureDocstore({ remote: { url: `http://127.0.0.1:${server.port}`, serverKey: KEY } });
  fs = new Firestore();
});

afterAll(async () => {
  server?.stop(true);
  await closeDocstore();
  await db.drop();
});

describe("remote store via admin/", () => {
  test("set, get, update with transforms, delete", async () => {
    const ref = fs.collection("projects").doc("a1");
    await ref.set({ name: "Agent", n: 1, tags: ["x"], at: Timestamp.fromMillis(1700000000123), nested: { a: 1 } });
    await ref.update({ n: FieldValue.increment(2), tags: FieldValue.arrayUnion("y"), "nested.b": 2, gone: FieldValue.delete() });
    const snap = await ref.get();
    expect(snap.exists).toBe(true);
    const d = snap.data()!;
    expect(d.n).toBe(3);
    expect(d.tags).toEqual(["x", "y"]);
    expect(d.nested).toEqual({ a: 1, b: 2 });
    expect(d.at.toMillis()).toBe(1700000000123);
    expect(snap.updateTime!.toMillis()).toBeGreaterThan(0);
    // The direct store sees the same document.
    expect((await direct.get("projects/a1"))!.data.n).toBe(3);
    await ref.delete();
    expect((await ref.get()).exists).toBe(false);
  });

  test("errors keep firebase-admin codes", async () => {
    const ref = fs.doc("projects/missing");
    const e1: any = await ref.update({ a: 1 }).catch((e) => e);
    expect(e1.code).toBe(5);
    await fs.doc("projects/c1").create({ a: 1 });
    const e2: any = await fs.doc("projects/c1").create({ a: 1 }).catch((e) => e);
    expect(e2.code).toBe(6);
  });

  test("queries, count, aggregates, getAll, batch", async () => {
    const b = fs.batch();
    for (let i = 0; i < 5; i++) b.set(fs.doc(`kb/d${i}`), { ownerID: i % 2 ? "u1" : "u2", i, at: Timestamp.fromMillis(1000 * i) });
    await b.commit();
    const q = fs.collection("kb").where("ownerID", "==", "u2").orderBy("i", "desc");
    const s = await q.get();
    expect(s.docs.map((x) => x.id)).toEqual(["d4", "d2", "d0"]);
    expect((await q.count().get()).data().count).toBe(3);
    const agg = await fs.collection("kb").aggregate({ total: AggregateField.sum("i") }).get();
    expect(agg.data().total).toBe(10);
    const after = await fs.collection("kb").orderBy("at").startAfter(Timestamp.fromMillis(2000)).limit(1).get();
    expect(after.docs[0].id).toBe("d3");
    const or = await fs.collection("kb").where(Filter.or(Filter.where("i", "==", 1), Filter.where("i", "==", 3))).get();
    expect(or.size).toBe(2);
    const all = await fs.getAll(fs.doc("kb/d1"), fs.doc("kb/nope"));
    expect(all.map((x) => x.exists)).toEqual([true, false]);
    const ids = (await fs.collection("kb").listDocuments()).map((r) => r.id).sort();
    expect(ids).toEqual(["d0", "d1", "d2", "d3", "d4"]);
    expect((await fs.listCollections()).map((c) => c.id)).toContain("kb");
  });

  test("transactions commit and retry on a concurrent change", async () => {
    const ref = fs.doc("counters/c");
    await ref.set({ v: 0 });
    let attempts = 0;
    await fs.runTransaction(async (tx) => {
      attempts++;
      const cur = (await tx.get(ref)).data()!.v;
      if (attempts === 1) await direct.commit([{ op: "set", path: "counters/c", data: { v: 100 } }]);
      tx.update(ref, { v: cur + 1 });
    });
    expect(attempts).toBe(2);
    expect((await ref.get()).data()!.v).toBe(101);
  });

  test("bad server key is unauthenticated", async () => {
    configureDocstore({ remote: { url: `http://127.0.0.1:${server.port}`, serverKey: "x".repeat(40) } });
    const e: any = await new Firestore().doc("kb/d1").get().catch((err) => err);
    expect(e.code).toBe(16);
    configureDocstore({ remote: { url: `http://127.0.0.1:${server.port}`, serverKey: KEY } });
  });
});
