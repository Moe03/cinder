/**
 * `firebase/compat/app` for cinder: the namespaced (v8) `firebase` object.
 *
 *   import firebase from "firebase/compat/app"   ->  import firebase from "@cinderdb/compat/app"
 *   import "firebase/compat/firestore"           ->  import "@cinderdb/compat/firestore"
 *
 * Every compat app wraps the modular app of `@cinderdb/web/app`, so `firebase.initializeApp(config)` and
 * `getApp()` are the same app, and `firebase.firestore()` is the same instance as `getFirestore()`.
 * Put the cinder server URLs in `config.cinder` (see `@cinderdb/web/app`).
 *
 * The services register themselves on import, as in Firebase: `firebase.firestore` exists once
 * `@cinderdb/compat/firestore` has been imported, `firebase.auth` once `@cinderdb/compat/auth` has, and so on.
 */
import * as modular from "@cinderdb/web/app";
import type { FirebaseAppSettings, FirebaseOptions, LogLevelString } from "@cinderdb/web/app";

export type { FirebaseOptions, FirebaseAppSettings, LogLevelString } from "@cinderdb/web/app";
export { FirebaseError } from "@cinderdb/web/app";

/**
 * A compat app (`firebase.app.App`). The services add their accessors to this interface when they are imported
 * (`app.firestore()`, `app.auth()`, `app.storage()`).
 */
export interface FirebaseApp {
  readonly name: string;
  readonly options: FirebaseOptions;
  automaticDataCollectionEnabled: boolean;
  /** Deletes the app: its services shut down and `firebase.app(name)` throws app/no-app again. */
  delete(): Promise<void>;
}

/** What a compat service registers (internal to this package). */
export interface CompatServiceDefinition<S> {
  name: string;
  /** Builds the service of one app; `instanceId` is the optional argument of `app.storage(bucketUrl)`. */
  create(app: FirebaseApp, instanceId: string | undefined): S;
  /** Keyed by instance id (Storage buckets) instead of one instance per app. */
  multipleInstances?: boolean;
  /** Static members of the namespace function, e.g. `firebase.firestore.Timestamp`. */
  statics: Record<string, unknown>;
  /** Shuts one service instance down when its app is deleted. */
  delete?(service: S): Promise<void> | void;
}

const DEFAULT = modular._DEFAULT_ENTRY_NAME;

class CompatApp {
  /** @internal one entry per service name and instance id */
  readonly _services = new Map<string, unknown>();
  constructor(readonly _delegate: modular.FirebaseApp) {}
  get name(): string {
    return this._delegate.name;
  }
  get options(): FirebaseOptions {
    return this._delegate.options;
  }
  get automaticDataCollectionEnabled(): boolean {
    return this._delegate.automaticDataCollectionEnabled;
  }
  set automaticDataCollectionEnabled(v: boolean) {
    this._delegate.automaticDataCollectionEnabled = v;
  }
  async delete(): Promise<void> {
    const name = this._delegate.name; // throws app/app-deleted the second time, as in Firebase
    const services = [...this._services.entries()];
    this._services.clear();
    const results = await Promise.allSettled(
      services.map(async ([key, svc]) => {
        const def = definitions.get(key.split("\u0000")[0]!);
        await def?.delete?.(svc);
      })
    );
    for (const r of results) if (r.status === "rejected") console.warn(`[cinder/compat] a service of app '${name}' failed to shut down`, r.reason);
    await modular.deleteApp(this._delegate);
  }
  /** @internal */
  _getService<S>(def: CompatServiceDefinition<S>, instanceId?: string): S {
    void this._delegate.name; // app/app-deleted after delete()
    const key = def.multipleInstances && instanceId ? `${def.name}\u0000${instanceId}` : def.name;
    let svc = this._services.get(key) as S | undefined;
    if (svc === undefined) {
      svc = def.create(this as unknown as FirebaseApp, def.multipleInstances ? instanceId : undefined);
      this._services.set(key, svc);
    }
    return svc;
  }
  /** @internal Forgets one service instance (Firestore after terminate()). */
  _removeService(name: string, svc: unknown): void {
    for (const [k, v] of this._services) if (v === svc && k.split("\u0000")[0] === name) this._services.delete(k);
  }
  toJSON(): object {
    return { name: this.name, automaticDataCollectionEnabled: this.automaticDataCollectionEnabled, options: this.options };
  }
}

const wrappers = new WeakMap<modular.FirebaseApp, CompatApp>();
const definitions = new Map<string, CompatServiceDefinition<any>>();

/** The compat app of a modular app (the same object every time). */
export function _wrapApp(app: modular.FirebaseApp): FirebaseApp {
  let w = wrappers.get(app);
  if (!w) wrappers.set(app, (w = new CompatApp(app)));
  return w as unknown as FirebaseApp;
}

/** The modular app of a compat app (or the argument itself when it is already modular). */
export function _modularApp(app: FirebaseApp | modular.FirebaseApp): modular.FirebaseApp {
  return (app as unknown) instanceof CompatApp ? (app as unknown as CompatApp)._delegate : (app as modular.FirebaseApp);
}

function checkApp(fn: string, app: unknown): CompatApp {
  if (app instanceof CompatApp) return app;
  if (app && typeof app === "object" && "name" in app && "options" in app) return _wrapApp(app as modular.FirebaseApp) as unknown as CompatApp;
  throw new modular.FirebaseError("app-compat/invalid-app-argument", `firebase.${fn}() takes either no argument or a Firebase App instance.`, { appName: fn });
}

/**
 * Registers a service on the namespace (`firebase.<name>(app?)` plus statics) and on every app (`app.<name>()`).
 * Called by the service modules when they load; a second call with the same name is ignored.
 */
export function _registerCompatService<S>(def: CompatServiceDefinition<S>): void {
  if (definitions.has(def.name)) return;
  definitions.set(def.name, def);
  const nsFn = (app?: FirebaseApp) => checkApp(def.name, app ?? firebase.app())._getService(def);
  Object.assign(nsFn, def.statics);
  Object.defineProperty(firebase, def.name, { value: nsFn, enumerable: true, configurable: true, writable: true });
  Object.defineProperty(CompatApp.prototype, def.name, {
    value: function (this: CompatApp, instanceId?: string) {
      return this._getService(def, instanceId);
    },
    configurable: true,
    writable: true,
  });
}

/** Reads `_delegate` the way `getModularInstance` of `@firebase/util` does. */
export function getModularInstance<T>(service: T | { _delegate: T }): T {
  return service && (service as { _delegate?: T })._delegate ? (service as { _delegate: T })._delegate : (service as T);
}

/** The namespaced `firebase` object. */
export namespace firebase {
  export const SDK_VERSION: string = modular.SDK_VERSION;

  /** Every app that has been initialized (and not deleted). */
  export declare const apps: FirebaseApp[];

  /** `firebase.initializeApp(options, name?)`: same rules as `initializeApp` of firebase/app. */
  export function initializeApp(options: FirebaseOptions, nameOrConfig?: string | FirebaseAppSettings): FirebaseApp {
    return _wrapApp(modular.initializeApp(options, nameOrConfig));
  }

  /** `firebase.app(name = "[DEFAULT]")`. Throws app/no-app when it was never initialized. */
  export function app(name: string = DEFAULT): FirebaseApp {
    try {
      return _wrapApp(modular.getApp(name));
    } catch (e) {
      // The compat SDK reports a missing app under its own service name.
      if ((e as { code?: string })?.code !== "app/no-app") throw e;
      throw new modular.FirebaseError("app-compat/no-app", `No Firebase App '${name}' has been created - call Firebase App.initializeApp()`, { appName: name });
    }
  }
  export namespace app {
    /** `firebase.app.App`, the compat app type. */
    export type App = FirebaseApp;
  }

  /** `firebase.FirebaseError`, the error type of the app and its services. */
  export type FirebaseError = modular.FirebaseError;

  export function registerVersion(library: string, version: string, variant?: string): void {
    modular.registerVersion(library, version, variant);
  }

  export function setLogLevel(level: LogLevelString): void {
    modular.setLogLevel(level);
  }

  export function onLog(cb: ((log: unknown) => void) | null, options?: unknown): void {
    modular.onLog(cb, options);
  }
}

Object.defineProperty(firebase, "apps", { get: () => modular.getApps().map(_wrapApp), enumerable: true });

export default firebase;
