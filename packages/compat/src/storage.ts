/**
 * `firebase/compat/storage` for cinder: `firebase.storage()`, `ref()` / `child()` / `refFromURL()`, `put()` and
 * `putString()` upload tasks, `getDownloadURL()`, metadata, `list()` / `listAll()` and `delete()`.
 *
 *   import firebase from "@cinderdb/compat/app";
 *   import "@cinderdb/compat/storage";
 *   const snap = await firebase.storage().ref("avatars/alice.png").put(file);
 *   const url = await snap.ref.getDownloadURL();
 *
 * Wraps `@cinderdb/storage/web` (`_delegate`): the handler endpoint is `config.cinder.storageUrl`, the default
 * bucket `config.storageBucket`, and requests carry the ID token of the app's auth.
 */
import * as st from "@cinderdb/storage/web";
import firebase, { _modularApp, _registerCompatService, _wrapApp, type FirebaseApp } from "./app";

export type UploadMetadata = st.UploadMetadata;
export type SettableMetadata = st.SettableMetadata;
export type ListOptions = st.ListOptions;
export type StorageError = st.StorageError;
export const StorageError = st.StorageError;

/** `FullMetadata` with `ref` as a compat Reference. */
export interface FullMetadata extends Omit<st.FullMetadata, "ref"> {
  ref?: Reference;
}

export interface ListResult {
  prefixes: Reference[];
  items: Reference[];
  nextPageToken?: string | null;
}

export interface UploadTaskSnapshot {
  bytesTransferred: number;
  totalBytes: number;
  state: st.TaskState;
  metadata: FullMetadata;
  task: UploadTask;
  ref: Reference;
}

export type StringFormat = "raw" | "base64" | "base64url" | "data_url";

interface Observer {
  next?: (snapshot: UploadTaskSnapshot) => unknown;
  error?: (error: st.StorageError) => unknown;
  complete?: () => unknown;
}

const storages = new WeakMap<st.FirebaseStorage, Storage>();

function wrapStorage(s: st.FirebaseStorage): Storage {
  let w = storages.get(s);
  if (!w) {
    const app = s.app && typeof s.app === "object" ? _wrapApp(s.app as Parameters<typeof _wrapApp>[0]) : (undefined as unknown as FirebaseApp);
    storages.set(s, (w = new Storage(app, s)));
  }
  return w;
}

function wrapRef(r: st.StorageReference): Reference {
  return new Reference(wrapStorage(r.storage), r);
}

/** Metadata with its `ref` as a compat Reference. `null` (an upload snapshot before the server answered) stays null, as in firebase/compat. */
function wrapMetadata(md: st.FullMetadata): FullMetadata;
function wrapMetadata(md: st.FullMetadata | null): FullMetadata | null;
function wrapMetadata(md: st.FullMetadata | null): FullMetadata | null {
  if (!md) return null;
  const { ref, ...rest } = md;
  return ref ? { ...rest, ref: wrapRef(ref) } : rest;
}

function wrapList(l: st.ListResult): ListResult {
  return { prefixes: l.prefixes.map(wrapRef), items: l.items.map(wrapRef), nextPageToken: l.nextPageToken ?? null };
}

function rootError(op: string): st.StorageError {
  return new st.StorageError("invalid-root-operation", `The operation '${op}' cannot be performed on a root reference, create a non-root reference using child, such as .child('file.png').`);
}

// ---------------------------------------------------------------------------
// putString decoding (Firebase's StringFormat rules)
// ---------------------------------------------------------------------------

function formatError(format: string, detail: string): st.StorageError {
  return new st.StorageError("invalid-format", `String does not match format '${format}': ${detail}`);
}

function base64Bytes(format: "base64" | "base64url", value: string): Uint8Array {
  const bad = format === "base64" ? /[^A-Za-z0-9+/=]/ : /[^A-Za-z0-9\-_=]/;
  if (bad.test(value)) throw formatError(format, "Invalid character found");
  const std = value.replace(/-/g, "+").replace(/_/g, "/");
  let bin: string;
  try {
    bin = atob(std);
  } catch {
    throw formatError(format, "Invalid character found");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function stringBytes(value: string, format: StringFormat, metadata?: UploadMetadata): { bytes: Uint8Array; metadata?: UploadMetadata } {
  switch (format) {
    case "raw":
      return { bytes: new TextEncoder().encode(value), metadata };
    case "base64":
    case "base64url":
      return { bytes: base64Bytes(format, value), metadata };
    case "data_url": {
      const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(value);
      if (!m) throw formatError("data_url", "Must be formatted 'data:[<mediatype>][;base64],<data>");
      let bytes: Uint8Array;
      if (m[2]) bytes = base64Bytes("base64", m[3]!);
      else {
        let text: string;
        try {
          text = decodeURIComponent(m[3]!);
        } catch {
          throw formatError("data_url", "Malformed data URL.");
        }
        bytes = new TextEncoder().encode(text);
      }
      // As Firebase: the whole media type, parameters included ("text/plain;charset=utf-8").
      const type = m[1]!;
      return { bytes, metadata: type && !metadata?.contentType ? { ...metadata, contentType: type } : metadata };
    }
    default:
      throw new st.StorageError("invalid-argument", `Invalid argument in \`putString\` at index 1: Expected one of the event types: [raw, base64, base64url, data_url].`);
  }
}

// ---------------------------------------------------------------------------
// Upload task
// ---------------------------------------------------------------------------

/** `firebase.storage.UploadTask`: thenable, observable, cancelable. */
export class UploadTask {
  constructor(
    private readonly _ref: Reference,
    /** @internal */ readonly _delegate: st.UploadTask
  ) {}

  private _snap(s: st.UploadTaskSnapshot): UploadTaskSnapshot {
    return { bytesTransferred: s.bytesTransferred, totalBytes: s.totalBytes, state: s.state, metadata: wrapMetadata(s.metadata as st.FullMetadata | null) as FullMetadata, task: this, ref: this._ref };
  }

  get snapshot(): UploadTaskSnapshot {
    return this._snap(this._delegate.snapshot);
  }

  cancel(): boolean {
    return this._delegate.cancel();
  }
  pause(): boolean {
    return this._delegate.pause();
  }
  resume(): boolean {
    return this._delegate.resume();
  }

  then<A = UploadTaskSnapshot, B = never>(
    onFulfilled?: ((s: UploadTaskSnapshot) => A | PromiseLike<A>) | null,
    onRejected?: ((e: st.StorageError) => B | PromiseLike<B>) | null
  ): Promise<A | B> {
    return this._delegate.then((s) => {
      const snap = this._snap(s);
      return onFulfilled ? onFulfilled(snap) : (snap as unknown as A);
    }, onRejected);
  }

  catch<B = never>(onRejected?: ((e: st.StorageError) => B | PromiseLike<B>) | null): Promise<UploadTaskSnapshot | B> {
    return this.then(undefined, onRejected);
  }

  /**
   * `task.on("state_changed", next?, error?, complete?)` or with an observer. With no callbacks it returns a
   * subscribe function `(next, error, complete) => unsubscribe`, as in Firebase.
   */
  on(
    event: string,
    nextOrObserver?: ((s: UploadTaskSnapshot) => unknown) | Observer | null,
    error?: ((e: st.StorageError) => unknown) | null,
    complete?: (() => unknown) | null
  ): any {
    if (event !== st.TaskEvent.STATE_CHANGED) {
      throw new st.StorageError("invalid-argument", `Invalid argument in \`on\` at index 0: Expected one of the event types: [${st.TaskEvent.STATE_CHANGED}].`);
    }
    const subscribe = (n?: Observer["next"] | Observer | null, e?: Observer["error"] | null, c?: Observer["complete"] | null): (() => void) => {
      const o: Observer = typeof n === "function" || n == null ? { next: n ?? undefined, error: e ?? undefined, complete: c ?? undefined } : n;
      return this._delegate.on(event, {
        // Firebase calls `next` only while the task runs or is paused; the end is `complete` or `error` alone.
        next: o.next ? (s) => (s.state === "running" || s.state === "paused" ? o.next!(this._snap(s)) : undefined) : undefined,
        error: o.error ? (err) => o.error!(err) : undefined,
        complete: o.complete ? () => o.complete!() : undefined,
      });
    };
    if (nextOrObserver == null && error == null && complete == null) return subscribe;
    return subscribe(nextOrObserver, error, complete);
  }
}

// ---------------------------------------------------------------------------
// Reference and Storage
// ---------------------------------------------------------------------------

/** `firebase.storage.Reference`. */
export class Reference {
  constructor(
    readonly storage: Storage,
    /** @internal */ readonly _delegate: st.StorageReference
  ) {}

  get bucket(): string {
    return this._delegate.bucket;
  }
  get fullPath(): string {
    return this._delegate.fullPath;
  }
  get name(): string {
    return this._delegate.name;
  }
  get parent(): Reference | null {
    const p = this._delegate.parent;
    return p ? new Reference(this.storage, p) : null;
  }
  get root(): Reference {
    return new Reference(this.storage, this._delegate.root);
  }

  child(path: string): Reference {
    return new Reference(this.storage, st.child(this._delegate, path));
  }

  put(data: Blob | Uint8Array | ArrayBuffer, metadata?: UploadMetadata): UploadTask {
    if (!this._delegate.fullPath) throw rootError("put");
    return new UploadTask(this, st.uploadBytesResumable(this._delegate, data, metadata));
  }

  /** `putString(value, format = "raw", metadata?)`; format is a `firebase.storage.StringFormat` value. */
  putString(value: string, format: StringFormat = "raw", metadata?: UploadMetadata): UploadTask {
    if (!this._delegate.fullPath) throw rootError("putString");
    const { bytes, metadata: md } = stringBytes(value, format, metadata);
    return new UploadTask(this, st.uploadBytesResumable(this._delegate, bytes, md));
  }

  /** Root references throw synchronously here, as in Firebase. */
  delete(): Promise<void> {
    if (!this._delegate.fullPath) throw rootError("delete");
    return st.deleteObject(this._delegate);
  }

  getDownloadURL(): Promise<string> {
    if (!this._delegate.fullPath) throw rootError("getDownloadURL");
    return st.getDownloadURL(this._delegate);
  }

  getMetadata(): Promise<FullMetadata> {
    if (!this._delegate.fullPath) throw rootError("getMetadata");
    return st.getMetadata(this._delegate).then((m) => wrapMetadata(m));
  }

  updateMetadata(metadata: SettableMetadata): Promise<FullMetadata> {
    if (!this._delegate.fullPath) throw rootError("updateMetadata");
    return st.updateMetadata(this._delegate, metadata).then((m) => wrapMetadata(m));
  }

  async list(options?: ListOptions | null): Promise<ListResult> {
    return wrapList(await st.list(this._delegate, options));
  }

  async listAll(): Promise<ListResult> {
    return wrapList(await st.listAll(this._delegate));
  }

  toString(): string {
    return this._delegate.toString();
  }
}

/** `firebase.storage.Storage`. */
export class Storage {
  constructor(
    readonly app: FirebaseApp,
    /** @internal */ readonly _delegate: st.FirebaseStorage
  ) {}

  get maxUploadRetryTime(): number {
    return this._delegate.maxUploadRetryTime;
  }
  get maxOperationRetryTime(): number {
    return this._delegate.maxOperationRetryTime;
  }
  setMaxUploadRetryTime(time: number): void {
    this._delegate.maxUploadRetryTime = time;
  }
  setMaxOperationRetryTime(time: number): void {
    this._delegate.maxOperationRetryTime = time;
  }

  /** `ref(path?)`: the bucket root without a path. */
  ref(path?: string): Reference {
    if (path !== undefined && typeof path !== "string") throw new st.StorageError("invalid-argument", "Invalid argument in `ref` at index 0: Expected a string.");
    if (path && /^[A-Za-z]+:\/\//.test(path)) {
      throw new st.StorageError("invalid-argument", "ref() expected a child path but got a URL, use refFromURL instead.");
    }
    return new Reference(this, st.ref(this._delegate, path));
  }

  /** `refFromURL("gs://bucket/path")` or an https download URL. */
  refFromURL(url: string): Reference {
    if (typeof url !== "string" || !/^(gs|https?):\/\//i.test(url)) {
      throw new st.StorageError("invalid-argument", "refFromUrl() expected a full URL but got a child path, use ref() instead.");
    }
    return new Reference(this, st.ref(this._delegate, url));
  }

  /**
   * As `connectStorageEmulator` of `@cinderdb/storage/web`: points this instance at a local Cinder storage server,
   * `http://host:port/storage` (`cinder-storage serve --dev`). A string `mockUserToken` is sent as the bearer token.
   */
  useEmulator(host: string, port: number, options?: { mockUserToken?: unknown }): void {
    st.connectStorageEmulator(this._delegate, host, port, options);
  }
}

// ---------------------------------------------------------------------------
// Registration on the firebase namespace
// ---------------------------------------------------------------------------

const TaskState = st.TaskState;
const TaskEvent = st.TaskEvent;
const StringFormat = st.StringFormat;

_registerCompatService<Storage>({
  name: "storage",
  multipleInstances: true,
  create: (app, bucketUrl) => wrapStorage(st.getStorage(_modularApp(app), bucketUrl)),
  statics: { Storage, Reference, TaskState, TaskEvent, StringFormat },
});

type StorageModule = typeof import("./storage");

declare module "./app" {
  interface FirebaseApp {
    /** The app's Storage, for the default bucket or `bucketUrl` (`@cinderdb/compat/storage` must be imported). */
    storage(bucketUrl?: string): Storage;
  }
  namespace firebase {
    /** `firebase.storage(app?)`: the Storage of the app's default bucket. */
    function storage(app?: FirebaseApp): storage.Storage;
    namespace storage {
      type Storage = import("./storage").Storage;
      type Reference = import("./storage").Reference;
      type UploadTask = import("./storage").UploadTask;
      type UploadTaskSnapshot = import("./storage").UploadTaskSnapshot;
      type UploadMetadata = st.UploadMetadata;
      type SettableMetadata = st.SettableMetadata;
      type FullMetadata = import("./storage").FullMetadata;
      type ListOptions = st.ListOptions;
      type ListResult = import("./storage").ListResult;
      type FirebaseStorageError = st.StorageError;
      /** The string forms of the enums, as in the v8 typings (`firebase.storage.StringFormat` is a type and a value). */
      type StringFormat = import("./storage").StringFormat;
      type TaskState = st.TaskState;
      type TaskEvent = (typeof st.TaskEvent)[keyof typeof st.TaskEvent];
      const Storage: StorageModule["Storage"];
      const Reference: StorageModule["Reference"];
      const TaskState: typeof st.TaskState;
      const TaskEvent: typeof st.TaskEvent;
      const StringFormat: typeof st.StringFormat;
    }
  }
}

export { firebase };
export default firebase;
