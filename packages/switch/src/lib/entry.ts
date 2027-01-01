// Shared implementation behind the four entry files (index.ts, app.ts, firestore.ts, auth.ts).
//
// Every way the code base obtains a Firestore or Auth instance funnels through here:
//   admin.firestore(app?), app.firestore(), getFirestore(app?, databaseId?), initializeFirestore(...)
//   admin.auth(app?), app.auth(), getAuth(app?)
//
// Plain `firestore` mode with CINDER_AUTH_MODE unset is a pure pass-through: the real functions are called
// with the same arguments and the real objects are returned, and no SDK hook is installed.

import { realAdmin } from "../real/index";
import { realApp } from "../real/app";
import { realFirestore } from "../real/firestore";
import { realAuth } from "../real/auth";
import { anyNonFirestore, configuredMode, getConfig } from "./config";
import { docstoreFor, markHandedOut } from "./docstore";
import { installHooks } from "./hooks";
import { assertSingleProject } from "./state";

export const SWITCH_MARK = "__cinderSwitch";

// ---------- auth ----------

/**
 * Something with getAuth(app?) that returns a firebase-admin Auth-shaped object (for example the
 * @cinderdb/auth admin module). Registered with setAuthProvider(); loaded by module name otherwise.
 */
export interface AuthProvider {
  getAuth(app?: any): any;
}

/** Module loaded when CINDER_AUTH_MODE=cinder and no provider was registered in code. */
export const DEFAULT_AUTH_MODULE = "@cinderdb/auth/admin";

let authProvider: AuthProvider | null = null;

/** Register the Auth replacement used when CINDER_AUTH_MODE=cinder. Pass null to go back to the default module. */
export function setAuthProvider(p: AuthProvider | null): void {
  authProvider = p;
}

/** CINDER_AUTH_MODE=cinder routes Auth to the replacement; anything else keeps Firebase Auth. */
export function authMode(): "firebase" | "cinder" {
  return String(process.env.CINDER_AUTH_MODE ?? "").trim().toLowerCase() === "cinder" ? "cinder" : "firebase";
}

function replacementAuth(): AuthProvider {
  if (!authProvider) {
    const name = process.env.CINDER_AUTH_MODULE || DEFAULT_AUTH_MODULE;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    authProvider = require(name) as AuthProvider;
  }
  return authProvider;
}

export function authFor(app?: any): any {
  if (authMode() === "cinder") return replacementAuth().getAuth(app);
  return app === undefined ? realAuth().getAuth() : realAuth().getAuth(app);
}

// ---------- mode helpers ----------

/** True when nothing is switched: every call goes straight to the real SDK. */
export function passthrough(): boolean {
  return !anyNonFirestore() && authMode() === "firebase";
}

function anyPostgres(): boolean {
  const c = getConfig();
  return c.mode === "postgres" || Object.values(c.modeByDb).includes("postgres");
}

function ensureHooks(): void {
  if (anyNonFirestore()) installHooks();
}

// ---------- apps ----------

const PATCHED = Symbol.for("cinder-switch.app-patched");

/** Point app.firestore() and app.auth() at the switch. Idempotent; returns the same app object. */
export function patchApp<T>(app: T): T {
  const a = app as any;
  if (!a || typeof a !== "object" || a[PATCHED] || passthrough()) return app;
  // Let the namespace API extend the app first so its own firestore/auth do not overwrite ours later.
  if (!a.__extended) {
    try {
      realAdmin().app(a.name);
    } catch {
      // app from another registry: leave as is
    }
  }
  Object.defineProperty(a, "firestore", { value: () => firestoreFor(a), writable: true, configurable: true });
  Object.defineProperty(a, "auth", { value: () => authFor(a), writable: true, configurable: true });
  Object.defineProperty(a, PATCHED, { value: true });
  return app;
}

/** Patch every app that exists now (after a runtime switch away from pure pass-through). */
export function patchAllApps(): void {
  if (passthrough()) return;
  try {
    for (const a of realApp().getApps()) patchApp(a);
  } catch {
    // no apps yet
  }
}

// ---------- firestore ----------

function isApp(x: any): boolean {
  return !!x && typeof x === "object" && typeof x.name === "string" && "options" in x;
}

function realGet(app: any, databaseId?: string): any {
  const R: any = realFirestore();
  if (app === undefined) return databaseId === undefined ? R.getFirestore() : R.getFirestore(databaseId);
  return databaseId === undefined ? R.getFirestore(app) : R.getFirestore(app, databaseId);
}

/** The backend for a known databaseId. */
function backendFor(app: any, databaseId: string, explicitId: boolean): any {
  if (configuredMode(databaseId) === "postgres") {
    const resolvedApp = app ?? (() => {
      try {
        return realApp().getApp();
      } catch {
        return undefined;
      }
    })();
    assertSingleProject(resolvedApp?.options?.projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT);
    const db = docstoreFor(databaseId).db;
    markHandedOut(db, resolvedApp);
    return db;
  }
  ensureHooks();
  return realGet(app, explicitId ? databaseId : undefined);
}

/**
 * A Firestore whose databaseId is decided by a later settings({ databaseId }) call, the pattern
 * `app.firestore()` + `db.settings({ databaseId: "secondary" })`. Only used when some database is in
 * postgres mode; the backend is chosen on first real use.
 */
function lazyFirestore(app: any): any {
  let pending: Record<string, unknown> = {};
  let backend: any = null;
  const resolve = () => {
    if (!backend) {
      const id = (pending.databaseId as string) ?? "(default)";
      backend = backendFor(app, id, pending.databaseId !== undefined);
      const { databaseId: _ignored, ...rest } = pending;
      if (Object.keys(rest).length) backend.settings(rest);
    }
    return backend;
  };
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "settings") {
          return (s: Record<string, unknown>) => {
            if (backend) {
              // Too late to choose the database: it was already picked on first use. The real SDK throws here too;
              // staying silent would send this database's reads and writes to another database.
              const want = s?.databaseId;
              if (want !== undefined && want !== backend.databaseId) {
                throw new Error(
                  `cinder-switch: settings({ databaseId: "${String(want)}" }) after this Firestore was already used ` +
                    `as "${String(backend.databaseId)}". Call settings() before the first read, or use getFirestore(app, databaseId).`
                );
              }
              return backend.settings(s);
            }
            pending = { ...pending, ...s };
          };
        }
        if (prop === "databaseId" && !backend) return (pending.databaseId as string) ?? "(default)";
        // `if (!db._settingsFrozen) db.settings({ databaseId })` must not pick the backend: reading the flag would
        // resolve "(default)" before the databaseId arrives, and every read would silently go to the default database.
        if (prop === "_settingsFrozen" && !backend) return false;
        if (prop === SWITCH_MARK) return true;
        // A Firestore is not a promise: returning it from an async function must not pin the database either.
        if (prop === "then" && !backend) return undefined;
        const b = resolve();
        const v = b[prop];
        return typeof v === "function" ? v.bind(b) : v;
      },
      has(_t, prop) {
        return prop in resolve();
      },
      getPrototypeOf() {
        return Object.getPrototypeOf(resolve());
      },
    }
  );
}

/** admin.firestore(app?) and app.firestore(): the app's default database (settings may change it). */
export function firestoreFor(app?: any): any {
  if (passthrough()) return realGet(app);
  if (anyPostgres()) return lazyFirestore(app);
  ensureHooks();
  return realGet(app);
}

/** getFirestore() / getFirestore(app) / getFirestore(databaseId) / getFirestore(app, databaseId). */
export function getFirestoreSwitch(appOrDb?: any, maybeDb?: string): any {
  let app: any;
  let db: string | undefined;
  if (typeof appOrDb === "string") db = appOrDb;
  else {
    app = appOrDb;
    db = maybeDb;
  }
  if (passthrough()) return realGet(app, db);
  if (db === undefined) return firestoreFor(app);
  return backendFor(app, db, true);
}

/** initializeFirestore(app, settings?, databaseId?). */
export function initializeFirestoreSwitch(app: any, settings?: any, databaseId?: string): any {
  const R: any = realFirestore();
  if (passthrough()) return R.initializeFirestore(app, settings, databaseId);
  const id = databaseId ?? settings?.databaseId ?? "(default)";
  if (configuredMode(id) === "postgres") {
    const d = docstoreFor(id).db;
    if (settings) d.settings(settings);
    markHandedOut(d, app);
    return d;
  }
  ensureHooks();
  return R.initializeFirestore(app, settings, databaseId);
}

// ---------- namespace pieces ----------

/** `admin.firestore`: a function with the real statics (FieldValue, Timestamp, Firestore, ...). */
export function makeFirestoreNamespaceFn(): any {
  const fn = function firestore(app?: any) {
    return firestoreFor(app === undefined ? undefined : patchApp(app));
  };
  let statics: any;
  try {
    statics = realAdmin().firestore;
  } catch {
    statics = null;
  }
  const src = statics ?? realFirestore();
  for (const key of Object.getOwnPropertyNames(src)) {
    if (key === "length" || key === "name" || key === "prototype" || key === "caller" || key === "arguments") continue;
    const d = Object.getOwnPropertyDescriptor(src, key)!;
    try {
      Object.defineProperty(fn, key, d);
    } catch {
      // non-configurable built-ins
    }
  }
  return fn;
}

export function makeAuthNamespaceFn(): any {
  const fn = function auth(app?: any) {
    return authFor(app);
  };
  let statics: any = null;
  try {
    statics = realAdmin().auth;
  } catch {
    // ignore
  }
  if (statics) {
    for (const key of Object.getOwnPropertyNames(statics)) {
      if (["length", "name", "prototype", "caller", "arguments"].includes(key)) continue;
      try {
        Object.defineProperty(fn, key, Object.getOwnPropertyDescriptor(statics, key)!);
      } catch {
        // ignore
      }
    }
  }
  return fn;
}

/** A live view of the real app list (`admin.apps`, getApps()) that also patches the apps. */
export function liveAppsArray(source: () => any[]): any[] {
  const current = () => source().map((a) => patchApp(a));
  return new Proxy([] as any[], {
    get(_t, prop) {
      const arr = current();
      const v = (arr as any)[prop];
      return typeof v === "function" ? v.bind(arr) : v;
    },
    has(_t, prop) {
      return prop in current();
    },
    ownKeys() {
      return Reflect.ownKeys(current());
    },
    getOwnPropertyDescriptor(_t, prop) {
      const d = Reflect.getOwnPropertyDescriptor(current(), prop);
      if (d && prop !== "length") d.configurable = true;
      return d;
    },
  });
}

export function initializeAppSwitch(options?: any, name?: string): any {
  const app = realAdmin().initializeApp(options, name);
  return patchApp(app);
}

export function appSwitch(name?: string): any {
  return patchApp(realAdmin().app(name));
}

export { realAdmin, realApp, realFirestore, realAuth };
