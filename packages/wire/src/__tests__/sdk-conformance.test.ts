// Regression tests for what the Firebase JS SDK's own integration suite (packages/conformance/firestore-web) found:
// each case runs the same calls through firebase/firestore/lite (REST) against the Firestore emulator and cinder,
// and the outcomes must be identical. Skips without the emulator or Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import {
  getFirestore, connectFirestoreEmulator, doc, collection, setDoc, getDoc, getDocs, query, where, orderBy, documentId, updateDoc, increment, arrayUnion, deleteField,
  getCount, getAggregate, count, sum, average, vector, runTransaction, writeBatch, terminate, type Firestore,
} from "firebase/firestore/lite";
import { startCinder, type Cinder } from "./harness";
import { emulatorUp, EMULATOR_HOST, PROJECT } from "./parity/backends";

const up = await emulatorUp();
const gated = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const test = up ? gated.test : (T.skip as typeof T);

type Rec = (label: string, v: unknown) => void;

async function outcome(rec: Rec, label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    rec(label, { ok: await fn() });
  } catch (e: any) {
    rec(label, { error: e?.code ?? String(e) });
  }
}

/** The cases, each one a minimal form of a failing SDK test. */
const CASES: Record<string, (db: Firestore, rec: Rec, p: string) => Promise<void>> = {
  // "withConverter() support > UpdateData supports FieldValues": the SDK masks `nested` and sends the transforms
  // inside it as their own field transforms.
  async "update with transforms inside a masked map"(db, rec, p) {
    const ref = doc(db, `${p}_upd`, "a");
    await setDoc(ref, { outerString: "foo", nested: { innerNested: { innerNestedNum: 1 }, innerArr: [1], keep: true } });
    await outcome(rec, "update", () => updateDoc(ref, { outerString: deleteField(), nested: { innerNested: { innerNestedNum: increment(2) }, innerArr: arrayUnion(3) } }));
    rec("after", (await getDoc(ref)).data());
  },
  // "withConverter() support > Transaction.set()": one transaction sets a document twice.
  async "transaction writing one document twice"(db, rec, p) {
    const ref = doc(db, `${p}_tx`, "a");
    await outcome(rec, "tx", () =>
      runTransaction(db, async (tx) => {
        tx.set(ref, { a: 1, n: increment(1) });
        tx.set(ref, { b: 2 }, { merge: true });
      })
    );
    rec("after", (await getDoc(ref)).data());
  },
  // "Database transactions > runs transactions on existing document" (delete1, update2): the commit is refused.
  async "delete then update of one document in a commit"(db, rec, p) {
    const ref = doc(db, `${p}_du`, "a");
    await setDoc(ref, { foo: "bar" });
    await outcome(rec, "tx", () =>
      runTransaction(db, async (tx) => {
        tx.delete(ref);
        tx.update(ref, { foo: "bar2" });
      })
    );
    await outcome(rec, "batch", () => writeBatch(db).delete(ref).update(ref, { foo: "bar3" }).commit());
    await outcome(rec, "delete, set, update", () => writeBatch(db).delete(ref).set(ref, { a: 1 }).update(ref, { b: 2 }).commit());
    rec("after", (await getDoc(ref)).data());
  },
  // "Aggregation queries - sum / average > performs sum that is positive infinity / includes NaN / overflows".
  async "sum and average that overflow or include NaN"(db, rec, p) {
    const sets: Record<string, number[]> = { big: [Number.MAX_VALUE, Number.MAX_VALUE], mixed: [Number.MAX_VALUE, 1e293], nan: [5, 4, Number.NaN, 0], neg: [-Number.MAX_VALUE, -Number.MAX_VALUE] };
    for (const [name, values] of Object.entries(sets)) {
      const col = collection(db, `${p}_${name}`);
      for (let i = 0; i < values.length; i++) await setDoc(doc(col, `d${i}`), { rating: values[i] });
      await outcome(rec, name, async () => (await getAggregate(col, { s: sum("rating"), a: average("rating") })).data());
    }
  },
  // "Queries > can use IN filters" and "can use array-contains-any filters": arrays inside the list, null and NaN.
  async "in and array-contains-any with arrays, null and NaN"(db, rec, p) {
    const col = collection(db, `${p}_in`);
    const docs: Record<string, unknown> = { a: { zip: 98101 }, b: { zip: [98101, 98102] }, c: { zip: null }, d: { zip: Number.NaN }, e: { array: [42] }, f: { array: [null] }, g: { array: [Number.NaN] }, h: { array: [{ a: [42] }] } };
    for (const [id, data] of Object.entries(docs)) await setDoc(doc(col, id), data as any);
    const ids = async (...w: Parameters<typeof where>) => (await getDocs(query(col, where(...w), orderBy("__name__")))).docs.map((d) => d.id);
    await outcome(rec, "in arrays", () => ids("zip", "in", [[98101, 98102], 98101]));
    await outcome(rec, "in null", () => ids("zip", "in", [null]));
    await outcome(rec, "in NaN and value", () => ids("zip", "in", [98101, Number.NaN]));
    await outcome(rec, "any null", () => ids("array", "array-contains-any", [null]));
    await outcome(rec, "any NaN and value", () => ids("array", "array-contains-any", [42, Number.NaN]));
    await outcome(rec, "any array", () => ids("array", "array-contains-any", [[42], { a: [42] }]));
  },
  // "Composite Index Queries > Multiple Inequality > inequality query will reject if document key is not the last
  // orderBy field" and "... if document key appears only in equality filter".
  async "document key position with inequality filters"(db, rec, p) {
    const col = collection(db, `${p}_key`);
    for (const [id, key] of [["doc1", 42], ["doc2", 7], ["doc3", 9]] as const) await setDoc(doc(col, id), { key, v: id });
    const ids = async (q: ReturnType<typeof query>) => (await getDocs(q)).docs.map((d) => d.id);
    await outcome(rec, "key then inequality", () => ids(query(col, where("key", "!=", 42), orderBy(documentId()))));
    await outcome(rec, "key equality only", () => ids(query(col, where("key", "!=", 42), where(documentId(), "==", "doc2"))));
    await outcome(rec, "key inequality too", () => ids(query(col, where("key", "!=", 42), where(documentId(), ">", "doc1"))));
    await outcome(rec, "field then key", () => ids(query(col, where("key", "!=", 42), orderBy("key"), orderBy(documentId(), "desc"))));
    await outcome(rec, "key equality, no inequality", () => ids(query(col, where("key", "==", 7), where(documentId(), "==", "doc2"))));
  },
  // "Database vector embeddings > SDK orders vector field same way as backend": vectors may hold infinities.
  async "vectors with infinite elements"(db, rec, p) {
    const col = collection(db, `${p}_vec`);
    const vs = [[Number.NEGATIVE_INFINITY], [-100], [100], [Number.POSITIVE_INFINITY], [1, 2], [1, Number.POSITIVE_INFINITY]];
    for (let i = 0; i < vs.length; i++) await setDoc(doc(col, `v${i}`), { embedding: vector(vs[i]) });
    await outcome(rec, "order", async () => (await getDocs(query(col, orderBy("embedding")))).docs.map((d) => [d.id, d.get("embedding").toArray()]));
    await outcome(rec, "equal", async () => (await getDocs(query(col, where("embedding", "==", vector([Number.POSITIVE_INFINITY]))))).docs.map((d) => d.id));
  },
  // "Count queries > run count query fails on invalid collection reference".
  async "aggregation on a reserved collection id"(db, rec) {
    await outcome(rec, "count", async () => (await getCount(collection(db, "__badpath__"))).data());
    await outcome(rec, "aggregate", async () => (await getAggregate(collection(db, "__badpath__"), { c: count() })).data());
  },
};

gated.describe("Firebase JS SDK suite regressions: emulator vs cinder", () => {
  let cinder: Cinder;
  const apps: FirebaseApp[] = [];
  const dbs: Record<string, Firestore> = {};
  gated.beforeAll(async () => {
    if (!up) return;
    cinder = await startCinder({ allowAnonymousWrites: true, policy: { check: async () => true, checkWrites: async () => true } });
    const [eh, ep] = EMULATOR_HOST.split(":");
    for (const [name, host, port] of [["emulator", eh, Number(ep)], ["cinder", "127.0.0.1", cinder.port]] as const) {
      const app = initializeApp({ projectId: PROJECT, apiKey: "fake-api-key" }, `conf-${name}-${Math.random()}`);
      apps.push(app);
      dbs[name] = getFirestore(app);
      connectFirestoreEmulator(dbs[name], host, port);
    }
  });
  gated.afterAll(async () => {
    for (const db of Object.values(dbs)) await terminate(db).catch(() => {});
    for (const a of apps) await deleteApp(a).catch(() => {});
    await cinder?.close();
  });
  // "console support > supports AggregateSnapshot serialization to proto": the wire types of aggregation results.
  test("aggregation result types on the wire (average is a double)", async () => {
    const p = `conf_${Date.now().toString(36)}_agg`;
    const [eh, ep] = EMULATOR_HOST.split(":");
    const out: Record<string, unknown> = {};
    for (const [name, base] of [["emulator", `http://${eh}:${ep}`], ["cinder", `http://127.0.0.1:${cinder.port}`]] as const) {
      const col = collection(dbs[name], p);
      await setDoc(doc(col, "1"), { foo: 1, d: 0.5 });
      await setDoc(doc(col, "2"), { foo: 1, d: 0.5 });
      const r = await fetch(`${base}/v1/projects/${PROJECT}/databases/(default)/documents:runAggregationQuery`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner" },
        body: JSON.stringify({
          structuredAggregationQuery: {
            structuredQuery: { from: [{ collectionId: p }] },
            aggregations: [{ alias: "c", count: {} }, { alias: "a", avg: { field: { fieldPath: "foo" } } }, { alias: "s", sum: { field: { fieldPath: "foo" } } }],
          },
        }),
      });
      out[name] = ((await r.json()) as any[])[0]?.result?.aggregateFields;
    }
    expect(out.cinder).toEqual(out.emulator);
  });

  for (const [name, run] of Object.entries(CASES)) {
    test(name, async () => {
      const p = `conf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
      for (const b of ["emulator", "cinder"]) await run(dbs[b], (l, v) => out[b].push([l, v]), p);
      expect(out.cinder).toEqual(out.emulator);
    }, 30_000);
  }
});
