/**
 * Firebase session bridge (browser side). On the first load of your app after the switch, a Firebase app name that
 * has no session on the new auth server yet ("[DEFAULT]", or any named app) is signed in from the Firebase session
 * the old build left in this origin's storage:
 *
 * 1. Read the persisted Firebase user. firebase/auth v10 keeps it under `firebase:authUser:<apiKey>:<appName>` in
 *    IndexedDB `firebaseLocalStorageDb` / store `firebaseLocalStorage` (default persistence), or in localStorage /
 *    sessionStorage when IndexedDB was unavailable. The record holds `stsTokenManager` { accessToken (ID token),
 *    refreshToken, expirationTime } and `apiKey`. Custom-token sessions look the same; their ID token
 *    carries the custom claims.
 * 2. Use the ID token when it is valid for 5 more minutes, else refresh it at securetoken.googleapis.com with the
 *    refresh token (works while the Firebase project exists).
 * 3. Send it to the auth server `POST /firebase-bridge/sign-in` (via the `exchange` callback web.ts passes in), which
 *    verifies it against Google's keys and returns a session token.
 * 4. When the refresh fails for a reason that is not about the user (the Firebase project, its API key or
 *    securetoken.googleapis.com is gone, or the network), send the newest stored ID token even though it expired.
 *    The server accepts it only inside its stale grace (CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS), once. A refresh
 *    refused because of the user (revoked, disabled, deleted) never falls back.
 *
 * Nothing Firebase-side is changed or deleted: the IndexedDB record stays as it was, the refreshed token is not
 * written back. The IndexedDB database is opened without creating it when it does not exist.
 *
 * Loop safety: once an app has a session on the new auth server in this browser (bridged or signed in directly), or once the
 * user signs out, the marker `cinder:bridge:<appName>` is set and the bridge never runs again for that app, so a
 * sign-out is final. Definitive failures (bad record, refresh refused, server says no) set the marker too; network
 * errors, 429 and 5xx are retried on later loads, at most MAX_ATTEMPTS times. Every failure resolves to "signed
 * out", so the app shows its normal login page.
 *
 * Tabs: the bridge runs under a Web Lock per app name (a localStorage lease where Web Locks are missing), stores the
 * session before it lets go, and re-checks for a session another tab created while it waited, so several tabs
 * opening at once make one request.
 */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface FirebaseBridgeWebConfig {
  /** Firebase project the old sessions belong to (ID token `aud`). */
  projectId: string;
  /** Token refresh endpoint. Default Google's; tests point it at a stand-in. */
  securetokenUrl?: string;
  /** Upper bound for the whole bridge on one page load (default 10 s); past it the user is signed out. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  indexedDB?: IDBFactory | null;
  localStorage?: StorageLike | null;
  sessionStorage?: StorageLike | null;
  /** Cross-tab lock. Default navigator.locks; null or a browser without Web Locks uses a localStorage lease. */
  locks?: { request<T>(name: string, cb: () => Promise<T>): Promise<T> } | null;
  now?: () => number;
}

/** What web.ts hands the bridge for one app name. */
export interface BridgeContext {
  appName: string;
  /** Persistent storage for markers (the Auth instance's default storage). */
  storage: StorageLike;
  /** True when this app now has a session in storage (another tab bridged or signed in). */
  hasSession(): boolean;
  /**
   * POSTs the Firebase ID token to the auth server and stores the session it returns (inside the tab lock), or rejects
   * with `{ status }` (0 = network).
   */
  exchange(idToken: string): Promise<{ token: string; signInProvider: string | null }>;
}

export type BridgeResult =
  | { status: "bridged"; token: string; providerId: string | null; uid: string }
  | { status: "adopted" } // another tab created the session while this one waited
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string; retry: boolean };

export const BRIDGE_MARKER_PREFIX = "cinder:bridge:";
export const MAX_ATTEMPTS = 3;
const FIREBASE_DB_NAME = "firebaseLocalStorageDb";
const FIREBASE_STORE_NAME = "firebaseLocalStorage";
const AUTH_USER_PREFIX = "firebase:authUser:";
const DEFAULT_SECURETOKEN_URL = "https://securetoken.googleapis.com/v1/token";
const MIN_VALIDITY_MS = 5 * 60_000;
const API_KEY_RE = /^[A-Za-z0-9_-]{20,64}$/;

interface Marker {
  state: "done" | "failed" | "retry";
  at: number;
  reason?: string;
  attempts?: number;
}

export function bridgeMarkerKey(appName: string) {
  return BRIDGE_MARKER_PREFIX + appName;
}

export function readMarker(storage: StorageLike, appName: string): Marker | null {
  try {
    const v = JSON.parse(storage.getItem(bridgeMarkerKey(appName)) ?? "null");
    return v && typeof v.state === "string" ? v : null;
  } catch {
    return null;
  }
}

export function writeMarker(storage: StorageLike, appName: string, m: Marker) {
  try {
    storage.setItem(bridgeMarkerKey(appName), JSON.stringify(m));
  } catch {}
}

/** True when the bridge must not run for this app any more. */
export function bridgeClosed(storage: StorageLike, appName: string): boolean {
  const m = readMarker(storage, appName);
  if (!m) return false;
  return m.state !== "retry" || (m.attempts ?? 0) >= MAX_ATTEMPTS;
}

// ------------------------------------------------------------------ reading the Firebase record

export interface PersistedFirebaseUser {
  uid: string;
  apiKey: string;
  appName: string;
  accessToken: string | null;
  refreshToken: string | null;
  expirationTime: number | null;
  lastLoginAt: number;
  source: "indexedDB" | "localStorage" | "sessionStorage";
}

function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const part = token.split(".")[1] ?? "";
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** Validates one persisted value (`UserImpl.toJSON()`), or null. */
export function parsePersistedUser(
  key: string,
  value: unknown,
  appName: string,
  source: PersistedFirebaseUser["source"]
): PersistedFirebaseUser | null {
  if (!key.startsWith(AUTH_USER_PREFIX) || !key.endsWith(`:${appName}`)) return null;
  const v: any = typeof value === "string" ? safeJson(value) : value;
  if (!v || typeof v !== "object") return null;
  const sts = v.stsTokenManager;
  if (typeof v.uid !== "string" || !v.uid || !sts || typeof sts !== "object") return null;
  if (v.isAnonymous === true) return null;
  const apiKey = typeof v.apiKey === "string" ? v.apiKey : key.slice(AUTH_USER_PREFIX.length, -(appName.length + 1));
  if (!API_KEY_RE.test(apiKey)) return null;
  if ((v.appName ?? appName) !== appName) return null;
  return {
    uid: v.uid,
    apiKey,
    appName,
    accessToken: typeof sts.accessToken === "string" && sts.accessToken ? sts.accessToken : null,
    refreshToken: typeof sts.refreshToken === "string" && sts.refreshToken ? sts.refreshToken : null,
    expirationTime: typeof sts.expirationTime === "number" ? sts.expirationTime : null,
    lastLoginAt: Number(v.lastLoginAt) || 0,
    source,
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** All `fbase_key` / value pairs in Firebase's IndexedDB, without creating the database when it is missing. */
export function readFirebaseIndexedDb(idb: IDBFactory): Promise<{ key: string; value: unknown }[]> {
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = idb.open(FIREBASE_DB_NAME);
    } catch {
      return resolve([]);
    }
    let settled = false;
    const done = (rows: { key: string; value: unknown }[]) => {
      if (!settled) {
        settled = true;
        resolve(rows);
      }
    };
    // The database did not exist: abort the upgrade, so nothing is created.
    req.onupgradeneeded = () => {
      try {
        req.transaction?.abort();
      } catch {}
    };
    req.onerror = () => done([]);
    req.onblocked = () => done([]);
    req.onsuccess = () => {
      const db = req.result;
      try {
        if (!db.objectStoreNames.contains(FIREBASE_STORE_NAME)) {
          db.close();
          return done([]);
        }
        const tx = db.transaction(FIREBASE_STORE_NAME, "readonly");
        const all = tx.objectStore(FIREBASE_STORE_NAME).getAll();
        all.onsuccess = () => {
          const rows = (all.result as any[])
            .filter((r) => r && typeof r.fbase_key === "string")
            .map((r) => ({ key: r.fbase_key as string, value: r.value as unknown }));
          db.close();
          done(rows);
        };
        all.onerror = () => {
          db.close();
          done([]);
        };
      } catch {
        try {
          db.close();
        } catch {}
        done([]);
      }
    };
  });
}

function storageRows(s: StorageLike | null | undefined): { key: string; value: unknown }[] {
  if (!s) return [];
  const out: { key: string; value: unknown }[] = [];
  try {
    const anyS = s as any;
    const n: number = typeof anyS.length === "number" ? anyS.length : 0;
    for (let i = 0; i < n; i++) {
      const k = anyS.key(i);
      if (typeof k === "string" && k.startsWith(AUTH_USER_PREFIX)) out.push({ key: k, value: s.getItem(k) });
    }
  } catch {}
  return out;
}

function tokenAudience(token: string | null): string | null {
  const p = token ? decodeJwtPayload(token) : null;
  return typeof p?.aud === "string" ? p.aud : null;
}

/**
 * The persisted Firebase user of `appName` for `projectId`, or null. IndexedDB first (Firebase's default), then
 * localStorage and sessionStorage. When several API keys left a record, the most recent sign-in wins.
 */
export async function readFirebaseSession(cfg: FirebaseBridgeWebConfig, appName: string): Promise<PersistedFirebaseUser | null> {
  const idb = cfg.indexedDB === undefined ? (typeof indexedDB !== "undefined" ? indexedDB : null) : cfg.indexedDB;
  const ls = cfg.localStorage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : cfg.localStorage;
  const ss = cfg.sessionStorage === undefined ? (typeof sessionStorage !== "undefined" ? sessionStorage : null) : cfg.sessionStorage;
  const sources: [PersistedFirebaseUser["source"], { key: string; value: unknown }[]][] = [
    ["indexedDB", idb ? await readFirebaseIndexedDb(idb) : []],
    ["localStorage", storageRows(ls)],
    ["sessionStorage", storageRows(ss)],
  ];
  const found: PersistedFirebaseUser[] = [];
  for (const [source, rows] of sources) {
    for (const r of rows) {
      const u = parsePersistedUser(r.key, r.value, appName, source);
      if (!u) continue;
      // A record from another Firebase project (dev builds, emulators) is not ours; one without a readable token
      // is kept and judged by the refresh.
      const aud = tokenAudience(u.accessToken);
      if (aud && aud !== cfg.projectId) continue;
      found.push(u);
    }
    if (found.length) break;
  }
  found.sort((a, b) => b.lastLoginAt - a.lastLoginAt);
  return found[0] ?? null;
}

// ------------------------------------------------------------------ fresh ID token

export class RefreshRefusedError extends Error {
  constructor(readonly code: string) {
    super(`refresh refused: ${code}`);
    this.name = "RefreshRefusedError";
  }
}

/**
 * A Firebase ID token valid for at least 5 more minutes: the stored one, else one from the refresh token.
 * Throws RefreshRefusedError when Google refuses the refresh token (revoked, disabled, deleted user), and a
 * TypeError / Error for network problems.
 */
export async function freshFirebaseIdToken(cfg: FirebaseBridgeWebConfig, u: PersistedFirebaseUser, signal?: AbortSignal): Promise<string> {
  const now = (cfg.now ?? Date.now)();
  const payload = u.accessToken ? decodeJwtPayload(u.accessToken) : null;
  const exp = typeof payload?.exp === "number" ? payload.exp * 1000 : u.expirationTime ?? 0;
  if (u.accessToken && payload?.sub === u.uid && exp - now > MIN_VALIDITY_MS) return u.accessToken;
  if (!u.refreshToken) throw new RefreshRefusedError("NO_REFRESH_TOKEN");

  const f = cfg.fetch ?? fetch;
  const url = `${cfg.securetokenUrl ?? DEFAULT_SECURETOKEN_URL}?key=${encodeURIComponent(u.apiKey)}`;
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(u.refreshToken)}`,
    signal,
  });
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const code = String(body?.error?.message ?? res.status);
    // 400/401/403: the refresh token itself is no good. Anything else may pass on a later load.
    if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new RefreshRefusedError(code.split(" ")[0]!);
    throw new Error(`securetoken ${res.status}`);
  }
  const idToken = body?.id_token;
  if (typeof idToken !== "string" || !idToken) throw new Error("securetoken: no id_token");
  if (body.user_id && body.user_id !== u.uid) throw new RefreshRefusedError("UID_MISMATCH");
  return idToken;
}

// ------------------------------------------------------------------ the bridge

type LockManagerLike = NonNullable<FirebaseBridgeWebConfig["locks"]>;

/**
 * Cross-tab mutex for browsers without Web Locks: a short lease in localStorage. Write, wait, re-read; whoever's
 * write survives holds it. The lease expires on its own, so a tab that dies holding it blocks nobody for long.
 */
export function storageLeaseLocks(storage: StorageLike, opts: { leaseMs?: number; settleMs?: number; pollMs?: number } = {}): LockManagerLike {
  const leaseMs = opts.leaseMs ?? 15_000;
  const settleMs = opts.settleMs ?? 60;
  const pollMs = opts.pollMs ?? 100;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    async request<T>(name: string, cb: () => Promise<T>): Promise<T> {
      const key = `cinder:lock:${name}`;
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const read = () => {
        try {
          return JSON.parse(storage.getItem(key) ?? "null") as { id: string; exp: number } | null;
        } catch {
          return null;
        }
      };
      const deadline = Date.now() + leaseMs * 2;
      for (;;) {
        const cur = read();
        if (!cur || cur.exp < Date.now() || cur.id === id) {
          storage.setItem(key, JSON.stringify({ id, exp: Date.now() + leaseMs }));
          await sleep(settleMs);
          if (read()?.id === id) break;
        } else {
          await sleep(pollMs);
        }
        if (Date.now() > deadline) break; // never wait forever; worst case is one extra request
      }
      try {
        return await cb();
      } finally {
        if (read()?.id === id) storage.removeItem(key);
      }
    },
  };
}

function withLock<T>(cfg: FirebaseBridgeWebConfig, storage: StorageLike, name: string, fn: () => Promise<T>): Promise<T> {
  const locks =
    cfg.locks === undefined
      ? typeof navigator !== "undefined" && (navigator as any).locks
        ? ((navigator as any).locks as LockManagerLike)
        : storageLeaseLocks(storage)
      : cfg.locks ?? storageLeaseLocks(storage);
  return locks.request(name, fn);
}

/**
 * securetoken refusal codes that are about the user or the refresh token itself: the session must not be carried
 * over with an older ID token either. Every other refusal (API key not valid, project gone, service disabled) is
 * about the Firebase project, which is exactly the case the stale fallback is for.
 */
export const USER_LEVEL_REFRESH_CODES = new Set([
  "TOKEN_EXPIRED",
  "USER_DISABLED",
  "USER_NOT_FOUND",
  "INVALID_REFRESH_TOKEN",
  "UID_MISMATCH",
]);

/** The stored ID token when it belongs to this uid (expired or not), for the stale fallback. */
function storedIdToken(u: PersistedFirebaseUser): string | null {
  if (!u.accessToken) return null;
  const payload = decodeJwtPayload(u.accessToken);
  return payload?.sub === u.uid && typeof payload?.exp === "number" ? u.accessToken : null;
}

/** Runs the bridge for one app name. Never throws. */
export async function runFirebaseBridge(cfg: FirebaseBridgeWebConfig, ctx: BridgeContext): Promise<BridgeResult> {
  const { storage, appName } = ctx;
  if (bridgeClosed(storage, appName)) return { status: "skipped", reason: "closed" };
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<BridgeResult>((resolve) => {
    timer = setTimeout(() => {
      controller?.abort();
      resolve({ status: "failed", reason: "timeout", retry: true });
    }, cfg.timeoutMs ?? 10_000);
  });
  const work = withLock(cfg, storage, `cinder-firebase-bridge:${appName}`, async (): Promise<BridgeResult> => {
    // Another tab may have finished (or the user signed in / out) while this one waited for the lock.
    if (ctx.hasSession()) return { status: "adopted" };
    if (bridgeClosed(storage, appName)) return { status: "skipped", reason: "closed" };
    const u = await readFirebaseSession(cfg, appName);
    if (!u) return { status: "skipped", reason: "no-firebase-session" };
    let idToken: string;
    let refreshFailure: BridgeResult | null = null;
    try {
      idToken = await freshFirebaseIdToken(cfg, u, controller?.signal);
    } catch (e) {
      refreshFailure =
        e instanceof RefreshRefusedError
          ? { status: "failed", reason: `refresh:${e.code}`, retry: false }
          : { status: "failed", reason: "refresh-network", retry: true };
      const stale = storedIdToken(u);
      if (!stale || (e instanceof RefreshRefusedError && USER_LEVEL_REFRESH_CODES.has(e.code))) return refreshFailure;
      idToken = stale;
    }
    try {
      const r = await ctx.exchange(idToken);
      return { status: "bridged", token: r.token, providerId: r.signInProvider, uid: u.uid };
    } catch (e) {
      const status = typeof (e as any)?.status === "number" ? (e as any).status : 0;
      const retry = status === 0 || status === 429 || status >= 500;
      // The stale fallback was refused (grace off or too old): report the refresh failure, which decides the retry.
      if (refreshFailure && !retry) return { ...refreshFailure, reason: `${refreshFailure.reason}+stale:${status}` } as BridgeResult;
      return { status: "failed", reason: `exchange:${status || "network"}${refreshFailure ? "+stale" : ""}`, retry };
    }
  }).catch((): BridgeResult => ({ status: "failed", reason: "internal", retry: true }));

  const result = await Promise.race([work, timeout]);
  if (timer) clearTimeout(timer);

  const now = (cfg.now ?? Date.now)();
  if (result.status === "failed") {
    const prev = readMarker(storage, appName);
    const attempts = (prev?.state === "retry" ? prev.attempts ?? 0 : 0) + 1;
    writeMarker(storage, appName, result.retry && attempts < MAX_ATTEMPTS
      ? { state: "retry", at: now, reason: result.reason, attempts }
      : { state: "failed", at: now, reason: result.reason, attempts });
  }
  // "bridged": web.ts marks the app done once the session is stored (every session start or end does).
  return result;
}
