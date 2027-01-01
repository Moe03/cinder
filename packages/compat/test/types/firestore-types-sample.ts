// Type test (compiled, never run): code written against `@firebase/firestore-types`, the published types of the
// v8 Firestore API, must accept the objects of @cinderdb/compat. Compiled by types.test.ts and the package
// typecheck.
import type * as types from "@firebase/firestore-types";
import firebase from "../../src/index";

interface City {
  name: string;
  population: number;
}

// ---- a "library" written against the official types

export async function loadDoc(db: types.FirebaseFirestore, path: string): Promise<types.DocumentData | undefined> {
  const snap: types.DocumentSnapshot = await db.doc(path).get({ source: "server" });
  return snap.exists ? snap.data({ serverTimestamps: "estimate" }) : undefined;
}

export function biggest(col: types.CollectionReference): types.Query {
  return col.where("population", ">", 1000).orderBy("population", "desc").limit(10).startAfter(5000);
}

export function watchNames(q: types.Query, cb: (names: string[], changes: types.DocumentChangeType[]) => void): () => void {
  return q.onSnapshot(
    { includeMetadataChanges: true },
    (s: types.QuerySnapshot) => cb(
      s.docs.map((d: types.QueryDocumentSnapshot) => d.get("name") as string),
      s.docChanges().map((c: types.DocumentChange) => c.type)
    ),
    (e: types.FirestoreError) => console.error(e.code)
  );
}

export function watchDoc(ref: types.DocumentReference): () => void {
  return ref.onSnapshot({ next: (s: types.DocumentSnapshot) => void s.metadata.hasPendingWrites, error: (e: types.FirestoreError) => void e.message });
}

export function writeBoth(db: types.FirebaseFirestore, a: types.DocumentReference, b: types.DocumentReference): Promise<void> {
  const batch: types.WriteBatch = db.batch();
  batch.set(a, { x: 1 }, { merge: true });
  batch.update(b, "y", 2, "z", 3);
  batch.delete(a.collection("sub").doc("c"));
  return batch.commit();
}

export function move(db: types.FirebaseFirestore, from: types.DocumentReference, to: types.DocumentReference): Promise<number> {
  return db.runTransaction(async (tx: types.Transaction) => {
    const snap = await tx.get(from);
    tx.set(to, snap.data() ?? {});
    tx.update(from, { moved: true });
    tx.delete(from);
    return 1;
  });
}

export const cityConverter: types.FirestoreDataConverter<City> = {
  toFirestore: (c: Partial<City>) => ({ ...c }),
  fromFirestore: (snap: types.QueryDocumentSnapshot, options: types.SnapshotOptions) => snap.data(options) as City,
};

export function typedCities(col: types.CollectionReference): types.CollectionReference<City> {
  return col.withConverter(cityConverter);
}

export function stamp(): { at: types.FieldValue; n: types.FieldValue; when: types.Timestamp; where: types.GeoPoint; id: types.FieldPath } {
  return {
    at: firebase.firestore.FieldValue.serverTimestamp(),
    n: firebase.firestore.FieldValue.increment(1),
    when: firebase.firestore.Timestamp.now(),
    where: new firebase.firestore.GeoPoint(1, 2),
    id: firebase.firestore.FieldPath.documentId(),
  };
}

// ---- the compat objects handed to it

export async function useIt(): Promise<void> {
  const db: types.FirebaseFirestore = firebase.firestore();
  const col: types.CollectionReference = db.collection("cities");
  const ref: types.DocumentReference = firebase.firestore().doc("cities/sf");
  const blob: types.Blob = firebase.firestore.Blob.fromUint8Array(new Uint8Array([1]));
  const path: types.FieldPath = new firebase.firestore.FieldPath("a", "b");
  const group: types.Query = firebase.firestore().collectionGroup("landmarks");
  const settings: types.Settings = { ignoreUndefinedProperties: true };
  firebase.firestore().settings(settings);
  const persistence: types.PersistenceSettings = { synchronizeTabs: true };
  await firebase.firestore().enablePersistence(persistence);
  await loadDoc(firebase.firestore(), "cities/sf");
  watchNames(biggest(firebase.firestore().collection("cities")), () => {});
  watchDoc(firebase.firestore().doc("cities/la"));
  await writeBoth(firebase.firestore(), ref, firebase.firestore().doc("cities/la"));
  await move(firebase.firestore(), ref, col.doc());
  const typed: types.CollectionReference<City> = typedCities(firebase.firestore().collection("cities"));
  const typedSnap: types.DocumentSnapshot<City> = await firebase.firestore().collection("cities").withConverter(cityConverter).doc("sf").get();
  const typedQuery: types.QuerySnapshot<City> = await typed.where("population", ">", 1).get();
  void [blob, path, group, typedSnap, typedQuery, stamp()];
}

// The official types are really resolved and checked (not `any`):
// @ts-expect-error a plain object is not a FirebaseFirestore
export const notAFirestore: types.FirebaseFirestore = {};
// @ts-expect-error `exists` is a property in v8, not a method
export const existsIsAProperty = (s: types.DocumentSnapshot) => s.exists();
