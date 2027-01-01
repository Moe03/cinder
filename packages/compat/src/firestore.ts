/**
 * `firebase/compat/firestore` for cinder: `firebase.firestore()`, chained references and queries,
 * `firebase.firestore.FieldValue` / `Timestamp` / `FieldPath` / `GeoPoint` / `Blob`, batches and transactions.
 *
 *   import firebase from "@cinderdb/compat/app";
 *   import "@cinderdb/compat/firestore";
 *   const db = firebase.firestore();
 *   await db.collection("users").doc("alice").set({ name: "Alice" });
 *
 * Each compat object wraps the modular object of `@cinderdb/web` (`_delegate`, as in Firebase), so the compat and
 * the modular API share one instance, one cache and one connection: `firebase.firestore()` is a wrapper of
 * `getFirestore()`, and `getModularInstance(ref)` gives the modular reference back.
 * Values read through the compat API carry compat types (a reference field reads as a compat
 * `DocumentReference`, bytes as a `Blob`), as in Firebase.
 */
import * as mod from "@cinderdb/web";
import firebase, { _modularApp, _registerCompatService, _wrapApp, type FirebaseApp } from "./app";
import { getApp, type FirebaseApp as ModularApp } from "@cinderdb/web/app";

export type DocumentData = mod.DocumentData;
export type UpdateData = { [fieldPath: string]: any };
export type WhereFilterOp = mod.WhereFilterOp;
export type OrderByDirection = mod.OrderByDirection;
export type DocumentChangeType = mod.DocumentChangeType;
export type SnapshotMetadata = mod.SnapshotMetadata;
export type FirestoreErrorCode = mod.FirestoreErrorCode;
export type LogLevel = "debug" | "error" | "silent" | "warn" | "info" | "verbose";

export const Timestamp = mod.Timestamp;
export type Timestamp = mod.Timestamp;
export const GeoPoint = mod.GeoPoint;
export type GeoPoint = mod.GeoPoint;
export const FirestoreError = mod.FirestoreError;
export type FirestoreError = mod.FirestoreError;
export const CACHE_SIZE_UNLIMITED = mod.CACHE_SIZE_UNLIMITED;

/** `db.settings(...)`. `host` and `ssl` are accepted and ignored: the gateway URL comes from `config.cinder.firestoreUrl`. */
export interface Settings {
  host?: string;
  ssl?: boolean;
  cacheSizeBytes?: number;
  experimentalForceLongPolling?: boolean;
  experimentalAutoDetectLongPolling?: boolean;
  ignoreUndefinedProperties?: boolean;
  /** Merge with the settings given before instead of replacing them. */
  merge?: boolean;
}

export interface PersistenceSettings {
  synchronizeTabs?: boolean;
  experimentalTabSynchronization?: boolean;
  experimentalForceOwningTab?: boolean;
}

export interface SetOptions {
  readonly merge?: boolean;
  readonly mergeFields?: (string | FieldPath)[];
}

export interface GetOptions {
  readonly source?: "default" | "server" | "cache";
}

export interface SnapshotListenOptions {
  readonly includeMetadataChanges?: boolean;
}

export interface SnapshotOptions {
  readonly serverTimestamps?: "estimate" | "previous" | "none";
}

export interface FirestoreDataConverter<T> {
  toFirestore(modelObject: T): DocumentData;
  toFirestore(modelObject: Partial<T>, options: SetOptions): DocumentData;
  fromFirestore(snapshot: QueryDocumentSnapshot, options: SnapshotOptions): T;
}

export interface DocumentChange<T = DocumentData> {
  readonly type: DocumentChangeType;
  readonly doc: QueryDocumentSnapshot<T>;
  readonly oldIndex: number;
  readonly newIndex: number;
}

interface Observer<S> {
  next?: (snapshot: S) => void;
  error?: (error: mod.FirestoreError) => void;
  complete?: () => void;
}

// ---------------------------------------------------------------------------
// Values: compat <-> modular
// ---------------------------------------------------------------------------

/** `firebase.firestore.FieldValue`: sentinels for set and update. */
export class FieldValue {
  private constructor(/** @internal */ readonly _delegate: mod.FieldValue) {}
  static serverTimestamp(): FieldValue {
    return new FieldValue(mod.serverTimestamp());
  }
  static delete(): FieldValue {
    return new FieldValue(mod.deleteField());
  }
  static arrayUnion(...elements: any[]): FieldValue {
    return new FieldValue(mod.arrayUnion(...elements.map(toModular)));
  }
  static arrayRemove(...elements: any[]): FieldValue {
    return new FieldValue(mod.arrayRemove(...elements.map(toModular)));
  }
  static increment(n: number): FieldValue {
    return new FieldValue(mod.increment(n));
  }
  isEqual(other: FieldValue): boolean {
    return other instanceof FieldValue && this._delegate.isEqual(other._delegate);
  }
}

/** `firebase.firestore.FieldPath`. */
export class FieldPath {
  /** @internal */ readonly _delegate: mod.FieldPath;
  constructor(...fieldNames: string[]) {
    this._delegate = new mod.FieldPath(...fieldNames);
  }
  /** The special path of the document id, for where / orderBy. */
  static documentId(): FieldPath {
    const f = Object.create(FieldPath.prototype) as { _delegate: mod.FieldPath };
    f._delegate = mod.documentId();
    return f as FieldPath;
  }
  isEqual(other: FieldPath): boolean {
    return other instanceof FieldPath && this._delegate.isEqual(other._delegate);
  }
}

/** `firebase.firestore.Blob`: bytes (the modular `Bytes`). */
export class Blob {
  private constructor(/** @internal */ readonly _delegate: mod.Bytes) {}
  static fromBase64String(base64: string): Blob {
    return new Blob(mod.Bytes.fromBase64String(base64));
  }
  static fromUint8Array(array: Uint8Array): Blob {
    if (!(array instanceof Uint8Array)) throw new mod.FirestoreError("invalid-argument", "Blob.fromUint8Array() expects a Uint8Array.");
    return new Blob(mod.Bytes.fromUint8Array(array));
  }
  /** @internal */
  static _of(bytes: mod.Bytes): Blob {
    return new Blob(bytes);
  }
  toBase64(): string {
    return this._delegate.toBase64();
  }
  toUint8Array(): Uint8Array {
    return this._delegate.toUint8Array();
  }
  isEqual(other: Blob): boolean {
    return other instanceof Blob && this._delegate.isEqual(other._delegate);
  }
  toString(): string {
    return `Blob(base64: ${this.toBase64()})`;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object") return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/** Compat values (references, blobs, sentinels, field paths, snapshots) to their modular delegates, deeply. */
function toModular(v: unknown): any {
  if (v === null || typeof v !== "object") return v;
  if (v instanceof DocumentReference || v instanceof Blob || v instanceof FieldValue || v instanceof FieldPath || v instanceof DocumentSnapshot) {
    return v._delegate;
  }
  if (Array.isArray(v)) return v.map(toModular);
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) out[k] = toModular(v[k]);
    return out;
  }
  return v;
}

/** Modular values read from a document to compat values (references and bytes), deeply. */
function fromModular(v: unknown): any {
  if (v === null || typeof v !== "object") return v;
  if (v instanceof mod.DocumentReference) return wrapDocRef(v);
  if (v instanceof mod.Bytes) return Blob._of(v);
  if (Array.isArray(v)) return v.map(fromModular);
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) out[k] = fromModular(v[k]);
    return out;
  }
  return v;
}

function toModularSetOptions(options: SetOptions | undefined): mod.SetOptions | undefined {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== "object") throw new mod.FirestoreError("invalid-argument", "Function set() requires its second argument to be of type object.");
  if (options.mergeFields !== undefined) {
    if (options.merge !== undefined) throw new mod.FirestoreError("invalid-argument", "Invalid options passed to function set(): You cannot specify both \"merge\" and \"mergeFields\".");
    return { mergeFields: options.mergeFields.map(toModular) };
  }
  return options.merge !== undefined ? { merge: options.merge } : {};
}

// Converters: one modular converter per compat converter, so refs with the same converter stay isEqual.
const toModConverter = new WeakMap<object, mod.FirestoreDataConverter<any>>();
const fromModConverter = new WeakMap<object, FirestoreDataConverter<any>>();

function modularConverter<T>(c: FirestoreDataConverter<T> | null): mod.FirestoreDataConverter<T> | null {
  if (c === null) return null;
  if (!c || typeof c.toFirestore !== "function" || typeof c.fromFirestore !== "function") {
    throw new mod.FirestoreError("invalid-argument", "withConverter() expects a converter with toFirestore() and fromFirestore().");
  }
  let m = toModConverter.get(c);
  if (!m) {
    m = {
      toFirestore: (model: any, options?: mod.SetOptions) =>
        toModular(options === undefined ? c.toFirestore(model) : c.toFirestore(model, options as SetOptions)),
      fromFirestore: (snap: mod.QueryDocumentSnapshot<DocumentData>, options?: mod.SnapshotOptions) =>
        c.fromFirestore(wrapSnapshot(snap, QueryDocumentSnapshot) as QueryDocumentSnapshot, options ?? {}),
    };
    toModConverter.set(c, m);
    fromModConverter.set(m, c);
  }
  return m;
}

function hasConverter(ref: { converter: unknown }): boolean {
  return ref.converter !== null && ref.converter !== undefined;
}

function refOf(fn: string, ref: unknown): mod.DocumentReference<any> {
  if (ref instanceof DocumentReference) return ref._delegate;
  if (ref instanceof mod.DocumentReference) return ref;
  throw new mod.FirestoreError("invalid-argument", `Function ${fn}() requires its first argument to be a DocumentReference.`);
}

// ---------------------------------------------------------------------------
// Wrapping modular objects
// ---------------------------------------------------------------------------

const firestores = new WeakMap<mod.Firestore, Firestore>();
const snapshots = new WeakMap<object, DocumentSnapshot<any> | QuerySnapshot<any>>();

function compatAppOf(db: mod.Firestore): FirebaseApp | undefined {
  if (db.app) return _wrapApp(db.app as ModularApp);
  try {
    return _wrapApp(getApp());
  } catch {
    return undefined;
  }
}

/** The compat Firestore of a modular one (the same object every time). */
export function _wrapFirestore(db: mod.Firestore): Firestore {
  let w = firestores.get(db);
  if (!w) firestores.set(db, (w = new Firestore(compatAppOf(db) as FirebaseApp, db)));
  return w;
}

function wrapDocRef<T>(ref: mod.DocumentReference<T>): DocumentReference<T> {
  return new DocumentReference<T>(_wrapFirestore(ref.firestore), ref);
}

function wrapSnapshot<T, C extends typeof DocumentSnapshot>(snap: mod.DocumentSnapshot<T>, cls: C): InstanceType<C> {
  let w = snapshots.get(snap) as InstanceType<C> | undefined;
  if (!w || !(w instanceof cls)) {
    w = new cls(_wrapFirestore(snap.ref.firestore), snap) as InstanceType<C>;
    snapshots.set(snap, w);
  }
  return w;
}

function wrapQuerySnapshot<T>(snap: mod.QuerySnapshot<T>, query: Query<T>): QuerySnapshot<T> {
  let w = snapshots.get(snap) as QuerySnapshot<T> | undefined;
  if (!w) snapshots.set(snap, (w = new QuerySnapshot<T>(query, snap)));
  return w;
}

function isObserver(v: unknown): v is Observer<unknown> {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.next === "function" || typeof o.error === "function" || typeof o.complete === "function";
}

/** v8 listener arguments: `(options?, observer)` or `(options?, onNext, onError?, onCompletion?)`. */
function listen<M, S>(target: any, args: unknown[], wrap: (s: M) => S): () => void {
  let i = 0;
  let options: SnapshotListenOptions = {};
  if (typeof args[0] === "object" && args[0] !== null && !isObserver(args[0])) {
    options = args[0] as SnapshotListenOptions;
    i = 1;
  }
  const a = args[i];
  let observer: Observer<S>;
  if (isObserver(a)) observer = a as Observer<S>;
  else if (typeof a === "function") observer = { next: a as (s: S) => void, error: args[i + 1] as Observer<S>["error"], complete: args[i + 2] as Observer<S>["complete"] };
  else throw new mod.FirestoreError("invalid-argument", "Function onSnapshot() requires a callback or an observer with a next, error or complete method.");
  return mod.onSnapshot(target, options, {
    next: (s: M) => {
      if (observer.next) observer.next(wrap(s));
    },
    error: observer.error ? (e: mod.FirestoreError) => observer.error!(e) : undefined,
    complete: observer.complete ? () => observer.complete!() : undefined,
  } as any);
}

/** `get({ source })`: "cache" and "server" pick the source; anything else is the default, as in Firebase. */
function sourceOf(options: GetOptions | undefined): "default" | "server" | "cache" {
  const s = options?.source;
  return s === "cache" || s === "server" ? s : "default";
}

function checkPath(fn: string, path: unknown): string {
  if (typeof path !== "string") throw new mod.FirestoreError("invalid-argument", `Function ${fn}() requires its first argument to be of type non-empty string, but it was: ${typeof path}`);
  if (path === "") throw new mod.FirestoreError("invalid-argument", `Function ${fn}() cannot be called with an empty path.`);
  return path;
}

// ---------------------------------------------------------------------------
// Firestore
// ---------------------------------------------------------------------------

/** `firebase.firestore.Firestore`, a wrapper of the modular `Firestore` of the same app. */
export class Firestore {
  /** @internal set once any method that starts the client has run */
  _started = false;
  private _settings: Settings = {};
  constructor(
    readonly app: FirebaseApp,
    /** @internal */ readonly _delegate: mod.Firestore
  ) {}

  private _use(): mod.Firestore {
    this._started = true;
    return this._delegate;
  }

  get INTERNAL(): { delete: () => Promise<void> } {
    return { delete: () => this.terminate() };
  }

  /** Settings, before any other call. `host` and `ssl` are ignored (the gateway URL is `config.cinder.firestoreUrl`). */
  settings(settings: Settings): void {
    if (!settings || typeof settings !== "object") throw new mod.FirestoreError("invalid-argument", "Function settings() requires its first argument to be of type object.");
    if (this._started) {
      throw new mod.FirestoreError(
        "failed-precondition",
        "Firestore has already been started and its settings can no longer be changed. You can only modify settings before calling any other methods on a Firestore object."
      );
    }
    const merged: Settings = settings.merge ? { ...this._settings, ...settings } : { ...settings };
    delete merged.merge;
    this._settings = merged;
    const next: mod.FirestoreSettings = {};
    if (merged.ignoreUndefinedProperties !== undefined) next.ignoreUndefinedProperties = merged.ignoreUndefinedProperties;
    if (merged.cacheSizeBytes !== undefined) {
      if (merged.cacheSizeBytes !== mod.CACHE_SIZE_UNLIMITED && merged.cacheSizeBytes < 1048576) {
        throw new mod.FirestoreError("invalid-argument", "cacheSizeBytes must be at least 1048576");
      }
      next.cacheSizeBytes = merged.cacheSizeBytes;
    }
    mod.initializeFirestore(this._delegate.app ?? { name: this.app?.name ?? "[DEFAULT]" }, next, this._delegate.databaseId);
  }

  /** As `connectFirestoreEmulator` of `@cinderdb/web` (which today leaves the gateway URL to `options.cinder.firestoreUrl`). */
  useEmulator(host: string, port: number, options?: { mockUserToken?: unknown }): void {
    mod.connectFirestoreEmulator(this._delegate, host, port, options);
  }

  /** IndexedDB persistence (`synchronizeTabs` for multi-tab). Rejects with `unimplemented` where IndexedDB is missing. */
  enablePersistence(settings?: PersistenceSettings): Promise<void> {
    if (this._started) {
      return Promise.reject(
        new mod.FirestoreError(
          "failed-precondition",
          "Firestore has already been started and persistence can no longer be enabled. You can only enable persistence before calling any other methods on a Firestore object."
        )
      );
    }
    const db = this._use();
    if (settings?.synchronizeTabs || settings?.experimentalTabSynchronization) return mod.enableMultiTabIndexedDbPersistence(db);
    return mod.enableIndexedDbPersistence(db, { forceOwnership: !!settings?.experimentalForceOwningTab });
  }

  clearPersistence(): Promise<void> {
    return mod.clearIndexedDbPersistence(this._delegate);
  }

  enableNetwork(): Promise<void> {
    return mod.enableNetwork(this._use());
  }

  disableNetwork(): Promise<void> {
    return mod.disableNetwork(this._use());
  }

  waitForPendingWrites(): Promise<void> {
    return mod.waitForPendingWrites(this._use());
  }

  onSnapshotsInSync(observer: { next?: (value: void) => void; error?: (error: mod.FirestoreError) => void; complete?: () => void }): () => void;
  onSnapshotsInSync(onSync: () => void): () => void;
  onSnapshotsInSync(arg: any): () => void {
    return mod.onSnapshotsInSync(this._use(), arg);
  }

  /** Ends this instance; the next `firebase.firestore()` of the app builds a new one. */
  async terminate(): Promise<void> {
    (this.app as { _removeService?: (n: string, s: unknown) => void } | undefined)?._removeService?.("firestore", this);
    await mod.terminate(this._delegate);
  }

  collection(collectionPath: string): CollectionReference<DocumentData> {
    checkPath("Firestore.collection", collectionPath);
    return new CollectionReference(this, mod.collection(this._use(), collectionPath));
  }

  doc(documentPath: string): DocumentReference<DocumentData> {
    checkPath("Firestore.doc", documentPath);
    return new DocumentReference(this, mod.doc(this._use(), documentPath));
  }

  collectionGroup(collectionId: string): Query<DocumentData> {
    if (typeof collectionId !== "string" || collectionId === "") {
      throw new mod.FirestoreError("invalid-argument", "Function Firestore.collectionGroup() requires its first argument to be of type non-empty string.");
    }
    return new Query(this, mod.collectionGroup(this._use(), collectionId));
  }

  runTransaction<T>(updateFunction: (transaction: Transaction) => Promise<T>): Promise<T> {
    if (typeof updateFunction !== "function") {
      return Promise.reject(new mod.FirestoreError("invalid-argument", "Function Firestore.runTransaction() requires its first argument to be of type function."));
    }
    return mod.runTransaction(this._use(), (tx) => updateFunction(new Transaction(this, tx)));
  }

  batch(): WriteBatch {
    return new WriteBatch(mod.writeBatch(this._use()));
  }

  /** Loads a Firestore bundle (built by `@cinderdb/admin` or firebase-admin) into the cache: the modular `LoadBundleTask`. */
  loadBundle(bundleData: ArrayBuffer | ReadableStream<Uint8Array> | string): mod.LoadBundleTask {
    return mod.loadBundle(this._use(), bundleData);
  }

  /** A query saved in a loaded bundle, or null when no loaded bundle has one by that name. */
  async namedQuery(name: string): Promise<Query<DocumentData> | null> {
    const q = await mod.namedQuery(this._use(), name);
    return q ? new Query(this, q as mod.Query<DocumentData>) : null;
  }

  toJSON(): object {
    return this._delegate.toJSON();
  }
}

// ---------------------------------------------------------------------------
// References and queries
// ---------------------------------------------------------------------------

export class DocumentReference<T = DocumentData> {
  constructor(
    readonly firestore: Firestore,
    /** @internal */ readonly _delegate: mod.DocumentReference<T>
  ) {}

  get id(): string {
    return this._delegate.id;
  }
  get path(): string {
    return this._delegate.path;
  }
  get parent(): CollectionReference<T> {
    return new CollectionReference<T>(this.firestore, this._delegate.parent);
  }

  collection(collectionPath: string): CollectionReference<DocumentData> {
    checkPath("DocumentReference.collection", collectionPath);
    return new CollectionReference(this.firestore, mod.collection(this._delegate, collectionPath));
  }

  isEqual(other: DocumentReference<T>): boolean {
    const o: unknown = other;
    if (o instanceof DocumentReference) return mod.refEqual(this._delegate, o._delegate);
    return o instanceof mod.DocumentReference ? mod.refEqual(this._delegate, o) : false;
  }

  set(data: Partial<T>, options: SetOptions): Promise<void>;
  set(data: T): Promise<void>;
  set(data: T | Partial<T>, options?: SetOptions): Promise<void> {
    const input = hasConverter(this._delegate) ? data : toModular(data);
    return mod.setDoc(this._delegate, input, toModularSetOptions(options));
  }

  update(data: UpdateData): Promise<void>;
  update(field: string | FieldPath, value: any, ...moreFieldsAndValues: any[]): Promise<void>;
  update(fieldOrData: unknown, ...rest: unknown[]): Promise<void> {
    if (rest.length === 0) return mod.updateDoc(this._delegate, toModular(fieldOrData));
    const [value, ...more] = rest;
    return mod.updateDoc(this._delegate, toModular(fieldOrData), toModular(value), ...more.map(toModular));
  }

  delete(): Promise<void> {
    return mod.deleteDoc(this._delegate);
  }

  async get(options?: GetOptions): Promise<DocumentSnapshot<T>> {
    const source = sourceOf(options);
    const snap =
      source === "cache" ? await mod.getDocFromCache(this._delegate) : source === "server" ? await mod.getDocFromServer(this._delegate) : await mod.getDoc(this._delegate);
    return wrapSnapshot(snap, DocumentSnapshot) as DocumentSnapshot<T>;
  }

  onSnapshot(observer: Observer<DocumentSnapshot<T>>): () => void;
  onSnapshot(options: SnapshotListenOptions, observer: Observer<DocumentSnapshot<T>>): () => void;
  onSnapshot(onNext: (snapshot: DocumentSnapshot<T>) => void, onError?: (error: mod.FirestoreError) => void, onCompletion?: () => void): () => void;
  onSnapshot(
    options: SnapshotListenOptions,
    onNext: (snapshot: DocumentSnapshot<T>) => void,
    onError?: (error: mod.FirestoreError) => void,
    onCompletion?: () => void
  ): () => void;
  onSnapshot(...args: unknown[]): () => void {
    return listen<mod.DocumentSnapshot<T>, DocumentSnapshot<T>>(this._delegate, args, (s) => wrapSnapshot(s, DocumentSnapshot) as DocumentSnapshot<T>);
  }

  withConverter(converter: null): DocumentReference<DocumentData>;
  withConverter<U>(converter: FirestoreDataConverter<U>): DocumentReference<U>;
  withConverter<U>(converter: FirestoreDataConverter<U> | null): DocumentReference<U> {
    return new DocumentReference<U>(this.firestore, this._delegate.withConverter(modularConverter(converter)));
  }
}

export class Query<T = DocumentData> {
  constructor(
    readonly firestore: Firestore,
    /** @internal */ readonly _delegate: mod.Query<T>
  ) {}

  private _with(c: mod.QueryConstraint | mod.QueryCompositeFilterConstraint): Query<T> {
    return new Query<T>(this.firestore, mod.query(this._delegate, c));
  }

  where(fieldPath: string | FieldPath, opStr: WhereFilterOp, value: any): Query<T> {
    return this._with(mod.where(toModular(fieldPath), opStr, toModular(value)));
  }
  orderBy(fieldPath: string | FieldPath, directionStr?: OrderByDirection): Query<T> {
    return this._with(mod.orderBy(toModular(fieldPath), directionStr));
  }
  limit(limit: number): Query<T> {
    return this._with(mod.limit(limit));
  }
  limitToLast(limit: number): Query<T> {
    return this._with(mod.limitToLast(limit));
  }
  startAt(snapshot: DocumentSnapshot<any>): Query<T>;
  startAt(...fieldValues: any[]): Query<T>;
  startAt(...args: any[]): Query<T> {
    return this._with(mod.startAt(...args.map(toModular)));
  }
  startAfter(snapshot: DocumentSnapshot<any>): Query<T>;
  startAfter(...fieldValues: any[]): Query<T>;
  startAfter(...args: any[]): Query<T> {
    return this._with(mod.startAfter(...args.map(toModular)));
  }
  endBefore(snapshot: DocumentSnapshot<any>): Query<T>;
  endBefore(...fieldValues: any[]): Query<T>;
  endBefore(...args: any[]): Query<T> {
    return this._with(mod.endBefore(...args.map(toModular)));
  }
  endAt(snapshot: DocumentSnapshot<any>): Query<T>;
  endAt(...fieldValues: any[]): Query<T>;
  endAt(...args: any[]): Query<T> {
    return this._with(mod.endAt(...args.map(toModular)));
  }

  isEqual(other: Query<T>): boolean {
    return other instanceof Query && mod.queryEqual(this._delegate, other._delegate);
  }

  async get(options?: GetOptions): Promise<QuerySnapshot<T>> {
    const source = sourceOf(options);
    const snap =
      source === "cache" ? await mod.getDocsFromCache(this._delegate) : source === "server" ? await mod.getDocsFromServer(this._delegate) : await mod.getDocs(this._delegate);
    return wrapQuerySnapshot(snap, this);
  }

  onSnapshot(observer: Observer<QuerySnapshot<T>>): () => void;
  onSnapshot(options: SnapshotListenOptions, observer: Observer<QuerySnapshot<T>>): () => void;
  onSnapshot(onNext: (snapshot: QuerySnapshot<T>) => void, onError?: (error: mod.FirestoreError) => void, onCompletion?: () => void): () => void;
  onSnapshot(
    options: SnapshotListenOptions,
    onNext: (snapshot: QuerySnapshot<T>) => void,
    onError?: (error: mod.FirestoreError) => void,
    onCompletion?: () => void
  ): () => void;
  onSnapshot(...args: unknown[]): () => void {
    return listen<mod.QuerySnapshot<T>, QuerySnapshot<T>>(this._delegate, args, (s) => wrapQuerySnapshot(s, this));
  }

  withConverter(converter: null): Query<DocumentData>;
  withConverter<U>(converter: FirestoreDataConverter<U>): Query<U>;
  withConverter<U>(converter: FirestoreDataConverter<U> | null): Query<U> {
    return new Query<U>(this.firestore, this._delegate.withConverter(modularConverter(converter)));
  }
}

export class CollectionReference<T = DocumentData> extends Query<T> {
  constructor(
    firestore: Firestore,
    /** @internal */ override readonly _delegate: mod.CollectionReference<T>
  ) {
    super(firestore, _delegate);
  }

  get id(): string {
    return this._delegate.id;
  }
  get path(): string {
    return this._delegate.path;
  }
  get parent(): DocumentReference<DocumentData> | null {
    const p = this._delegate.parent;
    return p ? new DocumentReference(this.firestore, p) : null;
  }

  /** `doc()` (or `doc(undefined)`) makes a new auto id, as in Firebase. */
  doc(documentPath?: string): DocumentReference<T> {
    if (documentPath === undefined) return new DocumentReference<T>(this.firestore, mod.doc(this._delegate) as mod.DocumentReference<T>);
    checkPath("CollectionReference.doc", documentPath);
    return new DocumentReference<T>(this.firestore, mod.doc(this._delegate, documentPath) as mod.DocumentReference<T>);
  }

  async add(data: T): Promise<DocumentReference<T>> {
    const input = hasConverter(this._delegate) ? data : toModular(data);
    return new DocumentReference<T>(this.firestore, await mod.addDoc(this._delegate, input));
  }

  override isEqual(other: CollectionReference<T>): boolean {
    return other instanceof CollectionReference && mod.refEqual(this._delegate, other._delegate);
  }

  override withConverter(converter: null): CollectionReference<DocumentData>;
  override withConverter<U>(converter: FirestoreDataConverter<U>): CollectionReference<U>;
  override withConverter<U>(converter: FirestoreDataConverter<U> | null): CollectionReference<U> {
    return new CollectionReference<U>(this.firestore, this._delegate.withConverter(modularConverter(converter)));
  }
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export class DocumentSnapshot<T = DocumentData> {
  private _ref: DocumentReference<T> | null = null;
  constructor(
    /** @internal */ readonly _firestore: Firestore,
    /** @internal */ readonly _delegate: mod.DocumentSnapshot<T>
  ) {}

  get exists(): boolean {
    return this._delegate.exists();
  }
  get ref(): DocumentReference<T> {
    return (this._ref ??= new DocumentReference<T>(this._firestore, this._delegate.ref));
  }
  get id(): string {
    return this._delegate.id;
  }
  get metadata(): mod.SnapshotMetadata {
    return this._delegate.metadata;
  }

  data(options?: SnapshotOptions): T | undefined {
    const d = this._delegate.data(options);
    return hasConverter(this._delegate.ref) ? d : (fromModular(d) as T | undefined);
  }

  get(fieldPath: string | FieldPath, options?: SnapshotOptions): any {
    return fromModular(this._delegate.get(toModular(fieldPath), options));
  }

  isEqual(other: DocumentSnapshot<T>): boolean {
    return other instanceof DocumentSnapshot && mod.snapshotEqual(this._delegate, other._delegate);
  }
}

export class QueryDocumentSnapshot<T = DocumentData> extends DocumentSnapshot<T> {
  override data(options?: SnapshotOptions): T {
    return super.data(options) as T;
  }
}

export class QuerySnapshot<T = DocumentData> {
  private _docs: Array<QueryDocumentSnapshot<T>> | null = null;
  constructor(
    readonly query: Query<T>,
    /** @internal */ readonly _delegate: mod.QuerySnapshot<T>
  ) {}

  get metadata(): mod.SnapshotMetadata {
    return this._delegate.metadata;
  }
  get docs(): Array<QueryDocumentSnapshot<T>> {
    return (this._docs ??= this._delegate.docs.map((d) => wrapSnapshot(d, QueryDocumentSnapshot) as QueryDocumentSnapshot<T>));
  }
  get size(): number {
    return this._delegate.size;
  }
  get empty(): boolean {
    return this._delegate.empty;
  }

  docChanges(options?: SnapshotListenOptions): Array<DocumentChange<T>> {
    return this._delegate.docChanges(options).map((c) => ({
      type: c.type,
      doc: wrapSnapshot(c.doc, QueryDocumentSnapshot) as QueryDocumentSnapshot<T>,
      oldIndex: c.oldIndex,
      newIndex: c.newIndex,
    }));
  }

  forEach(callback: (result: QueryDocumentSnapshot<T>) => void, thisArg?: any): void {
    this.docs.forEach((d) => callback.call(thisArg, d));
  }

  isEqual(other: QuerySnapshot<T>): boolean {
    return other instanceof QuerySnapshot && mod.snapshotEqual(this._delegate, other._delegate);
  }
}

// ---------------------------------------------------------------------------
// Batches and transactions
// ---------------------------------------------------------------------------

export class Transaction {
  constructor(
    private readonly _firestore: Firestore,
    /** @internal */ readonly _delegate: mod.Transaction
  ) {}

  async get<T>(documentRef: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
    const snap = await this._delegate.get(refOf("Transaction.get", documentRef) as mod.DocumentReference<T>);
    return new DocumentSnapshot<T>(this._firestore, snap);
  }

  set<T>(documentRef: DocumentReference<T>, data: Partial<T>, options: SetOptions): Transaction;
  set<T>(documentRef: DocumentReference<T>, data: T): Transaction;
  set<T>(documentRef: DocumentReference<T>, data: T | Partial<T>, options?: SetOptions): Transaction {
    const ref = refOf("Transaction.set", documentRef);
    this._delegate.set(ref, hasConverter(ref) ? data : toModular(data), toModularSetOptions(options));
    return this;
  }

  update(documentRef: DocumentReference<any>, data: UpdateData): Transaction;
  update(documentRef: DocumentReference<any>, field: string | FieldPath, value: any, ...moreFieldsAndValues: any[]): Transaction;
  update(documentRef: DocumentReference<any>, fieldOrData: unknown, ...rest: unknown[]): Transaction {
    this._delegate.update(refOf("Transaction.update", documentRef), toModular(fieldOrData), ...rest.map(toModular));
    return this;
  }

  delete(documentRef: DocumentReference<any>): Transaction {
    this._delegate.delete(refOf("Transaction.delete", documentRef));
    return this;
  }
}

export class WriteBatch {
  constructor(/** @internal */ readonly _delegate: mod.WriteBatch) {}

  set<T>(documentRef: DocumentReference<T>, data: Partial<T>, options: SetOptions): WriteBatch;
  set<T>(documentRef: DocumentReference<T>, data: T): WriteBatch;
  set<T>(documentRef: DocumentReference<T>, data: T | Partial<T>, options?: SetOptions): WriteBatch {
    const ref = refOf("WriteBatch.set", documentRef);
    this._delegate.set(ref, hasConverter(ref) ? data : toModular(data), toModularSetOptions(options));
    return this;
  }

  update(documentRef: DocumentReference<any>, data: UpdateData): WriteBatch;
  update(documentRef: DocumentReference<any>, field: string | FieldPath, value: any, ...moreFieldsAndValues: any[]): WriteBatch;
  update(documentRef: DocumentReference<any>, fieldOrData: unknown, ...rest: unknown[]): WriteBatch {
    this._delegate.update(refOf("WriteBatch.update", documentRef), toModular(fieldOrData), ...rest.map(toModular));
    return this;
  }

  delete(documentRef: DocumentReference<any>): WriteBatch {
    this._delegate.delete(refOf("WriteBatch.delete", documentRef));
    return this;
  }

  commit(): Promise<void> {
    return this._delegate.commit();
  }
}

/** `firebase.firestore.setLogLevel`: forwarded when `@cinderdb/web` has `setLogLevel`, otherwise accepted and ignored. */
export function setLogLevel(level: LogLevel): void {
  const fn = (mod as Record<string, unknown>).setLogLevel;
  if (typeof fn === "function") fn(level);
}

// ---------------------------------------------------------------------------
// Registration on the firebase namespace
// ---------------------------------------------------------------------------

const statics = {
  Firestore,
  Transaction,
  WriteBatch,
  DocumentReference,
  DocumentSnapshot,
  QueryDocumentSnapshot,
  Query,
  QuerySnapshot,
  CollectionReference,
  FieldPath,
  FieldValue,
  Timestamp,
  GeoPoint,
  Blob,
  setLogLevel,
  CACHE_SIZE_UNLIMITED,
};

_registerCompatService<Firestore>({
  name: "firestore",
  create: (app) => _wrapFirestore(mod.getFirestore(_modularApp(app))),
  statics,
  delete: (db) => mod.terminate(db._delegate),
});

type FirestoreModule = typeof import("./firestore");

declare module "./app" {
  interface FirebaseApp {
    /** The app's Firestore (`@cinderdb/compat/firestore` must be imported). */
    firestore(): Firestore;
  }
  namespace firebase {
    /** `firebase.firestore(app?)`: the Firestore of the app (default app when omitted). */
    function firestore(app?: FirebaseApp): firestore.Firestore;
    namespace firestore {
      type Firestore = import("./firestore").Firestore;
      type DocumentReference<T = DocumentData> = import("./firestore").DocumentReference<T>;
      type CollectionReference<T = DocumentData> = import("./firestore").CollectionReference<T>;
      type Query<T = DocumentData> = import("./firestore").Query<T>;
      type DocumentSnapshot<T = DocumentData> = import("./firestore").DocumentSnapshot<T>;
      type QueryDocumentSnapshot<T = DocumentData> = import("./firestore").QueryDocumentSnapshot<T>;
      type QuerySnapshot<T = DocumentData> = import("./firestore").QuerySnapshot<T>;
      type DocumentChange<T = DocumentData> = import("./firestore").DocumentChange<T>;
      type Transaction = import("./firestore").Transaction;
      type WriteBatch = import("./firestore").WriteBatch;
      type FieldPath = import("./firestore").FieldPath;
      type FieldValue = import("./firestore").FieldValue;
      type Blob = import("./firestore").Blob;
      type Timestamp = mod.Timestamp;
      type GeoPoint = mod.GeoPoint;
      type FirestoreError = mod.FirestoreError;
      type FirestoreErrorCode = mod.FirestoreErrorCode;
      type LoadBundleTask = mod.LoadBundleTask;
      type LoadBundleTaskProgress = mod.LoadBundleTaskProgress;
      type TaskState = mod.TaskState;
      type DocumentData = mod.DocumentData;
      type UpdateData = import("./firestore").UpdateData;
      type SetOptions = import("./firestore").SetOptions;
      type GetOptions = import("./firestore").GetOptions;
      type Settings = import("./firestore").Settings;
      type PersistenceSettings = import("./firestore").PersistenceSettings;
      type SnapshotOptions = import("./firestore").SnapshotOptions;
      type SnapshotListenOptions = import("./firestore").SnapshotListenOptions;
      type SnapshotMetadata = mod.SnapshotMetadata;
      type WhereFilterOp = mod.WhereFilterOp;
      type OrderByDirection = mod.OrderByDirection;
      type DocumentChangeType = mod.DocumentChangeType;
      type FirestoreDataConverter<T> = import("./firestore").FirestoreDataConverter<T>;
      type LogLevel = import("./firestore").LogLevel;
      const Firestore: FirestoreModule["Firestore"];
      const Transaction: FirestoreModule["Transaction"];
      const WriteBatch: FirestoreModule["WriteBatch"];
      const DocumentReference: FirestoreModule["DocumentReference"];
      const DocumentSnapshot: FirestoreModule["DocumentSnapshot"];
      const QueryDocumentSnapshot: FirestoreModule["QueryDocumentSnapshot"];
      const Query: FirestoreModule["Query"];
      const QuerySnapshot: FirestoreModule["QuerySnapshot"];
      const CollectionReference: FirestoreModule["CollectionReference"];
      const FieldPath: FirestoreModule["FieldPath"];
      const FieldValue: FirestoreModule["FieldValue"];
      const Timestamp: typeof mod.Timestamp;
      const GeoPoint: typeof mod.GeoPoint;
      const Blob: FirestoreModule["Blob"];
      const setLogLevel: FirestoreModule["setLogLevel"];
      const CACHE_SIZE_UNLIMITED: number;
    }
  }
}

export { firebase };
export default firebase;
