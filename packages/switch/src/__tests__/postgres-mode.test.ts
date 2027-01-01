// postgres mode: the switch hands out docstore Firestore instances. Code keeps using the REAL
// firebase-admin FieldValue / Timestamp / GeoPoint / FieldPath exported by the switch, so the same write
// sequence must end in the same state as on the Firestore emulator (timestamps masked: different runs).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTestDb, type TestDb } from "./pg";
import { clearEmulatorDb, dumpCollections, ensureEmulator, maskTimes, randomId, runWriteSequence, SEQUENCE_COLLECTIONS, useEmulatorEnv } from "./helpers";

useEmulatorEnv();

import * as admin from "../index";
import * as swFs from "../firestore";
import * as control from "../control";

const facade: any = require("@cinderdb/admin");
let pg: TestDb;
let app: any;
const emulatorDbs: string[] = [];

beforeAll(async () => {
  await ensureEmulator();
  pg = await createTestDb();
  facade.configureDocstore({ pool: pg.pool });
  app = admin.initializeApp({ projectId: "demo-switch" }, "pg-mode-test");
}, 60000);

afterAll(async () => {
  control.setSwitchOverrides(undefined);
  await Promise.allSettled(emulatorDbs.map((id) => clearEmulatorDb(id)));
  await facade.closeDocstore();
  await pg.drop();
  await app.delete();
}, 60000);

describe("postgres mode", () => {
  test("instances come from docstore, lazily, including app.firestore() + settings({ databaseId })", async () => {
    const id = randomId("pg");
    control.setSwitchOverrides({ mode: "postgres", retryIntervalMs: 0 });
    const named = swFs.getFirestore(app, id);
    expect(named).toBeInstanceOf(facade.Firestore);
    expect(named.databaseId).toBe(id);

    // one app per database, database chosen by settings() after firestore()
    const lazy: any = app.firestore();
    lazy.settings({ ignoreUndefinedProperties: true, databaseId: id });
    expect(lazy.databaseId).toBe(id);

    // guarded pattern: `if (!db._settingsFrozen) db.settings({ databaseId })`. Reading the flag
    // must not pin the default database, or every read silently goes to the default database.
    const guarded: any = app.firestore();
    expect(guarded._settingsFrozen).toBe(false);
    if (!guarded._settingsFrozen) guarded.settings({ databaseId: id });
    expect(guarded.databaseId).toBe(id);

    // Choosing another database after first use must fail loudly, not keep using the first one.
    const used: any = app.firestore();
    used.collection("users");
    expect(() => used.settings({ databaseId: id })).toThrow(/already used/);
    await (named as any).ensureSchema();
    await lazy.collection("users").doc("lazy").set({ a: 1, skip: undefined });
    expect((await named.doc("users/lazy").get()).data()).toEqual({ a: 1 });
    expect(Object.getPrototypeOf(lazy)).toBe(facade.Firestore.prototype);
    expect(admin.firestore.FieldValue).toBe(swFs.FieldValue);
  }, 30000);

  test("the write sequence with real firebase-admin sentinels ends like the emulator", async () => {
    const id = randomId("pg-seq");
    const emu = randomId("pg-emu");
    emulatorDbs.push(emu);
    control.setSwitchOverrides({ mode: "dual", modeByDb: { [id]: "postgres" }, collections: { "*": { mirror: false } }, retryIntervalMs: 0 });
    const doc = swFs.getFirestore(app, id);
    const real = swFs.getFirestore(app, emu);
    expect(doc).toBeInstanceOf(facade.Firestore);
    expect(real).toBeInstanceOf(swFs.Firestore);
    await (doc as any).ensureSchema();
    await runWriteSequence(doc, swFs);
    await runWriteSequence(real, swFs);
    const a = maskTimes(await dumpCollections(real, SEQUENCE_COLLECTIONS, control.canonicalString));
    const b = maskTimes(await dumpCollections(doc, SEQUENCE_COLLECTIONS, control.canonicalString));
    expect(Object.keys(a).length).toBeGreaterThan(10);
    expect(b).toEqual(a);
  }, 60000);

  test("queries with real FieldPath / Filter / AggregateField objects work on docstore", async () => {
    const id = randomId("pg-q");
    control.setSwitchOverrides({ mode: "postgres", retryIntervalMs: 0 });
    const doc = swFs.getFirestore(app, id);
    await (doc as any).ensureSchema();
    await doc.doc("items/a").set({ n: 1, k: { x: 1 } });
    await doc.doc("items/b").set({ n: 2, k: { x: 2 } });
    await doc.doc("items/c").set({ n: 3, k: { x: 3 } });
    const atLeast2 = doc.collection("items").where(new swFs.FieldPath("k", "x"), ">=", 2);
    const q1 = await atLeast2.orderBy(new swFs.FieldPath("k", "x")).orderBy(swFs.FieldPath.documentId()).get();
    expect(q1.docs.map((d: any) => d.id)).toEqual(["b", "c"]);
    // Ordered by the key alone, the inequality field would come after the key: refused, as Firestore's emulator does.
    await expect(atLeast2.orderBy(swFs.FieldPath.documentId()).get()).rejects.toThrow(/order by clause cannot contain more fields after the key/);
    const q2 = await doc.collection("items").where(swFs.Filter.or(swFs.Filter.where("n", "==", 1), swFs.Filter.where("n", "==", 3))).get();
    expect(q2.docs.map((d: any) => d.id).sort()).toEqual(["a", "c"]);
    const agg = await doc.collection("items").aggregate({ total: swFs.AggregateField.sum("n"), c: swFs.AggregateField.count() }).get();
    expect(agg.data()).toEqual({ total: 6, c: 3 });
    await doc.doc("items/a").update(new swFs.FieldPath("k", "x"), swFs.FieldValue.increment(10));
    expect((await doc.doc("items/a").get()).get("k.x")).toBe(11);
  }, 30000);
  test("instanceof the exported classes holds for values read from Postgres, and the other way round", async () => {
    const id = randomId("pg-inst");
    control.setSwitchOverrides({ mode: "postgres", retryIntervalMs: 0 });
    const doc: any = swFs.getFirestore(app, id);
    await doc.ensureSchema();
    const at = swFs.Timestamp.fromMillis(1_700_000_000_123);
    await doc.doc("things/a").set({ at, where: new swFs.GeoPoint(30, 31), owner: doc.doc("users/u1"), vec: swFs.FieldValue.vector([1, 2]) });

    const snap = await doc.doc("things/a").get();
    const data = snap.data();
    // the values really are the facade's, not converted copies
    expect(Object.getPrototypeOf(data.at)).toBe(facade.Timestamp.prototype);
    expect(data.at instanceof swFs.Timestamp).toBe(true);
    expect(data.at instanceof admin.firestore.Timestamp).toBe(true);
    expect(data.where instanceof swFs.GeoPoint).toBe(true);
    expect(data.owner instanceof swFs.DocumentReference).toBe(true);
    expect(doc instanceof swFs.Firestore).toBe(true);
    expect(doc.collection("things") instanceof swFs.CollectionReference).toBe(true);
    expect(doc.collection("things") instanceof swFs.Query).toBe(true);
    expect(snap instanceof swFs.DocumentSnapshot).toBe(true);
    const qs = await doc.collection("things").get();
    expect(qs instanceof swFs.QuerySnapshot).toBe(true);
    expect(qs.docs[0] instanceof swFs.QueryDocumentSnapshot).toBe(true);
    expect(qs.docs[0] instanceof swFs.DocumentSnapshot).toBe(true);
    expect(doc.batch() instanceof swFs.WriteBatch).toBe(true);

    // the real SDK's own equality accepts the facade's values
    expect(at.isEqual(data.at)).toBe(true);
    expect(new swFs.GeoPoint(30, 31).isEqual(data.where)).toBe(true);

    // value classes are linked both ways
    expect(at instanceof facade.Timestamp).toBe(true);
    expect(new swFs.GeoPoint(1, 2) instanceof facade.GeoPoint).toBe(true);

    // nothing else widens: subclasses keep ordinary semantics, unrelated classes stay apart
    const missing = await doc.doc("things/none").get();
    expect(missing instanceof swFs.DocumentSnapshot).toBe(true);
    expect(missing instanceof facade.QueryDocumentSnapshot).toBe(false);
    expect(missing instanceof swFs.QueryDocumentSnapshot).toBe(false);
    expect(data.at instanceof swFs.GeoPoint).toBe(false);
    expect(data.owner instanceof swFs.CollectionReference).toBe(false);
    expect({ seconds: 1, nanoseconds: 0, toDate: () => new Date() } instanceof swFs.Timestamp).toBe(false);
    // bound classes are one way: a real reference is not mistaken for a facade one
    const realId = randomId("pg-inst-real");
    control.setSwitchOverrides({ mode: "postgres", modeByDb: { [realId]: "firestore" }, retryIntervalMs: 0 });
    const real = swFs.getFirestore(app, realId);
    expect(real instanceof facade.Firestore).toBe(false);
    expect(real.doc("users/u1") instanceof facade.DocumentReference).toBe(false);
    expect(real.doc("users/u1") instanceof swFs.DocumentReference).toBe(true);
  }, 30000);
});
