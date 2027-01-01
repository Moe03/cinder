// firebase/firestore/lite (the web SDK's REST client) against the emulator and cinder, connected with
// connectFirestoreEmulator. Records must be identical. Skips without the emulator or Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import {
  getFirestore, connectFirestoreEmulator, doc, collection, setDoc, getDoc, getDocs, updateDoc, deleteDoc, addDoc,
  query, where, orderBy, limit, startAt, writeBatch, runTransaction, increment, serverTimestamp, arrayUnion, deleteField,
  getCount, getAggregate, sum, average, Timestamp, GeoPoint, Bytes, terminate, type Firestore,
} from "firebase/firestore/lite";
import { startCinder, type Cinder } from "./harness";
import { emulatorUp, EMULATOR_HOST, PROJECT } from "./parity/backends";

const up = await emulatorUp();
const gated = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const test = up ? gated.test : (T.skip as typeof T);

function norm(v: any): any {
  if (v instanceof Timestamp) return "<timestamp>";
  if (v instanceof GeoPoint) return { geo: [v.latitude, v.longitude] };
  if (v instanceof Bytes) return { bytes: v.toBase64() };
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
  return v;
}

async function scenario(db: Firestore, rec: (l: string, v: unknown) => void, p: string) {
  const col = collection(db, `${p}_lite`);
  await setDoc(doc(col, "a"), { n: 1, s: "x", ts: Timestamp.fromMillis(1700000000000), g: new GeoPoint(3, 4), y: Bytes.fromBase64String("AAH/") });
  rec("get", norm((await getDoc(doc(col, "a"))).data()));
  await updateDoc(doc(col, "a"), { n: increment(2), arr: arrayUnion(1, 2), s: deleteField(), at: serverTimestamp() });
  rec("updated", norm((await getDoc(doc(col, "a"))).data()));
  try {
    await updateDoc(doc(col, "missing"), { a: 1 });
    rec("update missing", "ok");
  } catch (e: any) {
    rec("update missing", e.code);
  }
  const b = writeBatch(db);
  for (let i = 0; i < 6; i++) b.set(doc(col, `b${i}`), { i, odd: i % 2 === 1 });
  b.delete(doc(col, "a"));
  await b.commit();
  rec("query", (await getDocs(query(col, where("odd", "==", true), orderBy("i", "desc"), limit(2)))).docs.map((d) => d.id));
  rec("cursor", (await getDocs(query(col, orderBy("i"), startAt(4)))).docs.map((d) => d.id));
  rec("count", (await getCount(col)).data());
  rec("aggregate", (await getAggregate(col, { s: sum("i"), a: average("i") })).data());
  const r = await runTransaction(db, async (tx) => {
    const s = await tx.get(doc(col, "b1"));
    tx.update(doc(col, "b1"), { i: (s.get("i") as number) * 10 });
    return s.get("i");
  });
  rec("tx", [r, (await getDoc(doc(col, "b1"))).get("i")]);
  const added = await addDoc(col, { x: 1 });
  rec("added", added.id.length);
  await deleteDoc(added);
  rec("deleted", (await getDoc(added)).exists());
}

gated.describe("firebase/firestore/lite (REST): emulator vs cinder", () => {
  let cinder: Cinder;
  const apps: FirebaseApp[] = [];
  const dbs: Record<string, Firestore> = {};
  gated.beforeAll(async () => {
    if (!up) return;
    cinder = await startCinder({ allowAnonymousWrites: true });
    const [eh, ep] = EMULATOR_HOST.split(":");
    for (const [name, host, port] of [["emulator", eh, Number(ep)], ["cinder", "127.0.0.1", cinder.port]] as const) {
      const app = initializeApp({ projectId: PROJECT, apiKey: "fake-api-key" }, `lite-${name}-${Math.random()}`);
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
  test("CRUD, batch, queries, aggregations and a transaction match", async () => {
    const p = `lite_${Date.now().toString(36)}`;
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await Promise.all(["emulator", "cinder"].map((b) => scenario(dbs[b], (l, v) => out[b].push([l, norm(v)]), p)));
    expect(out.cinder).toEqual(out.emulator);
    expect(out.cinder.length).toBe(10);
    expect(out.cinder).toContainEqual(["update missing", "not-found"]);
  }, 60_000);
});
