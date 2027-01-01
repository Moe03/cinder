// `firebase-admin` (the namespace API), switched.
//
//   import * as admin from "firebase-admin"      named exports below
//   import admin from "firebase-admin"           default export (the namespace object)
//   const admin = require("firebase-admin")      same object in Bun / Node CommonJS interop
//
// initializeApp / app / apps return the real firebase-admin apps, with app.firestore() and app.auth()
// routed through the switch. admin.firestore(app?) and admin.auth(app?) are switched functions that
// carry the real statics (admin.firestore.FieldValue, .Timestamp, .FieldPath, .Firestore, ...).
// Everything else (credential, storage, messaging, ...) is the real namespace member.

import { realAdmin, type AdminNamespace } from "./real/index";
import { appSwitch, initializeAppSwitch, liveAppsArray, makeAuthNamespaceFn, makeFirestoreNamespaceFn } from "./lib/entry";

const R: any = realAdmin();

/**
 * A namespace member such as admin.storage: callable, with its statics (admin.storage.Storage ...).
 * Lazy on purpose: the real getters load optional SDK parts (storage, database) only when touched.
 */
function forward(name: string): any {
  return new Proxy(function () {}, {
    apply: (_t, _this, args) => R[name](...args),
    get: (_t, prop) => R[name][prop],
    has: (_t, prop) => prop in R[name],
  });
}

export const __cinderSwitch = true;

export const initializeApp: AdminNamespace["initializeApp"] = initializeAppSwitch as any;
export const app: AdminNamespace["app"] = appSwitch as any;
export const apps: AdminNamespace["apps"] = liveAppsArray(() => R.apps) as any;
export const credential: AdminNamespace["credential"] = R.credential;
export const SDK_VERSION: string = R.SDK_VERSION;
export const firestore: AdminNamespace["firestore"] = makeFirestoreNamespaceFn();
export const auth: AdminNamespace["auth"] = makeAuthNamespaceFn();
export const storage: AdminNamespace["storage"] = forward("storage");
export const messaging: AdminNamespace["messaging"] = forward("messaging");
export const database: AdminNamespace["database"] = forward("database");
export const appCheck: AdminNamespace["appCheck"] = forward("appCheck");
export const instanceId: AdminNamespace["instanceId"] = forward("instanceId");
export const installations: AdminNamespace["installations"] = forward("installations");
export const machineLearning: AdminNamespace["machineLearning"] = forward("machineLearning");
export const projectManagement: AdminNamespace["projectManagement"] = forward("projectManagement");
export const securityRules: AdminNamespace["securityRules"] = forward("securityRules");
export const remoteConfig: AdminNamespace["remoteConfig"] = forward("remoteConfig");
export const INTERNAL = R.INTERNAL;

const namespace: any = {
  __cinderSwitch: true,
  initializeApp,
  app,
  credential,
  SDK_VERSION,
  firestore,
  auth,
  storage,
  messaging,
  database,
  appCheck,
  instanceId,
  installations,
  machineLearning,
  projectManagement,
  securityRules,
  remoteConfig,
  INTERNAL,
  Promise,
};
Object.defineProperty(namespace, "apps", { get: () => apps, enumerable: true });
namespace.default = namespace;

const admin = namespace as AdminNamespace;
export default admin;
