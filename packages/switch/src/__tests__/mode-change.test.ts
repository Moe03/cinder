// Instances and references kept across a runtime mode change.
//
// Apps keep `const db = getFirestore()` from startup and references at module level. When the write cutover
// switches a database from dual to postgres at runtime, such a real instance must read AND write on Postgres;
// when a rollback switches it back, a facade instance or reference kept from postgres mode must write through
// Firestore again (and so be mirrored). References of either SDK must keep working as arguments of the other.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTestDb, type TestDb } from "./pg";
import { clearEmulatorDb, ensureEmulator, randomId, useEmulatorEnv } from "./helpers";

useEmulatorEnv();

import * as admin from "../index";
import * as swFs from "../firestore";
import * as control from "../control";

const facade: any = require("@cinderdb/admin");
let pg: TestDb;
let app: any;
const dbIds: string[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fbswitch-mode-"));
let modes: Record<string, "firestore" | "dual" | "postgres"> = {};

function setModes(next: Record<string, "firestore" | "dual" | "postgres">) {
  modes = { ...modes, ...next };
  control.setSwitchOverrides({
    mode: "dual",
    modeByDb: modes,
    queueUrl: pg.url,
    failureFile: path.join(tmp, "failures.jsonl"),
    retryIntervalMs: 0,
    mirrorAwait: "always",
  });
}

/** Read a document from Firestore itself (the database briefly in firestore mode, so nothing is routed). */
async function onFirestore(id: string, docPath: string): Promise<any> {
  const before = modes[id];
  setModes({ [id]: "firestore" });
  try {
    const s = await swFs.getFirestore(app, id).doc(docPath).get();
    return s.exists ? s.data() : undefined;
  } finally {
    setModes({ [id]: before });
  }
}

async function onPostgres(id: string, docPath: string): Promise<any> {
  const s = await control.docstoreFor(id).db.doc(docPath).get();
  return s.exists ? s.data() : undefined;
}

beforeAll(async () => {
  await ensureEmulator();
  pg = await createTestDb();
  facade.configureDocstore({ pool: pg.pool });
  app = admin.initializeApp({ projectId: "demo-switch" }, "mode-change-test");
  setModes({});
}, 60000);

afterAll(async () => {
  control.setSwitchOverrides(undefined);
  await control.flushMirrors();
  await control.closeQueue();
  await Promise.allSettled(dbIds.map((id) => clearEmulatorDb(id)));
  await facade.closeDocstore();
  await pg.drop();
  await app.delete();
  fs.rmSync(tmp, { recursive: true, force: true });
}, 60000);

class Point {
  constructor(
    readonly x: number,
    readonly y: number
  ) {}
}
const pointConverter = {
  toFirestore: (p: Point) => ({ x: p.x, y: p.y, kind: "point" }),
  fromFirestore: (s: any) => new Point(s.get("x"), s.get("y")),
};

describe("a runtime mode change", () => {
  test("a real instance kept from dual mode reads and writes on Postgres after the cutover", async () => {
    const id = randomId("cut");
    dbIds.push(id);
    setModes({ [id]: "dual" });
    // Kept at startup, as most apps do.
    const db: any = swFs.getFirestore(app, id);
    expect(db).toBeInstanceOf(swFs.Firestore);
    await control.docstoreFor(id).db.ensureSchema();
    const users = db.collection("users");
    const u1 = users.doc("u1");
    const p1 = db.doc("points/p1").withConverter(pointConverter);
    await u1.set({ n: 1, tags: ["a"] });
    expect(await onPostgres(id, "users/u1")).toEqual({ n: 1, tags: ["a"] });

    // The cutover, at runtime.
    setModes({ [id]: "postgres" });

    await u1.update({ n: swFs.FieldValue.increment(1), tags: swFs.FieldValue.arrayUnion("b") });
    const added = await users.add({ n: 100 });
    const batch = db.batch();
    batch.set(users.doc("u2"), { n: 2, at: swFs.Timestamp.fromMillis(1_700_000_000_000) });
    batch.create(users.doc("u3"), { n: 3 });
    batch.delete(added);
    const results = await batch.commit();
    expect(results.length).toBe(3);
    expect(results[0].writeTime).toBeInstanceOf(swFs.Timestamp);
    await db.runTransaction(async (t: any) => {
      const s = await t.get(u1);
      const q = await t.get(users.where("n", "==", 3));
      t.update(u1, { n: s.get("n") + 10 });
      t.set(users.doc("fromTx"), { saw: q.size });
    });
    const bw = db.bulkWriter();
    bw.set(users.doc("u4"), { n: 4 });
    await bw.close();
    await p1.set(new Point(1, 2));

    // Everything landed on Postgres ...
    expect(await onPostgres(id, "users/u1")).toEqual({ n: 12, tags: ["a", "b"] });
    expect((await onPostgres(id, "users/u2")).n).toBe(2);
    expect(await onPostgres(id, "users/u3")).toEqual({ n: 3 });
    expect(await onPostgres(id, added.path)).toBeUndefined();
    expect(await onPostgres(id, "users/fromTx")).toEqual({ saw: 1 });
    expect(await onPostgres(id, "users/u4")).toEqual({ n: 4 });
    expect(await onPostgres(id, "points/p1")).toEqual({ x: 1, y: 2, kind: "point" });
    // ... and nothing on Firestore, where u1 is still the dual-mode state.
    expect(await onFirestore(id, "users/u1")).toEqual({ n: 1, tags: ["a"] });
    expect(await onFirestore(id, "users/u2")).toBeUndefined();

    // Reads through the kept instance and references come from Postgres too.
    expect((await u1.get()).get("n")).toBe(12);
    const p = (await p1.get()).data();
    expect(p).toBeInstanceOf(Point);
    expect(p).toEqual(new Point(1, 2));
    expect((await users.where("n", ">=", 3).orderBy("n").get()).docs.map((d: any) => d.id)).toEqual(["u3", "u4", "u1"]);
    expect((await users.count().get()).data().count).toBe(5);
    expect((await users.listDocuments()).map((r: any) => r.id).sort()).toEqual(["fromTx", "u1", "u2", "u3", "u4"]);
    expect((await db.listCollections()).map((c: any) => c.id).sort()).toEqual(["points", "users"]);
    const streamed: string[] = [];
    await new Promise<void>((resolve, reject) => {
      users.where("n", "<", 3).stream().on("data", (d: any) => streamed.push(d.id)).on("end", resolve).on("error", reject);
    });
    expect(streamed.sort()).toEqual(["u2"]);

    // A fresh instance is the facade one; references kept from before still work as its arguments.
    const fresh: any = swFs.getFirestore(app, id);
    expect(fresh).toBeInstanceOf(facade.Firestore);
    await fresh.batch().set(u1, { n: 50 }).commit();
    await fresh.runTransaction(async (t: any) => {
      const s = await t.get(u1);
      t.set(u1, { n: s.get("n") + 1 });
    });
    expect((await fresh.getAll(u1))[0].get("n")).toBe(51);
    expect((await onPostgres(id, "users/u1")).n).toBe(51);

    await db.recursiveDelete(db.collection("points"));
    expect(await onPostgres(id, "points/p1")).toBeUndefined();
  }, 60000);

  test("after a rollback, facade instances and references kept from postgres mode write through Firestore again", async () => {
    const id = randomId("back");
    dbIds.push(id);
    setModes({ [id]: "postgres" });
    const pdb: any = swFs.getFirestore(app, id);
    expect(pdb).toBeInstanceOf(facade.Firestore);
    await pdb.ensureSchema();
    const item = pdb.doc("items/a");
    const pointRef = pdb.doc("points/p").withConverter(pointConverter);
    await item.set({ v: 1 });
    expect(await onFirestore(id, "items/a")).toBeUndefined();

    // The rollback, at runtime.
    setModes({ [id]: "dual" });

    await item.set({ v: 2, at: facade.Timestamp.fromMillis(1_700_000_000_000), owner: pdb.doc("users/u1") });
    const fsItem = await onFirestore(id, "items/a");
    expect(fsItem.v).toBe(2);
    expect(fsItem.at).toBeInstanceOf(swFs.Timestamp);
    expect(fsItem.owner.path).toBe("users/u1");
    // mirrored back to Postgres by dual mode
    expect((await onPostgres(id, "items/a")).v).toBe(2);

    await item.update({ v: facade.FieldValue.increment(1), extra: true });
    await pdb.collection("items").doc("b").create({ v: 0 });
    await pointRef.set(new Point(3, 4));
    await pdb.runTransaction(async (t: any) => {
      const s = await t.get(item);
      t.set(item, { v: s.get("v") * 10 }, { merge: true });
    });
    const wb = pdb.batch();
    wb.update(pdb.doc("items/b"), "v", 7);
    wb.delete(pointRef);
    await wb.commit();

    expect(await onFirestore(id, "items/a")).toMatchObject({ v: 30, extra: true });
    expect(await onFirestore(id, "items/b")).toEqual({ v: 7 });
    expect(await onFirestore(id, "points/p")).toBeUndefined();
    expect((await onPostgres(id, "items/a")).v).toBe(30);
    expect(await onPostgres(id, "items/b")).toEqual({ v: 7 });

    // A real batch takes the facade reference (not "not a valid DocumentReference").
    const rdb: any = swFs.getFirestore(app, id);
    expect(rdb).toBeInstanceOf(swFs.Firestore);
    await rdb.batch().set(item, { v: 99 }).commit();
    await rdb.runTransaction(async (t: any) => {
      const [s] = await t.getAll(item);
      t.update(item, { v: s.get("v") + 1 });
    });
    expect(await onFirestore(id, "items/a")).toEqual({ v: 100 });
    expect((await rdb.getAll(item))[0].get("v")).toBe(100);
    expect((await onPostgres(id, "items/a")).v).toBe(100);
  }, 60000);
});
