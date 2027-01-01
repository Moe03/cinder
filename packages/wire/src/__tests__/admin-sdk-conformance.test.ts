// Regressions found by running googleapis/nodejs-firestore's system tests (the client firebase-admin wraps) against
// Cinder's gRPC server (packages/conformance/admin-firestore). Each scenario runs on cinder and, when it is up, on
// the Firestore emulator (WIRE_EMULATOR_HOST), and both must give the same answer. Skips without Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { initializeApp, deleteApp, type App } from "firebase-admin/app";
import { AggregateField, FieldValue, Timestamp, getFirestore, type Firestore } from "firebase-admin/firestore";
import { pgGate } from "@cinderdb/core/testing";
import { ADMIN_TOKEN, startCinder, type Cinder } from "./harness";
import { decodeToJson, encodeJson, lookupType } from "../proto";

const EMU = process.env.WIRE_EMULATOR_HOST || "127.0.0.1:18980";
const emuUp = await fetch(`http://${EMU}/`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
if (!emuUp) console.warn(`[wire tests] Firestore emulator not reachable at ${EMU}: admin SDK scenarios run on cinder only`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

let n = 0;
function adminDb(host: string, token: string): { app: App; db: Firestore } {
  delete process.env.FIRESTORE_EMULATOR_HOST;
  const app = initializeApp({ projectId: "demo-wire" }, `admin-sdk-conf-${++n}`);
  const db = getFirestore(app);
  db.settings({ host, ssl: false, customHeaders: { Authorization: `Bearer ${token}` } });
  return { app, db };
}

let c: Cinder;
const targets: { name: string; app: App; db: Firestore }[] = [];

beforeAll(async () => {
  c = await startCinder();
  targets.push({ name: "cinder", ...adminDb(`127.0.0.1:${c.port}`, ADMIN_TOKEN) });
  if (emuUp) targets.push({ name: "emulator", ...adminDb(EMU, "owner") });
});

afterAll(async () => {
  for (const t of targets) {
    await t.db.terminate().catch(() => {});
    await deleteApp(t.app).catch(() => {});
  }
  await c?.close();
});

/** Runs a scenario on every target; returns cinder's answer after checking the emulator's matches it. */
async function onAll<R>(fn: (db: Firestore, root: string) => Promise<R>, only?: "cinder"): Promise<R> {
  const root = `conf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const out = await Promise.all(targets.filter((t) => !only || t.name === only).map((t) => fn(t.db, root)));
  for (let i = 1; i < out.length; i++) expect({ [targets[i].name]: out[i] }).toEqual({ [targets[i].name]: out[0] });
  return out[0];
}

describe("firebase-admin over gRPC", () => {
  test("update() with server timestamps nested in a map it replaces", async () => {
    const r = await onAll(async (db, root) => {
      const ref = db.collection(root).doc("doc");
      await ref.set({ a: "bar", b: { remove: "bar" }, d: { keep: "bar" } });
      await ref.update({ a: FieldValue.serverTimestamp(), b: { c: FieldValue.serverTimestamp() }, "d.e": FieldValue.serverTimestamp() });
      const data = (await ref.get()).data()!;
      return {
        a: data.a instanceof Timestamp,
        b: Object.keys(data.b),
        bc: data.b.c instanceof Timestamp && data.b.c.isEqual(data.a),
        d: Object.keys(data.d).sort(),
        de: data.d.e instanceof Timestamp,
      };
    });
    expect(r).toEqual({ a: true, b: ["c"], bc: true, d: ["e", "keep"], de: true });
  });

  // nodejs-firestore "retries transactions that fail with contention", which its source skips everywhere: each
  // transaction stays open until the other has read too. Firestore lets both read and fails one commit; Cinder's second
  // read waits 2 s for the first one's lock, then goes on without it, and its commit fails and is retried. How often
  // the emulator retries varies, so only what is stored is compared.
  test("two transactions that wait for each other to read the same documents both succeed", async () => {
    for (const shape of ["one", "missing", "crossed", "query"] as const) {
      const attempts = { n: 0 };
      const r = await onAll(async (db, root) => {
        const c = db.collection(`${root}_${shape}`);
        const ids = shape === "crossed" ? ["a", "b"] : ["a", "a"];
        if (shape !== "missing") await Promise.all([...new Set(ids)].map((id) => c.doc(id).set({ n: 1 })));
        const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        await Promise.all(
          [0, 1].map((i) =>
            db.runTransaction(async (tx) => {
              if (db === targets[0].db) attempts.n++;
              const read = async (id: string) => (shape === "query" ? (await tx.get(c.where("n", ">", 0))).docs[0].get("n") : ((await tx.get(c.doc(id))).get("n") ?? 0));
              let n = await read(ids[i]);
              gates[i].resolve();
              await gates[1 - i].promise;
              if (shape === "crossed") n += await read(ids[1 - i]);
              tx.set(c.doc(ids[i]), { n: n + 1 });
            })
          )
        );
        return (await c.get()).docs.map((d) => d.get("n") as number).sort();
      });
      // crossed: whoever is second reads the first one's 3 (1 + 1 + 1), so 1 + 3 + 1.
      expect({ [shape]: r }).toEqual({ [shape]: { one: [3], missing: [2], crossed: [3, 5], query: [3] }[shape] });
      expect(attempts.n).toBe(3);
    }
  }, 60_000);

  test("transactions that read and write one document at once queue up, and none is lost", async () => {
    for (const exists of [false, true]) {
      const r = await onAll(async (db, root) => {
        const ref = db.collection(root).doc("doc");
        if (exists) await ref.set({ n: 0 });
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            db.runTransaction(async (tx) => {
              const n = (await tx.get(ref)).data()?.n ?? 0;
              await new Promise((r) => setTimeout(r, 20)); // the others ask for the document meanwhile
              tx.set(ref, { n: n + 1, [`by${i}`]: true }, { merge: true });
            })
          )
        );
        return (await ref.get()).data();
      }, "cinder");
      expect(r).toEqual({ n: 6, by0: true, by1: true, by2: true, by3: true, by4: true, by5: true });
    }
  }, 20_000);

  // The emulator (1.22) answers explain requests without metrics: the expectations are nodejs-firestore's system
  // tests ("can plan a query", "can stream explain results with analyze", "can profile an aggregate query").
  test("explain(): a plan has no snapshot; analyze puts the metrics on the last document", async () => {
    const r = await onAll(async (db, root) => {
      const col = db.collection(root);
      await Promise.all([col.doc("d1").set({ foo: 1 }), col.doc("d2").set({ foo: 2 }), col.doc("d3").set({ foo: 1 })]);
      const plan = await col.where("foo", "==", 1).explain({ analyze: false });
      const responses: { document: boolean; metrics: boolean }[] = [];
      await new Promise<void>((res, rej) => {
        col
          .where("foo", "==", 1)
          .explainStream({ analyze: true })
          .on("data", (d: any) => responses.push({ document: !!d.document, metrics: !!d.metrics }))
          .on("end", () => res())
          .on("error", rej);
      });
      const profiled = await col.where("foo", "==", 1).count().explain({ analyze: true });
      return {
        planSnapshot: plan.snapshot,
        planStats: plan.metrics.executionStats,
        responses,
        aggregate: profiled.snapshot?.data().count,
        aggregateResults: profiled.metrics.executionStats?.resultsReturned,
        duration: profiled.metrics.executionStats ? typeof profiled.metrics.executionStats.executionDuration.seconds : null,
      };
    }, "cinder");
    expect(r).toEqual({
      planSnapshot: null,
      planStats: null,
      responses: [
        { document: true, metrics: false },
        { document: true, metrics: true },
      ],
      aggregate: 2,
      aggregateResults: 1,
      duration: "number",
    });
  });

  test("findNearest() with select() leaves the vector (and a distance field it does not name) out", async () => {
    const r = await onAll(async (db, root) => {
      const col = db.collection(root);
      await Promise.all([
        col.doc("a").set({ foo: 1, embedding: FieldValue.vector([10, 10]) }),
        col.doc("b").set({ foo: 2, embedding: FieldValue.vector([1, 1]) }),
        col.doc("c").set({ foo: 3 }),
      ]);
      const q = col.select("foo").findNearest({ vectorField: "embedding", queryVector: [10, 10], limit: 5, distanceMeasure: "EUCLIDEAN", distanceResultField: "dist" });
      const snap = await q.get();
      return snap.docs.map((d) => ({ id: d.id, fields: Object.keys(d.data()).sort() }));
    });
    expect(r).toEqual([
      { id: "a", fields: ["foo"] },
      { id: "b", fields: ["foo"] },
    ]);
  });

  test("recursiveDelete() of a collection, a document and a nested collection", async () => {
    const r = await onAll(async (db, root) => {
      const col = db.collection(root);
      const other = db.collection(`${root}_other`);
      await Promise.all([
        col.doc("a").set({ n: 1 }),
        col.doc("A").set({ n: 2 }),
        col.doc("_b").set({ n: 3 }),
        col.doc("a").collection("sub").doc("s1").set({ n: 4 }),
        col.doc("a").collection("sub").doc("s1").collection("deep").doc("x").set({ n: 5 }),
        col.doc("c").collection("sub").doc("s2").set({ n: 6 }),
        other.doc("keep").set({ n: 7 }),
      ]);
      await db.recursiveDelete(col.doc("c").collection("sub"));
      const afterNested = (await col.doc("c").collection("sub").get()).size;
      await db.recursiveDelete(col.doc("a"));
      const afterDoc = { a: (await col.doc("a").get()).exists, sub: (await db.collectionGroup("deep").get()).docs.filter((d) => d.ref.path.startsWith(root + "/")).length };
      await db.recursiveDelete(col);
      return { afterNested, afterDoc, left: (await col.get()).size, other: (await other.get()).size };
    });
    expect(r).toEqual({ afterNested: 0, afterDoc: { a: false, sub: 0 }, left: 0, other: 1 });
  });

  test("sum() past the double range is Infinity", async () => {
    const r = await onAll(async (db, root) => {
      const col = db.collection(root);
      await Promise.all([col.doc("a").set({ r: Number.MAX_VALUE }), col.doc("b").set({ r: Number.MAX_VALUE })]);
      const snap = await col.aggregate({ s: AggregateField.sum("r") }).get();
      return snap.data().s;
    });
    expect(r).toBe(Infinity);
  });
});

// The REST transport (preferRest, what @google-cloud/firestore uses where gRPC is unavailable) sees proto3 JSON.
describe("REST (proto3 JSON)", () => {
  async function rest(base: string, token: string, path: string, body: unknown) {
    const r = await fetch(`http://${base}/v1/projects/demo-wire/databases/(default)/documents${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as any };
  }
  const bases = () => [{ base: `127.0.0.1:${c.port}`, token: ADMIN_TOKEN }, ...(emuUp ? [{ base: EMU, token: "owner" }] : [])];

  test("sum() past the double range is the string Infinity, not null", async () => {
    const out = [];
    for (const { base, token } of bases()) {
      const root = `inf_${Math.random().toString(36).slice(2, 8)}`;
      const doc = (id: string) => ({ update: { name: `projects/demo-wire/databases/(default)/documents/${root}/${id}`, fields: { r: { doubleValue: Number.MAX_VALUE } } } });
      expect((await rest(base, token, ":commit", { writes: [doc("a"), doc("b")] })).status).toBe(200);
      const agg = await rest(base, token, ":runAggregationQuery", {
        structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: root }] }, aggregations: [{ alias: "s", sum: { field: { fieldPath: "r" } } }] },
      });
      out.push(agg.json[0].result.aggregateFields.s);
    }
    for (const x of out) expect(x).toEqual({ doubleValue: "Infinity" });
  });

  test("a batchWrite with an invalid document name fails as a whole (HTTP 400), as BulkWriter expects", async () => {
    const out = [];
    for (const { base, token } of bases()) {
      const r = await rest(base, token, ":batchWrite", {
        writes: [{ update: { name: "projects/demo-wire/databases/(default)/documents/bw/__doc__", fields: {} }, currentDocument: { exists: false } }],
      });
      out.push({ status: r.status, code: r.json.error?.status });
    }
    for (const x of out) expect(x).toEqual({ status: 400, code: "INVALID_ARGUMENT" });
  });
});

describe("google.protobuf.Duration in proto3 JSON", () => {
  test("round-trips decimal seconds", () => {
    const t = lookupType("google.firestore.v1.ExecutionStats");
    for (const d of ["0.002516s", "1s", "12.000000001s", "-1.5s"]) {
      expect(decodeToJson(t, encodeJson(t, { executionDuration: d })).executionDuration).toBe(d);
    }
    expect(() => encodeJson(t, { executionDuration: "2516 ms" })).toThrow(/Duration/);
  });
});
