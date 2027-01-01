// @cinderdb/admin: a firebase-admin/firestore compatible facade over @cinderdb/core.
// Same exported names and method shapes as the parts of firebase-admin/firestore the codebase uses,
// so call sites keep working when the import is aliased here.
//
// Configuration: CINDER_DATABASE_URL (env) or configureDocstore({ pool | connectionString, databases }).
// Each Firestore databaseId maps to its own Postgres schema ('(default)' -> public,
// 'eu-data' -> docstore_eu_data) or to its own connection via configureDocstore({ databases }).
// Without Postgres access (e.g. serverless functions), set CINDER_REMOTE_URL + CINDER_SERVER_TOKEN or
// configureDocstore({ remote: { url, serverKey } }) to use the docstore HTTP API (rest/remote-store.ts).
// A server that owns only some databases sets CINDER_LOCAL_DATABASES (e.g. "eu-data") and
// CINDER_REMOTE_<DB>_URL for each of the others (e.g. CINDER_REMOTE_DEFAULT_URL); see @cinderdb/core routing.ts.
//
// Optional hooks (configureDocstore({ hooks }) or setDocstoreHooks()): `readTransform` post-processes decoded
// document data (for example to decrypt fields you encrypted before writing), `trace` wraps every read and write
// (for example to record spans in your tracer).

import pg from "pg";
import { Readable } from "node:stream";
import { RemoteDocStore, remoteDocStoreFromEnv } from "@cinderdb/rest/remote-store";
import { type BundleDocument, type BundleFilter, type BundleNamedQuery, encodeBundle } from "./bundle";
import { cinderEnv } from "@cinderdb/core/routing";
import {
  DocRecord,
  DocStore,
  DocstoreError,
  FieldTransform,
  GeoPoint,
  REF_PATH,
  Timestamp,
  Transaction as CoreTransaction,
  VectorValue,
  WriteOp,
  autoId,
  canonicalFieldPath,
  compareValues,
  decodeData,
  decodeValue,
  ensureSchema as coreEnsureSchema,
  createCompositeIndexes as coreCreateCompositeIndexes,
  getField,
  encodeValue,
  nameKeyExpr,
  storedSegments,
  normalizeQuery,
  parseFieldPath,
  schemaForDatabaseId,
  splitPath,
  type DecodeOptions,
  type Encoded,
  type Filter as CoreFilter,
  type FieldFilterOp,
  type FirestoreIndexesJson,
  type QuerySpec,
  type TimeValue,
  databaseEnvSuffix,
  localDatabasesFromEnv,
  DOUBLE_SUMS,
  aggregateInMemory,
  aggregateRequiredFields,
  type AggregateResult,
  type AggregateSpec as CoreAggregateSpec,
  type ExplainMetricsData,
  type VectorSearch,
  rankNearest,
  rowUpdateTimeSql,
  validateVectorSearch,
} from "@cinderdb/core";
import {
  closeRealtime,
  onDocumentSnapshot as rtOnDocumentSnapshot,
  onQuerySnapshot as rtOnQuerySnapshot,
  registerAdminSnapshotFactories,
  setRealtimeConnectionResolver,
} from "@cinderdb/realtime/admin-onsnapshot";

export { Timestamp, GeoPoint, VectorValue };

// ---------- errors ----------

const GRPC_NAMES: Record<string, string> = {
  "invalid-argument": "INVALID_ARGUMENT",
  "not-found": "NOT_FOUND",
  "already-exists": "ALREADY_EXISTS",
  "failed-precondition": "FAILED_PRECONDITION",
  aborted: "ABORTED",
  "permission-denied": "PERMISSION_DENIED",
  internal: "INTERNAL",
  unavailable: "UNAVAILABLE",
  unimplemented: "UNIMPLEMENTED",
  "resource-exhausted": "RESOURCE_EXHAUSTED",
  "deadline-exceeded": "DEADLINE_EXCEEDED",
  unauthenticated: "UNAUTHENTICATED",
  cancelled: "CANCELLED",
  unknown: "UNKNOWN",
  "out-of-range": "OUT_OF_RANGE",
  "data-loss": "DATA_LOSS",
};

/**
 * Error shaped like firebase-admin's server errors: numeric gRPC `code` (6 = ALREADY_EXISTS,
 * 5 = NOT_FOUND, ...), `details`, and a message prefixed "6 ALREADY_EXISTS: ...".
 */
export class FirestoreAdminError extends Error {
  code: number;
  details: string;
  /** Firestore string code ('already-exists'). */
  firestoreCode: string;
  constructor(e: DocstoreError) {
    const name = GRPC_NAMES[e.code] ?? "UNKNOWN";
    super(`${e.grpcCode} ${name}: ${e.message}`);
    this.name = "Error";
    this.code = e.grpcCode;
    this.details = e.message;
    this.firestoreCode = e.code;
  }
}

function adminError(e: unknown): unknown {
  if (e instanceof DocstoreError) {
    // Client-side argument validation in firebase-admin throws plain Errors without a code.
    if (!e.serverSide) {
      const err = new Error(e.message);
      return err;
    }
    return new FirestoreAdminError(e);
  }
  return e;
}

async function wrap<T>(p: Promise<T>, k?: string, d?: () => string): Promise<T> {
  try {
    // With a `trace` hook the read or write is reported to it; otherwise free.
    const trace = hooks.trace;
    return await (k && trace ? trace(k, d ?? (() => ""), p) : p);
  } catch (e) {
    throw adminError(e);
  }
}

/** Trace label for a database operation: "<db>[@remote]:<path>". Never values. */
function dbLabel(fs: { databaseId?: string; _storeInstance?: unknown }, path: string): string {
  const remote = fs._storeInstance instanceof RemoteDocStore ? "@remote" : "";
  return `${fs.databaseId ?? "(default)"}${remote}:${path}`;
}

function filterFields(fs: CoreFilter[] | undefined, out: string[] = []): string[] {
  for (const f of fs ?? []) {
    const c = f as { filters?: CoreFilter[]; field?: string; op?: string };
    if (Array.isArray(c.filters)) filterFields(c.filters, out);
    else out.push(`${c.field}${c.op}`);
  }
  return out;
}

function specLabel(spec: QuerySpec): string {
  const coll = spec.collectionId ? `${spec.parent ? spec.parent + "/" : ""}${spec.allDescendants ? "**/" : ""}${spec.collectionId}` : spec.parent;
  const w = filterFields(spec.where);
  const o = (spec.orderBy ?? []).map((x) => `${x.field} ${x.dir}`);
  return `${coll}${w.length ? " where " + w.join(",") : ""}${o.length ? " order " + o.join(",") : ""}${spec.limit ? " limit " + spec.limit : ""}`;
}

function sync<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw adminError(e);
  }
}

// ---------- hooks ----------

export interface DocstoreHooks {
  /**
   * Post-process decoded document data before data() / get() return it (for example, decrypt fields that your
   * code encrypted before writing). Must be synchronous and must not mutate `data` in place for shared values.
   * `get(field)` calls it with an object holding just that top-level field.
   */
  readTransform?(path: string, data: Record<string, unknown>): Record<string, unknown>;
  /**
   * Wrap a read or write, e.g. to record a tracing span. `op` is "db.get", "db.set", "db.query", ...;
   * `label()` returns "<db>[@remote]:<path or query shape>" and never contains field values.
   * Must return a promise that settles like `run`.
   */
  trace?<T>(op: string, label: () => string, run: Promise<T>): Promise<T>;
}

let hooks: DocstoreHooks = {};

/** Install (or with `{}` remove) the optional hooks. Also settable via configureDocstore({ hooks }). */
export function setDocstoreHooks(h: DocstoreHooks | null | undefined): void {
  hooks = { ...(h ?? {}) };
}

function readTransform(path: string, data: Record<string, unknown>): Record<string, unknown> {
  return hooks.readTransform ? hooks.readTransform(path, data) : data;
}

// ---------- configuration ----------

export interface DatabaseConfig {
  pool?: pg.Pool;
  connectionString?: string;
  /** Postgres schema for this databaseId (default derived from the id). */
  schema?: string;
}

export interface DocstoreConfig {
  pool?: pg.Pool;
  connectionString?: string;
  /** Use the docstore HTTP API instead of Postgres (servers that cannot reach the database). */
  remote?: { url: string; serverKey: string; basePath?: string };
  /** Per-databaseId overrides ('(default)', 'eu-data', ...). */
  databases?: Record<string, DatabaseConfig>;
  /** Pool size when docstore creates the pool. */
  max?: number;
  /** Optional hooks (see DocstoreHooks). */
  hooks?: DocstoreHooks;
}

let config: DocstoreConfig | null = null;
const ownedPools = new Map<string, pg.Pool>();
const instances = new Map<string, Firestore>();

/** Configure connections explicitly (instead of CINDER_DATABASE_URL). Resets cached instances. */
export function configureDocstore(c: DocstoreConfig): void {
  config = c;
  if (c.hooks) setDocstoreHooks(c.hooks);
  instances.clear();
}

function poolFor(connectionString: string, max?: number): pg.Pool {
  let p = ownedPools.get(connectionString);
  if (!p) {
    // allowExitOnIdle: a script that is done exits at once, as with firebase-admin, instead of waiting for idle
    // connections to time out. Servers and live listeners keep the process up on their own.
    p = new pg.Pool({ connectionString, max: max ?? Number(cinderEnv().DOCSTORE_POOL_MAX || 20), allowExitOnIdle: true });
    p.on("error", () => {
      // Idle client errors (server restart) must not crash the process; the pool replaces the client.
    });
    ownedPools.set(connectionString, p);
  }
  return p;
}

function resolveDatabase(databaseId: string): { pool: pg.Pool; schema: string } {
  const per = config?.databases?.[databaseId];
  const envKey = "DOCSTORE_DATABASE_URL_" + databaseId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const schema = per?.schema ?? schemaForDatabaseId(databaseId);
  if (per?.pool) return { pool: per.pool, schema };
  if (per?.connectionString) return { pool: poolFor(per.connectionString, config?.max), schema };
  const perDb = cinderEnv()[envKey];
  if (perDb && databaseId !== "(default)") return { pool: poolFor(perDb, config?.max), schema };
  if (config?.pool) return { pool: config.pool, schema };
  const url = config?.connectionString ?? cinderEnv().DOCSTORE_DATABASE_URL;
  if (!url) {
    throw new Error("docstore: no database configured. Set CINDER_DATABASE_URL or call configureDocstore({ pool }).");
  }
  return { pool: poolFor(url, config?.max), schema };
}

/** Remote (HTTP) store when configured and no Postgres connection is configured for this database. */
function remoteStoreFor(databaseId: string, ignoreUndefinedProperties: boolean): RemoteDocStore | null {
  const per = config?.databases?.[databaseId];
  if (per?.pool || per?.connectionString) return null;
  if (config?.remote) {
    return new RemoteDocStore({
      baseUrl: config.remote.url,
      serverKey: config.remote.serverKey,
      basePath: config.remote.basePath,
      databaseId,
      ignoreUndefinedProperties,
    });
  }
  // A server that owns only some databases (DOCSTORE_LOCAL_DATABASES) reaches the others at their owner,
  // never through its own Postgres. Unset: every database is local, as before (rest/routing.ts).
  const local = localDatabasesFromEnv();
  if (local) {
    if (local.has(databaseId)) return null;
    const remote = remoteDocStoreFromEnv(databaseId, { ignoreUndefinedProperties }, cinderEnv(), { generic: false });
    if (!remote) {
      throw new Error(
        `docstore: database ${databaseId} is not local here (CINDER_LOCAL_DATABASES=${[...local].join(",")}) ` +
          `and CINDER_REMOTE_${databaseEnvSuffix(databaseId)}_URL is not set`
      );
    }
    return remote;
  }
  if (config?.pool || config?.connectionString || cinderEnv().DOCSTORE_DATABASE_URL) return null;
  return remoteDocStoreFromEnv(databaseId, { ignoreUndefinedProperties });
}

// ---------- realtime hook (implemented by workstream C) ----------

export interface RealtimeProvider {
  onDocumentSnapshot(
    ref: DocumentReference<any>,
    onNext: (snap: DocumentSnapshot<any>) => void,
    onError?: (err: Error) => void
  ): () => void;
  onQuerySnapshot(query: Query<any>, onNext: (snap: QuerySnapshot<any>) => void, onError?: (err: Error) => void): () => void;
}

let realtime: RealtimeProvider | null = null;

/** Override the realtime implementation (tests). Default: realtime/admin-onsnapshot (workstream C). */
export function setRealtimeProvider(p: RealtimeProvider | null): void {
  realtime = p;
}

/** onSnapshot({ next, error }) form, as in firebase-admin. */
export interface SnapshotObserver<S> {
  next: (snapshot: S) => void;
  error?: (error: Error) => void;
  complete?: () => void;
}

function onSnapshotArgs(args: any[]): { next: (s: any) => void; error?: (e: Error) => void } {
  const [a, b] = args;
  if (typeof a === "function") return { next: a, error: b };
  if (a && typeof a === "object" && typeof a.next === "function") return { next: a.next.bind(a), error: a.error?.bind(a) };
  throw new Error("onSnapshot expects an onNext callback");
}

// ---------- FieldPath / FieldValue / Filter / AggregateField ----------

const FORBIDDEN_FIELD_CHARS = /[~*/[\]]/;

export class FieldPath {
  readonly segments: string[];

  constructor(...segments: string[]) {
    if (segments.length === 0) throw new Error("Function \"FieldPath()\" requires at least 1 argument.");
    for (const s of segments) {
      if (typeof s !== "string" || s === "") throw new Error(`Element at index ${segments.indexOf(s)} should not be an empty string.`);
    }
    this.segments = segments;
  }

  static documentId(): FieldPath {
    return DOCUMENT_ID_PATH;
  }

  /** Canonical string (`a.b`, backticks for special segments). */
  get formattedName(): string {
    return canonicalFieldPath(this.segments);
  }

  toString(): string {
    return this.formattedName;
  }

  isEqual(other: unknown): boolean {
    return other instanceof FieldPath && other.segments.length === this.segments.length && other.segments.every((s, i) => s === this.segments[i]);
  }
}

const DOCUMENT_ID_PATH = new FieldPath("__name__");

/** A string field path as firebase-admin reads it: split on dots, no escaping. */
function fieldSegments(field: string | FieldPath): string[] {
  if (field instanceof FieldPath) return field.segments;
  if (typeof field !== "string" || field === "") {
    throw new Error(`Value for argument "fieldPath" is not a valid field path. Paths can only be specified as strings or via a FieldPath object.`);
  }
  if (field === "__name__") return ["__name__"];
  if (FORBIDDEN_FIELD_CHARS.test(field)) {
    throw new Error(`Value for argument "fieldPath" is not a valid field path. Paths can't be empty and must not contain "*~/[]".`);
  }
  const segs = field.split(".");
  if (segs.some((s) => s === "")) {
    throw new Error(`Value for argument "fieldPath" is not a valid field path. Paths must not start or end with "." or contain "..".`);
  }
  return segs;
}

function canonical(field: string | FieldPath): string {
  return canonicalFieldPath(fieldSegments(field));
}

export class FieldValue extends FieldTransform {
  private constructor(kind: FieldTransform["kind"], operand?: unknown) {
    super(kind, operand);
  }

  static delete(): FieldValue {
    return new FieldValue("delete");
  }

  static serverTimestamp(): FieldValue {
    return new FieldValue("serverTimestamp");
  }

  static increment(n: number): FieldValue {
    if (typeof n !== "number") throw new Error(`Value for argument "n" is not a valid number.`);
    return new FieldValue("increment", n);
  }

  static arrayUnion(...elements: unknown[]): FieldValue {
    return new FieldValue("arrayUnion", elements);
  }

  static arrayRemove(...elements: unknown[]): FieldValue {
    return new FieldValue("arrayRemove", elements);
  }

  static vector(values?: number[]): VectorValue {
    return new VectorValue(values ?? []);
  }
}

type WhereOp = FieldFilterOp;

export abstract class Filter {
  static where(fieldPath: string | FieldPath, opStr: WhereOp, value: unknown): Filter {
    return new UnaryFilter(fieldPath, opStr, value);
  }

  static and(...filters: Filter[]): Filter {
    return new CompositeFilter("and", filters);
  }

  static or(...filters: Filter[]): Filter {
    return new CompositeFilter("or", filters);
  }

  /** @internal */
  abstract _toCore(): CoreFilter;
}

class UnaryFilter extends Filter {
  constructor(
    private readonly field: string | FieldPath,
    private readonly op: WhereOp,
    private readonly value: unknown
  ) {
    super();
  }

  _toCore(): CoreFilter {
    return { field: canonical(this.field), op: this.op, value: encodeFilterValue(this.op, this.value) };
  }
}

class CompositeFilter extends Filter {
  constructor(
    private readonly op: "and" | "or",
    private readonly filters: Filter[]
  ) {
    super();
  }

  _toCore(): CoreFilter {
    return { op: this.op, filters: this.filters.map((f) => f._toCore()) };
  }
}

export class AggregateField<T = unknown> {
  private constructor(
    readonly aggregateType: "count" | "sum" | "avg",
    readonly _field?: string
  ) {}

  /** Type marker only. */
  declare readonly _t?: T;

  static count(): AggregateField<number> {
    return new AggregateField("count");
  }

  static sum(field: string | FieldPath): AggregateField<number> {
    return new AggregateField("sum", canonical(field));
  }

  static average(field: string | FieldPath): AggregateField<number | null> {
    return new AggregateField("avg", canonical(field));
  }

  isEqual(other: unknown): boolean {
    return other instanceof AggregateField && other.aggregateType === this.aggregateType && other._field === this._field;
  }
}

// ---------- value encoding for query specs ----------

/** JS value -> stored encoding (query specs carry stored values, see docs/PROTOCOL.md). */
function encodeJs(v: unknown): unknown {
  if (v instanceof DocumentSnapshot) return v;
  return encodeValue(v, { mode: "js" });
}

function encodeFilterValue(op: WhereOp, v: unknown): unknown {
  if ((op === "in" || op === "not-in" || op === "array-contains-any") && Array.isArray(v)) return v.map(encodeJs);
  return encodeJs(v);
}

// ---------- converters ----------

export interface FirestoreDataConverter<T> {
  toFirestore(modelObject: T, options?: SetOptions): DocumentData;
  fromFirestore(snapshot: QueryDocumentSnapshot<DocumentData>): T;
}

export type DocumentData = { [field: string]: any };
export type SetOptions = { merge?: boolean; mergeFields?: Array<string | FieldPath> };
export type Precondition = { exists?: boolean; lastUpdateTime?: Timestamp };
export type WhereFilterOp = WhereOp;
export type OrderByDirection = "asc" | "desc";
export type UpdateData<T = DocumentData> = { [k: string]: any } & Partial<T>;
export type ReadOptions = { fieldMask?: Array<string | FieldPath> };

// ---------- time helpers ----------

function toTimestamp(t: TimeValue): Timestamp {
  return new Timestamp(t.seconds, t.nanos);
}

function nowTimestamp(): Timestamp {
  return Timestamp.now();
}

function corePrecondition(p?: Precondition) {
  if (!p) return undefined;
  return {
    exists: p.exists,
    lastUpdateTime: p.lastUpdateTime ? { seconds: p.lastUpdateTime.seconds, nanos: p.lastUpdateTime.nanoseconds } : undefined,
  };
}

// ---------- write data helpers ----------

function setOp(path: string, data: unknown, options?: SetOptions): WriteOp {
  if (options && options.merge !== undefined && options.mergeFields !== undefined) {
    throw new Error(`Value for argument "options" is not a valid set() options argument. You cannot specify both "merge" and "mergeFields".`);
  }
  let merge: boolean | string[] | undefined;
  if (options?.mergeFields) merge = options.mergeFields.map((f) => canonical(f));
  else if (options?.merge) merge = true;
  return { op: "set", path, data: data as Record<string, unknown>, merge };
}

/** update(data) / update(field, value, ...moreFieldsAndValues[, precondition]) -> core op. */
function updateOp(path: string, args: unknown[]): WriteOp {
  const [first, ...rest] = args;
  const data: Record<string, unknown> = {};
  let precondition: Precondition | undefined;
  if (typeof first === "string" || first instanceof FieldPath) {
    let pairs = [first, ...rest];
    if (pairs.length % 2 === 1) {
      precondition = pairs[pairs.length - 1] as Precondition;
      pairs = pairs.slice(0, -1);
    }
    for (let i = 0; i < pairs.length; i += 2) {
      const key = canonical(pairs[i] as string | FieldPath);
      if (Object.prototype.hasOwnProperty.call(data, key)) throw new Error(`Field "${key}" was specified multiple times.`);
      data[key] = pairs[i + 1];
    }
  } else {
    if (typeof first !== "object" || first === null || Array.isArray(first)) {
      throw new Error(`Value for argument "dataOrField" is not a valid Firestore document. Input is not a plain JavaScript object.`);
    }
    precondition = rest[0] as Precondition | undefined;
    for (const k of Object.keys(first)) data[canonical(k)] = (first as any)[k];
  }
  return { op: "update", path, data, precondition: corePrecondition(precondition) };
}

// ---------- Firestore ----------

export interface Settings {
  ignoreUndefinedProperties?: boolean;
  /**
   * Return every integer as a BigInt, as firebase-admin does. Default false: integers are numbers, and one beyond
   * 2^53 is rounded to the nearest double. BigInts can be written either way.
   */
  useBigInt?: boolean;
  databaseId?: string;
  pool?: pg.Pool;
  connectionString?: string;
  schema?: string;
  /** Project id in resource names (bundles). Default: GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT / FIREBASE_PROJECT_ID, else "cinder". */
  projectId?: string;
  [k: string]: unknown;
}

export class Firestore {
  private _settings: Settings;
  private _storeInstance: DocStore | null = null;
  readonly databaseId: string;

  constructor(settings: Settings = {}) {
    this._settings = { ...settings };
    this.databaseId = settings.databaseId ?? "(default)";
  }

  settings(s: Settings): void {
    if (this._storeInstance && s.ignoreUndefinedProperties !== this._settings.ignoreUndefinedProperties) {
      // firebase-admin throws once the client is initialised; we apply the change instead.
      this._storeInstance = null;
    }
    this._settings = { ...this._settings, ...s };
  }

  /** @internal */
  get _useBigInt(): boolean {
    return this._settings.useBigInt === true;
  }

  /** @internal */
  get _store(): DocStore {
    if (!this._storeInstance) {
      const s = this._settings;
      const remote = s.pool || s.connectionString ? null : remoteStoreFor(this.databaseId, !!s.ignoreUndefinedProperties);
      if (remote) {
        // Same method surface as DocStore for everything admin/ calls (see rest/remote-store.ts).
        this._storeInstance = remote as unknown as DocStore;
        return this._storeInstance;
      }
      let pool: pg.Pool;
      let schema: string;
      if (s.pool || s.connectionString) {
        pool = s.pool ?? poolFor(s.connectionString!);
        schema = s.schema ?? schemaForDatabaseId(this.databaseId);
      } else {
        ({ pool, schema } = resolveDatabase(this.databaseId));
        if (s.schema) schema = s.schema;
      }
      this._storeInstance = new DocStore(pool, { schema, ignoreUndefinedProperties: !!s.ignoreUndefinedProperties, inputMode: "js" });
    }
    return this._storeInstance;
  }

  /** Create the docstore table, indexes and functions for this database (idempotent). */
  ensureSchema(): Promise<void> {
    return this._store.ensureSchema();
  }

  createCompositeIndexes(json: FirestoreIndexesJson | string, opts: { concurrently?: boolean } = {}) {
    return coreCreateCompositeIndexes(this._store.pool, json, { schema: this._store.schema, ...opts });
  }

  collection(collectionPath: string): CollectionReference {
    const p = sync(() => {
      if (typeof collectionPath !== "string" || collectionPath === "") throw new Error(`Value for argument "collectionPath" is not a valid resource path. Path must be a non-empty string.`);
      const segs = splitPath(collectionPath);
      if (segs.length % 2 !== 1) {
        throw new Error(`Value for argument "collectionPath" must point to a collection, but was "${collectionPath}". Your path does not contain an odd number of components.`);
      }
      return segs.join("/");
    });
    return new CollectionReference(this, p);
  }

  doc(documentPath: string): DocumentReference {
    const p = sync(() => {
      if (typeof documentPath !== "string" || documentPath === "") throw new Error(`Value for argument "documentPath" is not a valid resource path. Path must be a non-empty string.`);
      const segs = splitPath(documentPath);
      if (segs.length % 2 !== 0) {
        throw new Error(`Value for argument "documentPath" must point to a document, but was "${documentPath}". Your path does not contain an even number of components.`);
      }
      return segs.join("/");
    });
    return new DocumentReference(this, p);
  }

  collectionGroup(collectionId: string): CollectionGroup {
    if (typeof collectionId !== "string" || collectionId.includes("/")) {
      throw new Error(`Invalid collectionId '${collectionId}'. Collection IDs must not contain '/'.`);
    }
    return new CollectionGroup(this, collectionId);
  }

  batch(): WriteBatch {
    return new WriteBatch(this);
  }

  /** A bundle builder (firebase-admin's Firestore.bundle()); the id defaults to a random one. */
  bundle(name?: string): BundleBuilder {
    if (name !== undefined && typeof name !== "string") throw new Error(`Value for argument "bundleId" is not a valid string.`);
    return new BundleBuilder(this, name ?? autoId());
  }

  /** @internal Project id in resource names (bundles): settings.projectId, then the usual environment variables. */
  get _projectId(): string {
    const p = this._settings.projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT ?? process.env.FIREBASE_PROJECT_ID;
    return typeof p === "string" && p ? p : "cinder";
  }

  bulkWriter(_options?: unknown): BulkWriter {
    return new BulkWriter(this);
  }

  async runTransaction<T>(updateFunction: (transaction: Transaction) => Promise<T>, transactionOptions?: { maxAttempts?: number; readOnly?: boolean; readTime?: Timestamp }): Promise<T> {
    if (typeof updateFunction !== "function") throw new Error(`Value for argument "updateFunction" is not a valid function.`);
    return wrap(
      this._store.runTransaction((tx) => updateFunction(new Transaction(this, tx)), {
        maxAttempts: transactionOptions?.maxAttempts,
        readOnly: transactionOptions?.readOnly,
      })
    );
  }

  async getAll(...args: Array<DocumentReference<any> | ReadOptions>): Promise<DocumentSnapshot<any>[]> {
    const { refs, fieldMask } = splitGetAllArgs(args);
    const readTime = nowTimestamp();
    const recs = await wrap(this._store.getAll(refs.map((r) => r.path)), "db.getAll", () => dbLabel(this as any, refs.map((r) => r.path).join(",")));
    return refs.map((r, i) => makeSnapshot(r, recs[i], readTime, fieldMask));
  }

  async listCollections(): Promise<CollectionReference[]> {
    const ids = await wrap(this._store.listCollectionIds(""));
    return ids.map((id) => new CollectionReference(this, id));
  }

  /** Delete a document or collection and everything beneath it. */
  async recursiveDelete(ref: DocumentReference<any> | CollectionReference<any>): Promise<void> {
    const store = this._store;
    const prefix = ref.path + "/";
    const S = `"${store.schema.replace(/"/g, '""')}"`;
    await wrap(
      store.pool.query(
        // Commit times, like every other write (@cinderdb/core store.ts "Update times"): listeners rely on them.
        `update ${S}.docstore_docs t set deleted = true, data = '{}'::jsonb, version = nextval('${S.replace(/'/g, "''")}.docstore_version_seq'), update_time = ${rowUpdateTimeSql("c.ts")} ` +
          `from (select ${S}.docstore_commit_ts() as ts) c where not t.deleted and (t.path = $1 or t.path like $2)`,
        [ref.path, prefix.replace(/[\\%_]/g, (m) => "\\" + m) + "%"]
      )
    );
  }

  async terminate(): Promise<void> {
    // Pools are shared per connection string; they are closed by closeDocstore().
  }

  toJSON(): object {
    return { databaseId: this.databaseId };
  }
}

function splitGetAllArgs(args: any[]): { refs: DocumentReference<any>[]; fieldMask?: string[] } {
  let fieldMask: string[] | undefined;
  const refs: DocumentReference<any>[] = [];
  for (const a of args) {
    if (a instanceof DocumentReference) refs.push(a);
    else if (a && typeof a === "object" && Array.isArray(a.fieldMask)) fieldMask = a.fieldMask.map((f: any) => canonical(f));
    else if (a !== undefined) throw new Error(`Element at index ${args.indexOf(a)} is not a valid DocumentReference.`);
  }
  if (refs.length === 0) throw new Error(`Function "getAll()" requires at least 1 argument.`);
  return { refs, fieldMask };
}

/** Close the pools docstore created (tests, shutdown). */
export async function closeDocstore(): Promise<void> {
  await closeRealtime();
  const pools = [...ownedPools.values()];
  ownedPools.clear();
  instances.clear();
  await Promise.allSettled(pools.map((p) => p.end()));
}

// ---------- references ----------

export class DocumentReference<T = DocumentData> {
  readonly [REF_PATH]: string;

  constructor(
    readonly firestore: Firestore,
    readonly path: string,
    /** @internal */ readonly _converter: FirestoreDataConverter<T> | null = null
  ) {
    this[REF_PATH] = path;
  }

  get id(): string {
    const segs = this.path.split("/");
    return segs[segs.length - 1];
  }

  get parent(): CollectionReference<T> {
    return new CollectionReference<T>(this.firestore, this.path.split("/").slice(0, -1).join("/"), this._converter);
  }

  collection(collectionPath: string): CollectionReference {
    const segs = splitPath(collectionPath);
    if (segs.length % 2 !== 1) {
      throw new Error(`Value for argument "collectionPath" must point to a collection, but was "${collectionPath}". Your path does not contain an odd number of components.`);
    }
    return new CollectionReference(this.firestore, `${this.path}/${segs.join("/")}`);
  }

  async listCollections(): Promise<CollectionReference[]> {
    const ids = await wrap(this.firestore._store.listCollectionIds(this.path));
    return ids.map((id) => new CollectionReference(this.firestore, `${this.path}/${id}`));
  }

  async get(): Promise<DocumentSnapshot<T>> {
    const readTime = nowTimestamp();
    const rec = await wrap(this.firestore._store.get(this.path), "db.get", () => dbLabel(this.firestore as any, this.path));
    return makeSnapshot(this, rec, readTime);
  }

  async set(data: Partial<T> | T, options?: SetOptions): Promise<WriteResult> {
    const d = this._toFirestore(data, options);
    const r = await wrap(this.firestore._store.commit([sync(() => setOp(this.path, d, options))]), "db.set", () => dbLabel(this.firestore as any, this.path));
    return new WriteResult(toTimestamp(r.results[0].updateTime));
  }

  async create(data: T): Promise<WriteResult> {
    const d = this._toFirestore(data);
    const r = await wrap(this.firestore._store.commit([{ op: "create", path: this.path, data: d }]), "db.create", () => dbLabel(this.firestore as any, this.path));
    return new WriteResult(toTimestamp(r.results[0].updateTime));
  }

  async update(dataOrField: UpdateData<T> | string | FieldPath, ...preconditionOrValues: unknown[]): Promise<WriteResult> {
    const op = sync(() => updateOp(this.path, [dataOrField, ...preconditionOrValues]));
    const r = await wrap(this.firestore._store.commit([op]), "db.update", () => dbLabel(this.firestore as any, this.path));
    return new WriteResult(toTimestamp(r.results[0].updateTime));
  }

  async delete(precondition?: Precondition): Promise<WriteResult> {
    const r = await wrap(this.firestore._store.commit([{ op: "delete", path: this.path, precondition: corePrecondition(precondition) }]));
    return new WriteResult(toTimestamp(r.results[0].updateTime));
  }

  onSnapshot(onNext: (snapshot: DocumentSnapshot<T>) => void, onError?: (error: Error) => void): () => void;
  onSnapshot(observer: SnapshotObserver<DocumentSnapshot<T>>): () => void;
  onSnapshot(...args: any[]): () => void {
    const { next, error } = onSnapshotArgs(args);
    if (realtime) return realtime.onDocumentSnapshot(this, next, error);
    return rtOnDocumentSnapshot(this, next, error);
  }

  withConverter<U>(converter: FirestoreDataConverter<U> | null): DocumentReference<U> {
    return new DocumentReference<U>(this.firestore, this.path, converter);
  }

  isEqual(other: unknown): boolean {
    return other instanceof DocumentReference && other.firestore === this.firestore && other.path === this.path;
  }

  /** @internal */
  _toFirestore(data: unknown, options?: SetOptions): Record<string, unknown> {
    return this._converter ? (this._converter.toFirestore(data as T, options) as Record<string, unknown>) : (data as Record<string, unknown>);
  }

  toJSON(): object {
    return { path: this.path };
  }
}

// ---------- snapshots ----------

function decodeOpts(fs: Firestore): DecodeOptions {
  return {
    ref: (p) => new DocumentReference(fs, p),
    bytes: (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength),
    useBigInt: fs._useBigInt,
  };
}

function makeSnapshot<T>(ref: DocumentReference<T>, rec: DocRecord | null, readTime: Timestamp, fieldMask?: string[]): DocumentSnapshot<T> {
  if (!rec) return new DocumentSnapshot<T>(ref, null, readTime);
  let data = rec.data;
  if (fieldMask) {
    const out: Record<string, Encoded> = {};
    for (const f of fieldMask) {
      const segs = storedSegments(parseFieldPath(f));
      const v = getField(data as Encoded, segs);
      if (v === undefined) continue;
      let dst: any = out;
      for (let i = 0; i < segs.length - 1; i++) dst = dst[segs[i]] ??= {};
      dst[segs[segs.length - 1]] = v;
    }
    data = out;
  }
  return new QueryDocumentSnapshot<T>(ref, { ...rec, data }, readTime);
}

export class DocumentSnapshot<T = DocumentData> {
  constructor(
    readonly ref: DocumentReference<T>,
    /** @internal */ readonly _rec: DocRecord | null,
    readonly readTime: Timestamp
  ) {}

  get exists(): boolean {
    return this._rec !== null;
  }

  get id(): string {
    return this.ref.id;
  }

  get createTime(): Timestamp | undefined {
    return this._rec ? toTimestamp(this._rec.createTime) : undefined;
  }

  get updateTime(): Timestamp | undefined {
    return this._rec ? toTimestamp(this._rec.updateTime) : undefined;
  }

  /** @internal data() with every integer beyond 2^53 as a BigInt (@cinderdb/switch copies documents with it). */
  _exactData(): Record<string, unknown> | undefined {
    if (!this._rec) return undefined;
    const opts = decodeOpts(this.ref.firestore);
    return readTransform(this.ref.path, decodeData(this._rec.data, { ...opts, useBigInt: opts.useBigInt || "large" }) as Record<string, unknown>);
  }

  data(): T | undefined {
    if (!this._rec) return undefined;
    if (this.ref._converter) {
      const plain = new QueryDocumentSnapshot<DocumentData>(this.ref.withConverter(null) as any, this._rec, this.readTime);
      return this.ref._converter.fromFirestore(plain);
    }
    return readTransform(this.ref.path, decodeData(this._rec.data, decodeOpts(this.ref.firestore)) as Record<string, unknown>) as T;
  }

  get(fieldPath: string | FieldPath): any {
    if (!this._rec) return undefined;
    const segs = fieldSegments(fieldPath);
    const stored = storedSegments(segs);
    if (segs.length === 1 && segs[0] === "__name__") return this.ref;
    const v = getField(this._rec.data as Encoded, stored);
    const decoded = v === undefined ? undefined : decodeValue(v, decodeOpts(this.ref.firestore));
    // A readTransform hook sees top-level fields the same way data() does.
    if (segs.length === 1 && hooks.readTransform && decoded !== undefined) {
      return readTransform(this.ref.path, { [segs[0]!]: decoded })[segs[0]!];
    }
    return decoded;
  }

  /** @internal stored value of a field for cursors */
  _field(segs: string[]): Encoded | undefined {
    return this._rec ? getField(this._rec.data as Encoded, segs) : undefined;
  }

  isEqual(other: unknown): boolean {
    if (!(other instanceof DocumentSnapshot) || !this.ref.isEqual(other.ref)) return false;
    if (!this._rec || !other._rec) return this._rec === other._rec;
    return compareValues(this._rec.data as Encoded, other._rec.data as Encoded) === 0;
  }
}

export class QueryDocumentSnapshot<T = DocumentData> extends DocumentSnapshot<T> {
  get createTime(): Timestamp {
    return super.createTime!;
  }

  get updateTime(): Timestamp {
    return super.updateTime!;
  }

  data(): T {
    return super.data()!;
  }
}

export interface DocumentChange<T = DocumentData> {
  type: "added" | "removed" | "modified";
  doc: QueryDocumentSnapshot<T>;
  oldIndex: number;
  newIndex: number;
}

export class QuerySnapshot<T = DocumentData> {
  constructor(
    readonly query: Query<T>,
    readonly docs: QueryDocumentSnapshot<T>[],
    readonly readTime: Timestamp,
    private readonly _changes?: DocumentChange<T>[]
  ) {}

  get size(): number {
    return this.docs.length;
  }

  get empty(): boolean {
    return this.docs.length === 0;
  }

  forEach(callback: (result: QueryDocumentSnapshot<T>) => void, thisArg?: unknown): void {
    for (const d of this.docs) callback.call(thisArg, d);
  }

  docChanges(): DocumentChange<T>[] {
    if (this._changes) return this._changes;
    return this.docs.map((doc, i) => ({ type: "added" as const, doc, oldIndex: -1, newIndex: i }));
  }

  isEqual(other: unknown): boolean {
    return (
      other instanceof QuerySnapshot &&
      other.query.isEqual(this.query) &&
      other.docs.length === this.docs.length &&
      other.docs.every((d, i) => d.isEqual(this.docs[i]))
    );
  }
}

export class WriteResult {
  constructor(readonly writeTime: Timestamp) {}

  isEqual(other: unknown): boolean {
    return other instanceof WriteResult && other.writeTime.isEqual(this.writeTime);
  }
}

// ---------- queries ----------

interface QueryState {
  parent: string;
  collectionId?: string;
  allDescendants: boolean;
  where: CoreFilter[];
  orderBy: { field: string; dir: "asc" | "desc" }[];
  limit?: number;
  limitToLast?: number;
  offset?: number;
  startAt?: unknown[];
  startAfter?: unknown[];
  endAt?: unknown[];
  endBefore?: unknown[];
  select?: string[];
}

// ---------- explain ----------

export interface ExplainOptions {
  readonly analyze?: boolean;
}

/** Same shape as firebase-admin's ExplainMetrics (planSummary, executionStats or null). */
export type ExplainMetrics = ExplainMetricsData;

export interface ExplainResults<T> {
  readonly metrics: ExplainMetrics;
  readonly snapshot: T | null;
}

function explainOptions(o: unknown): { analyze: boolean } {
  if (o === undefined) return { analyze: false };
  if (o === null || typeof o !== "object") throw new Error(`Value for argument "options" is not a valid explain options object.`);
  const a = (o as ExplainOptions).analyze;
  if (a !== undefined && typeof a !== "boolean") throw new Error(`Value for argument "options.analyze" is not a valid boolean.`);
  return { analyze: !!a };
}

/** The store's explain, or a clear error for stores without SQL (the remote store). */
function explainer(store: DocStore): DocStore {
  if (typeof (store as Partial<DocStore>).explainQuery !== "function") {
    throw new FirestoreAdminError(new DocstoreError("unimplemented", "explain() needs a direct Postgres connection (not available through the remote store)", { serverSide: true }));
  }
  return store;
}

function isSnapshotCursor(args: unknown[]): args is [DocumentSnapshot<any>] {
  return args.length === 1 && args[0] instanceof DocumentSnapshot;
}

export class Query<T = DocumentData> {
  /** @internal */
  constructor(
    readonly firestore: Firestore,
    /** @internal */ readonly _state: QueryState,
    /** @internal */ readonly _converter: FirestoreDataConverter<T> | null = null
  ) {}

  private with(patch: Partial<QueryState>): Query<T> {
    return new Query<T>(this.firestore, { ...this._state, ...patch }, this._converter);
  }

  where(fieldPathOrFilter: string | FieldPath | Filter, opStr?: WhereOp, value?: unknown): Query<T> {
    let f: CoreFilter;
    if (fieldPathOrFilter instanceof Filter) {
      f = fieldPathOrFilter._toCore();
    } else {
      f = { field: canonical(fieldPathOrFilter), op: opStr as WhereOp, value: sync(() => encodeFilterValue(opStr as WhereOp, value)) };
    }
    const q = this.with({ where: [...this._state.where, f] });
    try {
      normalizeQuery(q._spec());
    } catch (e) {
      // Errors Firestore raises on the server surface from get(), like firebase-admin.
      if (!(e instanceof DocstoreError && e.serverSide)) throw adminError(e);
    }
    return q;
  }

  orderBy(fieldPath: string | FieldPath, directionStr: OrderByDirection = "asc"): Query<T> {
    if (this._state.startAt || this._state.startAfter || this._state.endAt || this._state.endBefore) {
      throw new Error("Cannot specify an orderBy() constraint after calling startAt(), startAfter(), endBefore() or endAt().");
    }
    const dir = String(directionStr).toLowerCase();
    if (dir !== "asc" && dir !== "desc") {
      throw new Error(`Value for argument "directionStr" is not a valid enum value. Acceptable values are: "asc", "desc"`);
    }
    return this.with({ orderBy: [...this._state.orderBy, { field: canonical(fieldPath), dir: dir as "asc" | "desc" }] });
  }

  limit(limit: number): Query<T> {
    if (typeof limit !== "number" || !Number.isInteger(limit)) throw new Error(`Value for argument "limit" is not a valid integer.`);
    return this.with({ limit, limitToLast: undefined });
  }

  limitToLast(limitToLast: number): Query<T> {
    if (!Number.isInteger(limitToLast)) throw new Error(`Value for argument "limitToLast" is not a valid integer.`);
    return this.with({ limitToLast, limit: undefined });
  }

  offset(offset: number): Query<T> {
    if (!Number.isInteger(offset)) throw new Error(`Value for argument "offset" is not a valid integer.`);
    return this.with({ offset });
  }

  select(...fieldPaths: Array<string | FieldPath>): Query<DocumentData> {
    const fields = fieldPaths.length === 0 ? ["__name__"] : fieldPaths.map((f) => canonical(f));
    return new Query<DocumentData>(this.firestore, { ...this._state, select: fields }, null);
  }

  private cursor(kind: "startAt" | "startAfter" | "endAt" | "endBefore", args: unknown[]): Query<T> {
    if (args.length === 0) throw new Error(`Function "Query.${kind}()" requires at least 1 argument.`);
    const isStart = kind === "startAt" || kind === "startAfter";
    const clear = isStart ? { startAt: undefined, startAfter: undefined } : { endAt: undefined, endBefore: undefined };
    if (isSnapshotCursor(args)) {
      const snap = args[0];
      if (!snap.exists) throw new Error("Can't use a DocumentSnapshot that doesn't exist for a cursor");
      // Like firebase-admin: a snapshot cursor makes the implicit orderBy explicit and takes every value from the snapshot.
      const norm = sync(() => normalizeQuery(this._spec({ noCursors: true })));
      const orderBy = norm.orderBy.map((o) => ({ field: o.field.canonical, dir: o.dir }));
      const values = norm.orderBy.map((o) => {
        if (o.field.isName) return snap.ref;
        const v = snap._field(o.field.segs);
        if (v === undefined) {
          throw new Error(`Field "${o.field.canonical}" is missing in the provided DocumentSnapshot. Please provide a document that contains values for all specified orderBy() and where() constraints.`);
        }
        return v;
      });
      return this.with({ ...clear, orderBy, [kind]: values });
    }
    if (args.length > this._state.orderBy.length) {
      // firebase-admin: one value per explicit orderBy() (snapshots are the way to use implicit ones).
      throw new Error("Too many cursor values specified. The specified values must match the orderBy() constraints of the query.");
    }
    return this.with({ ...clear, [kind]: sync(() => args.map(encodeJs)) });
  }

  startAt(...fieldValuesOrDocumentSnapshot: unknown[]): Query<T> {
    return this.cursor("startAt", fieldValuesOrDocumentSnapshot);
  }

  startAfter(...fieldValuesOrDocumentSnapshot: unknown[]): Query<T> {
    return this.cursor("startAfter", fieldValuesOrDocumentSnapshot);
  }

  endAt(...fieldValuesOrDocumentSnapshot: unknown[]): Query<T> {
    return this.cursor("endAt", fieldValuesOrDocumentSnapshot);
  }

  endBefore(...fieldValuesOrDocumentSnapshot: unknown[]): Query<T> {
    return this.cursor("endBefore", fieldValuesOrDocumentSnapshot);
  }

  /** The wire QuerySpec of this query (used by realtime and by the store). */
  _spec(opts: { noCursors?: boolean } = {}): QuerySpec {
    const s = this._state;
    const spec: QuerySpec = {
      parent: s.parent,
      where: s.where,
      orderBy: s.orderBy,
    };
    if (s.allDescendants) {
      spec.allDescendants = true;
      spec.collectionId = s.collectionId;
    }
    if (s.limit !== undefined) spec.limit = s.limit;
    if (s.limitToLast !== undefined) spec.limitToLast = s.limitToLast;
    if (s.offset !== undefined) spec.offset = s.offset;
    if (s.select) spec.select = s.select;
    if (!opts.noCursors) {
      for (const k of ["startAt", "startAfter", "endAt", "endBefore"] as const) if (s[k]) spec[k] = s[k];
    }
    return spec;
  }

  /** @internal */
  _snapshot(recs: DocRecord[], readTime: Timestamp): QuerySnapshot<T> {
    const docs = recs.map((r) => new QueryDocumentSnapshot<T>(new DocumentReference<T>(this.firestore, r.path, this._converter), r, readTime));
    return new QuerySnapshot<T>(this, docs, readTime);
  }

  async get(): Promise<QuerySnapshot<T>> {
    if (this._state.limitToLast !== undefined && !this._state.orderBy.length) {
      throw new Error("limitToLast() queries require specifying at least one orderBy() clause.");
    }
    const readTime = nowTimestamp();
    const recs = await wrap(Promise.resolve().then(() => this.firestore._store.query(this._spec())), "db.query", () => dbLabel(this.firestore as any, specLabel(this._spec())));
    return this._snapshot(recs, readTime);
  }

  stream(): NodeJS.ReadableStream {
    const self = this;
    return Readable.from(
      (async function* () {
        const snap = await self.get();
        for (const d of snap.docs) yield d;
      })()
    );
  }

  /**
   * The Postgres plan of this query as Firestore ExplainMetrics. With `{ analyze: true }` the query also runs: the
   * snapshot carries its results and executionStats its numbers.
   */
  async explain(options?: ExplainOptions): Promise<ExplainResults<QuerySnapshot<T>>> {
    const { analyze } = explainOptions(options);
    if (this._state.limitToLast !== undefined && !this._state.orderBy.length) {
      throw new Error("limitToLast() queries require specifying at least one orderBy() clause.");
    }
    const store = explainer(this.firestore._store);
    if (!analyze) return { metrics: await wrap(store.explainQuery(this._spec())), snapshot: null };
    const [metrics, snapshot] = await Promise.all([wrap(store.explainQuery(this._spec(), { analyze: true })), this.get()]);
    return { metrics, snapshot };
  }

  /** explain() as a stream: one `{ document }` per result (with analyze), then `{ metrics }`. */
  explainStream(options?: ExplainOptions): NodeJS.ReadableStream {
    const self = this;
    return Readable.from(
      (async function* () {
        const r = await self.explain(options);
        for (const d of r.snapshot?.docs ?? []) yield { document: d };
        yield { metrics: r.metrics };
      })()
    );
  }

  count(): AggregateQuery<{ count: AggregateField<number> }> {
    return new AggregateQuery(this, { count: AggregateField.count() });
  }

  aggregate<A extends Record<string, AggregateField<any>>>(aggregateSpec: A): AggregateQuery<A> {
    return new AggregateQuery(this, aggregateSpec);
  }

  findNearest(
    vectorField: string | FieldPath,
    queryVector: VectorValue | number[],
    options: { limit: number; distanceMeasure: "EUCLIDEAN" | "COSINE" | "DOT_PRODUCT"; distanceResultField?: string | FieldPath; distanceThreshold?: number }
  ): VectorQuery<T>;
  findNearest(options: {
    vectorField: string | FieldPath;
    queryVector: VectorValue | number[];
    limit: number;
    distanceMeasure: "EUCLIDEAN" | "COSINE" | "DOT_PRODUCT";
    distanceResultField?: string | FieldPath;
    distanceThreshold?: number;
  }): VectorQuery<T>;
  findNearest(a: any, b?: any, c?: any): VectorQuery<T> {
    // As in firebase-admin, the positional form only carries limit and distanceMeasure.
    const o = typeof a === "string" || a instanceof FieldPath ? { vectorField: a, queryVector: b, limit: c?.limit, distanceMeasure: c?.distanceMeasure } : a;
    return new VectorQuery<T>(this, o);
  }

  onSnapshot(onNext: (snapshot: QuerySnapshot<T>) => void, onError?: (error: Error) => void): () => void;
  onSnapshot(observer: SnapshotObserver<QuerySnapshot<T>>): () => void;
  onSnapshot(...args: any[]): () => void {
    const { next, error } = onSnapshotArgs(args);
    if (realtime) return realtime.onQuerySnapshot(this, next, error);
    return rtOnQuerySnapshot(this, next, error);
  }

  withConverter<U>(converter: FirestoreDataConverter<U> | null): Query<U> {
    return new Query<U>(this.firestore, this._state, converter);
  }

  isEqual(other: unknown): boolean {
    return other instanceof Query && other.firestore === this.firestore && JSON.stringify(other._spec()) === JSON.stringify(this._spec());
  }
}

export class CollectionReference<T = DocumentData> extends Query<T> {
  constructor(
    firestore: Firestore,
    readonly path: string,
    converter: FirestoreDataConverter<T> | null = null
  ) {
    super(firestore, { parent: path, allDescendants: false, where: [], orderBy: [] }, converter);
  }

  get id(): string {
    const segs = this.path.split("/");
    return segs[segs.length - 1];
  }

  get parent(): DocumentReference | null {
    const segs = this.path.split("/");
    if (segs.length === 1) return null;
    return new DocumentReference(this.firestore, segs.slice(0, -1).join("/"));
  }

  doc(documentPath?: string): DocumentReference<T> {
    if (documentPath === undefined) return new DocumentReference<T>(this.firestore, `${this.path}/${autoId()}`, this._converter);
    if (typeof documentPath !== "string" || documentPath === "") {
      throw new Error(`Value for argument "documentPath" is not a valid resource path. Path must be a non-empty string.`);
    }
    const segs = splitPath(documentPath);
    if (segs.length % 2 !== 1) {
      throw new Error(`Value for argument "documentPath" must point to a document, but was "${documentPath}". Your path does not contain an even number of components.`);
    }
    return new DocumentReference<T>(this.firestore, `${this.path}/${segs.join("/")}`, this._converter);
  }

  async add(data: T): Promise<DocumentReference<T>> {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }

  async listDocuments(): Promise<DocumentReference<T>[]> {
    const ids = await wrap(this.firestore._store.listDocumentIds(this.path));
    return ids.map((id) => new DocumentReference<T>(this.firestore, `${this.path}/${id}`, this._converter));
  }

  withConverter<U>(converter: FirestoreDataConverter<U> | null): CollectionReference<U> {
    return new CollectionReference<U>(this.firestore, this.path, converter);
  }

  isEqual(other: unknown): boolean {
    return other instanceof CollectionReference && other.firestore === this.firestore && other.path === this.path;
  }
}

export class CollectionGroup<T = DocumentData> extends Query<T> {
  constructor(firestore: Firestore, collectionId: string, converter: FirestoreDataConverter<T> | null = null) {
    super(firestore, { parent: "", collectionId, allDescendants: true, where: [], orderBy: [] }, converter);
  }

  withConverter<U>(converter: FirestoreDataConverter<U> | null): CollectionGroup<U> {
    return new CollectionGroup<U>(this.firestore, this._state.collectionId!, converter);
  }

  /**
   * Split the collection group into at most `desiredPartitionCount` ranges of document names of about equal size,
   * for parallel reads. Each partition's toQuery() orders by document id between its cursors.
   */
  async *getPartitions(desiredPartitionCount: number): AsyncIterable<QueryPartition<T>> {
    if (typeof desiredPartitionCount !== "number" || !Number.isInteger(desiredPartitionCount)) {
      throw new Error(`Value for argument "desiredPartitionCount" is not a valid integer.`);
    }
    if (desiredPartitionCount < 1) throw new Error(`Value for argument "desiredPartitionCount" must be within [1, Infinity] inclusive, but was: ${desiredPartitionCount}`);
    const store = this.firestore._store;
    const splits: string[] = desiredPartitionCount > 1 ? await wrap(partitionSplitPoints(store, this._state.collectionId!, desiredPartitionCount)) : [];
    let prev: DocumentReference | undefined;
    for (const path of splits) {
      const ref = new DocumentReference(this.firestore, path);
      yield new QueryPartition<T>(this.firestore, this._state.collectionId!, this._converter, prev, ref);
      prev = ref;
    }
    yield new QueryPartition<T>(this.firestore, this._state.collectionId!, this._converter, prev, undefined);
  }
}

/** Every k-th document name of a collection group (k = total / desired, rounded up): the partition boundaries. */
async function partitionSplitPoints(store: DocStore, collectionId: string, desired: number): Promise<string[]> {
  if (typeof (store as Partial<DocStore>).pool?.query !== "function") {
    throw new DocstoreError("unimplemented", "getPartitions() needs a direct Postgres connection (not available through the remote store)", { serverSide: true });
  }
  const S = `"${store.schema.replace(/"/g, '""')}"`;
  const r = await store.pool.query(
    `select path from (select path, row_number() over (order by ${nameKeyExpr(store.schema)}) - 1 as rn, count(*) over () as total ` +
      `from ${S}.docstore_docs where coll_id = $1 and not deleted) x ` +
      `where rn > 0 and rn % greatest(1, ceil(total::numeric / $2))::bigint = 0 order by rn limit $3`,
    [collectionId, desired, desired - 1]
  );
  return r.rows.map((x: any) => x.path);
}

/** One range of a collection group, from getPartitions(). */
export class QueryPartition<T = DocumentData> {
  /** @internal */
  constructor(
    private readonly _firestore: Firestore,
    private readonly _collectionId: string,
    private readonly _converter: FirestoreDataConverter<T> | null,
    private readonly _start: DocumentReference | undefined,
    private readonly _end: DocumentReference | undefined
  ) {}

  /** Cursor values for startAt(...), or undefined for the first partition. */
  get startAt(): unknown[] | undefined {
    return this._start ? [this._start] : undefined;
  }

  /** Cursor values for endBefore(...), or undefined for the last partition. */
  get endBefore(): unknown[] | undefined {
    return this._end ? [this._end] : undefined;
  }

  toQuery(): Query<T> {
    let q: Query<T> = new CollectionGroup<T>(this._firestore, this._collectionId, this._converter).orderBy(FieldPath.documentId());
    if (this._start) q = q.startAt(this._start);
    if (this._end) q = q.endBefore(this._end);
    return q;
  }
}

// ---------- aggregates ----------

type AggregateData<A> = { [K in keyof A]: A[K] extends AggregateField<infer U> ? U : never };

export class AggregateQuerySnapshot<A extends Record<string, AggregateField<any>>> {
  constructor(
    readonly query: AggregateQuery<A>,
    readonly readTime: Timestamp,
    private readonly _data: AggregateData<A>
  ) {}

  data(): AggregateData<A> {
    return { ...this._data };
  }

  isEqual(other: unknown): boolean {
    const text = (d: unknown) => JSON.stringify(d, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
    return other instanceof AggregateQuerySnapshot && text(other._data) === text(this._data);
  }
}

type AggregateRunner = {
  query(spec: QuerySpec): Promise<DocRecord[]>;
  count(spec: QuerySpec): Promise<number>;
  aggregate?(spec: QuerySpec, aggs: readonly CoreAggregateSpec[]): Promise<AggregateResult>;
};

/** Aggregation results as firebase-admin decodes them: integers are BigInts with useBigInt, else numbers. */
function aggregateData<A>(r: AggregateResult, aggs: readonly CoreAggregateSpec[], useBigInt: boolean): AggregateData<A> {
  const out: Record<string, number | bigint | null> = {};
  for (const a of aggs) {
    const v = r[a.alias];
    // An average is always a double, and so is a sum a double took part in, even when it comes out whole.
    const isDouble = a.op === "avg" || (r as any)[DOUBLE_SUMS]?.has(a.alias);
    if (useBigInt) out[a.alias] = typeof v === "number" && !isDouble && Number.isSafeInteger(v) ? BigInt(v) : v;
    else out[a.alias] = typeof v === "bigint" ? Number(v) : v;
  }
  return out as AggregateData<A>;
}

async function runAggregate<A extends Record<string, AggregateField<any>>>(
  store: DocStore,
  query: Query<any>,
  spec: A,
  runner?: AggregateRunner
): Promise<AggregateData<A>> {
  const r: AggregateRunner = runner ?? store;
  const base = query._spec();
  delete base.select;
  const aggs: CoreAggregateSpec[] = Object.keys(spec).map((alias) => {
    const f = spec[alias];
    if (!(f instanceof AggregateField)) throw new Error(`Value for argument "aggregateSpec" is not a valid AggregateField.`);
    return { alias, op: f.aggregateType, field: f._field };
  });
  // One SQL statement where the store has SQL; the remote store reads the rows and aggregates in memory.
  const useBigInt = query.firestore._useBigInt;
  if (typeof r.aggregate === "function") return aggregateData<A>(await r.aggregate(base, aggs), aggs, useBigInt);
  const required = aggregateRequiredFields(aggs);
  if (!required.length) {
    const n = await r.count(base);
    return aggregateData<A>(Object.fromEntries(aggs.map((a) => [a.alias, n])), aggs, useBigInt);
  }
  // The field-existence filter applies before the window, so the window is applied here after it.
  const { limit, limitToLast, offset, ...unwindowed } = base;
  const segs = required.map((f) => storedSegments(parseFieldPath(f)));
  let rows = (await r.query({ ...unwindowed, select: required })).filter((d) => segs.every((s) => getField(d.data as Encoded, s) !== undefined));
  if (limitToLast) rows = rows.slice(Math.max(0, rows.length - (offset ?? 0) - limitToLast), rows.length - (offset ?? 0));
  else {
    if (offset) rows = rows.slice(offset);
    if (limit) rows = rows.slice(0, limit);
  }
  return aggregateData<A>(aggregateInMemory(rows, aggs), aggs, useBigInt);
}

export class AggregateQuery<A extends Record<string, AggregateField<any>>> {
  constructor(
    readonly query: Query<any>,
    /** @internal */ readonly _spec: A
  ) {}

  async get(): Promise<AggregateQuerySnapshot<A>> {
    const readTime = nowTimestamp();
    const data = await wrap(runAggregate(this.query.firestore._store, this.query, this._spec));
    return new AggregateQuerySnapshot(this, readTime, data);
  }

  /** The plan of the aggregation's single statement; with analyze, also its result. */
  async explain(options?: ExplainOptions): Promise<ExplainResults<AggregateQuerySnapshot<A>>> {
    const { analyze } = explainOptions(options);
    const store = explainer(this.query.firestore._store);
    const base = this.query._spec();
    delete base.select;
    const aggs = this._coreAggs();
    if (!analyze) return { metrics: await wrap(store.explainAggregate(base, aggs)), snapshot: null };
    const [metrics, snapshot] = await Promise.all([wrap(store.explainAggregate(base, aggs, { analyze: true })), this.get()]);
    return { metrics, snapshot };
  }

  /** @internal */
  _coreAggs(): CoreAggregateSpec[] {
    return Object.keys(this._spec).map((alias) => ({ alias, op: this._spec[alias].aggregateType, field: this._spec[alias]._field }));
  }

  isEqual(other: unknown): boolean {
    if (!(other instanceof AggregateQuery) || !other.query.isEqual(this.query)) return false;
    const a = Object.keys(this._spec);
    const b = Object.keys(other._spec);
    return a.length === b.length && a.every((k) => other._spec[k] !== undefined && this._spec[k].isEqual(other._spec[k]));
  }
}

// ---------- vector search (core vector.ts: pgvector when installed, else exact in memory) ----------

export interface VectorQueryOptions {
  vectorField: string | FieldPath;
  queryVector: VectorValue | number[];
  limit: number;
  distanceMeasure: "EUCLIDEAN" | "COSINE" | "DOT_PRODUCT";
  distanceResultField?: string | FieldPath;
  distanceThreshold?: number;
}

export class VectorQuery<T = DocumentData> {
  constructor(
    readonly query: Query<T>,
    private readonly o: VectorQueryOptions
  ) {
    // The client-side checks of firebase-admin; the rest (limit at most 1000, the measure) is judged by the server.
    if (typeof o.vectorField !== "string" && !(o.vectorField instanceof FieldPath)) throw new Error(`Value for argument "vectorField" is not a valid field path.`);
    if (o.limit <= 0) throw new Error(`Value for argument "limit" is not a valid positive limit number.`);
    const qv = o.queryVector instanceof VectorValue ? o.queryVector.toArray() : o.queryVector;
    if (!Array.isArray(qv) || qv.length === 0) throw new Error(`Value for argument "queryVector" is not a valid vector size must be larger than 0.`);
  }

  get vectorField(): string | FieldPath {
    return this.o.vectorField;
  }

  get queryVector(): VectorValue {
    return this.o.queryVector instanceof VectorValue ? this.o.queryVector : new VectorValue(this.o.queryVector);
  }

  get options(): VectorQueryOptions {
    return { ...this.o };
  }

  private search(): VectorSearch {
    const qv = this.o.queryVector instanceof VectorValue ? this.o.queryVector.toArray() : this.o.queryVector;
    const field = this.o.vectorField instanceof FieldPath ? this.o.vectorField.toString() : this.o.vectorField;
    return { field, queryVector: [...qv], limit: this.o.limit, distanceMeasure: this.o.distanceMeasure, distanceThreshold: this.o.distanceThreshold };
  }

  async get(): Promise<VectorQuerySnapshot<T>> {
    const readTime = nowTimestamp();
    const store = this.query.firestore._store as DocStore & Partial<Pick<DocStore, "findNearest">>;
    const v = this.search();
    const spec = this.query._spec();
    let found: { rec: DocRecord; distance: number }[];
    if (typeof store.findNearest === "function") found = await wrap(store.findNearest(spec, v));
    else {
      // The remote store has no SQL: read the filtered documents and rank them with the same code.
      found = await wrap(
        (async () => {
          validateVectorSearch(v);
          const { limit, limitToLast, offset, orderBy, startAt, startAfter, endAt, endBefore, ...filters } = spec as any;
          const recs = await store.query({ ...filters, orderBy: [] });
          return rankNearest(recs, v).map(({ row, distance }) => ({ rec: row, distance }));
        })()
      );
    }
    const rs = this.o.distanceResultField ? storedSegments(fieldSegments(this.o.distanceResultField)) : null;
    const docs = found.map(({ rec, distance }) => {
      let r = rec;
      if (rs) {
        const data = JSON.parse(JSON.stringify(rec.data));
        let dst = data;
        for (let i = 0; i < rs.length - 1; i++) dst = dst[rs[i]] = dst[rs[i]] && typeof dst[rs[i]] === "object" ? dst[rs[i]] : {};
        dst[rs[rs.length - 1]] = distance;
        r = { ...rec, data };
      }
      return new QueryDocumentSnapshot<T>(new DocumentReference<T>(this.query.firestore, r.path, this.query._converter), r, readTime);
    });
    return new VectorQuerySnapshot<T>(this, docs, readTime);
  }

  isEqual(other: unknown): boolean {
    if (!(other instanceof VectorQuery) || !this.query.isEqual(other.query)) return false;
    const a = this.search();
    const b = other.search();
    const rf = (x: VectorQueryOptions) => (x.distanceResultField === undefined ? undefined : String(x.distanceResultField));
    return (
      a.field === b.field &&
      a.limit === b.limit &&
      a.distanceMeasure === b.distanceMeasure &&
      a.distanceThreshold === b.distanceThreshold &&
      rf(this.o) === rf(other.o) &&
      a.queryVector.length === b.queryVector.length &&
      a.queryVector.every((x, i) => x === b.queryVector[i])
    );
  }
}

export class VectorQuerySnapshot<T = DocumentData> {
  constructor(
    readonly query: VectorQuery<T>,
    readonly docs: QueryDocumentSnapshot<T>[],
    readonly readTime: Timestamp
  ) {}

  get size(): number {
    return this.docs.length;
  }

  get empty(): boolean {
    return this.docs.length === 0;
  }

  forEach(cb: (d: QueryDocumentSnapshot<T>) => void, thisArg?: unknown): void {
    for (const d of this.docs) cb.call(thisArg, d);
  }

  docChanges(): DocumentChange<T>[] {
    return this.docs.map((doc, i) => ({ type: "added" as const, doc, oldIndex: -1, newIndex: i }));
  }
}

// ---------- bundles ----------

/** firebase-admin's BundleBuilder: add documents and named query results, then build() the bundle bytes. */
export class BundleBuilder {
  private readonly documents = new Map<string, BundleDocument>();
  private readonly namedQueries = new Map<string, BundleNamedQuery>();

  constructor(
    private readonly _firestore: Firestore,
    readonly bundleId: string
  ) {}

  add(document: DocumentSnapshot<any>): BundleBuilder;
  add(queryName: string, querySnapshot: QuerySnapshot<any>): BundleBuilder;
  add(documentOrName: DocumentSnapshot<any> | string, querySnapshot?: QuerySnapshot<any>): BundleBuilder {
    if (arguments.length < 1) throw new Error("Function \"BundleBuilder.add()\" requires at least 1 argument.");
    if (arguments.length > 2) throw new Error("Function \"BundleBuilder.add()\" accepts at most 2 arguments.");
    if (arguments.length === 1) {
      if (!(documentOrName instanceof DocumentSnapshot)) throw new Error(`Value for argument "documentOrName" is not a valid DocumentSnapshot.`);
      this.addDocument(documentOrName);
      return this;
    }
    if (typeof documentOrName !== "string") throw new Error(`Value for argument "documentOrName" is not a valid string.`);
    if (!(querySnapshot instanceof QuerySnapshot)) throw new Error(`Value for argument "querySnapshot" is not a valid QuerySnapshot.`);
    if (this.namedQueries.has(documentOrName)) throw new Error(`Query name conflict: ${documentOrName} has already been added.`);
    const st = querySnapshot.query._state;
    this.namedQueries.set(documentOrName, {
      name: documentOrName,
      state: { ...st, where: st.where as BundleFilter[] },
      readTime: querySnapshot.readTime,
    });
    for (const d of querySnapshot.docs) this.addDocument(d, documentOrName);
    return this;
  }

  private addDocument(snap: DocumentSnapshot<any>, queryName?: string): void {
    const cur = this.documents.get(snap.ref.path);
    const newer = !cur || cur.readTime.seconds < snap.readTime.seconds || (cur.readTime.seconds === snap.readTime.seconds && cur.readTime.nanoseconds < snap.readTime.nanoseconds);
    const queries = cur?.queries ?? [];
    if (newer) {
      const r = snap._rec;
      this.documents.set(snap.ref.path, {
        path: snap.ref.path,
        readTime: snap.readTime,
        rec: r ? { data: r.data as Record<string, unknown>, createTime: toTimestamp(r.createTime), updateTime: toTimestamp(r.updateTime) } : null,
        queries,
      });
    }
    if (queryName) this.documents.get(snap.ref.path)!.queries.push(queryName);
  }

  /** The bundle in Firebase's length-prefixed JSON format. */
  build(): Buffer {
    const ctx = { projectId: this._firestore._projectId, database: this._firestore.databaseId };
    return Buffer.from(encodeBundle(this.bundleId, [...this.namedQueries.values()], [...this.documents.values()], ctx));
  }
}

// ---------- batches ----------

export class WriteBatch {
  private ops: WriteOp[] = [];
  private committed = false;

  constructor(readonly firestore: Firestore) {}

  private push(op: WriteOp): this {
    if (this.committed) throw new Error("Cannot modify a WriteBatch that has been committed.");
    sync(() => this.firestore._store._prepare([op]));
    this.ops.push(op);
    return this;
  }

  set<T>(documentRef: DocumentReference<T>, data: Partial<T> | T, options?: SetOptions): this {
    return this.push(sync(() => setOp(documentRef.path, documentRef._toFirestore(data, options), options)));
  }

  create<T>(documentRef: DocumentReference<T>, data: T): this {
    return this.push({ op: "create", path: documentRef.path, data: documentRef._toFirestore(data) });
  }

  update<T>(documentRef: DocumentReference<T>, dataOrField: UpdateData<T> | string | FieldPath, ...preconditionOrValues: unknown[]): this {
    return this.push(sync(() => updateOp(documentRef.path, [dataOrField, ...preconditionOrValues])));
  }

  delete(documentRef: DocumentReference<any>, precondition?: Precondition): this {
    return this.push({ op: "delete", path: documentRef.path, precondition: corePrecondition(precondition) });
  }

  async commit(): Promise<WriteResult[]> {
    if (this.committed) throw new Error("Cannot modify a WriteBatch that has been committed.");
    this.committed = true;
    const r = await wrap(this.firestore._store.commit(this.ops), "db.commit", () => dbLabel(this.firestore as any, `batch:${this.ops.length}`));
    const t = toTimestamp(r.commitTime);
    return r.results.map(() => new WriteResult(t));
  }
}

/** Minimal BulkWriter: each write is committed on its own (non-atomic, like Firestore's). */
export class BulkWriter {
  private pending: Promise<unknown>[] = [];
  private closed = false;
  private errorHandler: ((e: any) => boolean) | null = null;
  private successHandler: ((ref: DocumentReference<any>, r: WriteResult) => void) | null = null;

  constructor(readonly firestore: Firestore) {}

  private run(ref: DocumentReference<any>, op: WriteOp): Promise<WriteResult> {
    if (this.closed) throw new Error("BulkWriter has already been closed.");
    const p = (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await wrap(this.firestore._store.commit([op]));
          const wr = new WriteResult(toTimestamp(r.results[0].updateTime));
          this.successHandler?.(ref, wr);
          return wr;
        } catch (e: any) {
          const err = Object.assign(e, { documentRef: ref, operationType: op.op, failedAttempts: attempt + 1 });
          if (this.errorHandler && attempt < 10 && this.errorHandler(err)) continue;
          throw err;
        }
      }
    })();
    this.pending.push(p.catch(() => {}));
    return p;
  }

  create<T>(ref: DocumentReference<T>, data: T) {
    return this.run(ref, { op: "create", path: ref.path, data: ref._toFirestore(data) });
  }

  set<T>(ref: DocumentReference<T>, data: Partial<T> | T, options?: SetOptions) {
    return this.run(ref, setOp(ref.path, ref._toFirestore(data, options), options));
  }

  update<T>(ref: DocumentReference<T>, dataOrField: UpdateData<T> | string | FieldPath, ...rest: unknown[]) {
    return this.run(ref, updateOp(ref.path, [dataOrField, ...rest]));
  }

  delete(ref: DocumentReference<any>, precondition?: Precondition) {
    return this.run(ref, { op: "delete", path: ref.path, precondition: corePrecondition(precondition) });
  }

  onWriteError(handler: (e: any) => boolean): void {
    this.errorHandler = handler;
  }

  onWriteResult(handler: (ref: DocumentReference<any>, r: WriteResult) => void): void {
    this.successHandler = handler;
  }

  async flush(): Promise<void> {
    const p = this.pending;
    this.pending = [];
    await Promise.allSettled(p);
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }
}

// ---------- transactions ----------

export class Transaction {
  constructor(
    readonly firestore: Firestore,
    private readonly tx: CoreTransaction
  ) {}

  get<T>(ref: DocumentReference<T>): Promise<DocumentSnapshot<T>>;
  get<T>(query: Query<T>): Promise<QuerySnapshot<T>>;
  get<A extends Record<string, AggregateField<any>>>(aggregateQuery: AggregateQuery<A>): Promise<AggregateQuerySnapshot<A>>;
  async get(target: any): Promise<any> {
    const readTime = nowTimestamp();
    if (target instanceof DocumentReference) {
      const rec = await wrap(this.tx.get(target.path));
      return makeSnapshot(target, rec, readTime);
    }
    if (target instanceof AggregateQuery) {
      const data = await wrap(runAggregate(this.firestore._store, target.query, target._spec, this.tx));
      return new AggregateQuerySnapshot(target, readTime, data);
    }
    if (target instanceof Query) {
      const recs = await wrap(this.tx.query(target._spec()));
      return target._snapshot(recs, readTime);
    }
    throw new Error(`Value for argument "refOrQuery" must be a DocumentReference, Query, or AggregateQuery.`);
  }

  async getAll(...args: Array<DocumentReference<any> | ReadOptions>): Promise<DocumentSnapshot<any>[]> {
    const { refs, fieldMask } = splitGetAllArgs(args);
    const readTime = nowTimestamp();
    const recs = await wrap(this.tx.getAll(refs.map((r) => r.path)));
    return refs.map((r, i) => makeSnapshot(r, recs[i], readTime, fieldMask));
  }

  set<T>(documentRef: DocumentReference<T>, data: Partial<T> | T, options?: SetOptions): this {
    sync(() => this.tx.write(setOp(documentRef.path, documentRef._toFirestore(data, options), options)));
    return this;
  }

  create<T>(documentRef: DocumentReference<T>, data: T): this {
    sync(() => this.tx.write({ op: "create", path: documentRef.path, data: documentRef._toFirestore(data) }));
    return this;
  }

  update<T>(documentRef: DocumentReference<T>, dataOrField: UpdateData<T> | string | FieldPath, ...preconditionOrValues: unknown[]): this {
    sync(() => this.tx.write(updateOp(documentRef.path, [dataOrField, ...preconditionOrValues])));
    return this;
  }

  delete(documentRef: DocumentReference<any>, precondition?: Precondition): this {
    sync(() => this.tx.write({ op: "delete", path: documentRef.path, precondition: corePrecondition(precondition) }));
    return this;
  }
}

// ---------- realtime snapshot factories ----------

type TsJsonLike = { __t: "ts"; s: number; n: number };

function rawToRecord(raw: { path: string; data: Record<string, unknown>; version: number; createTime: TsJsonLike; updateTime: TsJsonLike }): DocRecord {
  return {
    path: raw.path,
    data: raw.data as Record<string, Encoded>,
    version: Number(raw.version),
    createTime: { seconds: raw.createTime.s, nanos: raw.createTime.n },
    updateTime: { seconds: raw.updateTime.s, nanos: raw.updateTime.n },
  };
}

registerAdminSnapshotFactories({
  accepts: (target: unknown) => target instanceof DocumentReference || target instanceof Query,
  documentSnapshot(ref: DocumentReference<any>, raw: any, readTime: TsJsonLike) {
    return makeSnapshot(ref, raw ? rawToRecord(raw) : null, new Timestamp(readTime.s, readTime.n));
  },
  querySnapshot(query: Query<any>, docs: any[], changes: any[], readTime: TsJsonLike) {
    const rt = new Timestamp(readTime.s, readTime.n);
    const snap = (raw: any) =>
      new QueryDocumentSnapshot<any>(new DocumentReference<any>(query.firestore, raw.path, query._converter), rawToRecord(raw), rt);
    const docSnaps = docs.map(snap);
    const byPath = new Map(docSnaps.map((d) => [d.ref.path, d]));
    const changeList: DocumentChange<any>[] = changes.map((c) => ({
      type: c.type,
      doc: byPath.get(c.doc.path) ?? snap(c.doc),
      oldIndex: c.oldIndex,
      newIndex: c.newIndex,
    }));
    return new QuerySnapshot<any>(query, docSnaps, rt, changeList);
  },
  specOf(query: Query<any>) {
    const spec = query._spec();
    if (query._state.limitToLast !== undefined && !query._state.orderBy.length) {
      throw new Error("limitToLast() queries require specifying at least one orderBy() clause.");
    }
    return spec;
  },
});

// Server-side listeners use the same Postgres pool (and schema) as the store they listen on, so
// configureDocstore({ pool }), createFirestore({ pool }) and CINDER_DATABASE_URL all work for onSnapshot without
// a separate configureRealtime() call. A store reached over REST (remote) has no pool: null.
setRealtimeConnectionResolver((databaseId, target) => {
  const fs = target?.firestore;
  const store = fs instanceof Firestore && fs.databaseId === databaseId ? fs._store : getFirestore(databaseId)._store;
  if (!(store instanceof DocStore)) return null;
  return { pool: store.pool, schema: store.schema };
});

// ---------- entry points ----------

/**
 * getFirestore(), getFirestore(app), getFirestore(databaseId), getFirestore(app, databaseId).
 * The app argument is accepted for signature compatibility and otherwise ignored.
 */
export function getFirestore(appOrDatabaseId?: unknown, databaseId?: string): Firestore {
  const id = typeof appOrDatabaseId === "string" ? appOrDatabaseId : databaseId ?? "(default)";
  let fs = instances.get(id);
  if (!fs) {
    fs = new Firestore({ databaseId: id });
    instances.set(id, fs);
  }
  return fs;
}

/** Explicit factory (tests, tools): a Firestore over its own connection. */
export function createFirestore(opts: { pool?: pg.Pool; connectionString?: string; databaseUrl?: string; url?: string; databaseId?: string; schema?: string; useBigInt?: boolean } = {}): Firestore {
  return new Firestore({
    pool: opts.pool,
    connectionString: opts.pool ? undefined : opts.connectionString ?? opts.databaseUrl ?? opts.url,
    databaseId: opts.databaseId,
    schema: opts.schema,
    ...(opts.useBigInt !== undefined ? { useBigInt: opts.useBigInt } : {}),
  });
}

/** Create the schema for a Firestore instance (or the default one). */
export async function ensureSchema(db?: Firestore | unknown): Promise<void> {
  const fs = db instanceof Firestore ? db : getFirestore();
  await fs.ensureSchema();
}

export function initializeFirestore(_app?: unknown, settings: Settings = {}, databaseId?: string): Firestore {
  const fs = getFirestore(databaseId ?? settings.databaseId ?? "(default)");
  fs.settings(settings);
  return fs;
}

export { coreEnsureSchema as ensureSchemaOnPool, DocstoreError };

export default {
  getFirestore,
  initializeFirestore,
  createFirestore,
  configureDocstore,
  setDocstoreHooks,
  closeDocstore,
  Firestore,
  FieldValue,
  FieldPath,
  Filter,
  Timestamp,
  GeoPoint,
  AggregateField,
  VectorValue,
};

export { closeRealtime };
