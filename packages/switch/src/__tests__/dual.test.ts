// dual mode against the Firestore emulator (source of truth) and the @cinderdb/admin facade on a
// throwaway local Postgres database. Also: failure queue + retry, JSONL fallback, shadow reads,
// per-collection read flips, kill switch, and the same mechanics with a second emulator database as
// the mirror target.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTestDb, type TestDb } from "./pg";
import { clearEmulatorDb, dumpCollections, ensureEmulator, randomId, runWriteSequence, SEQUENCE_COLLECTIONS, useEmulatorEnv } from "./helpers";

useEmulatorEnv();

import * as admin from "../index";
import * as swFs from "../firestore";
import * as control from "../control";

const { canonicalString, setSwitchOverrides, flushMirrors, switchStats, resetStats } = control;

let pg: TestDb;
let app: any;
const dbIds: string[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fbswitch-"));
const failureFile = path.join(tmp, "failures.jsonl");
const facade: any = require("@cinderdb/admin");

function newDb(prefix: string): { id: string; real: any; doc: any } {
  const id = randomId(prefix);
  dbIds.push(id);
  return { id, real: swFs.getFirestore(app, id), doc: control.docstoreFor(id).db };
}

async function docstoreDump(doc: any): Promise<Record<string, string>> {
  return dumpCollections(doc, SEQUENCE_COLLECTIONS, canonicalString);
}

beforeAll(async () => {
  await ensureEmulator();
  pg = await createTestDb();
  facade.configureDocstore({ pool: pg.pool });
  setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0, mirrorAwait: "always" });
  app = admin.initializeApp({ projectId: "demo-switch" }, "dual-test");
}, 60000);

afterAll(async () => {
  setSwitchOverrides(undefined);
  control.setDocstoreFactory(null);
  await flushMirrors();
  await control.closeQueue();
  await Promise.allSettled(dbIds.map((id) => clearEmulatorDb(id)));
  await facade.closeDocstore();
  await pg.drop();
  await app.delete();
  fs.rmSync(tmp, { recursive: true, force: true });
}, 60000);

async function freshSchema(doc: any) {
  await doc.ensureSchema();
}

describe("dual mode, docstore facade on Postgres", () => {
  test("the full write sequence ends identical on both sides", async () => {
    const { real, doc } = newDb("dual");
    await freshSchema(doc);
    resetStats();
    await runWriteSequence(real, swFs);
    await flushMirrors();
    const a = await dumpCollections(real, SEQUENCE_COLLECTIONS, canonicalString);
    const b = await docstoreDump(doc);
    expect(Object.keys(a).length).toBeGreaterThan(10);
    expect(b).toEqual(a);
    // resolved transforms really are there
    const u2 = JSON.parse(a["users/u2"]);
    expect(u2.score).toBe(15);
    expect(u2.list).toEqual([1, 2, 3, 4]);
    expect(u2.seen.__t).toBe("ts");
    expect(JSON.parse(a["counters/hot"]).hits).toBe(8);
    expect(JSON.parse(a["counters/main"]).value).toBe(42);
    expect(a["convos/c2"]).toBeUndefined();
    expect(a["bulk/b5"]).toBeUndefined();
    expect(a["users/u1/notes/n1"]).toBeUndefined();
    expect(switchStats.mirrorFailures).toBe(0);
    // value types come back as facade types on the docstore side
    const u1 = (await doc.doc("users/u1").get()).data();
    expect(u1.born.toMillis()).toBe(946684800123);
    expect(u1.friend.path).toBe("users/u2");
    expect(u1.where.latitude).toBe(30.05);
    expect(Buffer.from(u1.blob).equals(Buffer.from([0, 1, 2, 250]))).toBe(true);
  }, 60000);

  test("integers beyond 2^53 are mirrored exactly although the app's SDK rounds them, and numeric ids keep their place", async () => {
    const { real, doc } = newDb("dual");
    await freshSchema(doc);
    const c = real.collection("big");
    await c.doc("__id10__").set({ v: 2n ** 53n + 1n, m: { l: [2n ** 63n - 1n, 5, { d: 2 ** 60 }] } });
    await c.doc("__id9__").set({ v: Number.MAX_SAFE_INTEGER });
    await c.doc("__id9__").update({ v: swFs.FieldValue.increment(4) });
    await c.doc("a").set({ v: 1 });
    await flushMirrors();
    expect(typeof (await c.doc("__id10__").get()).data().v).toBe("number");
    const schema = `docstore_${String(doc.databaseId).replace(/[^A-Za-z0-9]/g, "_")}`;
    const { rows } = await pg.pool.query(`select path, data from "${schema}".docstore_docs where parent = 'big' order by doc_id collate "C"`);
    expect(rows.map((r) => [r.path, r.data])).toEqual([
      ["big/__id9__", { v: { __t: "int", v: "9007199254740995" } }],
      ["big/__id10__", { v: { __t: "int", v: "9007199254740993" }, m: { l: [{ __t: "int", v: "9223372036854775807" }, 5, { d: 2 ** 60 }] } }],
      ["big/a", { v: 1 }],
    ]);
  }, 60000);

  test("version records stay out of the documents: listCollections, collection groups and raw rows", async () => {
    const { id, real, doc } = newDb("dual-meta");
    await freshSchema(doc);
    await real.doc("users/m1").set({ v: 1 });
    await real.doc("users/m1/notes/n1").set({ v: 1 });
    await real.doc("posts/p1").set({ v: 1 });
    await real.doc("posts/p1").delete();
    await flushMirrors();
    expect((await doc.listCollections()).map((c: any) => c.id).sort()).toEqual(["users"]);
    expect((await doc.collectionGroup(control.LEGACY_MIRROR_COLLECTION).get()).size).toBe(0);
    const schema = doc._store.schema;
    const rows = await pg.pool.query(`select count(*)::int as n from "${schema}".docstore_docs where coll_id like '%cinder%'`);
    expect(rows.rows[0].n).toBe(0);
    const v = await pg.pool.query(`select path, doc_exists from "${schema}".${control.MIRROR_VERSIONS_TABLE} order by path`);
    expect(v.rows).toEqual([
      { path: "posts/p1", doc_exists: false },
      { path: "users/m1", doc_exists: true },
      { path: "users/m1/notes/n1", doc_exists: true },
    ]);
    expect((await control.readMirrorVersion(id, "users/m1"))!.exists).toBe(true);
  }, 30000);

  test("legacy _cinder_mirror documents are moved into the version table", async () => {
    const { id, real, doc } = newDb("dual-legacy");
    await freshSchema(doc);
    // What an earlier switch left behind: a version record as a document, newer than anything Firestore has.
    await doc.collection(control.LEGACY_MIRROR_COLLECTION).doc(control.metaDocId("users/l1")).set({
      path: "users/l1",
      v: facade.Timestamp.fromMillis(Date.now() + 3600_000),
      exists: true,
    });
    await doc.doc("users/l1").set({ v: "kept" });
    expect((await doc.listCollections()).map((c: any) => c.id).sort()).toEqual([control.LEGACY_MIRROR_COLLECTION, "users"]);
    resetStats();
    await real.doc("users/l1").set({ v: "older than the legacy record" });
    await flushMirrors();
    // The legacy version moved (and still guards), and the legacy collection is gone.
    expect(switchStats.skippedStale).toBe(1);
    expect((await doc.doc("users/l1").get()).data()).toEqual({ v: "kept" });
    expect((await doc.listCollections()).map((c: any) => c.id)).toEqual(["users"]);
    expect(await control.migrateMirrorVersions(id)).toBe(0);
  }, 30000);

  test("a second Firebase project in the same process is refused, not mixed into the first one's docstore", async () => {
    const { real } = newDb("dual-proj");
    await real.doc("users/p1").set({ v: 1 }); // the first project (demo-switch) is the switched one
    const other = admin.initializeApp({ projectId: "demo-other" }, "dual-other-project");
    try {
      const db2 = swFs.getFirestore(other, randomId("dual-proj2"));
      await expect(db2.doc("users/p1").set({ v: 2 })).rejects.toThrow(/project demo-other in a process that already switched project demo-switch/);
      await expect(db2.doc("users/p1").get()).rejects.toThrow(/one project per process/);
    } finally {
      await other.delete();
    }
  }, 30000);

  test("writes made with admin.firestore() and app.firestore() are mirrored too", async () => {
    const id = randomId("dual-ns");
    dbIds.push(id);
    const d = app.firestore();
    expect(d).toBe(admin.firestore(app));
    const named = swFs.getFirestore(app, id);
    await freshSchema(control.docstoreFor(id).db);
    await named.doc("users/ns").set({ v: admin.firestore.FieldValue.increment(3) });
    const got = (await control.docstoreFor(id).db.doc("users/ns").get()).data();
    expect(got).toEqual({ v: 3 });
  }, 30000);

  test("mirror failures never fail the caller, are queued, and are retried", async () => {
    const { id, real, doc } = newDb("dual-fail");
    await freshSchema(doc);
    resetStats();
    control.setMirrorFault((_db, _paths) => {
      throw new Error("injected docstore outage");
    });
    await real.doc("users/f1").set({ n: 1, at: swFs.FieldValue.serverTimestamp() });
    const b = real.batch();
    b.set(real.doc("users/f2"), { n: 2 });
    b.set(real.doc("users/f3"), { n: 3 });
    await b.commit();
    await real.doc("users/f3").delete();
    await flushMirrors();
    expect(switchStats.mirrorFailures).toBe(3);
    const queued = await control.listFailures(id);
    expect(queued.map((r) => r.path).sort()).toEqual(["users/f1", "users/f2", "users/f3"]);
    expect(queued.find((r) => r.path === "users/f3")!.attempts).toBe(2);
    expect((await doc.doc("users/f1").get()).exists).toBe(false);

    // still down: retry fails, rows stay with more attempts
    await control.makeAllDue();
    let r = await control.retryMirrorFailures();
    expect(r.claimed).toBe(3);
    expect(r.failed).toBe(3);
    expect((await control.listFailures(id)).every((x) => x.attempts >= 2)).toBe(true);

    // docstore back: retry heals everything and empties the queue
    control.setMirrorFault(null);
    await control.makeAllDue();
    r = await control.retryMirrorFailures();
    expect(r.succeeded).toBe(3);
    expect(await control.listFailures(id)).toEqual([]);
    const a = await dumpCollections(real, ["users"], canonicalString);
    expect(await dumpCollections(doc, ["users"], canonicalString)).toEqual(a);
    expect(a["users/f3"]).toBeUndefined();
  }, 60000);

  test("queue table unreachable: failures go to the JSONL file and are imported later", async () => {
    const { id, real, doc } = newDb("dual-file");
    await freshSchema(doc);
    setSwitchOverrides({ mode: "dual", queueUrl: "postgres://localhost:1/nowhere", failureFile, retryIntervalMs: 0 });
    await control.closeQueue();
    control.setMirrorFault(() => {
      throw new Error("injected");
    });
    await real.doc("users/j1").set({ n: 1 });
    await flushMirrors();
    expect(fs.readFileSync(failureFile, "utf8")).toContain('"path":"users/j1"');
    control.setMirrorFault(null);
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0 });
    await control.closeQueue();
    const r = await control.retryMirrorFailures();
    expect(r.imported).toBeGreaterThanOrEqual(1);
    expect(r.succeeded).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(failureFile)).toBe(false);
    expect((await doc.doc("users/j1").get()).data()).toEqual({ n: 1 });
    expect(await control.listFailures(id)).toEqual([]);
  }, 60000);

  test("an older state never overwrites a newer one (version guard)", async () => {
    const { id, real, doc } = newDb("dual-order");
    await freshSchema(doc);
    await real.doc("users/o1").set({ v: 1 });
    await flushMirrors();
    const oldSnap = await real.doc("users/o1").get();
    await real.doc("users/o1").set({ v: 2 });
    await flushMirrors();
    // Replay the stale state the way a slow process would: the guard must skip it.
    resetStats();
    const meta = await control.readMirrorVersion(id, "users/o1");
    expect(meta!.seconds * 1000 + meta!.nanoseconds / 1e6).toBeGreaterThanOrEqual(oldSnap.updateTime.toMillis());
    // syncPaths reads the CURRENT Firestore state; make its read return the stale snapshot instead.
    const { originals } = require("../lib/state");
    const orig = originals.getAll;
    originals.getAll = async () => [oldSnap];
    try {
      await control.syncPaths(real, id, ["users/o1"]);
    } finally {
      originals.getAll = orig;
    }
    expect(switchStats.skippedStale).toBe(1);
    expect((await doc.doc("users/o1").get()).data()).toEqual({ v: 2 });
  }, 30000);

  test("a state the live copy already applied from a newer Firestore event is not overwritten (cdc_ledger)", async () => {
    const { id, real, doc } = newDb("dual-ledger");
    await freshSchema(doc);
    const schema = doc._store.schema;
    // @cinderdb/sync's origin ledger in the same schema (the columns the mirror reads).
    await pg.pool.query(`create table if not exists "${schema}".cdc_ledger (path text collate "C" primary key, src_us bigint not null)`);
    await real.doc("users/l1").set({ v: 1 });
    await flushMirrors();
    expect((await doc.doc("users/l1").get()).data()).toEqual({ v: 1 });
    // The live copy applied a state from far in the future (as if this mirror were late).
    await doc.doc("users/l1").set({ v: "from the live copy" });
    await pg.pool.query(`insert into "${schema}".cdc_ledger (path, src_us) values ('users/l1', $1)`, [(Date.now() + 3_600_000) * 1000]);
    resetStats();
    await real.doc("users/l1").set({ v: 2 });
    await flushMirrors();
    expect(switchStats.skippedStale).toBe(1);
    expect((await doc.doc("users/l1").get()).data()).toEqual({ v: "from the live copy" });
    // An older ledger entry does not block the mirror.
    await pg.pool.query(`update "${schema}".cdc_ledger set src_us = 1 where path = 'users/l1'`);
    await real.doc("users/l1").set({ v: 3 });
    await flushMirrors();
    expect((await doc.doc("users/l1").get()).data()).toEqual({ v: 3 });
    void id;
  }, 30000);

  test("shadow reads compare with docstore and log differences", async () => {
    const { real, doc } = newDb("dual-shadow");
    await freshSchema(doc);
    await real.doc("users/s1").set({ v: 1 });
    await real.doc("users/s2").set({ v: 2 });
    await flushMirrors();
    const logs: any[] = [];
    control.setSwitchLogger((event, detail) => logs.push({ event, ...detail }));
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0, shadowReadRate: 1 });
    resetStats();
    control.resetShadowSummary();
    await real.doc("users/s1").get();
    await real.collection("users").orderBy("v").get();
    await control.flushShadowReads();
    expect(switchStats.shadowReads).toBe(2);
    expect(switchStats.shadowMismatches).toBe(0);
    expect(control.getSwitchStats()).toMatchObject({ shadowReads: 2, shadowCompared: 2, shadowMismatches: 0, shadowFailures: 0 });
    // All matched, yet the run is visible: the first finished comparison logs a summary line.
    const summaries = logs.filter((l) => l.event === "shadow" && l.msg === "summary");
    expect(summaries.length).toBe(1);
    expect(summaries[0]).toMatchObject({ rate: 1, compared: 1, mismatches: 0 });
    expect(control.shadowSummary()).toMatchObject({ sampled: 2, compared: 2, mismatches: 0, pending: 0 });
    // corrupt docstore behind the mirror's back
    await doc.doc("users/s1").set({ v: 999 });
    await real.doc("users/s1").get();
    await real.collection("users").where("v", ">=", 0).get();
    await new Promise((r) => setTimeout(r, 1200));
    expect(switchStats.shadowMismatches).toBe(2);
    const mismatches = logs.filter((l) => l.event === "shadow" && l.msg === "mismatch");
    expect(mismatches.length).toBe(2);
    // Paths and field names only: the values (999 here) never reach the log.
    for (const m of mismatches) {
      expect(m.differences).toEqual([{ path: "users/s1", fields: ["v"] }]);
      expect(JSON.stringify(m)).not.toContain("999");
      expect(m.onlyFirestore).toBeUndefined();
    }
    // The summary interval (60 s) has not passed: no second summary yet.
    expect(logs.filter((l) => l.event === "shadow" && l.msg === "summary").length).toBe(1);
    control.setSwitchLogger((event, detail) => console.warn(`[cinder-${event}] ${JSON.stringify(detail)}`));
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0 });
  }, 30000);

  test("flipping a collection's reads to postgres, and the kill switch", async () => {
    const { id, real, doc } = newDb("dual-flip");
    await freshSchema(doc);
    await real.doc("users/r1").set({ v: 1, at: swFs.Timestamp.fromMillis(1000), ref: real.doc("users/r2") });
    await real.doc("users/r2").set({ v: 2 });
    await real.doc("users/r3").set({ v: 3 });
    await real.doc("convos/x").set({ v: 7 });
    await flushMirrors();
    // Make docstore distinguishable for users/r3 (simulates "served from docstore").
    await doc.doc("users/r3").set({ v: 3, marker: "docstore" });

    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0, collections: { users: { read: "postgres" } } });
    resetStats();
    const s = await real.doc("users/r3").get();
    expect(s.get("marker")).toBe("docstore");
    expect(s).toBeInstanceOf(swFs.DocumentSnapshot);
    expect(s.ref).toBeInstanceOf(swFs.DocumentReference);
    expect(s.ref.firestore).toBe(real);
    const r1 = (await real.doc("users/r1").get()).data();
    expect(r1.at).toBeInstanceOf(swFs.Timestamp);
    expect(r1.ref).toBeInstanceOf(swFs.DocumentReference);
    expect(r1.ref.path).toBe("users/r2");
    const q = await real.collection("users").where("v", ">=", 2).orderBy("v", "desc").limit(5).get();
    expect(q).toBeInstanceOf(swFs.QuerySnapshot);
    expect(q.docs.map((d: any) => d.id)).toEqual(["r3", "r2"]);
    expect(q.docs[0].get("marker")).toBe("docstore");
    expect(q.docChanges().length).toBe(2);
    const c = await real.collection("users").count().get();
    expect(c.data().count).toBe(3);
    // other collections still read Firestore
    expect((await real.doc("convos/x").get()).get("v")).toBe(7);
    expect(switchStats.routedReads).toBe(4);
    expect(switchStats.routedReadFallbacks).toBe(0);
    // a write followed by a read of a flipped collection sees the write (mirror is awaited)
    await real.doc("users/r4").set({ v: 4 });
    expect((await real.doc("users/r4").get()).get("v")).toBe(4);
    // converters still apply on routed reads
    const conv = { toFirestore: (x: any) => x, fromFirestore: (snap: any) => ({ id: snap.id, double: snap.get("v") * 2 }) };
    expect((await real.doc("users/r2").withConverter(conv).get()).data()).toEqual({ id: "r2", double: 4 });

    // kill switch "reads": back to Firestore at once, mirroring continues
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0, collections: { users: { read: "postgres" } }, killSwitch: "reads" });
    expect((await real.doc("users/r3").get()).get("marker")).toBeUndefined();
    await real.doc("users/r5").set({ v: 5 });
    expect((await doc.doc("users/r5").get()).exists).toBe(true);

    // kill switch file "all": no reads from docstore and no mirroring
    const killFile = path.join(tmp, "kill");
    fs.writeFileSync(killFile, "all");
    process.env.CINDER_KILL_SWITCH_FILE = killFile;
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0, collections: { users: { read: "postgres" } } });
    await real.doc("users/r6").set({ v: 6 });
    await flushMirrors();
    expect((await doc.doc("users/r6").get()).exists).toBe(false);
    expect((await real.doc("users/r3").get()).get("marker")).toBeUndefined();
    fs.unlinkSync(killFile);
    delete process.env.CINDER_KILL_SWITCH_FILE;
    control.refreshConfig();
    // routed query failure falls back to Firestore
    resetStats();
    control.setDocstoreFactory(() => {
      throw new Error("docstore unavailable");
    });
    const fb = await real.collection("users").where("v", "==", 3).get();
    expect(fb.docs[0].get("marker")).toBeUndefined();
    expect(switchStats.routedReadFallbacks).toBe(1);
    control.setDocstoreFactory(null);
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0 });
    void id;
  }, 60000);

  test("per-collection mirror opt-out", async () => {
    const { real, doc } = newDb("dual-optout");
    await freshSchema(doc);
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0, collections: { debug: "no-mirror" } });
    await real.doc("debug/d1").set({ v: 1 });
    await real.doc("users/d1").set({ v: 1 });
    await flushMirrors();
    expect((await doc.doc("debug/d1").get()).exists).toBe(false);
    expect((await doc.doc("users/d1").get()).exists).toBe(true);
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0 });
  }, 30000);
});

describe("dual mode, second emulator database as the mirror target", () => {
  test("same sequence, both Firestore databases end identical", async () => {
    const source = randomId("dual-src");
    dbIds.push(source);
    const targets = new Map<string, any>();
    control.setDocstoreFactory((databaseId) => {
      const mirrorId = `${databaseId}-mirror`;
      dbIds.push(mirrorId);
      const db = swFs.getFirestore(app, mirrorId);
      control.excludedFirestores.add(db); // its own writes must not be mirrored again
      targets.set(databaseId, db);
      return { databaseId, db, mod: swFs as any, versionsInCollection: true };
    });
    try {
      const real = swFs.getFirestore(app, source);
      await runWriteSequence(real, swFs);
      await flushMirrors();
      const target = control.docstoreFor(source).db;
      const a = await dumpCollections(real, SEQUENCE_COLLECTIONS, canonicalString);
      const b = await dumpCollections(target, SEQUENCE_COLLECTIONS, canonicalString);
      expect(Object.keys(a).length).toBeGreaterThan(10);
      expect(b).toEqual(a);
      expect((await target.collection(control.LEGACY_MIRROR_COLLECTION).count().get()).data().count).toBeGreaterThan(10);
    } finally {
      control.setDocstoreFactory(null);
    }
  }, 60000);
});
