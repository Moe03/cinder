// Configuration for the browser docstore client (one per bundle, see below).

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface AuthTokenContext {
  appName: string;
  databaseId: string;
  /** True after the server rejected the previous token. Refresh it if you can. */
  forceRefresh: boolean;
}

/**
 * Returns the session token for `hello`. It may also return `{ token, uid }`: the uid scopes
 * persisted pending writes and cached data to the signed-in user (the gateway's `ready.uid`,
 * when present, takes precedence).
 */
export type AuthTokenResult = string | { token: string | null; uid?: string | null } | null | undefined;
export type AuthTokenProvider = (ctx: AuthTokenContext) => Promise<AuthTokenResult> | AuthTokenResult;

export interface DocstoreWebConfig {
  /** Gateway URL, or a function of the database id. Default: wss://<location.host>/docstore/ws */
  url?: string | ((databaseId: string) => string);
  /** WebSocket implementation. Default: globalThis.WebSocket. */
  WebSocket?: WebSocketCtor;
  /** First reconnect delay; doubles per attempt up to reconnectMaxMs (with jitter). */
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  /** Timeout for reads (get, query, count). Writes never time out; they wait in the offline queue. */
  requestTimeoutMs?: number;
  /** Keep a server subscription alive this long after its last listener leaves (fast re-mounts). */
  unsubscribeDelayMs?: number;
  /** Max wait for listeners to catch up with an acknowledged write before the overlay is dropped. */
  releaseTimeoutMs?: number;
  /**
   * App-level ping interval. A ping goes out when the socket has been quiet this long; 0 disables pings (and the
   * dead-link checks below).
   */
  heartbeatMs?: number;
  /**
   * While the page is visible, a ping that gets no answer in this time means the link is dead (half-open after a
   * network switch, sleep or a NAT timeout): the socket is recycled at once and the session resumes, so missed
   * snapshots arrive right away. While hidden, an unanswered ping is judged on the next heartbeat instead, because
   * background tabs run timers late.
   */
  pingTimeoutMs?: number;
  /**
   * When the page comes back (visible, online, focus, pageshow), an open socket is probed with a ping; no answer in
   * this time recycles it. A phone or laptop that slept, or a tab the OS froze, usually comes back with a socket that
   * looks open but is dead, and the heartbeat alone would take up to a few intervals to notice. 0 disables the probe.
   */
  wakeProbeTimeoutMs?: number;
  /** A socket that has not completed the hello/ready handshake in this time is recycled. */
  connectTimeoutMs?: number;
  /**
   * Close the socket after the page has been hidden (document.visibilityState) this long with nothing in flight
   * (no unacknowledged write, no pending read). Coming back, or any new listen / read / write, reconnects at once:
   * the server resumes the session from each listener's last version, or sends fresh snapshots. 0 = never (default).
   */
  hiddenPauseMs?: number;
  /** Soft cap on cached documents (LRU; documents used by live listeners are never evicted). */
  maxCachedDocs?: number;
  /** Soft cap on cached query results. */
  maxCachedQueries?: number;
  /**
   * IndexedDB persistence for Firestore instances that initializeFirestore gave no localCache, decided per app name
   * and database id (null = memory only, the default). With `include`, only those documents are kept on disk (see
   * PersistenceSettings.include in client.ts). Read when an instance first connects, so set it before any use.
   */
  defaultPersistence?: DefaultPersistence | null;
}

export type DefaultPersistence = (
  appName: string,
  databaseId: string
) => { cacheSizeBytes?: number; include?: (path: string) => boolean } | null | undefined;

export interface ResolvedConfig {
  url: string | ((databaseId: string) => string) | undefined;
  WebSocket: WebSocketCtor | undefined;
  reconnectInitialMs: number;
  reconnectMaxMs: number;
  requestTimeoutMs: number;
  unsubscribeDelayMs: number;
  releaseTimeoutMs: number;
  maxCachedDocs: number;
  maxCachedQueries: number;
  heartbeatMs: number;
  pingTimeoutMs: number;
  wakeProbeTimeoutMs: number;
  connectTimeoutMs: number;
  hiddenPauseMs: number;
  defaultPersistence: DefaultPersistence | null;
}

const DEFAULTS: ResolvedConfig = {
  url: undefined,
  WebSocket: undefined,
  reconnectInitialMs: 250,
  reconnectMaxMs: 15000,
  requestTimeoutMs: 60000,
  unsubscribeDelayMs: 2000,
  releaseTimeoutMs: 5000,
  maxCachedDocs: 20000,
  maxCachedQueries: 500,
  heartbeatMs: 20000,
  pingTimeoutMs: 5000,
  wakeProbeTimeoutMs: 2000,
  connectTimeoutMs: 15000,
  hiddenPauseMs: 0,
  defaultPersistence: null,
};

// All of this is per copy of this module, never page-wide (globalThis). A page can run two bundles of this module
// at once: an embeddable widget loaded next to an app that bundles its own copy, or an embed pasted twice. Each bundle
// configures its own gateway URL and its own token provider (bound to its own auth instance). Shared, the second bundle used the first one's gateway and
// sent the first one's ID token, and one bundle's sign-in restarted the other bundle's sockets.
let config: ResolvedConfig = { ...DEFAULTS };
let authProvider: AuthTokenProvider | null = null;
const authListenerSet = new Set<() => void>();
/** Gateway URL per app name, from initializeApp({ cinder: { firestoreUrl } }) (app.ts). */
const appUrls = new Map<string, string>();

/** @internal Sets (or with null, clears) the gateway URL of one app name. Used by app.ts. */
export function setAppGatewayUrl(appName: string, url: string | null): void {
  if (url) appUrls.set(appName, url);
  else appUrls.delete(appName);
}

export function getConfig(): ResolvedConfig {
  return config;
}

export function configureDocstoreWeb(c: DocstoreWebConfig): void {
  const cur = getConfig();
  for (const [k, v] of Object.entries(c)) {
    if (v !== undefined) (cur as unknown as Record<string, unknown>)[k] = v;
  }
}

/** @internal test helper */
export function _resetDocstoreWebConfig(): void {
  config = { ...DEFAULTS };
  authProvider = null;
  appUrls.clear();
}

function authListeners(): Set<() => void> {
  return authListenerSet;
}

export function getAuthTokenProvider(): AuthTokenProvider | null {
  return authProvider;
}

/**
 * Sets the function that returns the session token sent in `hello`. Open connections
 * reconnect with the new token (listeners resume, nothing is lost).
 */
export function setDocstoreAuthTokenProvider(fn: AuthTokenProvider | null): void {
  authProvider = fn;
  notifyDocstoreAuthChanged();
}

/** Call when the signed-in user or the token changes (e.g. from onIdTokenChanged). */
export function notifyDocstoreAuthChanged(): void {
  for (const l of [...authListeners()]) l();
}

/** @internal */
export function onAuthChanged(l: () => void): () => void {
  authListeners().add(l);
  return () => authListeners().delete(l);
}

/** Gateway URL: the app's own firestoreUrl (initializeApp), else configureDocstoreWeb({ url }), else this page's host. */
export function resolveUrl(databaseId: string, appName?: string): string {
  const own = appName === undefined ? undefined : appUrls.get(appName);
  if (own) return own;
  const u = getConfig().url;
  if (typeof u === "function") return u(databaseId);
  if (typeof u === "string") return u;
  const loc = (globalThis as { location?: { protocol: string; host: string } }).location;
  if (loc?.host) return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}/docstore/ws`;
  throw new Error("docstore: no gateway URL. Call configureDocstoreWeb({ url }).");
}
