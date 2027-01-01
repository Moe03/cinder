// Shared test helpers: the private Firestore emulator (port 8389, project demo-switch), throwaway
// Postgres databases (docstore_test_<random>, dropped afterwards) and the write sequence every mode runs.
// Synthetic data only.

import { spawnSync } from "node:child_process";
import * as path from "node:path";

export const EMULATOR_HOST = process.env.CINDER_TEST_EMULATOR_HOST || "127.0.0.1:8389";
export const PROJECT = "demo-switch";

export function useEmulatorEnv(): void {
  const host = EMULATOR_HOST.split(":")[0];
  if (!["127.0.0.1", "localhost"].includes(host)) throw new Error(`refusing non-local emulator ${EMULATOR_HOST}`);
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  process.env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
  process.env.GCLOUD_PROJECT = PROJECT;
}

export async function ensureEmulator(): Promise<void> {
  try {
    const r = await fetch(`http://${EMULATOR_HOST}/`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) return;
  } catch {
    // start it
  }
  const r = spawnSync(path.join(import.meta.dir, "emulator.sh"), ["start"], { encoding: "utf8", timeout: 55000 });
  if (r.status !== 0) throw new Error(`could not start the switch emulator: ${r.stderr || r.stdout}`);
}

export function randomId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Delete everything in one emulator database. */
export async function clearEmulatorDb(databaseId: string): Promise<void> {
  await fetch(`http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/${encodeURIComponent(databaseId)}/documents`, {
    method: "DELETE",
    signal: AbortSignal.timeout(10000),
  });
}

/** Collections the sequence writes to (top level and sub-collections). */
export const SEQUENCE_COLLECTIONS = ["users", "convos", "counters", "bulk", "users/u1/notes", "convos/c1/messages"];

/**
 * The write sequence: every write API and transform we must mirror exactly.
 * `fs` is the firestore module (FieldValue, Timestamp, GeoPoint, FieldPath) the caller imported.
 */
export async function runWriteSequence(db: any, fs: any): Promise<void> {
  const { FieldValue, Timestamp, GeoPoint, FieldPath } = fs;
  // set: all value types + serverTimestamp
  await db.doc("users/u1").set({
    name: "Synthetic One",
    age: 31,
    ratio: 0.25,
    active: true,
    nothing: null,
    tags: ["a", "b"],
    nested: { deep: { x: 1, y: [1, 2, { z: "q" }] }, "dotted.key": "kept" },
    born: Timestamp.fromMillis(946684800123),
    when: new Date(1700000000456),
    where: new GeoPoint(30.05, 31.25),
    friend: db.doc("users/u2"),
    blob: Buffer.from([0, 1, 2, 250]),
    createdAt: FieldValue.serverTimestamp(),
  });
  await db.doc("users/u2").set({ name: "Synthetic Two", score: 10, list: [1, 2, 3] });
  // merge + transforms
  await db.doc("users/u2").set({ score: FieldValue.increment(5), list: FieldValue.arrayUnion(3, 4), seen: FieldValue.serverTimestamp() }, { merge: true });
  await db.doc("users/u2").set({ nested: { a: 1, b: 2 } }, { mergeFields: ["nested.a"] });
  // update: dotted paths, FieldPath, delete, arrayRemove, increment
  await db.doc("users/u1").update({
    "nested.deep.x": FieldValue.increment(2),
    tags: FieldValue.arrayRemove("a"),
    ratio: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  await db.doc("users/u1").update(new FieldPath("nested", "dotted.key"), "changed", "age", 32);
  // create + add
  await db.doc("users/u3").create({ name: "Synthetic Three" });
  await db.collection("users/u1/notes").add({ body: "auto id note", at: FieldValue.serverTimestamp() });
  await db.doc("users/u1/notes/n1").set({ body: "fixed id note" });
  // batch
  const b = db.batch();
  b.set(db.doc("convos/c1"), { title: "Batch convo", count: 0 });
  b.set(db.doc("convos/c2"), { title: "To be deleted" });
  b.set(db.doc("convos/c1/messages/m1"), { text: "hello", ts: FieldValue.serverTimestamp() });
  b.update(db.doc("users/u3"), { batched: true, n: FieldValue.increment(1) });
  b.delete(db.doc("convos/c2"));
  await b.commit();
  // transaction
  await db.doc("counters/main").set({ value: 1 });
  await db.runTransaction(async (t: any) => {
    const snap = await t.get(db.doc("counters/main"));
    t.update(db.doc("counters/main"), { value: snap.get("value") + 41, at: FieldValue.serverTimestamp() });
    t.set(db.doc("counters/log"), { last: snap.get("value") });
  });
  // concurrent increments on one document
  await Promise.all(Array.from({ length: 8 }, () => db.doc("counters/hot").set({ hits: FieldValue.increment(1) }, { merge: true })));
  // bulk writer
  const bw = db.bulkWriter();
  for (let i = 0; i < 6; i++) bw.set(db.doc(`bulk/b${i}`), { i, at: FieldValue.serverTimestamp() });
  bw.update(db.doc("users/u2"), { viaBulk: true });
  await bw.close();
  const bw2 = db.bulkWriter();
  bw2.delete(db.doc("bulk/b5"));
  await bw2.close();
  // recursive delete of a document with a sub-collection
  await db.doc("convos/c3").set({ title: "recursive" });
  await db.doc("convos/c3/messages/x1").set({ text: "gone" });
  await db.recursiveDelete(db.doc("convos/c3"));
  // failed writes must not mirror anything
  await db.doc("users/missing").update({ x: 1 }).catch(() => {});
  await db.doc("users/u3").create({ again: true }).catch(() => {});
  // plain delete
  await db.doc("users/u1/notes/n1").delete();
}

/** path -> canonical JSON of every document in the given collections (no meta collection). */
export async function dumpCollections(db: any, collections: string[], canonicalString: (v: any) => string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const c of collections) {
    const snap = await db.collection(c).get();
    for (const d of snap.docs) out[d.ref.path] = canonicalString(d.data());
  }
  return out;
}

/** Replace timestamps with a marker, for comparing two runs made at different times. */
export function maskTimes(dump: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(dump)) {
    out[k.replace(/notes\/[A-Za-z0-9]{20}$/, "notes/<auto>")] = v.replace(/\{"__t":"ts","s":\d+,"n":\d+\}/g, '"<ts>"');
  }
  return out;
}
