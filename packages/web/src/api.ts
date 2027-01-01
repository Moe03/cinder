// firebase/firestore modular API, backed by DocstoreClient.
// Function names, argument orders and return shapes follow firebase v10.

import { DocView, DocstoreClient, PersistenceSettings, QueryView, persistenceName } from "./client";
import { getConfig } from "./config";
import { logError } from "./log";
import { BundleMetadata, bundleTimestamp, bundledQueryToState, fromBundleFields, parseDocumentMetadata, parseMetadata, readBundle } from "./bundle";
import { FirestoreError, invalidArgument } from "./errors";
import { LocalOp } from "./mutation";
import {
  Bound,
  FilterOp,
  LFilter,
  MatchDoc,
  QueryState,
  canonicalId,
  unknownDirection,
  docComparator,
  isKey,
  normalizedOrderBy,
  validateFilter,
} from "./query";
import {
  DocData,
  EncodeContext,
  FieldPath,
  canonicalField,
  decodeValue,
  deepEqual,
  encodeValue,
  getField,
  isMap,
  parseFieldPath,
  resolvePending,
} from "./values";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DocumentData = { [field: string]: any };
export type WithFieldValue<T> = T | { [K in keyof T]: any };
export type PartialWithFieldValue<T> = Partial<T> | { [K in keyof T]?: any };
export type UpdateData<T> = { [key: string]: any } & Partial<T>;
export type SetOptions = { readonly merge?: boolean } | { readonly mergeFields?: Array<string | FieldPath> };
export type WhereFilterOp = FilterOp;
export type OrderByDirection = "asc" | "desc";
export type DocumentChangeType = "added" | "removed" | "modified";
export type Unsubscribe = () => void;
export interface SnapshotListenOptions {
  readonly includeMetadataChanges?: boolean;
  readonly source?: "default" | "cache";
}
export interface SnapshotOptions {
  readonly serverTimestamps?: "estimate" | "previous" | "none";
}
export interface FirestoreSettings {
  ignoreUndefinedProperties?: boolean;
  /** memoryLocalCache() (default) or persistentLocalCache(...) for IndexedDB persistence. */
  localCache?: FirestoreLocalCache;
  /** Legacy form of persistentLocalCache({ cacheSizeBytes }), used by enableIndexedDbPersistence. */
  cacheSizeBytes?: number;
  [key: string]: unknown;
}
export interface FirestoreDataConverter<T, D extends DocumentData = DocumentData> {
  toFirestore(modelObject: any, options?: SetOptions): D;
  fromFirestore(snapshot: QueryDocumentSnapshot<DocumentData>, options?: SnapshotOptions): T;
}
export interface FirebaseAppLike {
  readonly name: string;
  readonly options?: object;
}

// ---------------------------------------------------------------------------
// Firestore instance
// ---------------------------------------------------------------------------

const DEFAULT_DB = "(default)";
const DEFAULT_APP = "[DEFAULT]";

// One cache per copy of this module, never page-wide. A page can run two bundles of this SDK at once (an embeddable
// widget hot-swaps a new version of itself next to the old one, or a site pastes an embed twice). A Firestore from
// another copy is a different class, so doc()/collection() here would reject it ("Expected first argument to doc()
// to be a CollectionReference, a DocumentReference or FirebaseFirestore") and the page would crash.
const INSTANCES = new Map<string, Firestore>();
function instances(): Map<string, Firestore> {
  return INSTANCES;
}

export class Firestore {
  readonly type = "firestore" as const;
  /** @internal */ _settings: FirestoreSettings = {};
  /** @internal */ _client: DocstoreClient | null = null;
  /** @internal */ _terminated = false;
  constructor(
    readonly app: FirebaseAppLike | undefined,
    /** @internal */ readonly _appName: string,
    /** @internal */ readonly _databaseId: string
  ) {}
  get databaseId(): string {
    return this._databaseId;
  }
  /** @internal */
  get _c(): DocstoreClient {
    if (this._terminated) throw new FirestoreError("failed-precondition", "The client has already been terminated.");
    if (!this._client) {
      this._client = new DocstoreClient(this._appName, this._databaseId, (p) => new DocumentReference(this, p, null), this._persistence());
    }
    return this._client;
  }
  /** @internal IndexedDB settings from initializeFirestore({ localCache }) or enableIndexedDbPersistence. */
  _persistence(): PersistenceSettings | null {
    const lc = this._settings.localCache;
    if (!lc) {
      // No cache chosen for this instance: the bundle's default (configureDocstoreWeb({ defaultPersistence })).
      const d = getConfig().defaultPersistence?.(this._appName, this._databaseId);
      if (!d) return null;
      return { cacheSizeBytes: Math.max(d.cacheSizeBytes ?? DEFAULT_CACHE_SIZE_BYTES, 1 << 20), include: d.include };
    }
    if (lc.kind !== "persistent") return null;
    const size = lc._cacheSizeBytes ?? this._settings.cacheSizeBytes ?? DEFAULT_CACHE_SIZE_BYTES;
    return { cacheSizeBytes: size === CACHE_SIZE_UNLIMITED ? -1 : Math.max(size, 1 << 20) };
  }
  toJSON(): object {
    return { app: this._appName, databaseId: this._databaseId, settings: this._settings };
  }
}

function resolveInstanceArgs(appOrDb?: FirebaseAppLike | string, databaseId?: string): [FirebaseAppLike | undefined, string, string] {
  let app: FirebaseAppLike | undefined;
  let db = DEFAULT_DB;
  if (typeof appOrDb === "string") db = appOrDb;
  else {
    app = appOrDb;
    if (databaseId) db = databaseId;
  }
  let appName = DEFAULT_APP;
  try {
    appName = app?.name ?? DEFAULT_APP;
  } catch {
    appName = DEFAULT_APP;
  }
  return [app, appName, db];
}

export function getFirestore(): Firestore;
export function getFirestore(app: FirebaseAppLike): Firestore;
export function getFirestore(databaseId: string): Firestore;
export function getFirestore(app: FirebaseAppLike, databaseId: string): Firestore;
export function getFirestore(appOrDb?: FirebaseAppLike | string, databaseId?: string): Firestore {
  const [app, appName, db] = resolveInstanceArgs(appOrDb, databaseId);
  const key = `${appName}::${db}`;
  let inst = instances().get(key);
  if (!inst || inst._terminated) {
    inst = new Firestore(app, appName, db);
    instances().set(key, inst);
  }
  return inst;
}

export function initializeFirestore(app: FirebaseAppLike, settings: FirestoreSettings, databaseId?: string): Firestore {
  const inst = getFirestore(app, databaseId ?? DEFAULT_DB);
  if (inst._client && settings.localCache && settings.localCache.kind !== inst._settings.localCache?.kind) {
    throw new FirestoreError("failed-precondition", "initializeFirestore() has already been called with different options. To avoid this error, call initializeFirestore() with the same options as when it was originally called, or call getFirestore() to return the already initialized instance.");
  }
  inst._settings = { ...inst._settings, ...settings };
  return inst;
}

/** Kept for import compatibility; point the gateway with configureDocstoreWeb({ url }) instead. */
export function connectFirestoreEmulator(_db: Firestore, _host: string, _port: number, _options?: unknown): void {}

// ---------------------------------------------------------------------------
// Local cache settings (firebase v10 names). Persistence is always multi-tab safe: each tab
// keeps its own memory cache over one shared IndexedDB store (see persistence.ts).
// ---------------------------------------------------------------------------

export const CACHE_SIZE_UNLIMITED = -1;
const DEFAULT_CACHE_SIZE_BYTES = 40 * 1024 * 1024;

export interface MemoryLocalCache {
  readonly kind: "memory";
  /** @internal */ readonly _cacheSizeBytes?: undefined;
}
export interface PersistentLocalCache {
  readonly kind: "persistent";
  /** @internal */ readonly _cacheSizeBytes?: number;
}
export type FirestoreLocalCache = MemoryLocalCache | PersistentLocalCache;
export interface PersistentTabManager {
  readonly kind: "persistentSingleTab" | "PersistentMultipleTab";
}
export interface PersistentCacheSettings {
  readonly cacheSizeBytes?: number;
  readonly tabManager?: PersistentTabManager;
}
export interface MemoryGarbageCollector {
  readonly kind: "memoryEager" | "memoryLru";
}

export function memoryLocalCache(_settings?: { garbageCollector?: MemoryGarbageCollector }): MemoryLocalCache {
  return { kind: "memory" };
}
export function persistentLocalCache(settings?: PersistentCacheSettings): PersistentLocalCache {
  return { kind: "persistent", _cacheSizeBytes: settings?.cacheSizeBytes };
}
export function persistentSingleTabManager(_settings?: { forceOwnership?: boolean }): PersistentTabManager {
  return { kind: "persistentSingleTab" };
}
export function persistentMultipleTabManager(): PersistentTabManager {
  return { kind: "PersistentMultipleTab" };
}
export function memoryEagerGarbageCollector(): MemoryGarbageCollector {
  return { kind: "memoryEager" };
}
export function memoryLruGarbageCollector(_settings?: { cacheSizeBytes?: number }): MemoryGarbageCollector {
  return { kind: "memoryLru" };
}

/**
 * Turns on IndexedDB persistence (must run before any other use of `db`, as in firebase).
 * Rejects with `unimplemented` when IndexedDB is not available (SSR, some private modes);
 * the instance then keeps working with its memory cache.
 */
export async function enableIndexedDbPersistence(db: Firestore, settings?: { forceOwnership?: boolean }): Promise<void> {
  void settings;
  if (db._client || db._terminated) {
    throw new FirestoreError("failed-precondition", "Firestore has already been started and persistence can no longer be enabled. You can only enable persistence before calling any other methods on a Firestore object.");
  }
  db._settings = { ...db._settings, localCache: persistentLocalCache({ cacheSizeBytes: db._settings.cacheSizeBytes }) };
  if (!(await db._c.persistenceReady())) {
    throw new FirestoreError("unimplemented", "This platform is either missing IndexedDB or is known to have an incomplete implementation. Offline persistence has been disabled.");
  }
}
export function enableMultiTabIndexedDbPersistence(db: Firestore): Promise<void> {
  return enableIndexedDbPersistence(db);
}
/** Deletes the stored cache and pending writes. Only before first use or after terminate(), as in firebase. */
export async function clearIndexedDbPersistence(db: Firestore): Promise<void> {
  if (db._client && !db._terminated) {
    throw new FirestoreError("failed-precondition", "Persistence can only be cleared before a Firestore instance is initialized or after it is terminated.");
  }
  const { deletePersistence } = await import("./persistence");
  await deletePersistence(persistenceName(db._appName, db._databaseId));
}

/**
 * docstore extension (no firebase equivalent): deletes every docstore IndexedDB store of this origin, for sign-out.
 * Stores open in this or other tabs close themselves first (persistence.ts onversionchange); their clients keep
 * working from memory. Browsers without indexedDB.databases() clear the stores of this bundle's instances only.
 */
export async function clearAllDocstorePersistence(): Promise<void> {
  const names = new Set<string>();
  for (const db of instances().values()) names.add(persistenceName(db._appName, db._databaseId));
  try {
    const f = (globalThis as { indexedDB?: { databases?: () => Promise<Array<{ name?: string }>> } }).indexedDB;
    for (const d of (await f?.databases?.()) ?? []) if (d.name?.startsWith("docstore|")) names.add(d.name);
  } catch {
    // listing unsupported: the known names above
  }
  const { deletePersistence } = await import("./persistence");
  await Promise.allSettled([...names].map((n) => deletePersistence(n)));
}

export function enableNetwork(db: Firestore): Promise<void> {
  db._c.enableNetwork();
  return Promise.resolve();
}
export function disableNetwork(db: Firestore): Promise<void> {
  db._c.disableNetwork();
  return Promise.resolve();
}
export function waitForPendingWrites(db: Firestore): Promise<void> {
  return db._c.waitForPendingWrites();
}
export function terminate(db: Firestore): Promise<void> {
  db._client?.terminate();
  db._terminated = true;
  for (const [k, v] of instances()) if (v === db) instances().delete(k);
  return Promise.resolve();
}

/** @internal Terminates every Firestore instance of one app name (deleteApp in app.ts). */
export async function _terminateAppFirestores(appName: string): Promise<void> {
  const dbs = [...instances().values()].filter((db) => db._appName === appName);
  await Promise.allSettled(dbs.map((db) => terminate(db)));
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function splitSegments(fn: string, path: string, more: string[]): string[] {
  const out: string[] = [];
  for (const part of [path, ...more]) {
    if (typeof part !== "string") throw invalidArgument(`Function ${fn}() expects path segments to be strings.`);
    for (const s of part.split("/")) if (s.length > 0) out.push(s);
  }
  return out;
}

const AUTO_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export function autoId(): string {
  const bytes = new Uint8Array(40);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let id = "";
  for (let i = 0; i < bytes.length && id.length < 20; i++) {
    if (bytes[i] < 248) id += AUTO_ID_CHARS[bytes[i] % 62];
  }
  while (id.length < 20) id += AUTO_ID_CHARS[Math.floor(Math.random() * 62)];
  return id;
}

// ---------------------------------------------------------------------------
// References and queries
// ---------------------------------------------------------------------------

export class Query<T = DocumentData> {
  readonly type: "query" | "collection" = "query";
  constructor(
    readonly firestore: Firestore,
    readonly converter: FirestoreDataConverter<T> | null,
    /** @internal */ readonly _state: QueryState
  ) {}
  withConverter<U>(converter: FirestoreDataConverter<U> | null): Query<U> {
    return new Query<U>(this.firestore, converter, this._state);
  }
}

export class CollectionReference<T = DocumentData> extends Query<T> {
  override readonly type = "collection" as const;
  constructor(firestore: Firestore, converter: FirestoreDataConverter<T> | null, /** @internal */ readonly _path: string) {
    super(firestore, converter, { path: _path, filters: [], orderBy: [], limitType: "F" });
  }
  get id(): string {
    return this._path.slice(this._path.lastIndexOf("/") + 1);
  }
  get path(): string {
    return this._path;
  }
  get parent(): DocumentReference<DocumentData> | null {
    const i = this._path.lastIndexOf("/");
    return i < 0 ? null : new DocumentReference(this.firestore, this._path.slice(0, i), null);
  }
  override withConverter<U>(converter: FirestoreDataConverter<U> | null): CollectionReference<U> {
    return new CollectionReference<U>(this.firestore, converter, this._path);
  }
}

export class DocumentReference<T = DocumentData> {
  readonly type = "document" as const;
  constructor(
    readonly firestore: Firestore,
    /** @internal */ readonly _path: string,
    readonly converter: FirestoreDataConverter<T> | null
  ) {}
  get id(): string {
    return this._path.slice(this._path.lastIndexOf("/") + 1);
  }
  get path(): string {
    return this._path;
  }
  get parent(): CollectionReference<T> {
    return new CollectionReference<T>(this.firestore, this.converter, this._path.slice(0, this._path.lastIndexOf("/")));
  }
  withConverter<U>(converter: FirestoreDataConverter<U> | null): DocumentReference<U> {
    return new DocumentReference<U>(this.firestore, this._path, converter);
  }
  toJSON(): object {
    return { type: "firestore/documentReference/1.0", referencePath: this._path };
  }
}

type Parent = Firestore | DocumentReference<any> | CollectionReference<any>;

function parentSegments(fn: string, parent: Parent): [Firestore, string[]] {
  if (parent instanceof Firestore) return [parent, []];
  if (parent instanceof DocumentReference || parent instanceof CollectionReference) {
    return [parent.firestore, parent.path.split("/")];
  }
  throw invalidArgument(`Expected first argument to ${fn}() to be a CollectionReference, a DocumentReference or FirebaseFirestore`);
}

export function collection(parent: Parent, path: string, ...pathSegments: string[]): CollectionReference<DocumentData> {
  const [db, base] = parentSegments("collection", parent);
  if (typeof path !== "string" || path === "") throw invalidArgument("Function collection() cannot be called with an empty path.");
  const segs = [...base, ...splitSegments("collection", path, pathSegments)];
  if (segs.length % 2 !== 1) {
    throw invalidArgument(`Invalid collection reference. Collection references must have an odd number of segments, but ${segs.join("/")} has ${segs.length}.`);
  }
  return new CollectionReference(db, null, segs.join("/"));
}

export function doc(parent: Parent, path?: string, ...pathSegments: string[]): DocumentReference<any> {
  const [db, base] = parentSegments("doc", parent);
  if (arguments.length === 1) path = autoId();
  if (typeof path !== "string" || path === "") throw invalidArgument("Function doc() cannot be called with an empty path.");
  const segs = [...base, ...splitSegments("doc", path, pathSegments)];
  if (segs.length % 2 !== 0) {
    throw invalidArgument(`Invalid document reference. Document references must have an even number of segments, but ${segs.join("/")} has ${segs.length}.`);
  }
  const converter = parent instanceof CollectionReference ? parent.converter : null;
  return new DocumentReference(db, segs.join("/"), converter);
}

export function collectionGroup(db: Firestore, collectionId: string): Query<DocumentData> {
  if (!collectionId || collectionId.includes("/")) {
    throw invalidArgument(`Invalid collection ID '${collectionId}' passed to function collectionGroup(). Collection IDs must not contain '/'.`);
  }
  return new Query(db, null, { path: "", collectionGroup: collectionId, filters: [], orderBy: [], limitType: "F" });
}

export function refEqual(a: DocumentReference<any> | CollectionReference<any>, b: DocumentReference<any> | CollectionReference<any>): boolean {
  if (!a || !b) return false;
  return a.type === b.type && a.firestore === b.firestore && a.path === b.path && a.converter === b.converter;
}

export function queryEqual(a: Query<any>, b: Query<any>): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.firestore === b.firestore && a.converter === b.converter && canonicalId(a._state) === canonicalId(b._state);
}

// ---------------------------------------------------------------------------
// Query constraints
// ---------------------------------------------------------------------------

interface ApplyCtx {
  db: Firestore;
  state: QueryState;
  start?: RawBound;
  end?: RawBound;
}
interface RawBound {
  fn: string;
  args: unknown[];
  inclusive: boolean;
}

export type QueryConstraintType = "where" | "orderBy" | "limit" | "limitToLast" | "startAt" | "startAfter" | "endAt" | "endBefore";

export abstract class QueryConstraint {
  abstract readonly type: QueryConstraintType;
  /** @internal */
  abstract _apply(ctx: ApplyCtx): void;
}

function localize(db: Firestore, v: unknown, fn: string): unknown {
  const ctx: EncodeContext = { fn, allowSentinels: false, allowDelete: false, ignoreUndefined: false };
  return decodeValue(encodeValue(v, ctx), (p) => new DocumentReference(db, p, null));
}

function keyValue(db: Firestore, state: QueryState, v: unknown, fn: string): unknown {
  if (v instanceof DocumentReference) return v;
  if (typeof v !== "string") {
    throw invalidArgument(`Invalid query. When querying with documentId(), you must provide a valid string or a DocumentReference, but it was: ${typeof v}.`);
  }
  if (state.collectionGroup === undefined) {
    if (v.includes("/")) {
      throw invalidArgument(`Invalid query. When querying a collection by documentId(), you must provide a plain document ID, but '${v}' contains a '/' character.`);
    }
    if (v === "") throw invalidArgument(`Invalid query. When querying with documentId(), you must provide a valid document ID, but it was an empty string.`);
    return new DocumentReference(db, `${state.path}/${v}`, null);
  }
  const segs = v.split("/").filter(Boolean);
  if (segs.length % 2 !== 0) {
    throw invalidArgument(`Invalid query. When querying a collection group by documentId(), the value provided must result in a valid document path, but '${v}' is not because it has an odd number of segments.`);
  }
  void fn;
  return new DocumentReference(db, segs.join("/"), null);
}

export class QueryFieldFilterConstraint extends QueryConstraint {
  readonly type = "where" as const;
  constructor(
    /** @internal */ readonly _field: string | FieldPath,
    /** @internal */ readonly _op: FilterOp,
    /** @internal */ readonly _value: unknown
  ) {
    super();
  }
  /** @internal */
  _filter(ctx: ApplyCtx): LFilter {
    const field = parseFieldPath(this._field, "where");
    validateFilter(this._op, this._value);
    let value: unknown;
    if (isKey(field)) {
      if (this._op === "array-contains" || this._op === "array-contains-any") {
        throw invalidArgument(`Invalid Query. You can't perform '${this._op}' queries on documentId().`);
      }
      value = Array.isArray(this._value) && (this._op === "in" || this._op === "not-in")
        ? this._value.map((v) => keyValue(ctx.db, ctx.state, v, "where"))
        : keyValue(ctx.db, ctx.state, this._value, "where");
    } else {
      value = localize(ctx.db, this._value, "where");
    }
    return { kind: "field", field, op: this._op, value };
  }
  /** @internal */
  _apply(ctx: ApplyCtx): void {
    ctx.state.filters.push(this._filter(ctx));
  }
}

export class QueryCompositeFilterConstraint {
  constructor(
    readonly type: "or" | "and",
    /** @internal */ readonly _children: Array<QueryFieldFilterConstraint | QueryCompositeFilterConstraint>
  ) {}
  /** @internal */
  _filter(ctx: ApplyCtx): LFilter {
    const filters = this._children.map((c) => c._filter(ctx));
    if (filters.length === 1) return filters[0];
    return { kind: "composite", op: this.type, filters };
  }
  /** @internal */
  _apply(ctx: ApplyCtx): void {
    const f = this._filter(ctx);
    if (f.kind === "composite" && f.op === "and") ctx.state.filters.push(...f.filters);
    else ctx.state.filters.push(f);
  }
}

export class QueryOrderByConstraint extends QueryConstraint {
  readonly type = "orderBy" as const;
  constructor(/** @internal */ readonly _field: string | FieldPath, /** @internal */ readonly _dir: OrderByDirection) {
    super();
  }
  /** @internal */
  _apply(ctx: ApplyCtx): void {
    // As in Firebase, any direction is accepted here; running the query rejects an unknown one (see unknownDirection).
    ctx.state.orderBy.push({ field: parseFieldPath(this._field, "orderBy"), dir: this._dir });
  }
}

export class QueryLimitConstraint extends QueryConstraint {
  constructor(readonly type: "limit" | "limitToLast", /** @internal */ readonly _limit: number) {
    super();
  }
  /** @internal */
  _apply(ctx: ApplyCtx): void {
    if (!Number.isInteger(this._limit) || this._limit <= 0) {
      throw invalidArgument(`Function ${this.type}() requires its first argument to be of type positive integer, but it was: ${this._limit}.`);
    }
    ctx.state.limit = this._limit;
    ctx.state.limitType = this.type === "limit" ? "F" : "L";
  }
}

export class QueryStartAtConstraint extends QueryConstraint {
  constructor(readonly type: "startAt" | "startAfter", /** @internal */ readonly _args: unknown[]) {
    super();
  }
  /** @internal */
  _apply(ctx: ApplyCtx): void {
    ctx.start = { fn: this.type, args: this._args, inclusive: this.type === "startAt" };
  }
}

export class QueryEndAtConstraint extends QueryConstraint {
  constructor(readonly type: "endAt" | "endBefore", /** @internal */ readonly _args: unknown[]) {
    super();
  }
  /** @internal */
  _apply(ctx: ApplyCtx): void {
    ctx.end = { fn: this.type, args: this._args, inclusive: this.type === "endAt" };
  }
}

export function where(fieldPath: string | FieldPath, opStr: WhereFilterOp, value: unknown): QueryFieldFilterConstraint {
  return new QueryFieldFilterConstraint(fieldPath, opStr, value);
}
export function or(...filters: Array<QueryFieldFilterConstraint | QueryCompositeFilterConstraint>): QueryCompositeFilterConstraint {
  return new QueryCompositeFilterConstraint("or", filters);
}
export function and(...filters: Array<QueryFieldFilterConstraint | QueryCompositeFilterConstraint>): QueryCompositeFilterConstraint {
  return new QueryCompositeFilterConstraint("and", filters);
}
export function orderBy(fieldPath: string | FieldPath, directionStr: OrderByDirection = "asc"): QueryOrderByConstraint {
  return new QueryOrderByConstraint(fieldPath, directionStr);
}
export function limit(n: number): QueryLimitConstraint {
  return new QueryLimitConstraint("limit", n);
}
export function limitToLast(n: number): QueryLimitConstraint {
  return new QueryLimitConstraint("limitToLast", n);
}
export function startAt(...args: unknown[]): QueryStartAtConstraint {
  return new QueryStartAtConstraint("startAt", args);
}
export function startAfter(...args: unknown[]): QueryStartAtConstraint {
  return new QueryStartAtConstraint("startAfter", args);
}
export function endAt(...args: unknown[]): QueryEndAtConstraint {
  return new QueryEndAtConstraint("endAt", args);
}
export function endBefore(...args: unknown[]): QueryEndAtConstraint {
  return new QueryEndAtConstraint("endBefore", args);
}

function resolveBound(ctx: ApplyCtx, raw: RawBound): Bound {
  const order = normalizedOrderBy(ctx.state);
  const a0 = raw.args[0];
  if (raw.args.length === 1 && a0 instanceof DocumentSnapshot) {
    if (!a0.exists()) throw invalidArgument(`Can't use a DocumentSnapshot that doesn't exist for ${raw.fn}().`);
    const data = a0._data as DocData;
    const values = order.map((o) => {
      if (isKey(o.field)) return new DocumentReference(ctx.db, a0.ref.path, null);
      const v = getField(data, o.field);
      if (v === undefined) {
        throw invalidArgument(`Invalid query. You are trying to start or end a query using a document for which the field '${canonicalField(o.field)}' (used as the orderBy) does not exist.`);
      }
      return v;
    });
    return { values, inclusive: raw.inclusive };
  }
  if (raw.args.length > order.length) {
    throw invalidArgument(`Too many arguments provided to ${raw.fn}(). The number of arguments must be less than or equal to the number of orderBy() clauses`);
  }
  const values = raw.args.map((v, i) => (isKey(order[i].field) ? keyValue(ctx.db, ctx.state, v, raw.fn) : localize(ctx.db, v, raw.fn)));
  return { values, inclusive: raw.inclusive };
}

export function query<T>(
  q: Query<T>,
  ...constraints: Array<QueryConstraint | QueryCompositeFilterConstraint | null | undefined | false>
): Query<T> {
  if (!(q instanceof Query)) throw invalidArgument("Function query() requires its first argument to be a Query or CollectionReference.");
  const s = q._state;
  const state: QueryState = {
    ...s,
    filters: [...s.filters],
    orderBy: [...s.orderBy],
  };
  const ctx: ApplyCtx = { db: q.firestore, state };
  for (const c of constraints) {
    if (!c) continue;
    (c as QueryConstraint)._apply(ctx);
  }
  if (ctx.start) state.start = resolveBound(ctx, ctx.start);
  if (ctx.end) state.end = resolveBound(ctx, ctx.end);
  return new Query<T>(q.firestore, q.converter, state);
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export class SnapshotMetadata {
  constructor(readonly hasPendingWrites: boolean, readonly fromCache: boolean) {}
  isEqual(other: SnapshotMetadata): boolean {
    return other.hasPendingWrites === this.hasPendingWrites && other.fromCache === this.fromCache;
  }
}

export class DocumentSnapshot<T = DocumentData> {
  readonly metadata: SnapshotMetadata;
  constructor(
    /** @internal */ readonly _firestore: Firestore,
    readonly ref: DocumentReference<T>,
    /** @internal */ readonly _data: DocData | null,
    metadata: SnapshotMetadata,
    /** @internal */ readonly _converter: FirestoreDataConverter<T> | null
  ) {
    this.metadata = metadata;
  }
  get id(): string {
    return this.ref.id;
  }
  exists(): this is QueryDocumentSnapshot<T> {
    return this._data !== null;
  }
  data(options: SnapshotOptions = {}): T | undefined {
    if (this._data === null) return undefined;
    if (this._converter) {
      const plain = new QueryDocumentSnapshot<DocumentData>(this._firestore, this.ref.withConverter(null), this._data, this.metadata, null);
      return this._converter.fromFirestore(plain, options);
    }
    return resolvePending(this._data, options.serverTimestamps) as T;
  }
  get(fieldPath: string | FieldPath, options: SnapshotOptions = {}): any {
    if (this._data === null) return undefined;
    const v = getField(this._data, parseFieldPath(fieldPath, "DocumentSnapshot.get"));
    return v === undefined ? undefined : resolvePending(v, options.serverTimestamps);
  }
}

export class QueryDocumentSnapshot<T = DocumentData> extends DocumentSnapshot<T> {
  override data(options: SnapshotOptions = {}): T {
    return super.data(options) as T;
  }
}

export interface DocumentChange<T = DocumentData> {
  readonly type: DocumentChangeType;
  readonly doc: QueryDocumentSnapshot<T>;
  readonly oldIndex: number;
  readonly newIndex: number;
}

export class QuerySnapshot<T = DocumentData> {
  readonly docs: Array<QueryDocumentSnapshot<T>>;
  private _changes: Array<DocumentChange<T>> | null = null;
  constructor(
    readonly query: Query<T>,
    readonly metadata: SnapshotMetadata,
    /** @internal */ readonly _views: DocView[],
    /** @internal */ readonly _prev: DocView[] | null,
    /** @internal */ readonly _includeMetadata: boolean
  ) {
    this.docs = _views.map((v) => makeDocSnap(query.firestore, v, query.converter) as QueryDocumentSnapshot<T>);
  }
  get size(): number {
    return this.docs.length;
  }
  get empty(): boolean {
    return this.docs.length === 0;
  }
  forEach(callback: (result: QueryDocumentSnapshot<T>) => void, thisArg?: unknown): void {
    this.docs.forEach((d) => callback.call(thisArg, d));
  }
  docChanges(options: SnapshotListenOptions = {}): Array<DocumentChange<T>> {
    const includeMeta = !!options.includeMetadataChanges;
    if (includeMeta && !this._includeMetadata) {
      throw invalidArgument("To include metadata changes with your document changes, you must also pass { includeMetadataChanges:true } to onSnapshot().");
    }
    if (this._changes && !includeMeta) return this._changes;
    const pos = new Map<string, number>();
    this._views.forEach((v, i) => pos.set(v.path, i));
    const changes = computeChanges(this._prev, this._views, includeMeta, docComparator(this.query._state)).map((c) => ({
      type: c.type,
      doc: c.type === "removed" ? (makeDocSnap(this.query.firestore, c.view, this.query.converter) as QueryDocumentSnapshot<T>) : this.docs[pos.get(c.view.path)!],
      oldIndex: c.oldIndex,
      newIndex: c.newIndex,
    }));
    if (!includeMeta) this._changes = changes;
    return changes;
  }
}

function makeDocSnap<T>(db: Firestore, v: DocView, converter: FirestoreDataConverter<T> | null): DocumentSnapshot<T> {
  const ref = new DocumentReference<T>(db, v.path, converter);
  const meta = new SnapshotMetadata(v.pending, v.fromCache);
  if (v.exists) return new QueryDocumentSnapshot<T>(db, ref, v.data ?? {}, meta, converter);
  return new DocumentSnapshot<T>(db, ref, null, meta, converter);
}

interface RawChange {
  type: DocumentChangeType;
  view: DocView;
  oldIndex: number;
  newIndex: number;
}

/**
 * Firestore's change list (firebase-js-sdk View.applyChanges + changesFromSnapshot): all
 * removals, then all additions, then all modifications, each group in query order. Indices come
 * from replaying the changes one by one on the previous result kept sorted by the query's
 * comparator, so oldIndex/newIndex match what firebase reports, including moves. With
 * includeMetadataChanges, a document whose hasPendingWrites flipped is reported as "modified".
 */
export function computeChanges(
  prev: DocView[] | null,
  next: DocView[],
  includeMeta: boolean,
  compare: (a: MatchDoc, b: MatchDoc) => number = () => 0
): RawChange[] {
  if (!prev) return next.map((view, i) => ({ type: "added", view, oldIndex: -1, newIndex: i }));
  const cmp = (a: DocView, b: DocView) => compare(a as MatchDoc, b as MatchDoc) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const prevMap = new Map<string, DocView>();
  for (const d of prev) prevMap.set(d.path, d);
  const nextPaths = new Set<string>();
  for (const d of next) nextPaths.add(d.path);
  const removed: DocView[] = [];
  const added: DocView[] = [];
  const modified: DocView[] = [];
  for (const d of prev) if (!nextPaths.has(d.path)) removed.push(d);
  for (const d of next) {
    const p = prevMap.get(d.path);
    if (!p) added.push(d);
    else if (!deepEqual(p.data, d.data) || (includeMeta && p.pending !== d.pending)) modified.push(d);
  }
  removed.sort(cmp);
  added.sort(cmp);
  modified.sort(cmp);
  const tracker = [...prev];
  const insert = (d: DocView): number => {
    let lo = 0;
    let hi = tracker.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cmp(tracker[mid], d) < 0) lo = mid + 1;
      else hi = mid;
    }
    tracker.splice(lo, 0, d);
    return lo;
  };
  const take = (path: string): number => {
    const i = tracker.findIndex((x) => x.path === path);
    if (i >= 0) tracker.splice(i, 1);
    return i;
  };
  const out: RawChange[] = [];
  for (const d of removed) out.push({ type: "removed", view: d, oldIndex: take(d.path), newIndex: -1 });
  for (const d of added) out.push({ type: "added", view: d, oldIndex: -1, newIndex: insert(d) });
  for (const d of modified) {
    const oldIndex = take(d.path);
    out.push({ type: "modified", view: d, oldIndex, newIndex: insert(d) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function assertLimitToLast(q: Query<any>): void {
  if (q._state.limitType === "L" && q._state.orderBy.length === 0) {
    throw new FirestoreError("unimplemented", "limitToLast() queries require specifying at least one orderBy() clause");
  }
}

function docSnapFromView<T>(ref: DocumentReference<T>, v: DocView): DocumentSnapshot<T> {
  return makeDocSnap(ref.firestore, v, ref.converter);
}

function querySnapFromView<T>(q: Query<T>, v: QueryView, prev: DocView[] | null, includeMeta: boolean): QuerySnapshot<T> {
  return new QuerySnapshot<T>(q, new SnapshotMetadata(v.pending, v.fromCache), v.docs, prev, includeMeta);
}

function assertRef(ref: unknown, fn: string): asserts ref is DocumentReference<any> {
  if (!(ref instanceof DocumentReference)) {
    throw invalidArgument(`Expected type 'DocumentReference', but it was: ${describeArg(ref)} (in ${fn}())`);
  }
}
function assertQuery(q: unknown, fn: string): asserts q is Query<any> {
  if (!(q instanceof Query)) throw invalidArgument(`Expected type 'Query', but it was: ${describeArg(q)} (in ${fn}())`);
}
function describeArg(v: unknown): string {
  if (v === null || v === undefined) return String(v);
  return (v as object).constructor?.name ? `a custom ${(v as object).constructor.name} object` : typeof v;
}

export async function getDoc<T>(reference: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
  assertRef(reference, "getDoc");
  return docSnapFromView(reference, await reference.firestore._c.getDoc(reference.path, "default"));
}
export async function getDocFromServer<T>(reference: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
  assertRef(reference, "getDocFromServer");
  return docSnapFromView(reference, await reference.firestore._c.getDoc(reference.path, "server"));
}
export async function getDocFromCache<T>(reference: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
  assertRef(reference, "getDocFromCache");
  return docSnapFromView(reference, await reference.firestore._c.getDoc(reference.path, "cache"));
}
export async function getDocs<T>(q: Query<T>): Promise<QuerySnapshot<T>> {
  assertQuery(q, "getDocs");
  assertLimitToLast(q);
  return querySnapFromView(q, await q.firestore._c.getQuery(q._state, "default"), null, false);
}
export async function getDocsFromServer<T>(q: Query<T>): Promise<QuerySnapshot<T>> {
  assertQuery(q, "getDocsFromServer");
  assertLimitToLast(q);
  return querySnapFromView(q, await q.firestore._c.getQuery(q._state, "server"), null, false);
}
export async function getDocsFromCache<T>(q: Query<T>): Promise<QuerySnapshot<T>> {
  assertQuery(q, "getDocsFromCache");
  return querySnapFromView(q, await q.firestore._c.getQuery(q._state, "cache"), null, false);
}

export type AggregateType = "count" | "avg" | "sum";

/** An aggregation for getAggregateFromServer: count(), sum(field) or average(field). */
export class AggregateField<T> {
  readonly type = "AggregateField" as const;
  /** Type marker only. */
  declare readonly _t?: T;
  /** @internal */
  constructor(
    readonly aggregateType: AggregateType = "count",
    /** @internal */ readonly _internalFieldPath?: FieldPath
  ) {}
}

export type AggregateFieldType = AggregateField<number> | AggregateField<number | null>;
export interface AggregateSpec {
  [field: string]: AggregateFieldType;
}
export type AggregateSpecData<T extends AggregateSpec> = { [P in keyof T]: T[P] extends AggregateField<infer U> ? U : never };

export function count(): AggregateField<number> {
  return new AggregateField("count");
}
export function sum(field: string | FieldPath): AggregateField<number> {
  return new AggregateField("sum", fieldPathArg(field, "sum"));
}
export function average(field: string | FieldPath): AggregateField<number | null> {
  return new AggregateField("avg", fieldPathArg(field, "average"));
}
function fieldPathArg(field: string | FieldPath, fn: string): FieldPath {
  return field instanceof FieldPath ? field : new FieldPath(...parseFieldPath(field, fn));
}

export function aggregateFieldEqual(left: AggregateField<unknown>, right: AggregateField<unknown>): boolean {
  return (
    left instanceof AggregateField &&
    right instanceof AggregateField &&
    left.aggregateType === right.aggregateType &&
    (left._internalFieldPath ? canonicalField(left._internalFieldPath._segments) : undefined) ===
      (right._internalFieldPath ? canonicalField(right._internalFieldPath._segments) : undefined)
  );
}

export class AggregateQuerySnapshot<T extends AggregateSpec = { count: AggregateField<number> }, AppModelType = DocumentData> {
  readonly type = "AggregateQuerySnapshot" as const;
  constructor(
    readonly query: Query<AppModelType>,
    /** @internal */ private readonly _data: AggregateSpecData<T>
  ) {}
  data(): AggregateSpecData<T> {
    return { ...this._data };
  }
}

export function aggregateQuerySnapshotEqual<T extends AggregateSpec>(left: AggregateQuerySnapshot<T, any>, right: AggregateQuerySnapshot<T, any>): boolean {
  return queryEqual(left.query, right.query) && deepEqual(left.data(), right.data());
}

export async function getCountFromServer<AppModelType>(q: Query<AppModelType>): Promise<AggregateQuerySnapshot<{ count: AggregateField<number> }, AppModelType>> {
  assertQuery(q, "getCountFromServer");
  return new AggregateQuerySnapshot<{ count: AggregateField<number> }, AppModelType>(q, { count: await q.firestore._c.count(q._state) });
}

/** count(), sum() and average() computed by the server in one statement (at most 5 per call). */
export async function getAggregateFromServer<T extends AggregateSpec, AppModelType>(
  q: Query<AppModelType>,
  aggregateSpec: T
): Promise<AggregateQuerySnapshot<T, AppModelType>> {
  assertQuery(q, "getAggregateFromServer");
  if (!aggregateSpec || typeof aggregateSpec !== "object") throw invalidArgument("getAggregateFromServer() requires an aggregate spec object.");
  const aggs = Object.keys(aggregateSpec).map((alias) => {
    const f = aggregateSpec[alias];
    if (!(f instanceof AggregateField)) throw invalidArgument(`Expected an AggregateField for '${alias}' (use count(), sum() or average()).`);
    return f.aggregateType === "count"
      ? { alias, op: "count" as const }
      : { alias, op: f.aggregateType, field: canonicalField(f._internalFieldPath!._segments) };
  });
  if (aggs.length === 0) throw invalidArgument("Aggregations must have at least one aggregate.");
  return new AggregateQuerySnapshot(q, (await q.firestore._c.aggregate(q._state, aggs)) as AggregateSpecData<T>);
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

interface Observer<S> {
  next?: (snapshot: S) => void;
  error?: (error: FirestoreError) => void;
  complete?: () => void;
}

function isPartialObserver(v: unknown): v is Observer<unknown> {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.next === "function" || typeof o.error === "function" || typeof o.complete === "function";
}

export function onSnapshot<T>(reference: DocumentReference<T>, observer: Observer<DocumentSnapshot<T>>): Unsubscribe;
export function onSnapshot<T>(reference: DocumentReference<T>, options: SnapshotListenOptions, observer: Observer<DocumentSnapshot<T>>): Unsubscribe;
export function onSnapshot<T>(
  reference: DocumentReference<T>,
  onNext: (snapshot: DocumentSnapshot<T>) => void,
  onError?: (error: FirestoreError) => void,
  onCompletion?: () => void
): Unsubscribe;
export function onSnapshot<T>(
  reference: DocumentReference<T>,
  options: SnapshotListenOptions,
  onNext: (snapshot: DocumentSnapshot<T>) => void,
  onError?: (error: FirestoreError) => void,
  onCompletion?: () => void
): Unsubscribe;
export function onSnapshot<T>(query: Query<T>, observer: Observer<QuerySnapshot<T>>): Unsubscribe;
export function onSnapshot<T>(query: Query<T>, options: SnapshotListenOptions, observer: Observer<QuerySnapshot<T>>): Unsubscribe;
export function onSnapshot<T>(
  query: Query<T>,
  onNext: (snapshot: QuerySnapshot<T>) => void,
  onError?: (error: FirestoreError) => void,
  onCompletion?: () => void
): Unsubscribe;
export function onSnapshot<T>(
  query: Query<T>,
  options: SnapshotListenOptions,
  onNext: (snapshot: QuerySnapshot<T>) => void,
  onError?: (error: FirestoreError) => void,
  onCompletion?: () => void
): Unsubscribe;
export function onSnapshot(reference: any, ...args: any[]): Unsubscribe {
  let i = 0;
  let options: SnapshotListenOptions = {};
  if (typeof args[0] === "object" && args[0] !== null && !isPartialObserver(args[0])) {
    options = args[0];
    i++;
  }
  let observer: Observer<any>;
  if (isPartialObserver(args[i])) observer = args[i];
  else observer = { next: args[i], error: args[i + 1], complete: args[i + 2] };
  const includeMeta = !!options.includeMetadataChanges;
  let active = true;
  const next = (s: unknown) => {
    if (active) observer.next?.(s);
  };
  const fail = (e: FirestoreError) => {
    if (!active) return;
    active = false;
    if (observer.error) observer.error(e);
    else logError("Uncaught Error in snapshot listener:", e);
  };

  if (reference instanceof DocumentReference) {
    let last: DocView | null = null;
    const unsub = reference.firestore._c.listenDoc(
      reference.path,
      (v) => {
        const changed = !last || last.exists !== v.exists || !deepEqual(last.data, v.data);
        const metaChanged = !!last && (last.pending !== v.pending || last.fromCache !== v.fromCache);
        if (!changed && !(includeMeta && metaChanged)) return;
        last = v;
        next(docSnapFromView(reference, v));
      },
      fail
    );
    return () => {
      active = false;
      unsub();
    };
  }
  if (reference instanceof Query) {
    assertLimitToLast(reference);
    const bad = unknownDirection(reference._state);
    if (bad !== null) {
      // Reported through the error callback, like any other failure of a listener that could not start.
      const err = invalidArgument(`Function orderBy() has unknown direction '${bad}'. Expected 'asc' or 'desc'.`);
      queueMicrotask(() => {
        if (active) fail(err);
      });
      return () => {
        active = false;
      };
    }
    let last: QueryView | null = null;
    const unsub = reference.firestore._c.listenQuery(
      reference._state,
      (v) => {
        let changed = !last || last.docs.length !== v.docs.length;
        let metaChanged = !!last && (last.fromCache !== v.fromCache || last.pending !== v.pending);
        if (last && !changed) {
          for (let k = 0; k < v.docs.length; k++) {
            const a = last.docs[k];
            const b = v.docs[k];
            if (a.path !== b.path || !deepEqual(a.data, b.data)) {
              changed = true;
              break;
            }
            if (a.pending !== b.pending) metaChanged = true;
          }
        }
        if (!changed && !(includeMeta && metaChanged)) return;
        const prev = last ? last.docs : null;
        last = v;
        next(querySnapFromView(reference, v, prev, includeMeta));
      },
      fail
    );
    return () => {
      active = false;
      unsub();
    };
  }
  throw invalidArgument("Function onSnapshot() requires a DocumentReference or Query as its first argument.");
}

export function onSnapshotsInSync(_db: Firestore, cb: (() => void) | Observer<void>): Unsubscribe {
  const fn = typeof cb === "function" ? cb : cb.next;
  const t = setTimeout(() => fn?.(undefined as never), 0);
  return () => clearTimeout(t);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

interface BuiltWrite {
  local: LocalOp;
  wire: Record<string, unknown>;
}

function enc(db: Firestore, fn: string, allowDelete: boolean): EncodeContext {
  return { fn, allowSentinels: true, allowDelete, ignoreUndefined: !!db._settings.ignoreUndefinedProperties };
}

function makeRefFactory(db: Firestore) {
  return (p: string) => new DocumentReference(db, p, null);
}

function buildSet(ref: DocumentReference<any>, data: unknown, options: SetOptions | undefined, fn: string): BuiltWrite {
  const db = ref.firestore;
  const merge = options && "merge" in options && options.merge;
  const mergeFields = options && "mergeFields" in options ? options.mergeFields : undefined;
  let input = data;
  if (ref.converter) input = ref.converter.toFirestore(data, options);
  if (!isMap(input)) throw invalidArgument(`Function ${fn}() called with invalid data. Data must be an object, but it was: ${describeArg(input)}`);
  const wireData = encodeValue(input, enc(db, fn, !!merge || !!mergeFields)) as DocData;
  const localData = decodeValue(wireData, makeRefFactory(db)) as DocData;
  const wire: Record<string, unknown> = { op: "set", path: ref.path, data: wireData };
  let localMerge: true | string[][] | undefined;
  if (merge) {
    wire.merge = true;
    localMerge = true;
  } else if (mergeFields) {
    const segs = mergeFields.map((f) => parseFieldPath(f, fn));
    for (const s of segs) {
      if (getField(localData, s) === undefined) {
        throw invalidArgument(`Function ${fn}() called with invalid data. Field '${canonicalField(s)}' is specified in your field mask but missing from your input data.`);
      }
    }
    wire.merge = segs.map(canonicalField);
    localMerge = segs;
  }
  return { local: { type: "set", path: ref.path, data: localData, merge: localMerge }, wire };
}

function buildUpdate(ref: DocumentReference<any>, fieldOrData: unknown, rest: unknown[], fn: string): BuiltWrite {
  const db = ref.firestore;
  const pairs: Array<[string[], unknown]> = [];
  if (typeof fieldOrData === "string" || fieldOrData instanceof FieldPath) {
    const all = [fieldOrData, ...rest];
    if (all.length % 2 !== 0) throw invalidArgument(`Function ${fn}() needs to be called with an even number of arguments that alternate between field names and values.`);
    for (let i = 0; i < all.length; i += 2) {
      pairs.push([parseFieldPath(all[i] as string | FieldPath, fn), all[i + 1]]);
    }
  } else {
    if (!isMap(fieldOrData)) throw invalidArgument(`Function ${fn}() called with invalid data. Data must be an object, but it was: ${describeArg(fieldOrData)}`);
    for (const k of Object.keys(fieldOrData)) {
      const v = fieldOrData[k];
      if (v === undefined && db._settings.ignoreUndefinedProperties) continue;
      pairs.push([parseFieldPath(k, fn), v]);
    }
  }
  const wireData: Record<string, unknown> = {};
  const localFields: Array<[string[], unknown]> = [];
  const ctx = enc(db, fn, true);
  for (const [segs, v] of pairs) {
    const key = canonicalField(segs);
    const w = encodeValue(v, ctx, false, key);
    wireData[key] = w;
    localFields.push([segs, decodeValue(w, makeRefFactory(db))]);
  }
  return { local: { type: "update", path: ref.path, fields: localFields }, wire: { op: "update", path: ref.path, data: wireData } };
}

function buildDelete(ref: DocumentReference<any>): BuiltWrite {
  return { local: { type: "delete", path: ref.path }, wire: { op: "delete", path: ref.path } };
}

async function commitWrites(db: Firestore, writes: BuiltWrite[], optimistic = true): Promise<void> {
  if (writes.length === 0) return;
  await db._c.write(
    writes.map((w) => w.local),
    writes.map((w) => w.wire),
    optimistic
  );
}

export function setDoc<T>(reference: DocumentReference<T>, data: WithFieldValue<T> | PartialWithFieldValue<T>, options?: SetOptions): Promise<void> {
  assertRef(reference, "setDoc");
  return commitWrites(reference.firestore, [buildSet(reference, data, options, "setDoc")]);
}

export function updateDoc<T>(reference: DocumentReference<T>, data: UpdateData<T>): Promise<void>;
export function updateDoc<T>(reference: DocumentReference<T>, field: string | FieldPath, value: unknown, ...moreFieldsAndValues: unknown[]): Promise<void>;
export function updateDoc(reference: DocumentReference<any>, fieldOrData: unknown, ...rest: unknown[]): Promise<void> {
  assertRef(reference, "updateDoc");
  return commitWrites(reference.firestore, [buildUpdate(reference, fieldOrData, rest, "updateDoc")]);
}

export function deleteDoc(reference: DocumentReference<any>): Promise<void> {
  assertRef(reference, "deleteDoc");
  return commitWrites(reference.firestore, [buildDelete(reference)]);
}

export async function addDoc<T>(reference: CollectionReference<T>, data: WithFieldValue<T>): Promise<DocumentReference<T>> {
  if (!(reference instanceof CollectionReference)) throw invalidArgument("Function addDoc() requires a CollectionReference.");
  const ref = doc(reference) as DocumentReference<T>;
  await commitWrites(reference.firestore, [buildSet(ref, data, undefined, "addDoc")]);
  return ref;
}

export class WriteBatch {
  private readonly _writes: BuiltWrite[] = [];
  private _committed = false;
  constructor(/** @internal */ readonly _db: Firestore) {}
  private check(ref: DocumentReference<any>): void {
    if (this._committed) throw new FirestoreError("failed-precondition", "A write batch can no longer be used after commit() has been called.");
    if (ref.firestore !== this._db) throw invalidArgument("Provided document reference is from a different Firestore instance.");
  }
  set<T>(reference: DocumentReference<T>, data: WithFieldValue<T> | PartialWithFieldValue<T>, options?: SetOptions): WriteBatch {
    this.check(reference);
    this._writes.push(buildSet(reference, data, options, "WriteBatch.set"));
    return this;
  }
  update<T>(reference: DocumentReference<T>, fieldOrData: unknown, ...rest: unknown[]): WriteBatch {
    this.check(reference);
    this._writes.push(buildUpdate(reference, fieldOrData, rest, "WriteBatch.update"));
    return this;
  }
  delete(reference: DocumentReference<any>): WriteBatch {
    this.check(reference);
    this._writes.push(buildDelete(reference));
    return this;
  }
  commit(): Promise<void> {
    if (this._committed) return Promise.reject(new FirestoreError("failed-precondition", "A write batch can no longer be used after commit() has been called."));
    this._committed = true;
    return commitWrites(this._db, this._writes);
  }
}

export function writeBatch(db: Firestore): WriteBatch {
  return new WriteBatch(db);
}

/**
 * Transactions: reads go to the server and record each document's version; all writes
 * are sent as ONE atomic write message at the end. Each op on a document that was read
 * carries an optional `ifVersion` (0 = must not exist). A gateway that enforces it answers
 * `aborted` on conflict and the function is retried (up to maxAttempts, default 5).
 * Limitations: writes are not shown locally before commit (same as firebase); documents
 * that were read but not written are not re-checked; and while the gateway ignores
 * `ifVersion` (true as of 2026-12-08) the commit is last-write-wins, not serializable.
 */
export class Transaction {
  private readonly _writes: BuiltWrite[] = [];
  private readonly _readVersions = new Map<string, number>();
  constructor(/** @internal */ readonly _db: Firestore) {}
  async get<T>(reference: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
    assertRef(reference, "Transaction.get");
    if (this._writes.length > 0) {
      throw invalidArgument("Firestore transactions require all reads to be executed before all writes.");
    }
    const v = await this._db._c.getDoc(reference.path, "server");
    this._readVersions.set(reference.path, v.exists ? v.version : 0);
    return docSnapFromView(reference, { ...v, pending: false, fromCache: false });
  }
  private add(w: BuiltWrite): this {
    const ver = this._readVersions.get(w.local.path);
    if (ver !== undefined) w.wire.ifVersion = ver;
    this._writes.push(w);
    return this;
  }
  set<T>(reference: DocumentReference<T>, data: WithFieldValue<T> | PartialWithFieldValue<T>, options?: SetOptions): this {
    assertRef(reference, "Transaction.set");
    return this.add(buildSet(reference, data, options, "Transaction.set"));
  }
  update<T>(reference: DocumentReference<T>, fieldOrData: unknown, ...rest: unknown[]): this {
    assertRef(reference, "Transaction.update");
    return this.add(buildUpdate(reference, fieldOrData, rest, "Transaction.update"));
  }
  delete(reference: DocumentReference<any>): this {
    assertRef(reference, "Transaction.delete");
    return this.add(buildDelete(reference));
  }
  /** @internal */
  async _commit(): Promise<void> {
    if (this._writes.length === 0) return;
    await commitWrites(this._db, this._writes, false);
  }
}

export interface TransactionOptions {
  readonly maxAttempts?: number;
}

export async function runTransaction<T>(db: Firestore, updateFunction: (transaction: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? 5;
  if (maxAttempts < 1) throw invalidArgument("Max attempts must be at least 1");
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const tx = new Transaction(db);
    try {
      const result = await updateFunction(tx);
      await tx._commit();
      return result;
    } catch (e) {
      lastErr = e;
      if (e instanceof FirestoreError && e.code === "aborted" && attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, Math.min(1000, 20 * Math.pow(2, attempt))));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

export function snapshotEqual(a: DocumentSnapshot<any> | QuerySnapshot<any>, b: DocumentSnapshot<any> | QuerySnapshot<any>): boolean {
  if (a instanceof DocumentSnapshot && b instanceof DocumentSnapshot) {
    return refEqual(a.ref, b.ref) && a.metadata.isEqual(b.metadata) && deepEqual(a._data, b._data);
  }
  if (a instanceof QuerySnapshot && b instanceof QuerySnapshot) {
    return (
      queryEqual(a.query, b.query) &&
      a.metadata.isEqual(b.metadata) &&
      a.size === b.size &&
      a.docs.every((d, i) => d.ref.path === b.docs[i].ref.path && deepEqual(d._data, b.docs[i]._data))
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// Bundles
// ---------------------------------------------------------------------------

export type TaskState = "Error" | "Running" | "Success";

export interface LoadBundleTaskProgress {
  documentsLoaded: number;
  totalDocuments: number;
  bytesLoaded: number;
  totalBytes: number;
  taskState: TaskState;
}

type ProgressObserver = {
  next?: (p: LoadBundleTaskProgress) => unknown;
  error?: (e: Error) => unknown;
  complete?: () => void;
};

/** Progress and result of loadBundle(), like firebase's LoadBundleTask (a PromiseLike of the final progress). */
export class LoadBundleTask implements PromiseLike<LoadBundleTaskProgress> {
  private observers: ProgressObserver[] = [];
  private last: LoadBundleTaskProgress | null = null;
  private failure: Error | null = null;
  private finished = false;
  private readonly done: Promise<LoadBundleTaskProgress>;
  private resolve!: (p: LoadBundleTaskProgress) => void;
  private reject!: (e: Error) => void;

  /** @internal */
  constructor() {
    this.done = new Promise((res, rej) => ((this.resolve = res), (this.reject = rej)));
    // A rejected task nobody awaits must not surface as an unhandled rejection; then()/catch() still see it.
    this.done.catch(() => {});
  }

  onProgress(next?: (progress: LoadBundleTaskProgress) => unknown, error?: (err: Error) => unknown, complete?: () => void): void {
    const o = { next, error, complete };
    this.observers.push(o);
    if (this.failure) o.error?.(this.failure);
    else if (this.finished) o.complete?.();
  }

  catch<R>(onRejected: (a: Error) => R | PromiseLike<R>): Promise<R | LoadBundleTaskProgress> {
    return this.done.catch(onRejected);
  }

  then<T = LoadBundleTaskProgress, R = never>(
    onFulfilled?: ((a: LoadBundleTaskProgress) => T | PromiseLike<T>) | null,
    onRejected?: ((a: Error) => R | PromiseLike<R>) | null
  ): Promise<T | R> {
    return this.done.then(onFulfilled, onRejected);
  }

  /** @internal */
  _progress(p: LoadBundleTaskProgress): void {
    this.last = p;
    for (const o of this.observers) o.next?.(p);
  }

  /** @internal */
  _complete(p: LoadBundleTaskProgress): void {
    this._progress(p);
    this.finished = true;
    for (const o of this.observers) o.complete?.();
    this.resolve(p);
  }

  /** @internal */
  _fail(e: Error): void {
    const p = this.last ?? { documentsLoaded: 0, totalDocuments: 0, bytesLoaded: 0, totalBytes: 0, taskState: "Error" as const };
    this.last = { ...p, taskState: "Error" };
    for (const o of this.observers) o.next?.(this.last);
    this.failure = e;
    for (const o of this.observers) o.error?.(e);
    this.reject(e);
  }
}

const tsMs = (t: { seconds: number; nanoseconds: number }) => t.seconds * 1000 + t.nanoseconds / 1e6;

/**
 * Load a bundle (from firebase-admin's or Cinder admin's bundle().build()) into the local cache. Its documents
 * then serve getDocFromCache / getDocsFromCache and listeners, and its named queries are found by namedQuery(),
 * offline too. A bundle whose id was already loaded with a create time at least as new is skipped.
 */
export function loadBundle(firestore: Firestore, bundleData: ReadableStream<Uint8Array> | ArrayBuffer | string): LoadBundleTask {
  if (!(firestore instanceof Firestore)) throw invalidArgument("loadBundle() requires a Firestore instance");
  const task = new LoadBundleTask();
  const c = firestore._c;
  const makeRef = (p: string) => new DocumentReference(firestore, p, null);
  (async () => {
    let meta: BundleMetadata | null = null;
    const docs: { path: string; exists: boolean; data?: DocData; queries: string[] }[] = [];
    const queries: { name: string; state: QueryState; readTimeMs: number }[] = [];
    let pendingMeta: ReturnType<typeof parseDocumentMetadata> | null = null;
    const pushDoc = (d: (typeof docs)[number], bytes: number) => {
      docs.push(d);
      task._progress({ documentsLoaded: docs.length, totalDocuments: meta!.totalDocuments, bytesLoaded: bytes, totalBytes: meta!.totalBytes, taskState: "Running" });
    };
    let bytes = 0;
    for await (const el of readBundle(bundleData)) {
      bytes = el.bytesLoaded;
      if (!meta) {
        if (el.kind !== "metadata") throw new FirestoreError("invalid-argument", "Invalid bundle: the first element must be the bundle metadata");
        meta = parseMetadata(el.json);
        if (meta.version !== 1) throw new FirestoreError("invalid-argument", `Unsupported bundle version ${meta.version}`);
        if (c.bundleLoaded(meta.id, tsMs(meta.createTime))) {
          task._complete({ documentsLoaded: meta.totalDocuments, totalDocuments: meta.totalDocuments, bytesLoaded: meta.totalBytes, totalBytes: meta.totalBytes, taskState: "Success" });
          return;
        }
        task._progress({ documentsLoaded: 0, totalDocuments: meta.totalDocuments, bytesLoaded: bytes, totalBytes: meta.totalBytes, taskState: "Running" });
        continue;
      }
      if (el.kind === "metadata") throw new FirestoreError("invalid-argument", "Invalid bundle: more than one metadata element");
      if (el.kind === "namedQuery") {
        queries.push({ name: String(el.json.name), state: bundledQueryToState(el.json.bundledQuery, makeRef), readTimeMs: tsMs(bundleTimestamp(el.json.readTime)) });
      } else if (el.kind === "documentMetadata") {
        if (pendingMeta) throw new FirestoreError("invalid-argument", "Invalid bundle: document metadata without its document");
        const m = parseDocumentMetadata(el.json);
        if (m.exists) pendingMeta = m;
        else pushDoc({ path: m.path, exists: false, queries: m.queries }, bytes);
      } else {
        const name = String(el.json.name ?? "");
        if (!pendingMeta || !name.endsWith("/documents/" + pendingMeta.path)) throw new FirestoreError("invalid-argument", "Invalid bundle: a document must follow its metadata");
        pushDoc({ path: pendingMeta.path, exists: true, data: fromBundleFields(el.json.fields, makeRef), queries: pendingMeta.queries }, bytes);
        pendingMeta = null;
      }
    }
    if (!meta) throw new FirestoreError("invalid-argument", "Invalid bundle: it is empty");
    if (pendingMeta) throw new FirestoreError("invalid-argument", "Invalid bundle: document metadata without its document");
    if (docs.length !== meta.totalDocuments) {
      throw new FirestoreError("invalid-argument", `Invalid bundle: expected ${meta.totalDocuments} documents, found ${docs.length}`);
    }
    c.applyBundle(meta.id, tsMs(meta.createTime), docs, queries);
    task._complete({ documentsLoaded: docs.length, totalDocuments: meta.totalDocuments, bytesLoaded: bytes, totalBytes: meta.totalBytes, taskState: "Success" });
  })().catch((e) => task._fail(e instanceof FirestoreError ? e : new FirestoreError("internal", String(e?.message ?? e))));
  return task;
}

/** The query a loaded bundle saved under `name`, or null. */
export async function namedQuery(firestore: Firestore, name: string): Promise<Query | null> {
  if (!(firestore instanceof Firestore)) throw invalidArgument("namedQuery() requires a Firestore instance");
  const state = firestore._c.namedQuery(name);
  return state ? new Query(firestore, null, state) : null;
}

// ---------------------------------------------------------------------------
// Persistent cache indexes and logging
// ---------------------------------------------------------------------------

/**
 * Firebase builds IndexedDB indexes so cached queries run fast offline. Cinder runs cached queries in memory
 * over the cached documents, which needs no index, so these calls are accepted and change nothing.
 */
export class PersistentCacheIndexManager {
  readonly type = "PersistentCacheIndexManager" as const;
  /** @internal */
  constructor(readonly _firestore: Firestore) {}
}

const indexManagers = new WeakMap<Firestore, PersistentCacheIndexManager>();

/** The index manager of a Firestore instance with a persistent cache, or null (memory cache). */
export function persistentCacheIndexManager(firestore: Firestore): PersistentCacheIndexManager | null {
  if (!firestore._persistence()) return null;
  let m = indexManagers.get(firestore);
  if (!m) indexManagers.set(firestore, (m = new PersistentCacheIndexManager(firestore)));
  return m;
}

export function enablePersistentCacheIndexAutoCreation(_indexManager: PersistentCacheIndexManager): void {}
export function disablePersistentCacheIndexAutoCreation(_indexManager: PersistentCacheIndexManager): void {}
export function deleteAllPersistentCacheIndexes(_indexManager: PersistentCacheIndexManager): void {}

export interface IndexField {
  readonly fieldPath: string;
  readonly order?: "ASCENDING" | "DESCENDING";
  readonly arrayConfig?: "CONTAINS";
  readonly [key: string]: unknown;
}
export interface Index {
  readonly collectionGroup: string;
  readonly fields?: IndexField[];
  readonly [key: string]: unknown;
}
export interface IndexConfiguration {
  readonly indexes?: Index[];
  readonly [key: string]: unknown;
}

/**
 * @deprecated As in firebase: use persistentCacheIndexManager. The configuration is validated (a string must be
 * JSON in firestore.indexes.json form) and otherwise needs nothing: cached queries need no index in Cinder.
 */
export async function setIndexConfiguration(firestore: Firestore, configuration: IndexConfiguration | string): Promise<void> {
  if (!(firestore instanceof Firestore)) throw invalidArgument("setIndexConfiguration() requires a Firestore instance");
  let cfg: unknown = configuration;
  if (typeof configuration === "string") {
    try {
      cfg = JSON.parse(configuration);
    } catch (e) {
      throw new FirestoreError("invalid-argument", `Failed to parse JSON: ${(e as Error).message}`);
    }
  }
  const idx = (cfg as IndexConfiguration)?.indexes;
  if (idx !== undefined && !Array.isArray(idx)) throw new FirestoreError("invalid-argument", "indexes must be an array");
  for (const i of idx ?? []) {
    if (typeof i?.collectionGroup !== "string") throw new FirestoreError("invalid-argument", "Missing string value for: collectionGroup");
    for (const f of i.fields ?? []) {
      if (typeof f?.fieldPath !== "string") throw new FirestoreError("invalid-argument", "Missing string value for: fieldPath");
    }
  }
}

export { setLogLevel } from "./log";
export type { LogLevel } from "./log";
