/**
 * `firebase/app` for cinder: initializeApp, getApp, getApps, deleteApp.
 *
 *   import { initializeApp } from "firebase/app"  ->  import { initializeApp } from "@cinderdb/web/app"
 *
 * The app object is what getFirestore(app) (this package), getAuth(app) (@cinderdb/auth/web) and getStorage(app)
 * (@cinderdb/storage/web) take. Put your cinder server URLs in `options.cinder`:
 *
 *   const app = initializeApp({
 *     ...firebaseConfig,
 *     cinder: {
 *       firestoreUrl: "wss://db.example.com/docstore/ws",
 *       authUrl: "https://auth.example.com",
 *       storageUrl: "https://api.example.com/storage",
 *       functionsUrl: "https://api.example.com/functions",
 *     },
 *   });
 *
 * getAuth(app) also hands its signed-in user's ID token to Firestore and Storage of the same app, as Firebase does,
 * unless you set your own token provider (setDocstoreAuthTokenProvider, configureStorageWeb({ getAuthToken })).
 *
 * The registry is per copy of this module, like the rest of this package (see config.ts): two bundles on one page
 * each keep their own apps.
 */
import { _terminateAppFirestores } from "./api";
import { getAuthTokenProvider, notifyDocstoreAuthChanged, setAppGatewayUrl, setDocstoreAuthTokenProvider, type AuthTokenProvider } from "./config";

export const SDK_VERSION = "cinder";
const DEFAULT_ENTRY_NAME = "[DEFAULT]";
export { DEFAULT_ENTRY_NAME as _DEFAULT_ENTRY_NAME };

/** URLs of your cinder servers. Each one is optional; without it the package's own configure call (or its default) applies. */
export interface CinderServerOptions {
  /** WebSocket URL of the cinder gateway, e.g. "wss://db.example.com/docstore/ws". */
  firestoreUrl?: string;
  /** Origin of the @cinderdb/auth server, e.g. "https://auth.example.com" (its basePath stays /api/auth unless configured). */
  authUrl?: string;
  /** Absolute URL of the storage handler, e.g. "https://api.example.com/storage". */
  storageUrl?: string;
  /**
   * Base URL of the @cinderdb/functions HTTP handler, e.g. "https://api.example.com/functions".
   * Read by httpsCallable; the app passes it through untouched.
   */
  functionsUrl?: string;
}

export interface FirebaseOptions {
  apiKey?: string;
  authDomain?: string;
  databaseURL?: string;
  projectId?: string;
  /** Default bucket for getStorage(app). */
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  measurementId?: string;
  cinder?: CinderServerOptions;
}

export interface FirebaseAppSettings {
  name?: string;
  automaticDataCollectionEnabled?: boolean;
}

export interface FirebaseApp {
  readonly name: string;
  readonly options: FirebaseOptions;
  automaticDataCollectionEnabled: boolean;
}

/** Same shape as the `FirebaseError` of `@firebase/util`: `code` is "app/no-app" and so on. */
export class FirebaseError extends Error {
  readonly name = "FirebaseError";
  constructor(
    readonly code: string,
    message: string,
    public customData?: Record<string, unknown>
  ) {
    super(`Firebase: ${message} (${code}).`);
  }
}

/** What @cinderdb/auth registers on an app, so Firestore and Storage of that app send its user's ID token. */
export interface AppTokenSource {
  getToken(forceRefresh: boolean): Promise<string | null>;
  /** The signed-in user's uid, or null. */
  uid(): string | null;
  /** Calls `cb` whenever the signed-in user changes (not on a plain token refresh). Returns an unsubscribe. */
  onUserChanged(cb: () => void): () => void;
}

/**
 * Found as `app._cinder` by the other cinder packages. They check for it by shape and never import this module,
 * so @cinderdb/auth and @cinderdb/storage work with any app object, and with this one wire themselves up.
 */
export interface CinderAppHooks {
  readonly deleted: boolean;
  /** Set by getAuth(app). A later call replaces the source. */
  setTokenSource(src: AppTokenSource | null): void;
  /** The app's ID token from its token source, or null (signed out, or no getAuth(app) yet). Never rejects. */
  getToken(forceRefresh?: boolean): Promise<string | null>;
  /** Runs when deleteApp(app) is called. */
  onDelete(cb: () => void | Promise<void>): void;
}

class CinderApp implements FirebaseApp {
  private _deleted = false;
  private _src: AppTokenSource | null = null;
  private _srcUnsub: (() => void) | null = null;
  private readonly _deleteCbs: Array<() => void | Promise<void>> = [];
  private _automatic: boolean;
  readonly _cinder: CinderAppHooks;

  constructor(
    private readonly _name: string,
    private readonly _options: FirebaseOptions,
    automaticDataCollectionEnabled: boolean
  ) {
    this._automatic = automaticDataCollectionEnabled;
    const self = this;
    this._cinder = {
      get deleted() {
        return self._deleted;
      },
      setTokenSource: (src) => this._setTokenSource(src),
      getToken: async (forceRefresh = false) => {
        if (!this._src || this._deleted) return null;
        try {
          return (await this._src.getToken(forceRefresh)) ?? null;
        } catch {
          return null;
        }
      },
      onDelete: (cb) => void this._deleteCbs.push(cb),
    };
  }

  get name(): string {
    this._check();
    return this._name;
  }
  get options(): FirebaseOptions {
    this._check();
    return this._options;
  }
  get automaticDataCollectionEnabled(): boolean {
    this._check();
    return this._automatic;
  }
  set automaticDataCollectionEnabled(v: boolean) {
    this._check();
    this._automatic = v;
  }

  /** @internal */
  _tokenSource(): AppTokenSource | null {
    return this._src;
  }

  /** @internal */
  async _delete(): Promise<void> {
    if (this._deleted) return;
    this._deleted = true;
    this._srcUnsub?.();
    this._srcUnsub = null;
    this._src = null;
    const results = await Promise.allSettled([_terminateAppFirestores(this._name), ...this._deleteCbs.map(async (cb) => cb())]);
    for (const r of results) if (r.status === "rejected") console.warn("[cinder/app] a service failed to shut down", r.reason);
  }

  private _setTokenSource(src: AppTokenSource | null) {
    if (this._deleted) return;
    this._srcUnsub?.();
    this._src = src;
    // Only a change of signed-in user restarts the gateway sockets: the gateway checks the token in `hello`, so a
    // refreshed token for the same user needs no reconnect.
    this._srcUnsub = src ? src.onUserChanged(() => notifyIfOurs()) : null;
    notifyIfOurs();
  }

  private _check() {
    if (this._deleted) throw new FirebaseError("app/app-deleted", `Firebase App named '${this._name}' already deleted`, { appName: this._name });
  }
}

const apps = new Map<string, CinderApp>();

/** The gateway token provider initializeApp installs when none is set: the ID token of the app the call runs under. */
const appTokenProvider: AuthTokenProvider = async ({ appName, forceRefresh }) => {
  const src = apps.get(appName)?._tokenSource();
  if (!src) return null;
  let token: string | null = null;
  try {
    token = await src.getToken(forceRefresh);
  } catch {
    token = null;
  }
  return token ? { token, uid: src.uid() } : null;
};

function notifyIfOurs() {
  if (getAuthTokenProvider() === appTokenProvider) notifyDocstoreAuthChanged();
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a as object).filter((k) => (a as any)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as any)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as any)[k], (b as any)[k]));
}

function cloneOptions(o: FirebaseOptions): FirebaseOptions {
  const out: FirebaseOptions = { ...o };
  if (o.cinder) out.cinder = { ...o.cinder };
  return out;
}

/**
 * `initializeApp(options, name?)` or `initializeApp(options, { name, automaticDataCollectionEnabled })`.
 * Calling it again with the same name and options returns the same app; different options throw app/duplicate-app.
 */
export function initializeApp(options: FirebaseOptions, nameOrSettings?: string | FirebaseAppSettings): FirebaseApp {
  if (!options || typeof options !== "object") throw new FirebaseError("app/no-options", "Need to provide options, when not being deployed to hosting via source.");
  const settings: FirebaseAppSettings = typeof nameOrSettings === "string" ? { name: nameOrSettings } : nameOrSettings ?? {};
  const name = settings.name ?? DEFAULT_ENTRY_NAME;
  if (typeof name !== "string" || !name) throw new FirebaseError("app/bad-app-name", `Illegal App name: '${String(name)}'`, { appName: String(name) });
  const automatic = settings.automaticDataCollectionEnabled ?? true;
  const existing = apps.get(name);
  if (existing) {
    if (deepEqual(options, existing.options) && automatic === existing.automaticDataCollectionEnabled) return existing;
    throw new FirebaseError("app/duplicate-app", `Firebase App named '${name}' already exists with different options or config`, { appName: name });
  }
  for (const [k, v] of Object.entries(options.cinder ?? {})) {
    if (v !== undefined && (typeof v !== "string" || !v)) throw new FirebaseError("app/invalid-app-argument", `options.cinder.${k} must be a URL string`, { appName: name });
  }
  const app = new CinderApp(name, Object.freeze(cloneOptions(options)), automatic);
  apps.set(name, app);
  setAppGatewayUrl(name, options.cinder?.firestoreUrl ?? null);
  if (!getAuthTokenProvider()) setDocstoreAuthTokenProvider(appTokenProvider);
  return app;
}

/** `getApp(name = "[DEFAULT]")`. Throws app/no-app when it was never initialized. */
export function getApp(name: string = DEFAULT_ENTRY_NAME): FirebaseApp {
  const app = apps.get(name);
  if (!app) {
    const hint = name === DEFAULT_ENTRY_NAME ? " - call initializeApp() first" : "";
    throw new FirebaseError("app/no-app", `No Firebase App '${name}' has been created${hint}`, { appName: name });
  }
  return app;
}

export function getApps(): FirebaseApp[] {
  return [...apps.values()];
}

/** Ends the app: its Firestore instances terminate, its auth stops refreshing, and getApp(name) throws again. */
export async function deleteApp(app: FirebaseApp): Promise<void> {
  if (!(app instanceof CinderApp)) return;
  if (app._cinder.deleted) return;
  const name = app.name;
  if (apps.get(name) === app) apps.delete(name);
  setAppGatewayUrl(name, null);
  await app._delete();
}

/** Accepted for import compatibility; cinder does not collect versions. */
export function registerVersion(_library: string, _version: string, _variant?: string): void {}

export type LogLevelString = "debug" | "verbose" | "info" | "warn" | "error" | "silent";
/** Accepted for import compatibility. */
export function setLogLevel(_level: LogLevelString): void {}
/** Accepted for import compatibility; nothing is logged through it. */
export function onLog(_cb: ((log: unknown) => void) | null, _options?: unknown): void {}

/** @internal Test helper: forget every app (no shutdown). */
export function _resetApps(): void {
  for (const name of apps.keys()) setAppGatewayUrl(name, null);
  apps.clear();
}
