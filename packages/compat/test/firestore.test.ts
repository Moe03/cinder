// Compat Firestore on a local cinder stack: one instance shared with the modular API, settings and lifecycle,
// wrapping and identity rules, policy errors. Skipped without a local Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import * as modular from "@cinderdb/web";
import { getApp } from "@cinderdb/web/app";
import firebase, { getModularInstance } from "../src/index";
import { Firestore as AdminFirestore } from "@cinderdb/admin";
import { PROJECT_ID, startStack, type Stack } from "./stack";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

let stack: Stack;
let app: ReturnType<typeof firebase.initializeApp>;
let n = 0;
const fresh = () => `c${Date.now().toString(36)}${++n}`;

beforeAll(async () => {
  stack = await startStack();
  app = firebase.initializeApp(stack.config, "compat-firestore");
  await app.auth().createUserWithEmailAndPassword("firestore-user@example.com", "firestore-password-1");
}, 30000);

afterAll(async () => {
  await app?.delete().catch(() => {});
  await stack?.close();
});

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, label: string) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 5000) throw new Error(`timed out: ${label}`);
    await tick(5);
  }
}

describe("one instance with the modular API", () => {
  test("firebase.firestore(), app.firestore() and getFirestore(app) are the same Firestore", () => {
    const db = app.firestore();
    expect(firebase.firestore(app)).toBe(db);
    expect(app.firestore()).toBe(db);
    expect(db.app).toBe(app);
    expect(getModularInstance(db)).toBe(modular.getFirestore(getApp("compat-firestore")));
    expect(getModularInstance(app) as unknown).toBe(getApp("compat-firestore"));
  });

  test("a compat write is in the modular cache at once, and a modular write reads back through compat", async () => {
    const db = app.firestore();
    const c = fresh();
    const mdb = modular.getFirestore(getApp("compat-firestore"));
    const seen: Array<[boolean, unknown]> = [];
    const unsub = modular.onSnapshot(modular.doc(mdb, `${c}/shared`), (s) => seen.push([s.metadata.hasPendingWrites, s.data()?.v ?? null]));
    await until(() => seen.length === 1, "initial");
    const write = db.collection(c).doc("shared").set({ v: "compat" });
    // Latency compensation: the modular listener sees the compat write before the server acknowledges it.
    await until(() => seen.length >= 2, "local event");
    expect(seen[1]).toEqual([true, "compat"]);
    await write;
    expect((await modular.getDocFromCache(modular.doc(mdb, `${c}/shared`))).data()).toEqual({ v: "compat" });
    await modular.setDoc(modular.doc(mdb, `${c}/shared`), { v: "modular" });
    expect((await db.doc(`${c}/shared`).get({ source: "cache" })).data()).toEqual({ v: "modular" });
    unsub();
  });

  test("getModularInstance gives the modular reference, query and snapshot", async () => {
    const db = app.firestore();
    const c = fresh();
    const ref = db.collection(c).doc("x");
    await ref.set({ a: 1 });
    const mref = getModularInstance(ref) as unknown as modular.DocumentReference;
    expect(mref).toBeInstanceOf(modular.DocumentReference);
    expect(mref.path).toBe(`${c}/x`);
    const q = getModularInstance(db.collection(c).where("a", "==", 1)) as unknown as modular.Query;
    expect((await modular.getDocs(q)).size).toBe(1);
    const snap = await ref.get();
    expect(getModularInstance(snap)).toBeInstanceOf(modular.DocumentSnapshot);
  });
});

describe("values", () => {
  test("references, blobs and sentinels nested in arrays and maps convert both ways", async () => {
    const db = app.firestore();
    const c = fresh();
    const a = db.doc(`${c}/a`);
    const b = db.doc(`${c}/b`);
    await db.doc(`${c}/holder`).set({
      list: [a, { inner: b }, "tail"],
      map: { r: a, blob: firebase.firestore.Blob.fromBase64String("AQID"), when: firebase.firestore.FieldValue.serverTimestamp() },
    });
    const d = (await db.doc(`${c}/holder`).get()).data()!;
    expect(d.list[0]).toBeInstanceOf(firebase.firestore.DocumentReference);
    expect(d.list[0].isEqual(a)).toBe(true);
    expect(d.list[1].inner.isEqual(b)).toBe(true);
    expect(d.map.blob).toBeInstanceOf(firebase.firestore.Blob);
    expect(Array.from(d.map.blob.toUint8Array())).toEqual([1, 2, 3]);
    expect(d.map.when).toBeInstanceOf(firebase.firestore.Timestamp);
    // The same values work as query values and in transforms.
    expect((await db.collection(c).where("map.r", "==", a).get()).size).toBe(1);
    await db.doc(`${c}/holder`).update({ list: firebase.firestore.FieldValue.arrayRemove(a) });
    expect((await db.doc(`${c}/holder`).get()).data()!.list).toHaveLength(2);
  });

  test("Timestamp and GeoPoint are the modular classes; Blob, FieldPath and FieldValue wrap theirs", () => {
    expect(firebase.firestore.Timestamp).toBe(modular.Timestamp);
    expect(firebase.firestore.GeoPoint).toBe(modular.GeoPoint);
    expect(getModularInstance(firebase.firestore.Blob.fromBase64String("AA=="))).toBeInstanceOf(modular.Bytes);
    expect(getModularInstance(new firebase.firestore.FieldPath("a", "b"))).toBeInstanceOf(modular.FieldPath);
    expect(getModularInstance(firebase.firestore.FieldValue.increment(1))).toBeInstanceOf(modular.FieldValue);
    expect(new firebase.firestore.FieldPath("a").isEqual(new firebase.firestore.FieldPath("a"))).toBe(true);
    expect(firebase.firestore.FieldPath.documentId().isEqual(new firebase.firestore.FieldPath("__name__"))).toBe(true);
    expect(firebase.firestore.Blob.fromUint8Array(new Uint8Array([1])).isEqual(firebase.firestore.Blob.fromBase64String("AQ=="))).toBe(true);
    expect(firebase.firestore.CACHE_SIZE_UNLIMITED).toBe(-1);
  });
});

describe("identity and equality", () => {
  test("snapshot wrappers are stable; docs and docChanges share them", async () => {
    const db = app.firestore();
    const c = fresh();
    await db.doc(`${c}/a`).set({ n: 1 });
    const snaps: firebase.firestore.QuerySnapshot[] = [];
    const unsub = db.collection(c).onSnapshot((s) => snaps.push(s));
    await until(() => snaps.length === 1, "first");
    unsub();
    const s = snaps[0]!;
    expect(s.docs).toBe(s.docs);
    expect(s.docChanges()[0]!.doc).toBe(s.docs[0]!);
    expect(s.docs[0]!.ref.isEqual(db.doc(`${c}/a`))).toBe(true);
    expect(s.query.isEqual(db.collection(c))).toBe(true);
    const again = await db.collection(c).get();
    expect(again.docs[0]!.isEqual(s.docs[0]!)).toBe(true);
    expect(again.isEqual(again)).toBe(true);
  });

  test("CollectionReference.doc() makes auto ids, parent links hold", () => {
    const db = app.firestore();
    const col = db.collection("rooms/r1/messages");
    const ref = col.doc();
    expect(ref.id).toHaveLength(20);
    expect(col.doc(undefined).id).toHaveLength(20);
    expect(ref.parent.isEqual(col)).toBe(true);
    expect(col.parent!.path).toBe("rooms/r1");
    expect(col.parent!.parent.id).toBe("rooms");
    expect(db.collection("rooms").parent).toBeNull();
  });
});

describe("settings and lifecycle", () => {
  test("settings before first use apply (ignoreUndefinedProperties); after first use they throw failed-precondition", async () => {
    const other = firebase.initializeApp(stack.config, "compat-settings");
    try {
      await other.auth().signInWithEmailAndPassword("firestore-user@example.com", "firestore-password-1");
      const db = other.firestore();
      db.settings({ ignoreUndefinedProperties: true, host: "ignored.example.com", ssl: true });
      const c = fresh();
      await db.doc(`${c}/u`).set({ a: 1, skip: undefined });
      expect((await db.doc(`${c}/u`).get()).data()).toEqual({ a: 1 });
      let code = "";
      try {
        db.settings({ cacheSizeBytes: 2_000_000 });
      } catch (e: any) {
        code = e.code;
      }
      expect(code).toBe("failed-precondition");
    } finally {
      await other.delete();
    }
  });

  test("enablePersistence: unimplemented without IndexedDB, failed-precondition after first use", async () => {
    const other = firebase.initializeApp(stack.config, "compat-persistence");
    try {
      const code1 = await other.firestore().enablePersistence().then(() => "ok", (e) => e.code);
      expect(code1).toBe("unimplemented");
      const code2 = await other.firestore().enablePersistence({ synchronizeTabs: true }).then(() => "ok", (e) => e.code);
      expect(code2).toBe("failed-precondition");
    } finally {
      await other.delete();
    }
  });

  test("terminate() ends the instance; the app then hands out a new one", async () => {
    const other = firebase.initializeApp(stack.config, "compat-terminate");
    try {
      const db = other.firestore();
      void db.collection("x");
      await db.terminate();
      let code = "";
      try {
        await db.collection("x").doc("y").get();
      } catch (e: any) {
        code = e.code;
      }
      expect(code).toBe("failed-precondition");
      const next = other.firestore();
      expect(next).not.toBe(db);
      expect(getModularInstance(next)).not.toBe(getModularInstance(db));
    } finally {
      await other.delete();
    }
  });

  test("app.delete() shuts the Firestore down and firebase.app(name) throws app-compat/no-app", async () => {
    const other = firebase.initializeApp(stack.config, "compat-delete");
    const db = other.firestore();
    await other.delete();
    let code = "";
    try {
      await db.doc("x/y").get();
    } catch (e: any) {
      code = e.code;
    }
    expect(code).toBe("failed-precondition");
    expect(() => firebase.app("compat-delete")).toThrow(expect.objectContaining({ code: "app-compat/no-app" }));
    expect(firebase.apps.map((a) => a.name)).not.toContain("compat-delete");
  });

  test("waitForPendingWrites, disableNetwork / enableNetwork and onSnapshotsInSync", async () => {
    const db = app.firestore();
    const c = fresh();
    let synced = 0;
    const unsub = db.onSnapshotsInSync(() => synced++);
    await db.disableNetwork();
    const pending = db.doc(`${c}/offline`).set({ v: 1 });
    expect((await db.doc(`${c}/offline`).get({ source: "cache" })).data()).toEqual({ v: 1 });
    await db.enableNetwork();
    await pending;
    await db.waitForPendingWrites();
    expect((await db.doc(`${c}/offline`).get({ source: "server" })).data()).toEqual({ v: 1 });
    await until(() => synced > 0, "in sync");
    unsub();
  });

  test("loadBundle seeds the cache from an admin-built bundle; namedQuery gives a compat Query that reads it", async () => {
    const c = fresh();
    const db = app.firestore();
    await Promise.all([db.doc(`${c}/sf`).set({ name: "SF", pop: 870 }), db.doc(`${c}/la`).set({ name: "LA", pop: 3900 }), db.doc(`${c}/tiny`).set({ pop: 1 })]);
    const admin = new AdminFirestore({ pool: stack.db.pool, projectId: PROJECT_ID });
    const big = await admin.collection(c).where("pop", ">", 500).orderBy("pop", "desc").get();
    const bundle = admin.bundle(`${c}-bundle`).add("big", big).build().toString("utf8");

    const other = firebase.initializeApp(stack.config, `compat-bundle-${c}`);
    try {
      const odb = other.firestore();
      const progress: string[] = [];
      const task = odb.loadBundle(bundle);
      task.onProgress((p) => progress.push(p.taskState));
      const done = await task;
      expect(done).toMatchObject({ taskState: "Success", documentsLoaded: 2, totalDocuments: 2 });
      expect(progress.at(-1)).toBe("Success");
      const q = await odb.namedQuery("big");
      expect(q).toBeInstanceOf(firebase.firestore.Query);
      const snap = await q!.get({ source: "cache" });
      expect(snap.docs.map((d) => d.get("name"))).toEqual(["LA", "SF"]);
      expect(snap.docs[0]).toBeInstanceOf(firebase.firestore.QueryDocumentSnapshot);
      expect((await odb.doc(`${c}/sf`).get({ source: "cache" })).data()).toEqual({ name: "SF", pop: 870 });
      expect(await odb.namedQuery("no-such-query")).toBeNull();
    } finally {
      await other.delete();
    }
  });
});

describe("policy errors", () => {
  test("a denied read, write and listen reject with permission-denied", async () => {
    const db = app.firestore();
    expect(await db.doc("secret/x").get().then(() => "ok", (e) => e.code)).toBe("permission-denied");
    expect(await db.doc("secret/x").set({ a: 1 }).then(() => "ok", (e) => e.code)).toBe("permission-denied");
    const err = await new Promise<string>((resolve) => db.collection("secret").onSnapshot(() => resolve("next"), (e) => resolve(e.code)));
    expect(err).toBe("permission-denied");
  });

  test("signed out, writes are denied; after sign-in the app's token reaches the gateway", async () => {
    const other = firebase.initializeApp(stack.config, "compat-token");
    try {
      const db = other.firestore();
      const c = fresh();
      expect(await db.doc(`${c}/a`).set({ a: 1 }).then(() => "ok", (e) => e.code)).toBe("permission-denied");
      expect(await db.doc(`${c}/a`).get().then(() => "ok", (e) => e.code)).toBe("permission-denied");
      await other.auth().signInWithEmailAndPassword("firestore-user@example.com", "firestore-password-1");
      // A read right after sign-in already runs as the new user.
      expect((await db.doc(`${c}/a`).get()).exists).toBe(false);
    } finally {
      await other.delete();
    }
  });

  // Firebase attributes a write to the user signed in when it is made, even when the socket opened before sign-in.
  test("a write right after sign-in, on a live connection, settles", async () => {
    const other = firebase.initializeApp(stack.config, "compat-token-race");
    try {
      const db = other.firestore();
      const c = fresh();
      expect(await db.doc(`${c}/a`).get().then(() => "ok", (e) => e.code)).toBe("permission-denied");
      await other.auth().signInWithEmailAndPassword("firestore-user@example.com", "firestore-password-1");
      await db.doc(`${c}/a`).set({ a: 1 });
      expect((await db.doc(`${c}/a`).get()).exists).toBe(true);
    } finally {
      await other.delete();
    }
  }, 5000);
});
