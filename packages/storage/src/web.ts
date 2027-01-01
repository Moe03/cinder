/**
 * Browser API shaped like the `firebase/storage` modular SDK, talking to `createStorageHandler()` on your server.
 *
 *   import { getStorage, ref, uploadBytesResumable, getDownloadURL } from "firebase/storage"
 *   -> the same names from "@cinderdb/storage/web", after one configureStorageWeb({ endpoint, ... }) call
 *
 * Uploads go through the handler: the browser asks for a short-lived upload token, then sends the bytes. Backend
 * credentials never reach the browser. Download URLs are built locally when the backend is public
 * (`publicBaseUrl`), and come from the server otherwise (signed URLs, private buckets).
 *
 * getStorage(app) takes the app from `@cinderdb/web/app` (or any `{ name, options }`): `options.cinder.storageUrl`
 * is the handler endpoint and `options.storageBucket` the default bucket; requests carry the ID token of getAuth(app)
 * unless configureStorageWeb({ getAuthToken }) says otherwise.
 *
 * No Node APIs here.
 */
import { canonicalBucketName, DEFAULT_CAPABILITY_PREFIX, DEFAULT_PREFIX, expandPrefix, parsePrefixedKey } from "./layout.js";
import { crc32c, crc32cToBase64 } from "./crc32c.js";
import { CAP_TOKEN_LEN, encodeKeyPath, guessContentType, normalizeKey } from "./paths.js";
import { parseGoogleStorageUrl } from "./urls.js";

export interface StorageWebConfig {
  /** Absolute URL of the storage handler, e.g. "https://api.example.com/storage". */
  endpoint: string;
  /** Bearer token for the handler (e.g. the signed-in user's ID token). */
  getAuthToken?: () => Promise<string | null | undefined> | string | null | undefined;
  /** Bucket for `getStorage()` when the app has no `options.storageBucket`. */
  defaultBucket?: string;
  aliases?: Record<string, string>;
  /**
   * Base URL that serves backend keys publicly (same as the server's `publicBaseUrl` or the adapter's CDN). When set,
   * download URLs of public objects are built locally with no round trip. Without it every URL comes from the server.
   */
  publicBaseUrl?: string;
  /** Must match the server's `prefix`. Default "{bucket}/". */
  prefix?: string;
  /** Must match the server's `capabilityPrefix`. Default "_cap/{bucket}/". */
  capabilityPrefix?: string;
  /** Buckets whose download URLs come from the server (capability URLs). Must match the server's `privateBuckets`. */
  privateBuckets?: string[];
  /** Must match the server's `publicPaths`. */
  publicPaths?: RegExp;
  /** Always ask the server for download URLs (signed URLs, token-protected CDN). Default: true without publicBaseUrl. */
  serverUrls?: boolean;
  /**
   * Buckets whose objects were copied from Google Cloud Storage (keeping their names), for publicUrlForGoogleUrl().
   * Stored links to any other bucket are never rewritten.
   */
  migratedBuckets?: string[];
  /**
   * Where resumable upload session URLs are kept (e.g. `localStorage`), so an upload of the same data to the same
   * path picks up where it stopped after a page reload. Without it a reload starts the upload over.
   */
  uploadSessions?: UploadSessionStore;
  /** fetch to use. When set, uploads use it too (instead of XMLHttpRequest). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

let webConfig: StorageWebConfig | null = null;

export function configureStorageWeb(config: StorageWebConfig | null): void {
  webConfig = config;
  urlCache.clear();
}

/**
 * Configuration for one storage instance: configureStorageWeb(), with the endpoint from the app's
 * `options.cinder.storageUrl` and the token from the app's auth when those are not set there.
 */
function confOf(storage: FirebaseStorage | undefined): StorageWebConfig {
  const app = storage?.app as { options?: { cinder?: { storageUrl?: unknown } }; _cinder?: { getToken?: (f?: boolean) => Promise<string | null> } } | undefined;
  const appUrl = typeof app?.options?.cinder?.storageUrl === "string" ? app.options.cinder.storageUrl : undefined;
  const appToken = typeof app?._cinder?.getToken === "function" ? () => app._cinder!.getToken!(false) : undefined;
  const emulated = storage ? emulators.get(storage) : undefined;
  if (emulated) return { ...webConfig, endpoint: emulated.endpoint, getAuthToken: emulated.token ? () => emulated.token! : (webConfig?.getAuthToken ?? appToken) };
  const endpoint = appUrl ?? webConfig?.endpoint;
  if (!endpoint) {
    throw new StorageError("no-default-bucket", "cinder storage web is not configured (call configureStorageWeb, or set options.cinder.storageUrl on the app)");
  }
  if (!webConfig) return { endpoint, getAuthToken: appToken };
  return { ...webConfig, endpoint, getAuthToken: webConfig.getAuthToken ?? appToken };
}

function nameOpts() {
  return { defaultBucket: webConfig?.defaultBucket, aliases: webConfig?.aliases };
}

// ---------------------------------------------------------------------------
// Errors (same code strings as the Firebase web SDK's StorageError)
// ---------------------------------------------------------------------------

export class StorageError extends Error {
  readonly code: string;
  status_: number;
  customData: { serverResponse: string | null };

  constructor(code: string, message: string, status = 0, serverResponse: string | null = null) {
    const full = code.startsWith("storage/") ? code : `storage/${code}`;
    super(`Storage: ${message} (${full})`);
    this.name = "StorageError";
    this.code = full;
    this.status_ = status;
    this.customData = { serverResponse };
  }

  get status(): number {
    return this.status_;
  }

  get serverResponse(): string | null {
    return this.customData.serverResponse;
  }
}

// ---------------------------------------------------------------------------
// Storage / references
// ---------------------------------------------------------------------------

export interface FirebaseStorage {
  readonly app: unknown;
  readonly bucket: string;
  maxUploadRetryTime: number;
  maxOperationRetryTime: number;
}

function canonicalBucket(name: string | undefined): string {
  try {
    return canonicalBucketName(name, nameOpts());
  } catch (e: any) {
    throw new StorageError("invalid-default-bucket", e?.message || `Invalid bucket ${name}`);
  }
}

const instances = new WeakMap<object, Map<string, FirebaseStorage>>();
const appless = new Map<string, FirebaseStorage>();

/**
 * `getStorage(app?, bucketUrl?)`. Bucket: explicit url, else app.options.storageBucket, else defaultBucket. Like
 * Firebase, one instance per app and bucket: settings such as maxUploadRetryTime stick to it.
 */
export function getStorage(app?: unknown, bucketUrl?: string): FirebaseStorage {
  const fromApp = (app as any)?.options?.storageBucket as string | undefined;
  const bucket = canonicalBucket(bucketUrl ?? fromApp);
  let perApp = appless;
  if (app !== null && (typeof app === "object" || typeof app === "function")) {
    perApp = instances.get(app) ?? new Map();
    instances.set(app, perApp);
  }
  let s = perApp.get(bucket);
  if (!s) {
    s = { app, bucket, maxUploadRetryTime: 600000, maxOperationRetryTime: 120000 };
    perApp.set(bucket, s);
  }
  return s;
}

export class StorageReference {
  constructor(
    readonly storage: FirebaseStorage,
    readonly bucket: string,
    /** "" for the bucket root. */
    readonly fullPath: string
  ) {}

  get name(): string {
    return this.fullPath.split("/").pop() || "";
  }

  get root(): StorageReference {
    return new StorageReference(this.storage, this.bucket, "");
  }

  get parent(): StorageReference | null {
    if (!this.fullPath) return null;
    const i = this.fullPath.lastIndexOf("/");
    return new StorageReference(this.storage, this.bucket, i < 0 ? "" : this.fullPath.slice(0, i));
  }

  toString(): string {
    return `gs://${this.bucket}/${this.fullPath}`;
  }
}

function cleanChildPath(p: string): string {
  return p
    .split("/")
    .filter((s) => s.length > 0)
    .join("/");
}

/** `ref(storage, path?)`, `ref(storage, "gs://...")`, `ref(storage, "https://...")`, `ref(ref, child)`. */
export function ref(storageOrRef: FirebaseStorage | StorageReference, path?: string): StorageReference {
  if (storageOrRef instanceof StorageReference) {
    if (path === undefined) return storageOrRef;
    return child(storageOrRef, path);
  }
  const storage = storageOrRef;
  if (path === undefined || path === "") return new StorageReference(storage, storage.bucket, "");
  if (/^(gs|https?):\/\//i.test(path)) {
    const parsed = parseGoogleStorageUrl(path);
    if (parsed) return new StorageReference(storage, canonicalBucket(parsed.bucket), cleanChildPath(parsed.path));
    const own = parseOwnUrl(path, storage.bucket, storage);
    if (own) return new StorageReference(storage, own.bucket, own.path);
    throw new StorageError("invalid-url", `Invalid URL '${path}'.`);
  }
  return new StorageReference(storage, storage.bucket, cleanChildPath(path));
}

export function child(parent: StorageReference, childPath: string): StorageReference {
  const joined = cleanChildPath(parent.fullPath ? `${parent.fullPath}/${childPath}` : childPath);
  return new StorageReference(parent.storage, parent.bucket, joined);
}

function isPrivateObject(bucket: string, path: string, conf: StorageWebConfig): boolean {
  const priv = new Set((conf.privateBuckets ?? []).map((b) => canonicalBucket(b)));
  return priv.has(canonicalBucket(bucket)) && !(conf.publicPaths && conf.publicPaths.test(normalizeKey(path)));
}

function serverIssuedUrl(conf: StorageWebConfig, bucket: string, path: string): boolean {
  if (conf.serverUrls ?? !conf.publicBaseUrl) return true;
  return isPrivateObject(bucket, path, conf);
}

function publicUrlOf(conf: StorageWebConfig, bucket: string, path: string): string {
  const base = conf.publicBaseUrl!.replace(/\/+$/, "");
  return `${base}/${encodeKeyPath(expandPrefix(conf.prefix ?? DEFAULT_PREFIX, bucket) + normalizeKey(path))}`;
}

/** Recognise our own URLs (public keys, capability keys, handler download URLs) so `ref(storage, url)` works. */
function parseOwnUrl(url: string, currentBucket: string, storage?: FirebaseStorage): { bucket: string; path: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  let conf: StorageWebConfig;
  try {
    conf = confOf(storage);
  } catch {
    return null;
  }
  // Handler download URL: the token payload names bucket and path (it is signed, not secret).
  const ep = new URL(conf.endpoint);
  if (u.host === ep.host && u.pathname === `${ep.pathname.replace(/\/+$/, "")}/download`) {
    const t = u.searchParams.get("t") ?? "";
    try {
      const body = t.slice(0, t.indexOf("."));
      const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
      if (typeof json?.b === "string" && typeof json?.p === "string") return { bucket: canonicalBucket(json.b), path: json.p };
    } catch {
      return null;
    }
    return null;
  }
  if (!conf.publicBaseUrl) return null;
  const base = new URL(conf.publicBaseUrl);
  if (base.host !== u.host) return null;
  const basePath = base.pathname.replace(/\/+$/, "");
  if (!u.pathname.startsWith(`${basePath}/`)) return null;
  let key: string;
  try {
    key = u.pathname
      .slice(basePath.length + 1)
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");
  } catch {
    return null;
  }
  const fixed = conf.defaultBucket ? canonicalBucket(conf.defaultBucket) : currentBucket;
  const cap = parsePrefixedKey(conf.capabilityPrefix ?? DEFAULT_CAPABILITY_PREFIX, key, fixed);
  if (cap) {
    const m = new RegExp(`^((?:.*/)?)[A-Za-z0-9_-]{${CAP_TOKEN_LEN}}_([^/]+)$`).exec(cap.rest);
    if (m) return { bucket: cap.bucket, path: m[1] + m[2] };
  }
  const pub = parsePrefixedKey(conf.prefix ?? DEFAULT_PREFIX, key, fixed);
  if (!pub || !pub.rest) return null;
  try {
    return { bucket: canonicalBucketName(pub.bucket, nameOpts()), path: pub.rest };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Endpoint calls
// ---------------------------------------------------------------------------

function endpointUrl(conf: StorageWebConfig, path: string): string {
  const ep = conf.endpoint.replace(/\/+$/, "");
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith("/")) {
    // The handler answers with paths under its base ("/storage/upload?..."); keep the endpoint origin.
    return new URL(path, ep).toString();
  }
  return `${ep}/${path}`;
}

async function authHeaders(conf: StorageWebConfig): Promise<Record<string, string>> {
  const t = await conf.getAuthToken?.();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

function doFetch(conf: StorageWebConfig, input: string, init: RequestInit): Promise<Response> {
  const f = conf.fetch ?? fetch;
  return f(input, init);
}

async function errorFrom(res: Response): Promise<StorageError> {
  const text = await res.text().catch(() => "");
  let code = "unknown";
  let message = `Request failed with status ${res.status}`;
  try {
    const j = JSON.parse(text);
    if (j?.error?.code) code = String(j.error.code);
    if (j?.error?.message) message = String(j.error.message);
  } catch {
    if (res.status === 403 || res.status === 401) code = "unauthorized";
    else if (res.status === 404) code = "object-not-found";
  }
  return new StorageError(code, message, res.status, text || null);
}

/** POST to the handler; the response itself (checked for errors), for callers that read bytes. */
async function postRaw(conf: StorageWebConfig, path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  let res: Response;
  try {
    res = await doFetch(conf, endpointUrl(conf, path), {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authHeaders(conf)) },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e: any) {
    if (e?.name === "AbortError") throw new StorageError("canceled", "User canceled the upload/download.");
    throw new StorageError("retry-limit-exceeded", `Network error: ${e?.message || e}`);
  }
  if (!res.ok) throw await errorFrom(res);
  return res;
}

async function postJson<T>(conf: StorageWebConfig, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return (await (await postRaw(conf, path, body, signal)).json()) as T;
}

/** Download URLs we already know (from uploads), so getDownloadURL needs no round trip. */
const urlCache = new Map<string, string>();

// ---------------------------------------------------------------------------
// Metadata / results
// ---------------------------------------------------------------------------

export interface UploadMetadata {
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  customMetadata?: Record<string, string>;
  md5Hash?: string;
}

export interface FullMetadata extends UploadMetadata {
  bucket: string;
  fullPath: string;
  name: string;
  size: number;
  timeCreated: string;
  updated: string;
  generation: string;
  metageneration: string;
  ref?: StorageReference;
  downloadTokens?: string[];
}

export interface UploadResult {
  readonly metadata: FullMetadata;
  readonly ref: StorageReference;
}

type UploadData = Blob | Uint8Array | ArrayBuffer;

function sizeOf(data: UploadData): number {
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (data instanceof Uint8Array) return data.byteLength;
  return (data as Blob).size;
}

function contentTypeFor(r: StorageReference, data: UploadData, md?: UploadMetadata | null): string {
  return md?.contentType || ((data as Blob).type ?? "") || guessContentType(r.fullPath) || "application/octet-stream";
}

function assertObject(r: StorageReference, op: string): void {
  if (!r.fullPath) {
    throw new StorageError("invalid-root-operation", `The operation '${op}' cannot be performed on a root reference, create a non-root reference using child, such as .child('file.png').`);
  }
}

function toMetadata(r: StorageReference, j: any): FullMetadata {
  // Defaults as Firebase Storage reports them: "file", inline, identity and an empty customMetadata when unset.
  const md: FullMetadata & { type: "file" } = {
    type: "file",
    bucket: r.bucket,
    fullPath: r.fullPath,
    name: r.name,
    size: Number(j.size ?? 0),
    contentType: j.contentType ?? undefined,
    cacheControl: j.cacheControl ?? undefined,
    contentDisposition: j.contentDisposition ?? "inline",
    contentEncoding: j.contentEncoding ?? "identity",
    contentLanguage: j.contentLanguage ?? undefined,
    customMetadata: j.customMetadata ?? {},
    md5Hash: j.md5Hash ?? undefined,
    timeCreated: j.timeCreated,
    updated: j.updated,
    generation: j.generation ? String(j.generation) : String(Date.parse(j.updated || "") * 1000 || 0),
    metageneration: j.metageneration ? String(j.metageneration) : "1",
    ref: r,
  };
  for (const k of Object.keys(md) as (keyof FullMetadata)[]) if (md[k] === undefined) delete md[k];
  return md;
}

// ---------------------------------------------------------------------------
// Upload task
// ---------------------------------------------------------------------------

export type TaskState = "running" | "paused" | "success" | "canceled" | "error";
export const TaskState = {
  RUNNING: "running",
  PAUSED: "paused",
  SUCCESS: "success",
  CANCELED: "canceled",
  ERROR: "error",
} as const;
export const TaskEvent = { STATE_CHANGED: "state_changed" } as const;

export interface UploadTaskSnapshot {
  bytesTransferred: number;
  totalBytes: number;
  state: TaskState;
  /** The upload metadata passed in (or null) while running; the object's full metadata after success. */
  metadata: FullMetadata;
  task: UploadTask;
  ref: StorageReference;
}

interface Observer {
  next?: (s: UploadTaskSnapshot) => unknown;
  error?: (e: StorageError) => unknown;
  complete?: () => unknown;
}

/** Firebase's internal task states; "pausing" and "canceling" show as "running". */
type InternalState = "running" | "pausing" | "paused" | "success" | "canceling" | "canceled" | "error";

function externalState(s: InternalState): TaskState {
  if (s === "pausing" || s === "canceling") return "running";
  return s;
}

/** Same constants as the Firebase SDK: data over 256 KiB goes resumable, chunks start at 256 KiB and double. */
const RESUMABLE_UPLOAD_CHUNK_SIZE = 256 * 1024;
const MAX_CHUNK_SIZE = 32 * 1024 * 1024;
const DEFAULT_MIN_SLEEP_TIME_MILLIS = 1000;

function canceledError(): StorageError {
  return new StorageError("canceled", "User canceled the upload/download.");
}

function retryLimitExceeded(): StorageError {
  return new StorageError("retry-limit-exceeded", "Max retry time for operation exceeded, please try again.");
}

/** Firebase's retry rule (5xx, 408, 429), plus network failures (status 0), which the SDK retries in its transport. */
function isRetryable(e: StorageError): boolean {
  const s = e.status;
  return s === 0 ? e.code === "storage/retry-limit-exceeded" : (s >= 500 && s < 600) || s === 408 || s === 429;
}

/** Async microtask call, like the SDK's `async()` helper, so observers never run inside the caller's stack. */
function later(f: () => unknown): void {
  void Promise.resolve().then(f);
}

interface Pending<T> {
  promise: Promise<T>;
  cancel(): void;
}

/** One in-flight step of the task (a request plus local work), cancellable like the SDK's NetworkRequest. */
function pending<T>(work: (signal: AbortSignal, onAbort: (fn: () => void) => void) => Promise<T>): Pending<T> {
  const ac = new AbortController();
  const aborters: (() => void)[] = [];
  const promise = work(ac.signal, (fn) => aborters.push(fn)).catch((e) => {
    if (ac.signal.aborted) throw canceledError();
    throw e;
  });
  return {
    promise,
    cancel() {
      ac.abort();
      for (const f of aborters) f();
    },
  };
}

/** Random access to the upload data without copying it (Blob slices are read lazily, typed arrays are viewed). */
class UploadSource {
  readonly size: number;
  constructor(readonly data: UploadData) {
    this.size = sizeOf(data);
  }

  body(start: number, end: number): Blob | Uint8Array {
    if (this.data instanceof ArrayBuffer) return new Uint8Array(this.data, start, end - start);
    if (this.data instanceof Uint8Array) return this.data.subarray(start, end);
    return (this.data as Blob).slice(start, end);
  }

  async bytes(start: number, end: number): Promise<Uint8Array> {
    const b = this.body(start, end);
    return b instanceof Uint8Array ? b : new Uint8Array(await b.arrayBuffer());
  }
}

type SessionAnswer = { done: false; committed: number } | { done: true; result: any };

/** Reads the answer to a session PUT: 308 + committed offset, or 200 + the object. */
async function sessionAnswer(status: number, text: string, rangeHeader: string | null): Promise<SessionAnswer> {
  if (status === 308) {
    let committed = 0;
    try {
      const j = JSON.parse(text);
      if (typeof j?.committed === "number") committed = j.committed;
    } catch {
      const m = /bytes=0-(\d+)/.exec(rangeHeader ?? "");
      committed = m ? Number(m[1]) + 1 : 0;
    }
    return { done: false, committed };
  }
  return { done: true, result: JSON.parse(text) };
}

function errorFromText(status: number, text: string): StorageError {
  let code = "unknown";
  let message = `Request failed with status ${status}`;
  try {
    const j = JSON.parse(text);
    if (j?.error?.code) code = String(j.error.code);
    if (j?.error?.message) message = String(j.error.message);
  } catch {
    if (status === 403 || status === 401) code = "unauthorized";
    else if (status === 404) code = "object-not-found";
  }
  return new StorageError(code, message, status, text || null);
}

/** A network failure (no HTTP answer) as the SDK reports it once retries run out. */
function networkError(e: unknown): StorageError {
  return new StorageError("retry-limit-exceeded", `Network error: ${(e as Error)?.message || e}`, 0);
}

/**
 * One HTTP request of an upload. In browsers it goes through XMLHttpRequest, which reports upload progress; elsewhere
 * through fetch (progress then moves per chunk).
 */
function sendBytes(
  conf: StorageWebConfig,
  method: string,
  url: string,
  headers: Record<string, string>,
  body: Blob | Uint8Array | null,
  signal: AbortSignal,
  onAbort: (fn: () => void) => void,
  onProgress?: (loaded: number) => void
): Promise<{ status: number; text: string; range: string | null }> {
  const XHR = (globalThis as any).XMLHttpRequest;
  if (typeof XHR === "function" && !conf.fetch) {
    return new Promise((resolve, reject) => {
      const xhr = new XHR();
      xhr.open(method, url);
      for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
      if (xhr.upload && onProgress) xhr.upload.onprogress = (ev: { loaded: number }) => onProgress(ev.loaded);
      xhr.onload = () => resolve({ status: xhr.status, text: String(xhr.responseText ?? ""), range: xhr.getResponseHeader?.("range") ?? null });
      xhr.onerror = () => reject(networkError("XMLHttpRequest failed"));
      xhr.onabort = () => reject(canceledError());
      onAbort(() => xhr.abort());
      xhr.send(body);
    });
  }
  return (async () => {
    let res: Response;
    try {
      res = await doFetch(conf, url, { method, headers, body: body as BodyInit | null, signal, redirect: "manual" });
    } catch (e) {
      if (signal.aborted) throw canceledError();
      throw networkError(e);
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      if (signal.aborted) throw canceledError();
      throw networkError(e);
    }
    return { status: res.status, text, range: res.headers.get("range") };
  })();
}

/** Storage for resumable session URLs, so an upload can resume after a page reload (localStorage fits). */
export interface UploadSessionStore {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

/**
 * Upload task with the Firebase SDK's semantics: the same internal state machine (running, pausing, paused,
 * canceling, canceled, success, error), the same rules for what pause(), resume() and cancel() accept and return,
 * observers called asynchronously with a fresh snapshot (and at once when they subscribe), resumable chunked
 * uploads for data over 256 KiB with chunks doubling from 256 KiB, and retries with exponential backoff up to
 * `storage.maxUploadRetryTime`. A pause aborts the chunk in flight; resume() asks the server for its offset and goes
 * on from there. Differences: the backoff resets after a successful chunk, and with `configureStorageWeb({
 * uploadSessions })` an upload of the same data to the same path resumes its session after a page reload.
 */
export class UploadTask {
  private _transferred = 0;
  private _needToFetchStatus = false;
  private _observers: Observer[] = [];
  private _error: StorageError | undefined = undefined;
  private _uploadUrl: string | undefined = undefined;
  private _request: Pending<unknown> | undefined = undefined;
  private _chunkMultiplier = 1;
  private _state: InternalState = "running";
  private _metadata: FullMetadata | UploadMetadata | null;
  private _resolve: ((s: UploadTaskSnapshot) => void) | undefined;
  private _reject: ((e: StorageError) => void) | undefined;
  private readonly _promise: Promise<UploadTaskSnapshot>;
  private readonly _resumable: boolean;
  private readonly _source: UploadSource;
  private readonly _contentType: string;
  private sleepTime = 0;
  private _backoffPending = false;
  private readonly maxSleepTime: number;
  private pendingTimeout: ReturnType<typeof setTimeout> | undefined;
  /** CRC-32C of the data's first `offset` bytes, kept as chunks are acknowledged. */
  private _crc = { offset: 0, value: 0 };
  /** Key of this upload in the session store, when one is configured; the restored session still to be confirmed. */
  private _sessionKey: string | null | undefined = undefined;
  private _restored = false;

  constructor(
    private readonly _ref: StorageReference,
    data: UploadData,
    metadata: UploadMetadata | null = null
  ) {
    this._source = new UploadSource(data);
    this._metadata = metadata;
    this._contentType = contentTypeFor(_ref, data, metadata);
    this._resumable = this._source.size > RESUMABLE_UPLOAD_CHUNK_SIZE;
    this.maxSleepTime = _ref.storage.maxUploadRetryTime;
    this._promise = new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
      this._start();
    });
    // Prevent unhandled rejections when nobody awaits the task.
    this._promise.then(null, () => undefined);
  }

  private get conf(): StorageWebConfig {
    return confOf(this._ref.storage);
  }

  private _errorHandler = (error: StorageError) => {
    this._request = undefined;
    this._chunkMultiplier = 1;
    if (error.code === "storage/canceled") {
      this._needToFetchStatus = true;
      this.completeTransitions_();
      return;
    }
    if (this._restored && (error.status === 404 || error.status === 403 || error.status === 410)) {
      // A session saved before a reload that the server no longer knows: start a fresh one.
      this._restored = false;
      this._uploadUrl = undefined;
      void this.forgetSession();
      this.completeTransitions_();
      return;
    }
    if (isRetryable(error)) {
      if (this.sleepTime > this.maxSleepTime) {
        this._error = retryLimitExceeded();
        this._transition("error");
        return;
      }
      this.sleepTime = Math.max(this.sleepTime * 2, DEFAULT_MIN_SLEEP_TIME_MILLIS);
      this._needToFetchStatus = true;
      this._backoffPending = true;
      this.completeTransitions_();
      return;
    }
    this._error = error;
    this._transition("error");
  };

  private _start(): void {
    if (this._state !== "running") return;
    if (this._request !== undefined || this.pendingTimeout !== undefined) return;
    if (this._backoffPending) {
      // After a retryable failure every next request (session start, offset query, chunk) waits `sleepTime`.
      this.pendingTimeout = setTimeout(() => {
        this.pendingTimeout = undefined;
        this._backoffPending = false;
        this._start();
      }, this.sleepTime);
      return;
    }
    if (this._resumable) {
      if (this._uploadUrl === undefined) this._createResumable();
      else if (this._needToFetchStatus) this._fetchStatus();
      else
        this.pendingTimeout = setTimeout(() => {
          this.pendingTimeout = undefined;
          this._continueUpload();
        }, 0);
    } else {
      this._oneShotUpload();
    }
  }

  /** Runs `cb` if the task is still running once the current tick is over; settles a pause or cancel otherwise. */
  private _resolveToken(cb: () => void): void {
    void Promise.resolve().then(() => {
      switch (this._state) {
        case "running":
          cb();
          break;
        case "canceling":
          this._transition("canceled");
          break;
        case "pausing":
          this._transition("paused");
          break;
      }
    });
  }

  private _run<T>(work: (signal: AbortSignal, onAbort: (fn: () => void) => void) => Promise<T>, ok: (v: T) => void): void {
    const req = pending(work);
    this._request = req;
    req.promise.then(
      (v) => {
        if (this._request !== req) return;
        ok(v);
      },
      (e) => {
        if (this._request !== req) return;
        this._errorHandler(e instanceof StorageError ? e : new StorageError("unknown", String((e as Error)?.message || e)));
      }
    );
  }

  private async sessionKey(): Promise<string | null> {
    const store = webConfig?.uploadSessions;
    if (!store) return null;
    if (this._sessionKey !== undefined) return this._sessionKey;
    // Same path, size, type and first megabyte (plus name and mtime for files): the same upload.
    const head = await this._source.bytes(0, Math.min(this._source.size, 1024 * 1024));
    const f = this._source.data as { name?: unknown; lastModified?: unknown };
    const file = typeof f.name === "string" ? `${f.name}:${String(f.lastModified ?? "")}` : "";
    this._sessionKey = `cinder-upload:${this._ref.bucket}/${this._ref.fullPath}:${this._source.size}:${this._contentType}:${file}:${crc32c(head)}`;
    return this._sessionKey;
  }

  private async forgetSession(): Promise<void> {
    const store = webConfig?.uploadSessions;
    const key = this._sessionKey;
    if (!store || !key) return;
    try {
      await store.removeItem(key);
    } catch {
      // A store that cannot forget only costs a failed resume later.
    }
  }

  private _createResumable(): void {
    this._resolveToken(() => {
      this._run(
        async (signal) => {
          const store = webConfig?.uploadSessions;
          const key = store ? await this.sessionKey() : null;
          if (store && key && !this._restored && this._uploadUrl === undefined) {
            const saved = await store.getItem(key);
            if (saved) return { url: saved, restored: true };
          }
          const md = this._metadata as UploadMetadata | null;
          const res = await postJson<{ sessionUrl: string }>(
            this.conf,
            "resumable",
            {
              bucket: this._ref.bucket,
              path: this._ref.fullPath,
              contentType: this._contentType,
              size: this._source.size,
              customMetadata: md?.customMetadata,
              cacheControl: md?.cacheControl,
              contentDisposition: md?.contentDisposition,
              contentEncoding: md?.contentEncoding,
              contentLanguage: md?.contentLanguage,
            },
            signal
          );
          const url = endpointUrl(this.conf, res.sessionUrl);
          if (store && key) await store.setItem(key, url);
          return { url, restored: false };
        },
        ({ url, restored }) => {
          this._request = undefined;
          this._uploadUrl = url;
          this._restored = restored;
          // A restored session starts with an offset query; a new one starts at 0.
          this._needToFetchStatus = restored;
          this.completeTransitions_();
        }
      );
    });
  }

  private _fetchStatus(): void {
    const url = this._uploadUrl!;
    this._resolveToken(() => {
      this._run(
        async (signal, onAbort) => {
          const r = await sendBytes(this.conf, "PUT", url, { "content-range": `bytes */${this._source.size}` }, null, signal, onAbort);
          if (r.status !== 308 && (r.status < 200 || r.status >= 300)) throw errorFromText(r.status, r.text);
          return sessionAnswer(r.status, r.text, r.range);
        },
        (answer) => {
          this._request = undefined;
          this._restored = false;
          if (answer.done) {
            this._finishWith(answer.result);
            return;
          }
          this._updateProgress(answer.committed);
          this._needToFetchStatus = false;
          this.completeTransitions_();
        }
      );
    });
  }

  /** Folds the data up to `offset` into the running CRC-32C (from the local data, never the network). */
  private async crcUpTo(offset: number): Promise<number> {
    if (this._crc.offset > offset) this._crc = { offset: 0, value: 0 };
    while (this._crc.offset < offset) {
      const end = Math.min(offset, this._crc.offset + 8 * 1024 * 1024);
      this._crc = { offset: end, value: crc32c(await this._source.bytes(this._crc.offset, end), this._crc.value) };
    }
    return this._crc.value;
  }

  private _continueUpload(): void {
    const chunkSize = RESUMABLE_UPLOAD_CHUNK_SIZE * this._chunkMultiplier;
    const start = this._transferred;
    const total = this._source.size;
    const end = Math.min(total, start + chunkSize);
    const url = this._uploadUrl!;
    this._resolveToken(() => {
      this._run(
        async (signal, onAbort) => {
          const bytes = await this._source.bytes(start, end);
          const headers: Record<string, string> = { "content-range": `bytes ${start}-${end - 1}/${total}`, "content-type": "application/octet-stream" };
          if (end === total) headers["x-goog-hash"] = `crc32c=${crc32cToBase64(crc32c(bytes, await this.crcUpTo(start)))}`;
          const r = await sendBytes(this.conf, "PUT", url, headers, bytes, signal, onAbort, (loaded) => this._updateProgress(start + Math.min(loaded, end - start)));
          if (r.status !== 308 && (r.status < 200 || r.status >= 300)) throw errorFromText(r.status, r.text);
          const answer = await sessionAnswer(r.status, r.text, r.range);
          if (!answer.done && answer.committed === end && this._crc.offset === start) {
            this._crc = { offset: end, value: crc32c(bytes, this._crc.value) };
          }
          return answer;
        },
        (answer) => {
          this._increaseMultiplier();
          this._request = undefined;
          this.sleepTime = 0;
          if (answer.done) {
            this._finishWith(answer.result);
            return;
          }
          this._updateProgress(answer.committed);
          this.completeTransitions_();
        }
      );
    });
  }

  private _increaseMultiplier(): void {
    const currentSize = RESUMABLE_UPLOAD_CHUNK_SIZE * this._chunkMultiplier;
    if (currentSize * 2 < MAX_CHUNK_SIZE) this._chunkMultiplier *= 2;
  }

  private _oneShotUpload(): void {
    this._resolveToken(() => {
      this._run(
        async (signal, onAbort) => {
          const conf = this.conf;
          const md = this._metadata as UploadMetadata | null;
          const signed = await postJson<{ uploadUrl: string }>(
            conf,
            "sign",
            {
              bucket: this._ref.bucket,
              path: this._ref.fullPath,
              contentType: this._contentType,
              size: this._source.size,
              customMetadata: md?.customMetadata,
              cacheControl: md?.cacheControl,
              contentDisposition: md?.contentDisposition,
              contentEncoding: md?.contentEncoding,
              contentLanguage: md?.contentLanguage,
            },
            signal
          );
          const r = await sendBytes(conf, "PUT", endpointUrl(conf, signed.uploadUrl), { "content-type": this._contentType }, this._source.body(0, this._source.size), signal, onAbort, (loaded) =>
            this._updateProgress(Math.min(loaded, this._source.size))
          );
          if (r.status < 200 || r.status >= 300) throw errorFromText(r.status, r.text);
          try {
            return JSON.parse(r.text);
          } catch {
            throw new StorageError("unknown", "Invalid response from upload endpoint", r.status, r.text);
          }
        },
        (result) => {
          this._request = undefined;
          this._finishWith(result);
        }
      );
    });
  }

  private _finishWith(result: any): void {
    if (result?.downloadUrl) urlCache.set(`${this._ref.bucket}/${this._ref.fullPath}`, result.downloadUrl);
    void this.forgetSession();
    this._metadata = toMetadata(this._ref, result);
    this._updateProgress(this._source.size);
    this._transition("success");
  }

  private _updateProgress(transferred: number): void {
    const old = this._transferred;
    this._transferred = transferred;
    // Progress can go back (a chunk the server did not keep is sent again).
    if (this._transferred !== old) this._notifyObservers();
  }

  private _transition(state: InternalState): void {
    if (this._state === state) return;
    switch (state) {
      case "canceling":
      case "pausing":
        this._state = state;
        if (this._request !== undefined) {
          this._request.cancel();
        } else if (this.pendingTimeout) {
          clearTimeout(this.pendingTimeout);
          this.pendingTimeout = undefined;
          this.completeTransitions_();
        }
        break;
      case "running": {
        const wasPaused = this._state === "paused";
        this._state = state;
        if (wasPaused) {
          this._notifyObservers();
          this._start();
        }
        break;
      }
      case "paused":
        this._state = state;
        this._notifyObservers();
        break;
      case "canceled":
        this._error = canceledError();
        this._state = state;
        // The session's chunks are dropped right away instead of waiting for the sweeper.
        if (this._uploadUrl) {
          const url = this._uploadUrl;
          void sendBytes(this.conf, "DELETE", url, {}, null, new AbortController().signal, () => undefined).catch(() => undefined);
        }
        void this.forgetSession();
        this._notifyObservers();
        break;
      case "error":
      case "success":
        this._state = state;
        this._notifyObservers();
        break;
    }
  }

  private completeTransitions_(): void {
    switch (this._state) {
      case "pausing":
        this._transition("paused");
        break;
      case "canceling":
        this._transition("canceled");
        break;
      case "running":
        this._start();
        break;
    }
  }

  get snapshot(): UploadTaskSnapshot {
    return {
      bytesTransferred: this._transferred,
      totalBytes: this._source.size,
      state: externalState(this._state),
      metadata: this._metadata as FullMetadata,
      task: this,
      ref: this._ref,
    };
  }

  /**
   * Subscribes to state changes. The observer is called right away (asynchronously) with the current state, then on
   * every change: `next` while running or paused, then `complete` on success or `error` on failure or cancel.
   */
  on(
    _event: "state_changed" | string,
    nextOrObserver?: ((s: UploadTaskSnapshot) => unknown) | Observer | null,
    error?: ((e: StorageError) => unknown) | null,
    complete?: (() => unknown) | null
  ): () => void {
    const asFunctions = typeof nextOrObserver === "function" || error != null || complete != null;
    const o: Observer = asFunctions
      ? { next: (nextOrObserver as Observer["next"]) ?? undefined, error: error ?? undefined, complete: complete ?? undefined }
      : { next: (nextOrObserver as Observer | null)?.next, error: (nextOrObserver as Observer | null)?.error, complete: (nextOrObserver as Observer | null)?.complete };
    this._observers.push(o);
    this._notifyObserver(o);
    return () => {
      const i = this._observers.indexOf(o);
      if (i !== -1) this._observers.splice(i, 1);
    };
  }

  then<A = UploadTaskSnapshot, B = never>(
    onFulfilled?: ((s: UploadTaskSnapshot) => A | PromiseLike<A>) | null,
    onRejected?: ((e: StorageError) => B | PromiseLike<B>) | null
  ): Promise<A | B> {
    return this._promise.then(onFulfilled, onRejected);
  }

  catch<B = never>(onRejected?: ((e: StorageError) => B | PromiseLike<B>) | null): Promise<UploadTaskSnapshot | B> {
    return this.then(null, onRejected);
  }

  private _notifyObservers(): void {
    this._finishPromise();
    for (const o of this._observers.slice()) this._notifyObserver(o);
  }

  private _finishPromise(): void {
    if (this._resolve === undefined) return;
    const s = externalState(this._state);
    if (s === "success") {
      const snap = this.snapshot;
      const resolve = this._resolve;
      later(() => resolve(snap));
    } else if (s === "canceled" || s === "error") {
      const err = this._error!;
      const reject = this._reject!;
      later(() => reject(err));
    } else return;
    this._resolve = undefined;
    this._reject = undefined;
  }

  private _notifyObserver(o: Observer): void {
    const s = externalState(this._state);
    const call = (f: () => unknown) =>
      later(() => {
        try {
          f();
        } catch (e) {
          console.error("[cinder storage] upload observer threw:", e);
        }
      });
    switch (s) {
      case "running":
      case "paused":
        if (o.next) {
          const snap = this.snapshot;
          const next = o.next;
          call(() => next.call(o, snap));
        }
        break;
      case "success":
        if (o.complete) {
          const complete = o.complete;
          call(() => complete.call(o));
        }
        break;
      case "canceled":
      case "error":
        if (o.error) {
          const err = this._error!;
          const onError = o.error;
          call(() => onError.call(o, err));
        }
        break;
    }
  }

  /** Resumes a paused task. Has no effect on a running or finished task. True if it took effect. */
  resume(): boolean {
    const valid = this._state === "paused" || this._state === "pausing";
    if (valid) this._transition("running");
    return valid;
  }

  /** Pauses a running task (the chunk in flight is aborted). Has no effect on a paused or finished task. */
  pause(): boolean {
    const valid = this._state === "running";
    if (valid) this._transition("pausing");
    return valid;
  }

  /** Cancels a running (or pausing) task, as the Firebase SDK does; a paused task has to be resumed first. */
  cancel(): boolean {
    const valid = this._state === "running" || this._state === "pausing";
    if (valid) this._transition("canceling");
    return valid;
  }
}

export function uploadBytesResumable(r: StorageReference, data: UploadData, metadata?: UploadMetadata): UploadTask {
  assertObject(r, "uploadBytesResumable");
  return new UploadTask(r, data, metadata ?? null);
}

export function uploadBytes(r: StorageReference, data: UploadData, metadata?: UploadMetadata): Promise<UploadResult> {
  assertObject(r, "uploadBytes");
  return new UploadTask(r, data, metadata ?? null).then((snap) => ({ metadata: snap.metadata, ref: r }));
}

export const StringFormat = { RAW: "raw", BASE64: "base64", BASE64URL: "base64url", DATA_URL: "data_url" } as const;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function uploadString(
  r: StorageReference,
  value: string,
  format: "raw" | "base64" | "base64url" | "data_url" = "raw",
  metadata?: UploadMetadata
): Promise<UploadResult> {
  assertObject(r, "uploadString");
  let bytes: Uint8Array;
  let md = metadata;
  if (format === "raw") bytes = new TextEncoder().encode(value);
  else if (format === "data_url") {
    const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(value);
    if (!m) throw new StorageError("invalid-format", "String does not match format 'data_url'");
    bytes = m[2] ? b64ToBytes(m[3]) : new TextEncoder().encode(decodeURIComponent(m[3]));
    if (m[1] && !md?.contentType) md = { ...md, contentType: m[1] };
  } else bytes = b64ToBytes(value);
  return uploadBytes(r, bytes, md);
}

// ---------------------------------------------------------------------------
// Download URL / delete
// ---------------------------------------------------------------------------

// Like the Firebase SDK, argument errors (root references, bad options) throw synchronously; the rest rejects.

export function getDownloadURL(r: StorageReference): Promise<string> {
  assertObject(r, "getDownloadURL");
  return downloadUrlOf(r);
}

async function downloadUrlOf(r: StorageReference): Promise<string> {
  const conf = confOf(r.storage);
  if (!serverIssuedUrl(conf, r.bucket, r.fullPath)) {
    // Public backend: the URL is deterministic. Unlike the Firebase SDK this does not check that the object exists.
    return publicUrlOf(conf, r.bucket, r.fullPath);
  }
  const cached = urlCache.get(`${r.bucket}/${r.fullPath}`);
  if (cached) return cached;
  const { url } = await postJson<{ url: string }>(conf, "url", { bucket: r.bucket, path: r.fullPath });
  urlCache.set(`${r.bucket}/${r.fullPath}`, url);
  return url;
}

/**
 * Display URL for a stored Google Storage link (firebasestorage.googleapis.com, storage.googleapis.com, ...) that
 * points at a bucket listed in `migratedBuckets`: the same public URL getDownloadURL builds, so images saved before
 * the move load from the new backend. Synchronous, no round trip. Comes back unchanged for non-Google URLs, other
 * buckets, gs:// URIs, and objects whose URL only the server can issue (private buckets, signed backends).
 */
export function publicUrlForGoogleUrl(url: string): string {
  if (!url || !/^https?:\/\//i.test(url)) return url;
  const conf = webConfig;
  if (!conf?.publicBaseUrl || conf.serverUrls) return url;
  const parsed = parseGoogleStorageUrl(url);
  if (!parsed || !parsed.path) return url;
  try {
    const bucket = canonicalBucket(parsed.bucket);
    const migrated = new Set((conf.migratedBuckets ?? []).map((b) => canonicalBucket(b)));
    if (!migrated.has(bucket)) return url;
    if (isPrivateObject(bucket, parsed.path, conf)) return url;
    return publicUrlOf(conf, bucket, parsed.path);
  } catch {
    return url;
  }
}

export function deleteObject(r: StorageReference): Promise<void> {
  assertObject(r, "deleteObject");
  return (async () => {
    await postJson(confOf(r.storage), "delete", { bucket: r.bucket, path: r.fullPath });
    urlCache.delete(`${r.bucket}/${r.fullPath}`);
  })();
}

// ---------------------------------------------------------------------------
// List / metadata / bytes
// ---------------------------------------------------------------------------

export interface ListOptions {
  /** 1 to 1000 objects per page (default 1000); the page's folders (prefixes) come on top of them. */
  maxResults?: number | null;
  /** nextPageToken of the previous page. */
  pageToken?: string | null;
}

export interface ListResult {
  /** "Folders" one level below the reference. */
  prefixes: StorageReference[];
  /** Objects directly under the reference. */
  items: StorageReference[];
  nextPageToken?: string;
}

/** `list(ref, { maxResults, pageToken })`: one page of one folder level (authorize "list" on the server). */
export function list(r: StorageReference, options?: ListOptions | null): Promise<ListResult> {
  const max = options?.maxResults;
  if (max !== undefined && max !== null) {
    if (typeof max !== "number" || Number.isNaN(max)) throw new StorageError("invalid-argument", "Invalid argument 'options.maxResults'. Expected a number.");
    if (max < 1) throw new StorageError("invalid-argument", "Invalid value for 'options.maxResults'. Expected 1 or greater.");
    if (max > 1000) throw new StorageError("invalid-argument", "Invalid value for 'options.maxResults'. Expected 1000 or less.");
  }
  return listPage(r, max ?? undefined, options?.pageToken ?? undefined);
}

async function listPage(r: StorageReference, max: number | undefined, pageToken: string | undefined): Promise<ListResult> {
  const res = await postJson<{ prefixes: string[]; items: string[]; nextPageToken?: string }>(confOf(r.storage), "list", {
    bucket: r.bucket,
    path: r.fullPath,
    ...(max ? { maxResults: Math.floor(max) } : {}),
    ...(pageToken ? { pageToken } : {}),
  });
  return {
    prefixes: res.prefixes.map((p) => new StorageReference(r.storage, r.bucket, p)),
    items: res.items.map((p) => new StorageReference(r.storage, r.bucket, p)),
    ...(res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}),
  };
}

/** `listAll(ref)`: every page of one folder level. */
export async function listAll(r: StorageReference): Promise<ListResult> {
  const out: ListResult = { prefixes: [], items: [] };
  let pageToken: string | undefined;
  do {
    const page = await list(r, { pageToken });
    for (const p of page.prefixes) if (!out.prefixes.some((q) => q.fullPath === p.fullPath)) out.prefixes.push(p);
    out.items.push(...page.items);
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

/** `getMetadata(ref)`. storage/object-not-found when missing. */
export function getMetadata(r: StorageReference): Promise<FullMetadata> {
  assertObject(r, "getMetadata");
  return Promise.resolve()
    .then(() => postJson(confOf(r.storage), "metadata", { bucket: r.bucket, path: r.fullPath }))
    .then((j) => toMetadata(r, j));
}

export interface SettableMetadata {
  cacheControl?: string | null;
  contentDisposition?: string | null;
  contentEncoding?: string | null;
  contentLanguage?: string | null;
  contentType?: string | null;
  /** A null value removes that key; other keys are kept. */
  customMetadata?: Record<string, string | null> | null;
}

/**
 * `updateMetadata(ref, metadata)`: given fields replace, null clears (authorize "update" on the server). The server's
 * content type policy still applies: a type outside its inline list stays download-only.
 */
export function updateMetadata(r: StorageReference, metadata: SettableMetadata): Promise<FullMetadata> {
  assertObject(r, "updateMetadata");
  return Promise.resolve()
    .then(() => postJson(confOf(r.storage), "update-metadata", { bucket: r.bucket, path: r.fullPath, metadata }))
    .then((res) => {
    urlCache.delete(`${r.bucket}/${r.fullPath}`);
    return toMetadata(r, res);
  });
}

function bytesRequest(r: StorageReference, op: string, maxDownloadSizeBytes?: number): Promise<Response> {
  assertObject(r, op);
  if (maxDownloadSizeBytes !== undefined && (!Number.isInteger(maxDownloadSizeBytes) || maxDownloadSizeBytes < 0)) {
    throw new StorageError("invalid-argument", "maxDownloadSizeBytes must be a non-negative integer.");
  }
  return Promise.resolve().then(() =>
    postRaw(confOf(r.storage), "bytes", { bucket: r.bucket, path: r.fullPath, ...(maxDownloadSizeBytes !== undefined ? { maxBytes: maxDownloadSizeBytes } : {}) })
  );
}

/** `getBytes(ref, maxDownloadSizeBytes?)`: the object's bytes, the first `maxDownloadSizeBytes` of them when given. */
export function getBytes(r: StorageReference, maxDownloadSizeBytes?: number): Promise<ArrayBuffer> {
  return bytesRequest(r, "getBytes", maxDownloadSizeBytes).then((res) => res.arrayBuffer());
}

/**
 * `getBlob(ref, maxDownloadSizeBytes?)`. The Blob's type is the stored type when the server's policy serves it inline,
 * else application/octet-stream, so an object URL of an uploaded HTML or SVG file cannot run as a page of your origin.
 */
export function getBlob(r: StorageReference, maxDownloadSizeBytes?: number): Promise<Blob> {
  return bytesRequest(r, "getBlob", maxDownloadSizeBytes).then(async (res) => {
    const type = res.headers.get("content-type") ?? "application/octet-stream";
    return new Blob([await res.arrayBuffer()], { type });
  });
}

/** `getStream(ref, maxDownloadSizeBytes?)`: a web ReadableStream of the bytes (Firebase offers it in Node only). */
export function getStream(r: StorageReference, maxDownloadSizeBytes?: number): Promise<ReadableStream<Uint8Array>> {
  return bytesRequest(r, "getStream", maxDownloadSizeBytes).then(async (res) => res.body ?? new Blob([await res.arrayBuffer()]).stream());
}

const emulators = new WeakMap<FirebaseStorage, { endpoint: string; token?: string }>();

/**
 * `connectStorageEmulator(storage, host, port, { mockUserToken })`: points this storage instance at a local
 * storage handler, `http://host:port/storage` (what `cinder-storage serve --dev` listens on), instead of the
 * Firebase emulator. A string `mockUserToken` is sent as the bearer token.
 */
export function connectStorageEmulator(storage: FirebaseStorage, host: string, port: number, options?: { mockUserToken?: unknown }): void {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const token = typeof options?.mockUserToken === "string" ? options.mockUserToken : undefined;
  emulators.set(storage, { endpoint: `http://${h}:${port}/storage`, token });
  urlCache.clear();
}
