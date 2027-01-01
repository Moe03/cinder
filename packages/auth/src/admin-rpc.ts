/**
 * firebase-admin/auth over HTTP, for servers that cannot reach the auth database (serverless functions, other
 * hosts). Two halves:
 *
 * - Server: `createAuthAdminRpcHandler({ auth, serverKey })`, a fetch-style `(Request) => Response`
 *   mounted at `POST {basePath}/rpc` (default basePath /admin/v1) next to the auth server.
 * - Client: `RemoteAuth`, the same method surface as admin.ts `Auth`, picked by admin.ts `getAuth()`
 *   when env CINDER_AUTH_REMOTE_URL is set (server key: CINDER_AUTH_SERVER_KEY).
 *
 * Wire: request `{ method, args }` with `authorization: Bearer <serverKey>`; response
 * `{ ok: true, result }` or `{ ok: false, code: "auth/...", message }`. Only the allowlisted methods
 * below are callable. Uses only fetch and Web Crypto, so the client runs on Node, Bun and edge runtimes.
 *
 * Local token check: with `jwks` configured (env CINDER_AUTH_JWKS_URL + CINDER_AUTH_ISSUER), `verifyIdToken`
 * without a revocation check verifies the token against the auth server's public keys (jwks-verify.ts) instead of an
 * RPC per request; the RPC stays the path for `checkRevoked` and the fallback while the key set cannot be fetched.
 */
import type {
  ActionCodeSettings,
  CreateRequest,
  DecodedIdToken,
  DeleteUsersResult,
  GetUsersResult,
  ListUsersResult,
  SessionCookieOptions,
  UpdateRequest,
  UserIdentifier,
  UserImportOptions,
  UserImportRecord,
  UserImportResult,
  UserRecord,
} from "./admin.ts";
import { createJwksVerifier, JwksUnavailableError, type IdTokenVerifier } from "./jwks-verify.ts";
import { DEFAULT_PROJECT_ID } from "./shared-constants.ts";

export const AUTH_ADMIN_RPC_METHODS = [
  "getUser",
  "getUserByEmail",
  "createUser",
  "updateUser",
  "deleteUser",
  "setCustomUserClaims",
  "revokeRefreshTokens",
  "createCustomToken",
  "verifyIdToken",
  "getUserByPhoneNumber",
  "getUserByProviderUid",
  "getUsers",
  "listUsers",
  "deleteUsers",
  "importUsers",
  "createSessionCookie",
  "verifySessionCookie",
  "generatePasswordResetLink",
  "generateEmailVerificationLink",
  "generateSignInWithEmailLink",
  "generateVerifyAndChangeEmailLink",
] as const;
export type AuthAdminRpcMethod = (typeof AUTH_ADMIN_RPC_METHODS)[number];

export const DEFAULT_ADMIN_BASE_PATH = "/admin/v1";
// importUsers takes up to 1000 users with their hashes in one call.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();
async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(s)));
}
async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const STATUS_BY_CODE: Record<string, number> = {
  "auth/user-not-found": 404,
  "auth/email-already-exists": 409,
  "auth/uid-already-exists": 409,
  "auth/id-token-expired": 401,
  "auth/id-token-revoked": 401,
  "auth/argument-error": 400,
  "auth/user-disabled": 403,
  "auth/session-cookie-expired": 401,
  "auth/session-cookie-revoked": 401,
  "auth/email-not-found": 404,
  "auth/phone-number-already-exists": 409,
};

export interface AuthAdminRpcHandlerOptions {
  /** The admin Auth instance (admin.ts getAuth()). */
  auth: Pick<Record<AuthAdminRpcMethod, (...args: any[]) => Promise<unknown>>, AuthAdminRpcMethod>;
  /** Shared server key, at least 32 characters. */
  serverKey: string;
  basePath?: string;
  onError?: (err: unknown) => void;
}

export function createAuthAdminRpcHandler(opts: AuthAdminRpcHandlerOptions): (req: Request) => Promise<Response> {
  if (typeof opts.serverKey !== "string" || opts.serverKey.length < 32) {
    throw new Error("cinder auth admin rpc: serverKey must be a string of at least 32 characters");
  }
  const route = (opts.basePath ?? DEFAULT_ADMIN_BASE_PATH).replace(/\/+$/, "") + "/rpc";
  const onError = opts.onError ?? ((e) => console.error("[cinder/auth admin-rpc] internal error", e));
  const allowed = new Set<string>(AUTH_ADMIN_RPC_METHODS);

  return async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname !== route) return json({ ok: false, code: "auth/not-found", message: "Unknown route" }, 404);
    if (req.method !== "POST") return json({ ok: false, code: "auth/argument-error", message: "Use POST" }, 405);
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
    if (!bearer || !(await safeEqual(bearer, opts.serverKey))) {
      return json({ ok: false, code: "auth/unauthenticated", message: "Missing or invalid server key" }, 401);
    }
    let body: any;
    try {
      const text = await req.text();
      if (text.length > MAX_BODY_BYTES) return json({ ok: false, code: "auth/argument-error", message: "Body too large" }, 413);
      body = JSON.parse(text);
    } catch {
      return json({ ok: false, code: "auth/argument-error", message: "Body must be JSON" }, 400);
    }
    const method = body?.method;
    const args = body?.args ?? [];
    if (typeof method !== "string" || !allowed.has(method)) {
      return json({ ok: false, code: "auth/argument-error", message: `Method not allowed: ${String(method)}` }, 400);
    }
    if (!Array.isArray(args) || args.length > 3) return json({ ok: false, code: "auth/argument-error", message: "args must be an array" }, 400);
    try {
      const result = await (opts.auth as any)[method](...args);
      return json({ ok: true, result: result === undefined ? null : JSON.parse(JSON.stringify(result)) });
    } catch (e: any) {
      const code = typeof e?.code === "string" && e.code.startsWith("auth/") ? e.code : null;
      if (!code || code === "auth/internal-error") {
        onError(e);
        return json({ ok: false, code: "auth/internal-error", message: "Internal error" }, 500);
      }
      return json({ ok: false, code, message: String(e.message ?? code) }, STATUS_BY_CODE[code] ?? 400);
    }
  };
}

// ------------------------------------------------------------------ request log fields

/** Request header where RemoteAuth says which code made the call (a route or file name, never data). */
export const AUTH_ADMIN_CALLER_HEADER = "x-cinder-caller";
const CALLER_MAX = 120;

/**
 * A short, non-reversible tag of a uid or email for logs: the first 12 hex digits of sha256 (emails lowercased
 * first), so the same subject can be matched across log lines and against the user table without logging it.
 */
export async function subjectTag(value: string): Promise<string> {
  const v = value.includes("@") ? value.trim().toLowerCase() : value;
  const d = await sha256(v);
  let hex = "";
  for (let i = 0; i < 6; i++) hex += d[i].toString(16).padStart(2, "0");
  return hex;
}

/** Keeps a caller hint to a short run of path-like characters. */
export function sanitizeCallerHint(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const out = v.replace(/[^A-Za-z0-9_.:/[\]() -]/g, "").trim().slice(0, CALLER_MAX);
  return out || null;
}

/**
 * What the auth server logs about an admin RPC request: the method, a subject tag (uid or email of methods that take
 * one; never a token, password or claims) and the caller hint header. Reads a clone; never throws.
 */
export async function adminRpcLogFields(req: Request): Promise<{ rpc?: string; subject?: string; caller?: string }> {
  const out: { rpc?: string; subject?: string; caller?: string } = {};
  const caller = sanitizeCallerHint(req.headers.get(AUTH_ADMIN_CALLER_HEADER));
  if (caller) out.caller = caller;
  if (req.method !== "POST") return out;
  try {
    const body = (await req.clone().json()) as any;
    if (typeof body?.method === "string") out.rpc = body.method.slice(0, 64);
    const a0 = Array.isArray(body?.args) ? body.args[0] : undefined;
    const subject =
      out.rpc === "verifyIdToken" ? undefined : out.rpc === "createUser" ? (typeof a0?.uid === "string" ? a0.uid : undefined) : a0;
    if (typeof subject === "string" && subject && subject.length <= 256) out.subject = await subjectTag(subject);
  } catch {
    // not JSON: the handler answers 400
  }
  return out;
}

/**
 * Which code called RemoteAuth, from the current stack: the Next.js route (`route:/api/login`) when one is on the
 * stack, else the first file outside the auth plumbing (`file:utils.ts`). Only names, never arguments.
 */
export function rpcCallerHint(stack: string = new Error().stack ?? ""): string | null {
  const lines = stack.split("\n").slice(1);
  for (const l of lines) {
    const m = /.*[/\\]app[/\\]((?:[^\s():/\\]+[/\\])*)route\.[cm]?[jt]sx?\b/.exec(l);
    if (m) return sanitizeCallerHint("route:/" + m[1].replace(/\\/g, "/").replace(/\/$/, ""));
  }
  for (const l of lines) {
    if (/admin-rpc|@cinder[/\\]auth|packages[/\\]auth[/\\]src|firebase-switch|node:internal|node_modules|<anonymous>/.test(l)) continue;
    const m = /([^\s()/\\]+\.[cm]?[jt]sx?):\d+/.exec(l);
    if (m) return sanitizeCallerHint("file:" + m[1]);
  }
  return null;
}

// ------------------------------------------------------------------ client

/** Error with firebase-admin's auth error shape (`code: "auth/..."`). */
export class RemoteAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FirebaseAuthError";
    this.code = code;
  }
  get errorInfo() {
    return { code: this.code, message: this.message };
  }
  toJSON() {
    return { code: this.code, message: this.message };
  }
}

function withToJSON<T extends object>(obj: T): T & { toJSON(): object } {
  const plain = JSON.parse(JSON.stringify(obj));
  return Object.assign(obj, { toJSON: () => plain });
}

function reviveUser(u: any): UserRecord {
  if (!u) return u;
  if (u.metadata) u.metadata = withToJSON(u.metadata);
  if (Array.isArray(u.providerData)) u.providerData = u.providerData.map((p: any) => withToJSON(p));
  if (u.multiFactor) {
    u.multiFactor.enrolledFactors = (u.multiFactor.enrolledFactors ?? []).map((f: any) => withToJSON(f));
    u.multiFactor = withToJSON(u.multiFactor);
  }
  return withToJSON(u) as UserRecord;
}

function reviveIndexErrors(r: any): DeleteUsersResult {
  return { ...r, errors: (r?.errors ?? []).map((e: any) => ({ index: e.index, error: new RemoteAuthError(String(e.error?.code ?? "auth/internal-error"), String(e.error?.message ?? "")) })) };
}

export interface RemoteAuthConfig {
  /** Origin of the auth server, e.g. https://auth.example.com */
  url: string;
  serverKey: string;
  basePath?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Names this service in the caller hint header, e.g. "billing-worker". */
  service?: string;
  /** Verify ID tokens locally from the auth server's JWKS (see jwks-verify.ts). Unset: RPC per call. */
  jwks?: { url: string; issuer: string; audience: string; cacheMaxAgeMs?: number; cooldownMs?: number };
  /**
   * What `verifyIdToken(token)` does when the second argument is left out. Default false here (firebase-admin's
   * behaviour), because a revocation check is one RPC per call; the database-backed admin.ts `Auth` defaults to true.
   */
  checkRevoked?: boolean;
}

/**
 * The admin RPC is server to server: it carries the server key. A browser must never build the client or send a
 * request, even if a client bundle ends up importing firebase-admin/auth by mistake.
 */
export function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}
const BROWSER_REFUSAL = "cinder auth remote: the admin RPC is server-only and never runs in a browser";

/** firebase-admin/auth `Auth` over the RPC endpoint. */
export class RemoteAuth {
  private readonly endpoint: string;
  private readonly verifier: IdTokenVerifier | null;
  /** Local verifications, and RPC fallbacks because the key set could not be fetched. */
  readonly stats = { localVerified: 0, localRejected: 0, rpcFallbacks: 0 };
  constructor(private readonly cfg: RemoteAuthConfig) {
    if (isBrowser()) throw new Error(BROWSER_REFUSAL);
    if (!cfg.url) throw new Error("cinder auth remote: url is required");
    if (!cfg.serverKey) throw new Error("cinder auth remote: server key is required (env CINDER_AUTH_SERVER_KEY)");
    this.endpoint = cfg.url.replace(/\/+$/, "") + (cfg.basePath ?? DEFAULT_ADMIN_BASE_PATH).replace(/\/+$/, "") + "/rpc";
    this.verifier = cfg.jwks
      ? createJwksVerifier({
          jwksUrl: cfg.jwks.url,
          issuer: cfg.jwks.issuer,
          audience: cfg.jwks.audience,
          cacheMaxAgeMs: cfg.jwks.cacheMaxAgeMs,
          cooldownMs: cfg.jwks.cooldownMs,
          fetch: cfg.fetch,
        })
      : null;
  }

  private async rpc<T>(method: AuthAdminRpcMethod, args: unknown[]): Promise<T> {
    if (isBrowser()) throw new RemoteAuthError("auth/internal-error", BROWSER_REFUSAL);
    const caller = sanitizeCallerHint([this.cfg.service, rpcCallerHint()].filter(Boolean).join(" "));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs ?? 15000);
    let res: Response;
    try {
      res = await (this.cfg.fetch ?? fetch)(this.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cfg.serverKey}`,
          "content-type": "application/json",
          ...(caller ? { [AUTH_ADMIN_CALLER_HEADER]: caller } : {}),
        },
        body: JSON.stringify({ method, args }),
        signal: ctrl.signal,
        cache: "no-store",
      } as RequestInit);
    } catch (e) {
      throw new RemoteAuthError("auth/network-request-failed", `cinder auth remote: ${(e as Error)?.message}`);
    } finally {
      clearTimeout(timer);
    }
    let body: any;
    try {
      body = await res.json();
    } catch {
      throw new RemoteAuthError("auth/internal-error", `cinder auth remote: HTTP ${res.status} without JSON body`);
    }
    if (!body?.ok) throw new RemoteAuthError(String(body?.code ?? "auth/internal-error"), String(body?.message ?? `HTTP ${res.status}`));
    return body.result as T;
  }

  async getUser(uid: string): Promise<UserRecord> {
    return reviveUser(await this.rpc("getUser", [uid]));
  }
  async getUserByEmail(email: string): Promise<UserRecord> {
    return reviveUser(await this.rpc("getUserByEmail", [email]));
  }
  async createUser(properties: CreateRequest = {}): Promise<UserRecord> {
    return reviveUser(await this.rpc("createUser", [properties]));
  }
  async updateUser(uid: string, properties: UpdateRequest): Promise<UserRecord> {
    return reviveUser(await this.rpc("updateUser", [uid, properties]));
  }
  async deleteUser(uid: string): Promise<void> {
    await this.rpc("deleteUser", [uid]);
  }
  async setCustomUserClaims(uid: string, customUserClaims: Record<string, unknown> | null): Promise<void> {
    await this.rpc("setCustomUserClaims", [uid, customUserClaims]);
  }
  async revokeRefreshTokens(uid: string): Promise<void> {
    await this.rpc("revokeRefreshTokens", [uid]);
  }
  createCustomToken(uid: string, developerClaims?: object): Promise<string> {
    return this.rpc("createCustomToken", developerClaims === undefined ? [uid] : [uid, developerClaims]);
  }
  async getUserByPhoneNumber(phoneNumber: string): Promise<UserRecord> {
    return reviveUser(await this.rpc("getUserByPhoneNumber", [phoneNumber]));
  }
  async getUserByProviderUid(providerId: string, uid: string): Promise<UserRecord> {
    return reviveUser(await this.rpc("getUserByProviderUid", [providerId, uid]));
  }
  async getUsers(identifiers: UserIdentifier[]): Promise<GetUsersResult> {
    const r: any = await this.rpc("getUsers", [identifiers]);
    return { users: (r.users ?? []).map(reviveUser), notFound: r.notFound ?? [] };
  }
  async listUsers(maxResults?: number, pageToken?: string): Promise<ListUsersResult> {
    const r: any = await this.rpc("listUsers", pageToken === undefined ? (maxResults === undefined ? [] : [maxResults]) : [maxResults ?? 1000, pageToken]);
    return { users: (r.users ?? []).map(reviveUser), ...(r.pageToken ? { pageToken: r.pageToken } : {}) };
  }
  async deleteUsers(uids: string[]): Promise<DeleteUsersResult> {
    return reviveIndexErrors(await this.rpc("deleteUsers", [uids]));
  }
  /** Buffers travel as `{ type: "Buffer", data }` (their JSON form); the server turns them back into bytes. */
  async importUsers(users: UserImportRecord[], options?: UserImportOptions): Promise<UserImportResult> {
    return reviveIndexErrors(await this.rpc("importUsers", options === undefined ? [users] : [users, options]));
  }
  createSessionCookie(idToken: string, sessionCookieOptions: SessionCookieOptions): Promise<string> {
    return this.rpc("createSessionCookie", [idToken, sessionCookieOptions]);
  }
  verifySessionCookie(sessionCookie: string, checkRevoked?: boolean): Promise<DecodedIdToken> {
    return this.rpc("verifySessionCookie", [sessionCookie, checkRevoked ?? this.cfg.checkRevoked ?? false]);
  }
  generatePasswordResetLink(email: string, actionCodeSettings?: ActionCodeSettings): Promise<string> {
    return this.rpc("generatePasswordResetLink", actionCodeSettings === undefined ? [email] : [email, actionCodeSettings]);
  }
  generateEmailVerificationLink(email: string, actionCodeSettings?: ActionCodeSettings): Promise<string> {
    return this.rpc("generateEmailVerificationLink", actionCodeSettings === undefined ? [email] : [email, actionCodeSettings]);
  }
  generateSignInWithEmailLink(email: string, actionCodeSettings: ActionCodeSettings): Promise<string> {
    return this.rpc("generateSignInWithEmailLink", [email, actionCodeSettings]);
  }
  generateVerifyAndChangeEmailLink(email: string, newEmail: string, actionCodeSettings?: ActionCodeSettings): Promise<string> {
    return this.rpc("generateVerifyAndChangeEmailLink", actionCodeSettings === undefined ? [email, newEmail] : [email, newEmail, actionCodeSettings]);
  }

  async verifyIdToken(idToken: string, checkRevokedArg?: boolean): Promise<DecodedIdToken> {
    const checkRevoked = checkRevokedArg ?? this.cfg.checkRevoked ?? false;
    if (this.verifier && !checkRevoked) {
      try {
        const decoded = (await this.verifier.verifyIdToken(idToken)) as unknown as DecodedIdToken;
        this.stats.localVerified++;
        return decoded;
      } catch (e) {
        if (!(e instanceof JwksUnavailableError)) {
          this.stats.localRejected++;
          throw new RemoteAuthError(String((e as any)?.code ?? "auth/argument-error"), String((e as Error)?.message ?? e));
        }
        this.stats.rpcFallbacks++;
      }
    }
    return this.rpc("verifyIdToken", [idToken, checkRevoked]);
  }
}

/**
 * Local JWKS verification settings from env, or undefined (RPC per call):
 *   CINDER_AUTH_JWKS_URL        e.g. https://auth.example.com/api/auth/jwks
 *   CINDER_AUTH_ISSUER          the auth server's issuer (required with CINDER_AUTH_JWKS_URL)
 *   CINDER_AUTH_PROJECT_ID      audience (default "cinder")
 *   CINDER_AUTH_JWKS_CACHE_MS key set cache age (default 600000)
 */
export function jwksConfigFromEnv(env: Record<string, string | undefined>): RemoteAuthConfig["jwks"] {
  const url = env.CINDER_AUTH_JWKS_URL;
  if (!url) return undefined;
  const issuer = env.CINDER_AUTH_ISSUER;
  if (!issuer) throw new Error("cinder auth: CINDER_AUTH_JWKS_URL needs CINDER_AUTH_ISSUER (the issuer of the auth server's ID tokens)");
  const cache = Number(env.CINDER_AUTH_JWKS_CACHE_MS);
  return { url, issuer, audience: env.CINDER_AUTH_PROJECT_ID || DEFAULT_PROJECT_ID, cacheMaxAgeMs: cache > 0 ? cache : undefined };
}

/**
 * RemoteAuth from env (CINDER_AUTH_REMOTE_URL, CINDER_AUTH_SERVER_KEY, optional CINDER_AUTH_JWKS_URL), or null
 * when unset. `defaults` fills what env leaves open (a caller name; tests: fetch).
 */
export function remoteAuthFromEnv(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  defaults: Pick<RemoteAuthConfig, "service" | "fetch"> = {}
): RemoteAuth | null {
  if (!env.CINDER_AUTH_REMOTE_URL || isBrowser()) return null;
  return new RemoteAuth({
    url: env.CINDER_AUTH_REMOTE_URL,
    serverKey: env.CINDER_AUTH_SERVER_KEY || "",
    basePath: env.CINDER_AUTH_REMOTE_BASE_PATH || undefined,
    service: env.CINDER_AUTH_CALLER_NAME || defaults.service,
    jwks: jwksConfigFromEnv(env),
    fetch: defaults.fetch,
  });
}
