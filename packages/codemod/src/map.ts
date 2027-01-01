// Which Cinder module replaces which Firebase module.
//
// Each entry lists candidate Cinder modules in order of preference; the first one that resolves from the app is used.
// A candidate that does not resolve (its package is not installed, or not built yet) is skipped, so this table can
// name packages that are still being built (compat, functions) without breaking anything: until they exist, imports
// of those Firebase modules are reported as unsupported and left as they are.

/** How server code that imports firebase-admin moves. */
export type AdminTarget = "switch" | "direct";

export interface ModuleRule {
  /** Cinder modules to try, in order. Empty: Cinder has no replacement. */
  to: string[];
  /** Why there is no replacement, or what to watch for. Shown in the report. */
  note?: string;
  /** The Firebase module is fine to keep (it does no harm with Cinder modules), reported as a warning only. */
  keep?: boolean;
}

const NO_REPLACEMENT = (what: string): ModuleRule => ({ to: [], note: `Cinder has no ${what}; keep it on Firebase or remove it` });

/** Browser SDK (`firebase` package), modular and compat. */
export const CLIENT_MODULES: Record<string, ModuleRule> = {
  "firebase/app": { to: ["@cinderdb/web/app"] },
  "firebase/firestore": { to: ["@cinderdb/web"] },
  "firebase/firestore/lite": { to: ["@cinderdb/web/lite"] },
  "firebase/auth": { to: ["@cinderdb/auth/web"] },
  "firebase/auth/cordova": NO_REPLACEMENT("Cordova auth"),
  "firebase/auth/web-extension": NO_REPLACEMENT("web-extension auth"),
  "firebase/storage": { to: ["@cinderdb/storage/web"] },
  "firebase/functions": { to: ["@cinderdb/functions/web"], note: "callable functions need @cinderdb/functions" },
  "firebase/compat/app": { to: ["@cinderdb/compat/app"], note: "the namespaced v8 API needs @cinderdb/compat" },
  "firebase/compat/firestore": { to: ["@cinderdb/compat/firestore"], note: "the namespaced v8 API needs @cinderdb/compat" },
  "firebase/compat/auth": { to: ["@cinderdb/compat/auth"], note: "the namespaced v8 API needs @cinderdb/compat" },
  "firebase/compat/storage": { to: ["@cinderdb/compat/storage"], note: "the namespaced v8 API needs @cinderdb/compat" },
  firebase: { to: ["@cinderdb/compat/app"], note: "the v8 `firebase` default export needs @cinderdb/compat" },
  "firebase/analytics": NO_REPLACEMENT("analytics"),
  "firebase/messaging": NO_REPLACEMENT("push messaging"),
  "firebase/messaging/sw": NO_REPLACEMENT("push messaging"),
  "firebase/remote-config": NO_REPLACEMENT("remote config"),
  "firebase/performance": NO_REPLACEMENT("performance monitoring"),
  "firebase/app-check": NO_REPLACEMENT("App Check"),
  "firebase/database": NO_REPLACEMENT("Realtime Database"),
  "firebase/installations": NO_REPLACEMENT("installations API"),
  "firebase/data-connect": NO_REPLACEMENT("Data Connect"),
  "firebase/vertexai": NO_REPLACEMENT("Vertex AI client"),
  "firebase/ai": NO_REPLACEMENT("Firebase AI client"),
  "firebase/compat/analytics": NO_REPLACEMENT("analytics"),
  "firebase/compat/messaging": NO_REPLACEMENT("push messaging"),
  "firebase/compat/database": NO_REPLACEMENT("Realtime Database"),
  "firebase/compat/functions": NO_REPLACEMENT("compat functions client"),
  "firebase/compat/remote-config": NO_REPLACEMENT("remote config"),
  "firebase/compat/performance": NO_REPLACEMENT("performance monitoring"),
  "firebase/compat/app-check": NO_REPLACEMENT("App Check"),
};

/**
 * firebase-admin, "switch": through @cinderdb/switch, which keeps the real firebase-admin underneath and moves each
 * database between Firestore, dual write and Postgres from configuration. This is the mode for a migration in
 * progress: rollback stays possible. "direct": straight onto the Cinder packages, for after the migration is finished.
 */
export function adminModules(target: AdminTarget): Record<string, ModuleRule> {
  const storage: ModuleRule = { to: ["@cinderdb/storage/firebase-admin"] };
  const rest: Record<string, ModuleRule> = {
    "firebase-admin/storage": storage,
    "firebase-admin/messaging": NO_REPLACEMENT("push messaging (FCM)"),
    "firebase-admin/database": NO_REPLACEMENT("Realtime Database"),
    "firebase-admin/remote-config": NO_REPLACEMENT("remote config"),
    "firebase-admin/app-check": NO_REPLACEMENT("App Check"),
    "firebase-admin/machine-learning": NO_REPLACEMENT("ML model management"),
    "firebase-admin/project-management": NO_REPLACEMENT("project management API"),
    "firebase-admin/security-rules": NO_REPLACEMENT("security rules management API"),
    "firebase-admin/installations": NO_REPLACEMENT("installations API"),
    "firebase-admin/eventarc": NO_REPLACEMENT("Eventarc API"),
    "firebase-admin/extensions": NO_REPLACEMENT("extensions API"),
    "firebase-admin/functions": NO_REPLACEMENT("task queue API"),
  };
  if (target === "switch") {
    return {
      "firebase-admin": { to: ["@cinderdb/switch"] },
      "firebase-admin/app": { to: ["@cinderdb/switch/app"] },
      "firebase-admin/firestore": { to: ["@cinderdb/switch/firestore"] },
      "firebase-admin/auth": { to: ["@cinderdb/switch/auth"] },
      ...rest,
    };
  }
  return {
    "firebase-admin": { to: [], note: "the namespaced firebase-admin default export has no direct Cinder module; run with --admin switch, or move to firebase-admin/firestore and firebase-admin/auth first" },
    "firebase-admin/app": { to: [], keep: true, note: "kept: initializeApp, cert and getApp are harmless next to Cinder modules; remove them with firebase-admin when nothing else needs it" },
    "firebase-admin/firestore": { to: ["@cinderdb/admin"] },
    "firebase-admin/auth": { to: ["@cinderdb/auth/admin"] },
    // Code converted earlier with --admin switch moves on to the Cinder packages too.
    "@cinderdb/switch": { to: [], note: "the namespaced switch export has no direct Cinder module; move to firebase-admin/firestore and firebase-admin/auth style imports first" },
    "@cinderdb/switch/app": { to: ["firebase-admin/app"], note: "back to firebase-admin/app: initializeApp is harmless next to Cinder modules" },
    "@cinderdb/switch/firestore": { to: ["@cinderdb/admin"] },
    "@cinderdb/switch/auth": { to: ["@cinderdb/auth/admin"] },
    ...rest,
  };
}

/** Cloud Functions source (`firebase-functions`). */
export const FUNCTIONS_MODULES: Record<string, ModuleRule> = {
  "firebase-functions/v2/firestore": { to: ["@cinderdb/triggers"] },
  "firebase-functions/v2/scheduler": { to: ["@cinderdb/triggers"] },
  "firebase-functions/firestore": { to: ["@cinderdb/triggers"] },
  "firebase-functions/scheduler": { to: ["@cinderdb/triggers"] },
  "firebase-functions/v2/https": { to: ["@cinderdb/functions"], note: "HTTPS and callable functions need @cinderdb/functions" },
  "firebase-functions/https": { to: ["@cinderdb/functions"], note: "HTTPS and callable functions need @cinderdb/functions" },
  "firebase-functions/v2/identity": { to: ["@cinderdb/functions"], note: "blocking auth functions need @cinderdb/functions" },
  "firebase-functions/identity": { to: ["@cinderdb/functions"], note: "blocking auth functions need @cinderdb/functions" },
  "firebase-functions/v2/storage": { to: ["@cinderdb/functions"], note: "storage triggers need @cinderdb/functions" },
  "firebase-functions/storage": { to: ["@cinderdb/functions"], note: "storage triggers need @cinderdb/functions" },
  "firebase-functions/v2": { to: ["@cinderdb/functions"], note: "the v2 namespace needs @cinderdb/functions" },
  "firebase-functions/v1": { to: ["@cinderdb/functions"], note: "the v1 namespace (functions.firestore.document(), ...) needs @cinderdb/functions" },
  "firebase-functions": { to: ["@cinderdb/functions"], note: "the v1 namespace (functions.firestore.document(), ...) needs @cinderdb/functions" },
  "firebase-functions/logger": { to: [], keep: true, note: "kept: the logger writes JSON to stdout and runs anywhere" },
  "firebase-functions/params": { to: [], note: "Cinder has no params API; read process.env instead" },
  "firebase-functions/v2/pubsub": NO_REPLACEMENT("Pub/Sub trigger"),
  "firebase-functions/v2/tasks": NO_REPLACEMENT("task queue trigger"),
  "firebase-functions/v2/alerts": NO_REPLACEMENT("alerts trigger"),
  "firebase-functions/v2/remoteConfig": NO_REPLACEMENT("remote config trigger"),
  "firebase-functions/v2/testLab": NO_REPLACEMENT("Test Lab trigger"),
  "firebase-functions/v2/eventarc": NO_REPLACEMENT("Eventarc trigger"),
  "firebase-functions/v2/database": NO_REPLACEMENT("Realtime Database trigger"),
};

export function moduleTable(admin: AdminTarget): Record<string, ModuleRule> {
  return { ...CLIENT_MODULES, ...adminModules(admin), ...FUNCTIONS_MODULES };
}

/** A module specifier this codemod is about (a Firebase package or one of its subpaths). */
export function isFirebaseSpecifier(spec: string): boolean {
  return /^(firebase|firebase-admin|firebase-functions)(\/|$)/.test(spec);
}

/** Module specifiers the codemod writes: a file that already imports these was converted before. */
export function isCinderSpecifier(spec: string): boolean {
  return spec.startsWith("@cinderdb/");
}

/** Package name of a module specifier ("@cinderdb/web/app" -> "@cinderdb/web"). */
export function packageOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * Exported names that exist in Cinder but behave differently, keyed "firebase module:name". Reported as warnings at
 * every use, so nothing that compiles hides a behaviour change.
 */
export const CAVEATS: Record<string, string> = {
  "firebase/firestore:connectFirestoreEmulator": "accepted as a no-op: Cinder cannot point the client at a Firestore emulator; set the gateway URL in initializeApp({ cinder: { firestoreUrl } })",
  "firebase/firestore/lite:connectFirestoreEmulator": "accepted as a no-op: set the gateway URL in initializeApp({ cinder: { firestoreUrl } })",
  "firebase/auth:connectAuthEmulator": "accepted as a no-op: point initializeApp({ cinder: { authUrl } }) at a local auth server",
  "firebase/storage:connectStorageEmulator": "accepted as a no-op: point initializeApp({ cinder: { storageUrl } }) at a local storage handler",
  "firebase/firestore:collectionGroup": "browser collection-group queries are denied by the gateway unless your Cinder policy allows them",
  "firebase/firestore:runTransaction": "browser transactions are optimistic (version check and retry), as in the Firebase web SDK",
  "firebase-admin:messaging": "admin.messaging() is forwarded to Google by @cinderdb/switch; Cinder has no push messaging",
  "firebase-admin:database": "admin.database() is forwarded to Google by @cinderdb/switch; Cinder has no Realtime Database",
  "firebase-admin:storage": "admin.storage() is forwarded to Google by @cinderdb/switch; import getStorage from firebase-admin/storage to move Storage",
  "firebase-admin:remoteConfig": "admin.remoteConfig() is forwarded to Google by @cinderdb/switch",
  "firebase-admin:appCheck": "admin.appCheck() is forwarded to Google by @cinderdb/switch",
};
