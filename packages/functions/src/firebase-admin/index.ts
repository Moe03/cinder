// The namespaced firebase-admin API (`import * as admin from "firebase-admin"`, `admin.initializeApp()`,
// `admin.firestore()`, `admin.auth()`, `admin.storage()`, `admin.firestore.FieldValue`) for code that runs on the
// cinder-functions host, backed by Cinder. Other services (messaging, database, ...) are not part of it.

import * as firestoreMod from "@cinderdb/admin";
import { getAuth } from "@cinderdb/auth/admin";
import { getStorage } from "@cinderdb/storage/admin";
import * as appMod from "./app";

type NamespacedApp = appMod.App & { firestore(): firestoreMod.Firestore; auth(): ReturnType<typeof getAuth>; storage(): ReturnType<typeof getStorage> };

function namespaced(app: appMod.App): NamespacedApp {
  const a = app as NamespacedApp;
  if (!(a as any).firestore) {
    Object.defineProperties(a, {
      firestore: { value: () => firestoreMod.getFirestore(), enumerable: false },
      auth: { value: () => getAuth(), enumerable: false },
      storage: { value: () => getStorage(), enumerable: false },
    });
  }
  return a;
}

const firestoreStatics = {
  FieldValue: firestoreMod.FieldValue,
  FieldPath: firestoreMod.FieldPath,
  Timestamp: firestoreMod.Timestamp,
  GeoPoint: firestoreMod.GeoPoint,
  Filter: firestoreMod.Filter,
  AggregateField: firestoreMod.AggregateField,
  Firestore: firestoreMod.Firestore,
  DocumentReference: firestoreMod.DocumentReference,
  DocumentSnapshot: firestoreMod.DocumentSnapshot,
  QueryDocumentSnapshot: firestoreMod.QueryDocumentSnapshot,
  CollectionReference: firestoreMod.CollectionReference,
  Query: firestoreMod.Query,
  QuerySnapshot: firestoreMod.QuerySnapshot,
  WriteBatch: firestoreMod.WriteBatch,
};

export const firestore = Object.assign((_app?: unknown) => firestoreMod.getFirestore(), firestoreStatics);
export const auth = (_app?: unknown) => getAuth();
export const storage = (_app?: unknown) => getStorage();
export const credential = { cert: appMod.cert, applicationDefault: appMod.applicationDefault, refreshToken: appMod.refreshToken };
export const SDK_VERSION = appMod.SDK_VERSION;

/** Live binding: the initialized apps, as `admin.apps`. */
export let apps: NamespacedApp[] = [];

export function initializeApp(options?: appMod.AppOptions, name?: string): NamespacedApp {
  const a = namespaced(appMod.initializeApp(options, name));
  apps = appMod.getApps().map(namespaced);
  return a;
}

export function app(name?: string): NamespacedApp {
  return namespaced(appMod.getApp(name));
}

const admin = {
  initializeApp,
  app,
  get apps() {
    return appMod.getApps().map(namespaced);
  },
  firestore,
  auth,
  storage,
  credential,
  SDK_VERSION,
};

export default admin;
