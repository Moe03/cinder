/**
 * Covers the commonly used `firebase/auth` browser calls, backed by Better Auth's client.
 *
 *   getAuth(app?), auth.currentUser, onAuthStateChanged, onIdTokenChanged, signInWithCustomToken,
 *   signInWithPopup + GoogleAuthProvider, signInWithEmailAndPassword, createUserWithEmailAndPassword,
 *   sendSignInLinkToEmail / isSignInWithEmailLink / signInWithEmailLink, signOut,
 *   user.getIdToken(forceRefresh) / user.getIdTokenResult(forceRefresh), getIdToken / getIdTokenResult,
 *   setPersistence, getMultiFactorResolver (TOTP), updateProfile, updatePassword, verifyBeforeUpdateEmail,
 *   sendEmailVerification, applyActionCode, sendPasswordResetEmail / verifyPasswordResetCode / confirmPasswordReset,
 *   reauthenticateWithCredential + EmailAuthProvider, reauthenticateWithPopup, deleteUser / user.delete(),
 *   signInAnonymously, linkWithCredential, unlink, fetchSignInMethodsForEmail, checkActionCode,
 *   beforeAuthStateChanged, OAuth providers (Google, GitHub, Apple, Microsoft, Facebook, Twitter/X, oidc.*) with
 *   signInWithPopup / signInWithRedirect / getRedirectResult / linkWithPopup / linkWithRedirect /
 *   reauthenticateWithRedirect, phone sign-in (RecaptchaVerifier, signInWithPhoneNumber, PhoneAuthProvider,
 *   linkWithPhoneNumber, reauthenticateWithPhoneNumber, updatePhoneNumber), and multi-factor auth
 *   (multiFactor(user), TotpMultiFactorGenerator, PhoneMultiFactorGenerator, getMultiFactorResolver).
 *
 * getAuth(app) takes the app from `@cinderdb/web/app` (or any `{ name, options }`): `options.cinder.authUrl` names
 * the auth server, and the app's Firestore and Storage then send this auth's ID token.
 *
 * Every Firebase app name (e.g. "[DEFAULT]" and "secondary") keeps its own session, stored under its own
 * localStorage key and sent as a bearer token, so the two sessions never overwrite each other.
 * ID tokens are short-lived JWTs from GET {basePath}/token, cached and refreshed 5 minutes before expiry.
 *
 * Runs in browsers and in Bun/Node (tests): no DOM APIs are required unless a popup is used.
 */
import { createAuthClient } from "better-auth/client";
import { emailOTPClient, jwtClient, magicLinkClient, twoFactorClient } from "better-auth/client/plugins";

// ------------------------------------------------------------------ config

export interface WebAuthConfig {
  /** Origin of the auth server. Default: env NEXT_PUBLIC_CINDER_AUTH_URL, else window.location.origin. */
  baseURL?: string;
  /** Default /api/auth. */
  basePath?: string;
  /**
   * Origin the OAuth sign-in popup starts on. Default: baseURL. Set it when baseURL is another name of the auth server
   * than its configured BETTER_AUTH_URL: the popup sets its OAuth state cookie on the host it starts on, and the
   * provider sends it back to BETTER_AUTH_URL, so both must be the same host.
   */
  popupBaseURL?: string;
  /** Storage for sessions. Default: window.localStorage, else in-memory. */
  storage?: StorageLike;
  /** Refresh ID tokens before they expire (default: true in browsers). */
  autoRefresh?: boolean;
  fetch?: typeof fetch;
  /**
   * Startup session check (GET {basePath}/get-session): attempts, waits between them and per-request timeout.
   * Network errors, timeouts, 408, 429 and 5xx are retried; when every attempt fails the cached user is kept and
   * `auth.sessionCheckError` is set, so the app can show a retry state instead of waiting forever.
   */
  sessionCheck?: { attempts?: number; backoffMs?: number[]; timeoutMs?: number };
  /**
   * Signs an app name in from a session of the previous auth system when it has no session of its own yet
   * (the Firebase session bridge, firebase-bridge-web.ts `runFirebaseBridge`). Runs once per app name per
   * browser: any session start or sign-out closes it for good.
   */
  legacySession?: (ctx: LegacySessionContext) => Promise<LegacySessionResult>;
}

export interface LegacySessionContext {
  appName: string;
  /** Persistent storage for the bridge's own markers. */
  storage: StorageLike;
  /** True once this app has a stored session (another tab may create one while the bridge waits for its lock). */
  hasSession(): boolean;
  /**
   * POST {basePath}/firebase-bridge/sign-in, then stores the session (this app is signed in when it resolves).
   * Rejects with `{ status }` (0 = network) when refused.
   */
  exchange(idToken: string): Promise<{ token: string; signInProvider: string | null }>;
}

export type LegacySessionResult =
  | { status: "bridged"; token: string; providerId: string | null }
  | { status: "adopted" }
  | { status: "skipped" | "failed"; reason: string };

/** Marker the bridge checks; set whenever an app's session starts or ends, so a sign-out is never undone. */
export const LEGACY_BRIDGE_MARKER_PREFIX = "cinder:bridge:";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const G = globalThis as any;
let webConfig: WebAuthConfig = {};

export function configureWebAuth(config: WebAuthConfig) {
  webConfig = { ...webConfig, ...config };
}

function memoryStorage(): StorageLike {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

function defaultStorage(): StorageLike {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  } catch {}
  // Deliberately page-wide: this stands in for localStorage, which every bundle on the page shares (two bundles of
  // this module on one page see the same sessions). It holds plain strings only, so no class identity crosses
  // bundles. Everything else in this module (webConfig, the Auth instances) is per bundle.
  return (G.__cinderAuthMemoryStorage ??= memoryStorage());
}

/** `options.cinder.authUrl` of a Firebase-shaped app object, if any. */
function appAuthOrigin(options: unknown): string | undefined {
  const u = (options as { cinder?: { authUrl?: unknown } } | undefined)?.cinder?.authUrl;
  return typeof u === "string" && u ? u : undefined;
}

function authBaseURL(origin0?: string): string {
  const origin =
    origin0 ??
    webConfig.baseURL ??
    (typeof process !== "undefined" ? process.env?.NEXT_PUBLIC_CINDER_AUTH_URL : undefined) ??
    (typeof window !== "undefined" ? window.location.origin : "http://localhost:3000");
  return origin.replace(/\/$/, "") + (webConfig.basePath ?? "/api/auth");
}

// ------------------------------------------------------------------ errors

export class AuthError extends Error {
  readonly code: string;
  customData: Record<string, unknown>;
  constructor(code: string, message?: string, customData: Record<string, unknown> = {}) {
    super(message ?? `Firebase: Error (${code}).`);
    this.name = "FirebaseError";
    this.code = code;
    this.customData = customData;
  }
}

export const AuthErrorCodes = {
  INVALID_LOGIN_CREDENTIALS: "auth/invalid-credential",
  EMAIL_EXISTS: "auth/email-already-in-use",
  INVALID_EMAIL: "auth/invalid-email",
  WEAK_PASSWORD: "auth/weak-password",
  USER_DISABLED: "auth/user-disabled",
  USER_DELETED: "auth/user-not-found",
  TOKEN_EXPIRED: "auth/user-token-expired",
  INVALID_CUSTOM_TOKEN: "auth/invalid-custom-token",
  INVALID_OOB_CODE: "auth/invalid-action-code",
  POPUP_BLOCKED: "auth/popup-blocked",
  POPUP_CLOSED_BY_USER: "auth/popup-closed-by-user",
  TOO_MANY_ATTEMPTS_TRY_LATER: "auth/too-many-requests",
  NETWORK_REQUEST_FAILED: "auth/network-request-failed",
  MFA_REQUIRED: "auth/multi-factor-auth-required",
  INVALID_MFA_CODE: "auth/invalid-verification-code",
  CREDENTIAL_TOO_OLD_LOGIN_AGAIN: "auth/requires-recent-login",
  REQUIRES_RECENT_LOGIN: "auth/requires-recent-login",
  USER_MISMATCH: "auth/user-mismatch",
  EXPIRED_OOB_CODE: "auth/expired-action-code",
  OPERATION_NOT_ALLOWED: "auth/operation-not-allowed",
  MISSING_EMAIL: "auth/missing-email",
  INTERNAL_ERROR: "auth/internal-error",
  LOGIN_BLOCKED: "auth/login-blocked",
  ADMIN_ONLY_OPERATION: "auth/admin-restricted-operation",
  PROVIDER_ALREADY_LINKED: "auth/provider-already-linked",
  CREDENTIAL_ALREADY_IN_USE: "auth/credential-already-in-use",
  NO_SUCH_PROVIDER: "auth/no-such-provider",
  INVALID_PHONE_NUMBER: "auth/invalid-phone-number",
  CODE_EXPIRED: "auth/code-expired",
  NEED_CONFIRMATION: "auth/account-exists-with-different-credential",
  UNVERIFIED_EMAIL: "auth/unverified-email",
  REDIRECT_OPERATION_PENDING: "auth/redirect-operation-pending",
} as const;

function toAuthError(err: any, fallback = "auth/internal-error"): AuthError {
  if (err instanceof AuthError) return err;
  const status: number | undefined = err?.status;
  const code: string = String(err?.code ?? "");
  // A request the server's schema rejected for its email field: Firebase's auth/invalid-email.
  if (code === "VALIDATION_ERROR" && /\[body\.(new)?email\]/i.test(String(err?.message ?? ""))) return new AuthError(AuthErrorCodes.INVALID_EMAIL, "The email address is badly formatted.");
  const map: Record<string, string> = {
    INVALID_EMAIL_OR_PASSWORD: AuthErrorCodes.INVALID_LOGIN_CREDENTIALS,
    INVALID_PASSWORD: AuthErrorCodes.INVALID_LOGIN_CREDENTIALS,
    CREDENTIAL_ACCOUNT_NOT_FOUND: AuthErrorCodes.INVALID_LOGIN_CREDENTIALS,
    USER_NOT_FOUND: AuthErrorCodes.USER_DELETED,
    USER_ALREADY_EXISTS: AuthErrorCodes.EMAIL_EXISTS,
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: AuthErrorCodes.EMAIL_EXISTS,
    INVALID_EMAIL: AuthErrorCodes.INVALID_EMAIL,
    PASSWORD_TOO_SHORT: AuthErrorCodes.WEAK_PASSWORD,
    USER_DISABLED: AuthErrorCodes.USER_DISABLED,
    INVALID_CUSTOM_TOKEN: AuthErrorCodes.INVALID_CUSTOM_TOKEN,
    INVALID_TOKEN: AuthErrorCodes.INVALID_OOB_CODE,
    TOKEN_EXPIRED: "auth/expired-action-code",
    PASSWORD_TOO_LONG: AuthErrorCodes.WEAK_PASSWORD,
    REQUIRES_RECENT_LOGIN: AuthErrorCodes.REQUIRES_RECENT_LOGIN,
    OPERATION_NOT_ALLOWED: AuthErrorCodes.OPERATION_NOT_ALLOWED,
    RESET_PASSWORD_DISABLED: AuthErrorCodes.OPERATION_NOT_ALLOWED,
    VERIFICATION_EMAIL_NOT_ENABLED: AuthErrorCodes.OPERATION_NOT_ALLOWED,
    INVALID_CALLBACK_URL: "auth/invalid-continue-uri",
    EMAIL_LINK_ORIGIN_NOT_ALLOWED: "auth/unauthorized-continue-uri",
    VALIDATION_ERROR: "auth/argument-error",
    INVALID_NAME: "auth/invalid-display-name",
    INVALID_IMAGE_URL: "auth/invalid-photo-url",
    EXPIRED_TOKEN: AuthErrorCodes.INVALID_OOB_CODE,
    INVALID_CODE: AuthErrorCodes.INVALID_MFA_CODE,
    INVALID_TWO_FACTOR_COOKIE: "auth/missing-multi-factor-session",
    UNSUPPORTED_FIRST_FACTOR: "auth/unsupported-first-factor",
    SECOND_FACTOR_REQUIRED: AuthErrorCodes.TOKEN_EXPIRED,
    MFA_REQUIRED: AuthErrorCodes.MFA_REQUIRED,
    POPUP_BLOCKED: AuthErrorCodes.POPUP_BLOCKED,
    POPUP_CLOSED: AuthErrorCodes.POPUP_CLOSED_BY_USER,
    POPUP_TIMEOUT: "auth/timeout",
    EMAIL_EXISTS: AuthErrorCodes.EMAIL_EXISTS,
    EMAIL_MISMATCH: "auth/user-mismatch",
    USER_MISMATCH: AuthErrorCodes.USER_MISMATCH,
    PROVIDER_ALREADY_LINKED: "auth/provider-already-linked",
    CREDENTIAL_ALREADY_IN_USE: "auth/credential-already-in-use",
    SOCIAL_ACCOUNT_ALREADY_LINKED: "auth/credential-already-in-use",
    NO_SUCH_PROVIDER: "auth/no-such-provider",
    PROVIDER_NOT_FOUND: AuthErrorCodes.OPERATION_NOT_ALLOWED,
    INVALID_PHONE_NUMBER: "auth/invalid-phone-number",
    MISSING_PHONE_NUMBER: "auth/missing-phone-number",
    INVALID_APP_CREDENTIAL: "auth/invalid-app-credential",
    MISSING_APP_CREDENTIAL: "auth/missing-app-credential",
    INVALID_VERIFICATION_ID: "auth/invalid-verification-id",
    MISSING_CODE: "auth/missing-verification-code",
    SESSION_EXPIRED: "auth/code-expired",
    MISSING_SESSION_INFO: "auth/missing-verification-id",
    SMS_SEND_FAILED: "auth/internal-error",
    TOO_MANY_ATTEMPTS_TRY_LATER: AuthErrorCodes.TOO_MANY_ATTEMPTS_TRY_LATER,
    TOO_MANY_REQUESTS: AuthErrorCodes.TOO_MANY_ATTEMPTS_TRY_LATER,
    UNVERIFIED_EMAIL: "auth/unverified-email",
    SECOND_FACTOR_EXISTS: "auth/second-factor-already-in-use",
    MAXIMUM_SECOND_FACTOR_COUNT_EXCEEDED: "auth/maximum-second-factor-count-exceeded",
    MFA_ENROLLMENT_NOT_FOUND: "auth/multi-factor-info-not-found",
    INVALID_MFA_PENDING_CREDENTIAL: "auth/invalid-multi-factor-session",
    MFA_TOTP_SECRET_MISSING: "auth/invalid-multi-factor-session",
    MISSING_OR_INVALID_NONCE: "auth/missing-or-invalid-nonce",
    INVALID_ORIGIN: "auth/unauthorized-domain",
    BLOCKING_FUNCTION_ERROR_RESPONSE: AuthErrorCodes.INTERNAL_ERROR,
  };
  if (map[code]) return new AuthError(map[code], err?.message);
  if (status === 429) return new AuthError(AuthErrorCodes.TOO_MANY_ATTEMPTS_TRY_LATER, err?.message);
  if (status === 401) return new AuthError(AuthErrorCodes.TOKEN_EXPIRED, err?.message);
  if (err instanceof TypeError) return new AuthError(AuthErrorCodes.NETWORK_REQUEST_FAILED, err.message);
  return new AuthError(fallback, err?.message ?? code);
}

// ------------------------------------------------------------------ types

export interface IdTokenResult {
  token: string;
  claims: Record<string, any>;
  authTime: string;
  issuedAtTime: string;
  expirationTime: string;
  signInProvider: string | null;
  signInSecondFactor: string | null;
}

export interface UserInfo {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  phoneNumber: string | null;
  providerId: string;
}

export interface UserCredential {
  user: User;
  providerId: string | null;
  operationType: "signIn" | "link" | "reauthenticate";
  /** @internal OAuth tokens of the provider sign-in, read by `XAuthProvider.credentialFromResult`. */
  _tokenResponse?: {
    providerId: string;
    oauthAccessToken?: string;
    oauthIdToken?: string;
    isNewUser?: boolean;
    /** The provider profile as JSON (Firebase's rawUserInfo). */
    rawUserInfo?: string;
    /** The provider username (Firebase's screenName). */
    screenName?: string;
  };
}

/** Firebase `AdditionalUserInfo`. */
export interface AdditionalUserInfo {
  readonly isNewUser: boolean;
  readonly profile: Record<string, unknown> | null;
  readonly providerId: string | null;
  readonly username?: string | null;
}

/**
 * `getAdditionalUserInfo(userCredential)` as in firebase/auth: whether the sign-in created the account, and for
 * provider sign-ins the provider's profile and username.
 */
export function getAdditionalUserInfo(userCredential: UserCredential): AdditionalUserInfo | null {
  const t = userCredential?._tokenResponse;
  if (!t && !userCredential?.user) return null;
  // As Firebase: anonymous sign-ins have no provider; the profile is {} unless the provider sent one.
  const raw = userCredential?.providerId ?? t?.providerId ?? null;
  const providerId = raw === "anonymous" ? null : raw;
  let profile: Record<string, unknown> = {};
  try {
    if (t?.rawUserInfo) profile = JSON.parse(t.rawUserInfo) ?? {};
  } catch {}
  const username = t?.screenName ?? (typeof profile?.login === "string" ? (profile.login as string) : null);
  return { isNewUser: !!t?.isNewUser, profile, providerId, ...(providerId === "github.com" || providerId === "twitter.com" ? { username } : {}) };
}

export interface MultiFactorInfo {
  readonly uid: string;
  readonly displayName: string | null;
  readonly enrollmentTime: string;
  readonly factorId: "totp" | "phone";
  /** Phone factors: the number (masked as +*******1234 in sign-in hints). */
  readonly phoneNumber?: string;
}

export type NextOrObserver<T> = ((value: T) => void) | { next?: (value: T) => void; error?: (e: Error) => void };
export type Unsubscribe = () => void;

interface StoredUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  photoURL: string | null;
  phoneNumber: string | null;
  createdAt: string | null;
  lastSignInAt: string | null;
  isAnonymous?: boolean;
  providerData?: UserInfo[];
  enrolledFactors?: MultiFactorInfo[];
}

interface StoredState {
  token: string;
  user: StoredUser;
  idToken?: string;
}

const PLACEHOLDER_EMAIL_SUFFIX = "@no-email.cinder.invalid";

function toStoredUser(u: any): StoredUser {
  const email: string | null = u?.email && !String(u.email).toLowerCase().endsWith(PLACEHOLDER_EMAIL_SUFFIX) ? u.email : null;
  return {
    uid: u.uid ?? u.id,
    email,
    emailVerified: !!u.emailVerified,
    displayName: u.displayName ?? (u.name || null),
    photoURL: u.photoURL ?? (u.image || null),
    phoneNumber: u.phoneNumber ?? null,
    createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
    lastSignInAt: u.lastSignInAt ? new Date(u.lastSignInAt).toISOString() : null,
    isAnonymous: !!u.isAnonymous,
    providerData: Array.isArray(u.providerData)
      ? u.providerData.map((p: any) => ({
          uid: String(p.uid),
          email: p.email ?? null,
          displayName: p.displayName ?? null,
          photoURL: p.photoURL ?? null,
          phoneNumber: p.phoneNumber ?? null,
          providerId: String(p.providerId),
        }))
      : [],
    enrolledFactors: Array.isArray(u.multiFactor?.enrolledFactors)
      ? u.multiFactor.enrolledFactors.map((f: any) => ({
          uid: String(f.uid),
          displayName: f.displayName ?? null,
          enrollmentTime: String(f.enrollmentTime ?? ""),
          factorId: f.factorId,
          ...(f.phoneNumber ? { phoneNumber: f.phoneNumber } : {}),
        }))
      : [],
  };
}

function decodeJwt(token: string): Record<string, any> {
  const part = token.split(".")[1] ?? "";
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const json =
    typeof atob === "function"
      ? decodeURIComponent(
          Array.from(atob(b64), (ch) => "%" + ch.charCodeAt(0).toString(16).padStart(2, "0")).join("")
        )
      : Buffer.from(b64, "base64").toString("utf8");
  return JSON.parse(json);
}

// ------------------------------------------------------------------ User

export class User {
  readonly providerId = "firebase";
  readonly tenantId: string | null = null;
  readonly refreshToken = "";

  constructor(private readonly _auth: Auth, private _data: StoredUser) {}

  get isAnonymous() { return !!this._data.isAnonymous; }
  /** The sign-in methods linked to the account (password, google.com, phone, ...), as of the last reload. */
  get providerData(): UserInfo[] { return (this._data.providerData ?? []).map((p) => ({ ...p })); }

  get uid() { return this._data.uid; }
  get email() { return this._data.email; }
  get emailVerified() { return this._data.emailVerified; }
  get displayName() { return this._data.displayName; }
  get photoURL() { return this._data.photoURL; }
  get phoneNumber() { return this._data.phoneNumber; }
  get metadata() {
    return {
      creationTime: this._data.createdAt ? new Date(this._data.createdAt).toUTCString() : undefined,
      lastSignInTime: this._data.lastSignInAt ? new Date(this._data.lastSignInAt).toUTCString() : undefined,
    };
  }

  getIdToken(forceRefresh = false): Promise<string> {
    return this._auth._getIdToken(this, forceRefresh);
  }

  async getIdTokenResult(forceRefresh = false): Promise<IdTokenResult> {
    const token = await this.getIdToken(forceRefresh);
    const claims = decodeJwt(token);
    const time = (s: number | undefined) => (s ? new Date(s * 1000).toUTCString() : "");
    return {
      token,
      claims,
      authTime: time(claims.auth_time),
      issuedAtTime: time(claims.iat),
      expirationTime: time(claims.exp),
      signInProvider: claims.firebase?.sign_in_provider ?? null,
      signInSecondFactor: claims.firebase?.sign_in_second_factor ?? null,
    };
  }

  /** Re-reads the profile from the server. */
  async reload(): Promise<void> {
    await this._auth._refreshProfile(this);
  }

  /** Deletes the account and signs out (needs a recent sign-in: auth/requires-recent-login otherwise). */
  delete(): Promise<void> {
    return deleteUser(this);
  }

  /** @internal */
  get _authInstance(): Auth {
    return this._auth;
  }

  /** @internal */
  get _stored(): StoredUser {
    return this._data;
  }

  /** @internal */
  _update(data: StoredUser) {
    this._data = data;
  }

  toJSON() {
    return { ...this._data, providerId: this.providerId, isAnonymous: this.isAnonymous };
  }
}

// ------------------------------------------------------------------ Auth

type Persistence = { type: "LOCAL" | "SESSION" | "NONE" };
export const browserLocalPersistence: Persistence = { type: "LOCAL" };
export const browserSessionPersistence: Persistence = { type: "SESSION" };
export const inMemoryPersistence: Persistence = { type: "NONE" };
export const indexedDBLocalPersistence: Persistence = { type: "LOCAL" };

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Defaults for WebAuthConfig.sessionCheck: 3 tries over ~4 s of backoff, 8 s per request (about 30 s worst case). */
const SESSION_CHECK_ATTEMPTS = 3;
const SESSION_CHECK_BACKOFF_MS = [1_000, 3_000];
const AUTH_REQUEST_TIMEOUT_MS = 8_000;

/** Statuses worth retrying: no response (0 / undefined), timeouts, rate limits and server errors. */
function isTransientStatus(status: unknown): boolean {
  const s = Number(status);
  return !Number.isFinite(s) || s === 0 || s === 408 || s === 429 || s >= 500;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Auth {
  readonly name: string;
  readonly app: { name: string; options?: unknown };
  readonly config = { apiKey: "cinder" };
  currentUser: User | null = null;
  languageCode: string | null = null;
  tenantId: string | null = null;
  settings = { appVerificationDisabledForTesting: false };

  private _token: string | null = null;
  private _idToken: string | null = null;
  private _idTokenPromise: Promise<string> | null = null;
  private _storage: StorageLike;
  private _ready: Promise<void>;
  private _isReady = false;
  private _stateListeners = new Set<(u: User | null) => void>();
  private _tokenListeners = new Set<(u: User | null) => void>();
  private _refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private _client: ReturnType<typeof makeClient>;
  private _sessionCheckError: AuthError | null = null;
  private _onStorage: ((e: StorageEvent) => void) | null = null;
  private _linkedApp: unknown = null;
  private _beforeHooks: { run: (u: User | null) => void | Promise<void>; onAbort?: () => void }[] = [];
  private _redirectOutcome: { result: UserCredential | null; error: unknown } | null = null;
  /** @internal Origin of this app's auth server (options.cinder.authUrl), else the configured one. */
  _origin: string | undefined;

  constructor(app: { name: string; options?: unknown }) {
    this.app = app;
    this.name = app.name;
    this._origin = appAuthOrigin(app.options);
    this._storage = webConfig.storage ?? defaultStorage();
    this._client = makeClient(() => this._token, this._origin);
    const stored = this._readStored();
    if (stored) {
      this._token = stored.token;
      this._idToken = stored.idToken ?? null;
      this.currentUser = new User(this, stored.user);
    }
    this._ready = this._restore();
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      this._onStorage = (e: StorageEvent) => {
        if (e.key === this._storageKey()) void this._syncFromStorage();
      };
      window.addEventListener("storage", this._onStorage);
    }
  }

  /** Resolves once the persisted session has been checked with the server. Never rejects. */
  authStateReady(): Promise<void> {
    return this._ready;
  }

  /**
   * Set when the startup session check could not reach the auth server after every retry (the cached user is kept,
   * like Firebase offline start). Null when the check succeeded, was not needed, or the session was refused.
   * Not part of the Firebase API: an app can read it to show a retry state.
   */
  get sessionCheckError(): AuthError | null {
    return this._sessionCheckError;
  }

  onAuthStateChanged(next: NextOrObserver<User | null>, error?: (e: Error) => void): Unsubscribe {
    return this._subscribe(this._stateListeners, next, error);
  }

  onIdTokenChanged(next: NextOrObserver<User | null>, error?: (e: Error) => void): Unsubscribe {
    return this._subscribe(this._tokenListeners, next, error);
  }

  async signOut(): Promise<void> {
    const token = this._token;
    await this._runBeforeHooks(null);
    await this._setSession(null);
    if (token) {
      await this._client.$fetch("/sign-out", { method: "POST", body: {}, headers: { authorization: `Bearer ${token}` } }).catch(() => {});
    }
  }

  async setPersistence(p: Persistence): Promise<void> {
    const current = this._readStored();
    if (p.type === "NONE") this._storage = memoryStorage();
    else if (p.type === "SESSION" && typeof window !== "undefined" && window.sessionStorage) this._storage = window.sessionStorage;
    else this._storage = webConfig.storage ?? defaultStorage();
    if (current) this._writeStored(current);
  }

  useDeviceLanguage() {
    // Browsers: navigator.language. Bun and Node have a navigator without language: the runtime locale, else null.
    let lang: string | undefined;
    try {
      lang = (typeof navigator !== "undefined" ? (navigator as any).language : undefined) || Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {}
    this.languageCode = lang || null;
  }

  /** Raw Better Auth client bound to this app's session (email OTP, two-factor enrolment, sessions...). */
  get betterAuth() {
    return this._client;
  }

  /** The Better Auth session token (bearer) for this app, or null. */
  get sessionToken(): string | null {
    return this._token;
  }

  /**
   * `beforeAuthStateChanged(callback, onAbort)`: runs before the signed-in user changes (sign-in and sign-out).
   * Throwing (or rejecting) cancels the change: a sign-in fails with auth/login-blocked and its session is ended;
   * the callbacks that already ran get their `onAbort`.
   */
  beforeAuthStateChanged(callback: (user: User | null) => void | Promise<void>, onAbort?: () => void): Unsubscribe {
    const entry = { run: callback, onAbort };
    this._beforeHooks.push(entry);
    return () => {
      this._beforeHooks = this._beforeHooks.filter((e) => e !== entry);
    };
  }

  /** @internal */
  async _runBeforeHooks(next: User | null): Promise<void> {
    const ran: { onAbort?: () => void }[] = [];
    for (const h of [...this._beforeHooks]) {
      try {
        await h.run(next);
        ran.push(h);
      } catch (e: any) {
        for (const r of ran.reverse()) {
          try {
            r.onAbort?.();
          } catch {}
        }
        throw new AuthError(AuthErrorCodes.LOGIN_BLOCKED, e?.message ? `Firebase: ${e.message} (auth/login-blocked).` : undefined, { originalMessage: e?.message });
      }
    }
  }

  /** @internal The outcome of a redirect sign-in finished on this page load, given out once. */
  _takeRedirectOutcome(): { result: UserCredential | null; error: unknown } | null {
    const o = this._redirectOutcome;
    this._redirectOutcome = { result: null, error: null };
    return o;
  }

  // ---------------------------------------------------------------- internals used by the functions below

  /** @internal Completes a sign-in from a session token. */
  async _signInWithSessionToken(token: string, providerId: string | null): Promise<UserCredential> {
    // The session (user) and its first ID token only need the bearer, so both are asked at once: one round trip
    // on the sign-in path instead of two in a row.
    const headers = { authorization: `Bearer ${token}` };
    const [sessionRes, tokenRes] = await Promise.allSettled([
      this._client.$fetch<any>("/get-session", { method: "GET", headers }),
      this._client.$fetch<{ token: string }>("/token", {
        method: "GET",
        headers,
        timeout: webConfig.sessionCheck?.timeoutMs ?? AUTH_REQUEST_TIMEOUT_MS,
      } as any),
    ]);
    if (sessionRes.status === "rejected") throw sessionRes.reason;
    const res = sessionRes.value;
    if (res.error || !res.data?.user) throw toAuthError(res.error ?? { status: 401 });
    // A failed early token is not an error here: _setSession then asks for one itself, as before.
    const idToken = tokenRes.status === "fulfilled" && !tokenRes.value.error ? tokenRes.value.data?.token : undefined;
    const next = new User(this, toStoredUser(res.data.user));
    if (this._beforeHooks.length) {
      try {
        await this._runBeforeHooks(next);
      } catch (e) {
        await this._client.$fetch("/sign-out", { method: "POST", body: {}, headers }).catch(() => {});
        throw e;
      }
    }
    await this._setSession({ token, user: next._stored }, idToken || undefined, next);
    return { user: this.currentUser!, providerId, operationType: "signIn" };
  }

  /** @internal */
  async _getIdToken(user: User, forceRefresh: boolean): Promise<string> {
    if (user !== this.currentUser || !this._token) throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
    if (!forceRefresh && this._idToken && !expiresSoon(this._idToken)) return this._idToken;
    if (this._idTokenPromise) return this._idTokenPromise;
    const token = this._token;
    this._idTokenPromise = (async () => {
      const res = await this._client.$fetch<{ token: string }>("/token", {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        timeout: webConfig.sessionCheck?.timeoutMs ?? AUTH_REQUEST_TIMEOUT_MS,
      } as any);
      if (this._token !== token) throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
      if (res.error || !res.data?.token) {
        const err = toAuthError(res.error ?? { status: 401 });
        if (err.code === AuthErrorCodes.TOKEN_EXPIRED) await this._setSession(null);
        throw err;
      }
      const changed = res.data.token !== this._idToken;
      this._idToken = res.data.token;
      this._persist();
      this._scheduleRefresh();
      if (changed) this._emit(this._tokenListeners);
      return res.data.token;
    })().finally(() => {
      this._idTokenPromise = null;
    });
    return this._idTokenPromise;
  }

  /**
   * @internal Registers this auth as the token source of a `@cinderdb/web/app` app (found by shape, `app._cinder`),
   * so that app's Firestore and Storage send this auth's ID token, and shuts down with deleteApp(app).
   */
  _attachApp(app: unknown) {
    const hooks = (app as { _cinder?: any } | null)?._cinder;
    if (!hooks || typeof hooks.setTokenSource !== "function" || this._linkedApp === app || hooks.deleted) return;
    this._linkedApp = app;
    hooks.setTokenSource({
      getToken: async (forceRefresh: boolean) => {
        await this._ready;
        const u = this.currentUser;
        if (!u) return null;
        try {
          return await u.getIdToken(forceRefresh);
        } catch {
          return null;
        }
      },
      uid: () => this.currentUser?.uid ?? null,
      onUserChanged: (cb: () => void) => {
        let last: string | null = this.currentUser?.uid ?? null;
        return this.onIdTokenChanged((u) => {
          const uid = u?.uid ?? null;
          if (uid === last) return;
          last = uid;
          cb();
        });
      },
    });
    if (typeof hooks.onDelete === "function") hooks.onDelete(() => this._shutdown());
  }

  /** @internal deleteApp(app): stop timers and listeners, forget this instance (the stored session stays). */
  _shutdown() {
    this._clearRefresh();
    this._stateListeners.clear();
    this._tokenListeners.clear();
    if (this._onStorage && typeof window !== "undefined") window.removeEventListener("storage", this._onStorage);
    this._onStorage = null;
    if (instances.get(this.name) === this) instances.delete(this.name);
  }

  /** @internal connectAuthEmulator: another auth server for this instance. */
  _useOrigin(origin: string) {
    this._origin = origin;
    this._client = makeClient(() => this._token, origin);
  }

  /** @internal Current user's bearer, or auth/user-token-expired when `user` is not the signed-in user. */
  _bearerFor(user: User): string {
    if (user !== this.currentUser || !this._token) throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
    return this._token;
  }

  /** @internal Updates the signed-in user's profile locally (after the server accepted it). */
  _patchUser(user: User, patch: Partial<StoredUser>) {
    if (user !== this.currentUser) return;
    user._update({ ...user._stored, ...patch });
    this._persist();
  }

  /**
   * @internal Reauthentication: `token` is a new session for the same user. The User object stays the same (as in
   * Firebase); the old session is ended. A session of someone else is ended and refused with auth/user-mismatch.
   */
  async _reauthenticateWithSessionToken(user: User, token: string, providerId: string | null): Promise<UserCredential> {
    const oldToken = this._bearerFor(user);
    const headers = { authorization: `Bearer ${token}` };
    const endNew = () => this._client.$fetch("/sign-out", { method: "POST", body: {}, headers }).catch(() => {});
    const res = await this._client.$fetch<any>("/get-session", { method: "GET", headers });
    if (res.error || !res.data?.user) throw toAuthError(res.error ?? { status: 401 });
    if ((res.data.user.id ?? res.data.user.uid) !== user.uid) {
      await endNew();
      throw new AuthError(AuthErrorCodes.USER_MISMATCH, "The supplied credentials do not correspond to the previously signed in user.");
    }
    if (user !== this.currentUser || this._token !== oldToken) {
      await endNew();
      throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
    }
    this._token = token;
    this._idToken = null;
    user._update(toStoredUser(res.data.user));
    this._persist();
    await this._getIdToken(user, true);
    await this._client.$fetch("/sign-out", { method: "POST", body: {}, headers: { authorization: `Bearer ${oldToken}` } }).catch(() => {});
    return { user, providerId, operationType: "reauthenticate" };
  }

  /** @internal The account is gone (deleteUser): local sign-out without calling the server. */
  async _clearSession() {
    await this._setSession(null);
  }

  /** @internal */
  async _refreshProfile(user: User) {
    if (user !== this.currentUser || !this._token) return;
    const res = await this._client.$fetch<any>("/get-session", { method: "GET", headers: { authorization: `Bearer ${this._token}` } });
    if (res.error || !res.data?.user) {
      await this._setSession(null);
      throw toAuthError(res.error ?? { status: 401 });
    }
    user._update(toStoredUser(res.data.user));
    this._persist();
  }

  private _subscribe(set: Set<(u: User | null) => void>, next: NextOrObserver<User | null>, error?: (e: Error) => void) {
    const fn = typeof next === "function" ? next : (u: User | null) => next.next?.(u);
    const onErr = typeof next === "function" ? error : next.error;
    const wrapped = (u: User | null) => {
      try {
        fn(u);
      } catch (e) {
        onErr?.(e as Error);
      }
    };
    set.add(wrapped);
    let active = true;
    // Firebase calls the observer once with the resolved initial state, asynchronously.
    const initial = () => {
      if (active && set.has(wrapped)) wrapped(this.currentUser);
    };
    this._ready.then(initial, initial);
    return () => {
      active = false;
      set.delete(wrapped);
    };
  }

  private _emit(set: Set<(u: User | null) => void>) {
    if (!this._isReady) return; // the initial call happens in _subscribe
    for (const l of [...set]) l(this.currentUser);
  }

  /** `idToken`, when given, is an ID token already minted for `state.token`: used instead of asking /token again. */
  private async _setSession(state: { token: string; user: StoredUser } | null, idToken?: string, userObject?: User) {
    const prevUid = this.currentUser?.uid ?? null;
    // A sign-in or sign-out reached the server (or was local): the startup check result no longer applies.
    this._sessionCheckError = null;
    this._token = state?.token ?? null;
    this._idToken = null;
    this._clearRefresh();
    if (state) {
      this.currentUser = userObject ?? new User(this, state.user);
      if (idToken) {
        this._idToken = idToken;
        this._persist();
        this._scheduleRefresh();
        this._emit(this._tokenListeners);
      } else {
        this._persist();
      }
      try {
        if (!idToken) await this._getIdToken(this.currentUser, true);
      } catch (e) {
        // Another tab stored a different session meanwhile (the storage event switched this instance to it):
        // that session is fine, so do not wipe it for every tab.
        if (this._token === state.token) await this._setSession(null);
        throw e;
      }
    } else {
      this.currentUser = null;
      this._storage.removeItem(this._storageKey());
    }
    this._closeLegacyBridge();
    // Firebase fires onAuthStateChanged on every sign-in and on sign-out (when someone was signed in).
    if (state || prevUid) this._emit(this._stateListeners);
    if (!state && prevUid) this._emit(this._tokenListeners);
  }

  /**
   * GET /get-session with bounded retries. Returns the response, or null when every attempt failed with a network
   * error, a timeout or a transient status (the last failure is stored in _sessionCheckError). Never throws.
   */
  private async _checkSession(token: string): Promise<any | null> {
    const conf = webConfig.sessionCheck ?? {};
    const attempts = Math.max(1, conf.attempts ?? SESSION_CHECK_ATTEMPTS);
    const backoff = conf.backoffMs ?? SESSION_CHECK_BACKOFF_MS;
    const timeout = conf.timeoutMs ?? AUTH_REQUEST_TIMEOUT_MS;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0);
      if (this._token !== token) return null;
      try {
        const res = await this._client.$fetch<any>("/get-session", {
          method: "GET",
          headers: { authorization: `Bearer ${token}` },
          timeout,
        } as any);
        if (res?.error && isTransientStatus(res.error.status)) {
          lastError = res.error;
          continue;
        }
        this._sessionCheckError = null;
        return res;
      } catch (e) {
        lastError = e; // network error or timeout (abort)
      }
    }
    const status = Number((lastError as any)?.status) || 0;
    this._sessionCheckError =
      status === 429
        ? toAuthError(lastError)
        : new AuthError(AuthErrorCodes.NETWORK_REQUEST_FAILED, "Could not reach the sign-in server.", { status });
    return null;
  }

  private async _restore() {
    try {
      if (!this._token && webConfig.legacySession) await this._bridgeLegacySession();
      if (this._token && this.currentUser) {
        const token = this._token;
        const res = await this._checkSession(token);
        if (this._token !== token) return;
        // Every attempt failed to reach the server: keep the cached user (offline start), like Firebase.
        if (!res) return;
        if (res.data?.user) {
          this.currentUser._update(toStoredUser(res.data.user));
          this._persist();
          if (!this._idToken || expiresSoon(this._idToken)) await this._getIdToken(this.currentUser, true).catch(() => {});
          else this._scheduleRefresh();
        } else if (res.error && (res.error.status === 401 || res.error.status === 403) || (!res.error && !res.data)) {
          this._token = null;
          this._idToken = null;
          this.currentUser = null;
          this._storage.removeItem(this._storageKey());
        }
        // Other errors (e.g. 400) keep the cached user too.
      }
      await this._completeRedirectIfAny();
    } catch (e) {
      // authStateReady() and the first onAuthStateChanged call must always happen, or the app waits forever.
      console.warn("[cinder/auth] session restore failed", e);
    } finally {
      this._isReady = true;
    }
  }

  /** Back from signInWithRedirect / linkWithRedirect / reauthenticateWithRedirect: finish it (Firebase does on load). */
  private async _completeRedirectIfAny() {
    if (typeof window === "undefined" || !window.location?.href) return;
    let code: string | null = null;
    try {
      code = new URL(window.location.href).searchParams.get(OAUTH_RESULT_PARAM);
    } catch {
      return;
    }
    if (!code) return;
    const pendingKey = `${REDIRECT_PENDING_PREFIX}${this.name}`;
    const store = redirectStorage();
    const raw = store?.getItem(pendingKey) ?? null;
    if (!raw) return; // another app instance's redirect
    store?.removeItem(pendingKey);
    stripRedirectResultParam();
    try {
      const pending = JSON.parse(raw) as { nonce: string; mode: "signIn" | "link" | "reauthenticate"; providerId: string; uid: string | null };
      const { data } = await call(this, "/cinder-oauth/redeem", { method: "POST", body: { code, nonce: pending.nonce } });
      this._redirectOutcome = { result: await finishOAuthResult(this, data, pending.uid), error: null };
    } catch (e) {
      this._redirectOutcome = { result: null, error: e instanceof AuthError ? e : toAuthError(e) };
    }
  }

  /** Signs this app in from the previous auth system's session (see WebAuthConfig.legacySession). Never throws. */
  private async _bridgeLegacySession() {
    let result: LegacySessionResult;
    try {
      result = await webConfig.legacySession!({
        appName: this.name,
        storage: this._markerStorage(),
        hasSession: () => !!this._readStored(),
        exchange: async (idToken) => {
          let sessionToken: string | null = null;
          let res: any;
          try {
            res = await this._client.$fetch<any>("/firebase-bridge/sign-in", {
              method: "POST",
              body: { idToken },
              onResponse(ctx: any) {
                sessionToken = ctx.response.headers.get("set-auth-token");
              },
            } as any);
          } catch {
            throw { status: 0 };
          }
          if (res.error) throw { status: Number(res.error.status) || 0 };
          const token = sessionToken ?? res.data?.token;
          if (!token) throw { status: 0 };
          const signInProvider: string | null = res.data?.signInProvider ?? null;
          // Stored before the bridge releases its tab lock, so a waiting tab finds the session and adopts it.
          try {
            await this._signInWithSessionToken(token, signInProvider);
          } catch (e: any) {
            throw { status: e?.code === AuthErrorCodes.NETWORK_REQUEST_FAILED ? 0 : 401 };
          }
          return { token, signInProvider };
        },
      });
    } catch {
      return;
    }
    // "bridged": exchange() already stored the session.
    if (result.status === "adopted") {
      const stored = this._readStored();
      if (stored) {
        this._token = stored.token;
        this._idToken = stored.idToken ?? null;
        this.currentUser = new User(this, stored.user);
      }
    }
  }

  private _markerStorage(): StorageLike {
    return webConfig.storage ?? defaultStorage();
  }

  private _closeLegacyBridge() {
    if (!webConfig.legacySession) return;
    try {
      this._markerStorage().setItem(LEGACY_BRIDGE_MARKER_PREFIX + this.name, JSON.stringify({ state: "done", at: Date.now() }));
    } catch {}
  }

  private async _syncFromStorage() {
    const stored = this._readStored();
    if (!stored) {
      if (this.currentUser) await this._setSession(null);
      return;
    }
    if (stored.token === this._token) return;
    this._token = stored.token;
    this._idToken = stored.idToken ?? null;
    this.currentUser = new User(this, stored.user);
    this._emit(this._stateListeners);
    this._emit(this._tokenListeners);
  }

  private _scheduleRefresh() {
    this._clearRefresh();
    const auto = webConfig.autoRefresh ?? typeof window !== "undefined";
    if (!auto || !this._idToken) return;
    const exp = (decodeJwt(this._idToken).exp ?? 0) * 1000;
    const delay = Math.max(exp - Date.now() - REFRESH_MARGIN_MS, 30_000);
    this._refreshTimer = setTimeout(() => {
      if (this.currentUser) void this._getIdToken(this.currentUser, true).catch(() => {});
    }, delay);
  }

  private _clearRefresh() {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
  }

  private _storageKey() {
    return `cinder:session:${this.name}`;
  }

  private _readStored(): StoredState | null {
    try {
      const raw = this._storage.getItem(this._storageKey());
      const v = raw ? JSON.parse(raw) : null;
      return v?.token && v?.user?.uid ? v : null;
    } catch {
      return null;
    }
  }

  private _writeStored(v: StoredState) {
    try {
      this._storage.setItem(this._storageKey(), JSON.stringify(v));
    } catch {}
  }

  private _persist() {
    if (!this._token || !this.currentUser) return;
    this._writeStored({ token: this._token, user: this.currentUser.toJSON() as any, ...(this._idToken ? { idToken: this._idToken } : {}) });
  }
}

function expiresSoon(idToken: string): boolean {
  try {
    return (decodeJwt(idToken).exp ?? 0) * 1000 - Date.now() < REFRESH_MARGIN_MS;
  } catch {
    return true;
  }
}

function makeClient(getToken: () => string | null, origin?: string) {
  return createAuthClient({
    baseURL: authBaseURL(origin),
    plugins: [jwtClient(), magicLinkClient(), emailOTPClient(), twoFactorClient()],
    fetchOptions: {
      credentials: "include",
      ...(webConfig.fetch ? { customFetchImpl: webConfig.fetch } : {}),
      // The session bearer, unless the request names its own (a sign-in or reauthentication checks a new session
      // while another one is stored; better-fetch's `auth` option would overwrite that header).
      onRequest(ctx: any) {
        const t = getToken();
        const h: Headers = ctx.headers instanceof Headers ? ctx.headers : new Headers(ctx.headers ?? {});
        if (t && !h.has("authorization")) h.set("authorization", `Bearer ${t}`);
        ctx.headers = h;
        return ctx;
      },
    },
  });
}

/** Sends a request and returns the parsed body plus the session token from `set-auth-token`. */
async function call(
  auth: Auth,
  path: string,
  init: { method: "GET" | "POST"; body?: unknown; query?: Record<string, string>; headers?: Record<string, string> }
): Promise<{ data: any; sessionToken: string | null; setCookie: string | null }> {
  let sessionToken: string | null = null;
  let setCookie: string | null = null;
  let res: any;
  try {
    res = await auth.betterAuth.$fetch<any>(path, {
      method: init.method,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.query ? { query: init.query } : {}),
      ...(init.headers ? { headers: init.headers } : {}),
      redirect: "manual",
      onResponse(ctx: any) {
        sessionToken = ctx.response.headers.get("set-auth-token");
        setCookie = ctx.response.headers.get("set-cookie");
      },
    } as any);
  } catch (e) {
    throw toAuthError(e);
  }
  if (res.error) throw toAuthError(res.error);
  return { data: res.data, sessionToken, setCookie };
}

// ------------------------------------------------------------------ module functions (firebase/auth)

const instances = new Map<string, Auth>();

export function getAuth(app?: { name?: string; options?: unknown } | null): Auth {
  const name = app?.name ?? "[DEFAULT]";
  let inst = instances.get(name);
  if (!inst) instances.set(name, (inst = new Auth({ name, options: app?.options })));
  if (app) inst._attachApp(app);
  return inst;
}

export const initializeAuth = (app?: { name?: string; options?: unknown } | null, deps?: { persistence?: Persistence | Persistence[] }) => {
  const a = getAuth(app);
  const p = Array.isArray(deps?.persistence) ? deps!.persistence[0] : deps?.persistence;
  if (p) void a.setPersistence(p);
  return a;
};

/**
 * `connectAuthEmulator(auth, url)`: sends this auth's requests to the auth server at `url` (a local Cinder auth
 * server). Call it right after getAuth, before any sign-in, as with Firebase.
 */
export function connectAuthEmulator(auth: Auth, url: string, _options?: { disableWarnings?: boolean }): void {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    throw new AuthError("auth/invalid-emulator-scheme", "Emulator URL must start with a valid scheme (http:// or https://).");
  }
  auth._useOrigin(origin);
}

/** @internal Test helper: forget cached Auth instances. */
export function _resetAuthInstances() {
  instances.clear();
}

export const onAuthStateChanged = (auth: Auth, next: NextOrObserver<User | null>, error?: (e: Error) => void) =>
  auth.onAuthStateChanged(next, error);
export const onIdTokenChanged = (auth: Auth, next: NextOrObserver<User | null>, error?: (e: Error) => void) =>
  auth.onIdTokenChanged(next, error);
export const signOut = (auth: Auth) => auth.signOut();
export const setPersistence = (auth: Auth, p: Persistence) => auth.setPersistence(p);

/**
 * `getIdToken(user, forceRefresh)` as in firebase/auth. With no user it returns the default app's ID token,
 * or null when signed out (handy as a token provider).
 */
export async function getIdToken(user?: User | null, forceRefresh = false): Promise<string> {
  if (user) return user.getIdToken(forceRefresh);
  const u = getAuth().currentUser;
  return (u ? await u.getIdToken(forceRefresh) : null) as string;
}

export const getIdTokenResult = (user: User, forceRefresh = false) => user.getIdTokenResult(forceRefresh);

export async function signInWithCustomToken(auth: Auth, customToken: string): Promise<UserCredential> {
  const { data, sessionToken } = await call(auth, "/custom-token/sign-in", { method: "POST", body: { token: customToken } });
  return auth._signInWithSessionToken(sessionToken ?? data.token, null);
}

export async function signInWithEmailAndPassword(auth: Auth, email: string, password: string): Promise<UserCredential> {
  const { data, sessionToken, setCookie } = await call(auth, "/sign-in/email", { method: "POST", body: { email, password } });
  if (data?.twoFactorRedirect) throw await multiFactorError(auth, setCookie, undefined, "signIn", data.mfaPendingCredential);
  return auth._signInWithSessionToken(sessionToken ?? data.token, "password");
}

export async function createUserWithEmailAndPassword(auth: Auth, email: string, password: string): Promise<UserCredential> {
  const { data, sessionToken } = await call(auth, "/sign-up/email", { method: "POST", body: { email: assertEmail(email), password, name: "" } });
  const cred = await auth._signInWithSessionToken(sessionToken ?? data.token, "password");
  cred._tokenResponse = { providerId: "password", isNewUser: true };
  return cred;
}

export interface ActionCodeSettings {
  url: string;
  handleCodeInApp?: boolean;
  [k: string]: unknown;
}

export async function sendSignInLinkToEmail(auth: Auth, email: string, actionCodeSettings: ActionCodeSettings): Promise<void> {
  await call(auth, "/sign-in/magic-link", { method: "POST", body: { email: assertEmail(email), callbackURL: actionCodeSettings.url } });
}

export function isSignInWithEmailLink(_auth: Auth, emailLink: string): boolean {
  try {
    const u = new URL(emailLink);
    return u.searchParams.get("mode") === "signIn" && !!u.searchParams.get("oobCode");
  } catch {
    return false;
  }
}

export async function signInWithEmailLink(auth: Auth, email: string, emailLink?: string): Promise<UserCredential> {
  const link = emailLink ?? (typeof window !== "undefined" ? window.location.href : "");
  if (!isSignInWithEmailLink(auth, link)) throw new AuthError("auth/argument-error", "Not a sign-in email link.");
  const token = new URL(link).searchParams.get("oobCode")!;
  // The one-time code must not stay in the address bar, where analytics scripts, referrers and history can read it.
  if (typeof window !== "undefined" && window.location?.href === link) stripEmailLinkParams();
  // A used or expired link answers with a redirect to the error page instead of JSON.
  const { data, sessionToken, setCookie } = await call(auth, "/magic-link/verify", { method: "GET", query: { token } }).catch((e: AuthError) => {
    if (e.code === AuthErrorCodes.NETWORK_REQUEST_FAILED || e.code === AuthErrorCodes.TOO_MANY_ATTEMPTS_TRY_LATER) throw e;
    throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid or has expired.");
  });
  // The link's account must be the one asked for; checked on the session, so also after a second factor.
  const finish = async (session: string, userEmail?: unknown) => {
    let address = userEmail;
    if (address === undefined) {
      const { data: s } = await call(auth, "/get-session", { method: "GET", headers: { authorization: `Bearer ${session}` } }).catch(() => ({ data: null }));
      address = s?.user?.email;
    }
    if (String(address ?? "").toLowerCase() !== String(email).trim().toLowerCase()) {
      await auth.betterAuth.$fetch("/sign-out", { method: "POST", body: {}, headers: { authorization: `Bearer ${session}` } }).catch(() => {});
      throw new AuthError(AuthErrorCodes.INVALID_EMAIL, "The email provided does not match the sign-in email address.");
    }
    return auth._signInWithSessionToken(session, "emailLink");
  };
  if (data?.twoFactorRedirect) throw await multiFactorError(auth, setCookie, (t) => finish(t), "signIn", data.mfaPendingCredential);
  const session = sessionToken ?? data?.token;
  if (!session) throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid or has expired.");
  return finish(session, data?.user?.email ?? null);
}

// ---------------------------------------------------------------- account management

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function assertEmail(email: unknown): string {
  if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) throw new AuthError(AuthErrorCodes.INVALID_EMAIL, "The email address is badly formatted.");
  return email.trim();
}

/** Calls `path` as `user` (who must be the signed-in user of its auth). */
async function callAs(user: User, path: string, body: unknown) {
  const auth = user._authInstance;
  const token = auth._bearerFor(user);
  return call(auth, path, { method: "POST", body, headers: { authorization: `Bearer ${token}` } });
}

/**
 * `updateProfile(user, { displayName, photoURL })`. null clears a field. The server checks both (a name of at most
 * 120 characters without markup, an https photo URL on a public host); the ID token is refreshed with the new claims.
 */
export async function updateProfile(user: User, profile: { displayName?: string | null; photoURL?: string | null }): Promise<void> {
  const body: Record<string, unknown> = {};
  if (profile.displayName !== undefined) body.name = profile.displayName ?? "";
  if (profile.photoURL !== undefined) body.image = profile.photoURL ?? null;
  if (!Object.keys(body).length) return;
  await callAs(user, "/update-user", body);
  const auth = user._authInstance;
  auth._patchUser(user, {
    ...(profile.displayName !== undefined ? { displayName: profile.displayName ? profile.displayName.trim() || null : null } : {}),
    ...(profile.photoURL !== undefined ? { photoURL: profile.photoURL || null } : {}),
  });
  // The server's stored (normalized) profile and a token with the new claims, at once; neither failure undoes the update.
  await Promise.allSettled([user.reload(), user.getIdToken(true)]);
}

/** `updatePassword(user, newPassword)`. Needs a recent sign-in; ends the user's other sessions. */
export async function updatePassword(user: User, newPassword: string): Promise<void> {
  await callAs(user, "/account/update-password", { newPassword });
}

/**
 * Firebase's `updateEmail` changes the address without proving it; with email enumeration protection (the default
 * for Firebase projects since 2023) it fails the same way. Use verifyBeforeUpdateEmail.
 */
export async function updateEmail(_user: User, _newEmail: string): Promise<void> {
  throw new AuthError(AuthErrorCodes.OPERATION_NOT_ALLOWED, "Firebase: Please verify the new email before changing email. (auth/operation-not-allowed).");
}

/**
 * `verifyBeforeUpdateEmail(user, newEmail, actionCodeSettings?)`: mails a link to the new address; applying its code
 * (applyActionCode) changes the address and marks it verified. Needs a recent sign-in. Nothing is sent to an address
 * another account uses, and the answer does not say so.
 */
export async function verifyBeforeUpdateEmail(user: User, newEmail: string, actionCodeSettings?: ActionCodeSettings | null): Promise<void> {
  const email = assertEmail(newEmail);
  await callAs(user, "/account/verify-before-update-email", { newEmail: email, ...(actionCodeSettings?.url ? { continueUrl: actionCodeSettings.url } : {}) });
}

/** `sendEmailVerification(user, actionCodeSettings?)`. An already verified address gets nothing, without an error. */
export async function sendEmailVerification(user: User, actionCodeSettings?: ActionCodeSettings | null): Promise<void> {
  if (!user.email) throw new AuthError(AuthErrorCodes.MISSING_EMAIL, "The user has no email address.");
  try {
    await callAs(user, "/send-verification-email", { email: user.email, ...(actionCodeSettings?.url ? { callbackURL: actionCodeSettings.url } : {}) });
  } catch (e: any) {
    if (e instanceof AuthError && /already verified/i.test(e.message)) return;
    throw e;
  }
}

/**
 * `applyActionCode(auth, oobCode)`: completes a verifyEmail or verifyAndChangeEmail link. The signed-in user, if it
 * is the one the code was for, is reloaded.
 */
export async function applyActionCode(auth: Auth, oobCode: string): Promise<void> {
  if (!oobCode) throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid.");
  await call(auth, "/verify-email", { method: "GET", query: { token: oobCode } }).catch((e: AuthError) => {
    if (e.code === AuthErrorCodes.TOKEN_EXPIRED) throw new AuthError(AuthErrorCodes.EXPIRED_OOB_CODE, "The action code has expired.");
    if (e.code === AuthErrorCodes.NETWORK_REQUEST_FAILED || e.code === AuthErrorCodes.TOO_MANY_ATTEMPTS_TRY_LATER || e.code === AuthErrorCodes.EXPIRED_OOB_CODE) throw e;
    throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid or has expired.");
  });
  const u = auth.currentUser;
  if (u) await u.reload().catch(() => {});
}

/**
 * `sendPasswordResetEmail(auth, email, actionCodeSettings?)`. Resolves whether or not an account has that address
 * (as Firebase does with email enumeration protection).
 */
export async function sendPasswordResetEmail(auth: Auth, email: string, actionCodeSettings?: ActionCodeSettings | null): Promise<void> {
  const addr = assertEmail(email);
  await call(auth, "/request-password-reset", { method: "POST", body: { email: addr, ...(actionCodeSettings?.url ? { redirectTo: actionCodeSettings.url } : {}) } });
}

/** `verifyPasswordResetCode(auth, code)`: the account's email address, or auth/invalid-action-code. */
export async function verifyPasswordResetCode(auth: Auth, code: string): Promise<string> {
  if (!code) throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid.");
  const { data } = await call(auth, "/account/password-reset-info", { method: "POST", body: { token: code } });
  return data?.email ?? "";
}

/** `confirmPasswordReset(auth, oobCode, newPassword)`. Ends every session of the account. */
export async function confirmPasswordReset(auth: Auth, oobCode: string, newPassword: string): Promise<void> {
  if (!oobCode) throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid.");
  await call(auth, "/reset-password", { method: "POST", body: { token: oobCode, newPassword } });
}

/** `deleteUser(user)`: deletes the account and signs out. Needs a recent sign-in. */
export async function deleteUser(user: User): Promise<void> {
  await callAs(user, "/account/delete", {});
  await user._authInstance._clearSession();
}

export interface AuthCredential {
  readonly providerId: string;
  readonly signInMethod: string;
  toJSON(): object;
}

/** Email and password credential from `EmailAuthProvider.credential(email, password)`. */
export class EmailAuthCredential implements AuthCredential {
  readonly providerId = "password";
  readonly signInMethod = "password";
  /** @internal */
  constructor(readonly _email: string, readonly _password: string) {}
  /** The password is never serialized. */
  toJSON() {
    return { email: this._email, providerId: this.providerId, signInMethod: this.signInMethod };
  }
}

export class EmailAuthProvider {
  static readonly PROVIDER_ID = "password";
  static readonly EMAIL_PASSWORD_SIGN_IN_METHOD = "password";
  static readonly EMAIL_LINK_SIGN_IN_METHOD = "emailLink";
  readonly providerId = "password";
  static credential(email: string, password: string): EmailAuthCredential {
    return new EmailAuthCredential(email, password);
  }
}

/**
 * `signInWithCredential(auth, credential)`: an email/password credential, a phone credential
 * (PhoneAuthProvider.credential(verificationId, code)), or a provider ID token (GoogleAuthProvider.credential(idToken),
 * OAuthProvider("apple.com").credential({ idToken, rawNonce }), ...: providers whose ID tokens the server verifies).
 */
export async function signInWithCredential(auth: Auth, credential: AuthCredential): Promise<UserCredential> {
  if (credential instanceof EmailAuthCredential) return signInWithEmailAndPassword(auth, credential._email, credential._password);
  if (credential instanceof PhoneAuthCredential) {
    const { data } = await call(auth, "/phone/verify", { method: "POST", body: { verificationId: credential.verificationId, code: credential.verificationCode, operation: "signIn" } });
    const cred = await auth._signInWithSessionToken(data.token, "phone");
    cred._tokenResponse = { providerId: "phone", isNewUser: !!data.isNewUser };
    return cred;
  }
  if (credential instanceof OAuthCredential) {
    const { data, sessionToken, setCookie } = await call(auth, "/sign-in/social", { method: "POST", body: { provider: toBetterAuthProvider(credential.providerId), idToken: credential._idTokenBody() } });
    const finish = (t: string) => auth._signInWithSessionToken(t, credential.providerId);
    if (data?.twoFactorRedirect) throw await multiFactorError(auth, setCookie, finish, "signIn", data.mfaPendingCredential);
    const token = sessionToken ?? data?.token;
    if (!token) throw new AuthError(AuthErrorCodes.INVALID_LOGIN_CREDENTIALS, "The provider credential was refused.");
    return finish(token);
  }
  throw new AuthError("auth/argument-error", "Unsupported credential.");
}

/**
 * `reauthenticateWithCredential(user, EmailAuthProvider.credential(email, password))`: a fresh sign-in for the same
 * user, which opens the recent-login window again. Wrong password: auth/invalid-credential; another account:
 * auth/user-mismatch. With TOTP on it throws auth/multi-factor-auth-required; the resolver completes it.
 */
export async function reauthenticateWithCredential(user: User, credential: AuthCredential): Promise<UserCredential> {
  const auth = user._authInstance;
  if (credential instanceof PhoneAuthCredential) {
    const { data } = await callAs(user, "/phone/verify", { verificationId: credential.verificationId, code: credential.verificationCode, operation: "reauthenticate" });
    return auth._reauthenticateWithSessionToken(user, data.token, "phone");
  }
  if (credential instanceof OAuthCredential) {
    auth._bearerFor(user);
    const { data, sessionToken, setCookie } = await call(auth, "/sign-in/social", { method: "POST", body: { provider: toBetterAuthProvider(credential.providerId), idToken: credential._idTokenBody() }, headers: { authorization: "" } });
    const finish = (t: string) => auth._reauthenticateWithSessionToken(user, t, credential.providerId);
    if (data?.twoFactorRedirect) throw await multiFactorError(auth, setCookie, finish, "reauthenticate", data.mfaPendingCredential);
    return finish(sessionToken ?? data.token);
  }
  if (!(credential instanceof EmailAuthCredential)) throw new AuthError("auth/argument-error", "Unsupported credential.");
  auth._bearerFor(user);
  const { data, sessionToken, setCookie } = await call(auth, "/sign-in/email", {
    method: "POST",
    body: { email: credential._email, password: credential._password },
  });
  const finish = (t: string) => auth._reauthenticateWithSessionToken(user, t, "password");
  if (data?.twoFactorRedirect) throw await multiFactorError(auth, setCookie, finish, "reauthenticate", data.mfaPendingCredential);
  return finish(sessionToken ?? data.token);
}

// ---------------------------------------------------------------- multi-factor (TOTP and SMS)

/** A pending sign-in (resolver.session) or the signed-in user's session (multiFactor(user).getSession()). */
export class MultiFactorSession {
  /** @internal */
  constructor(
    readonly type: "enroll" | "signin",
    readonly _auth: Auth,
    readonly _user: User | null,
    readonly _cookie: string | null,
    readonly _pending: string | null = null
  ) {}
  toJSON() {
    return { type: this.type };
  }
}

export interface MultiFactorAssertion {
  readonly factorId: "totp" | "phone";
}

class TotpAssertion implements MultiFactorAssertion {
  readonly factorId = "totp" as const;
  constructor(
    readonly _code: string,
    readonly _secret: TotpSecret | null,
    readonly _enrollmentId: string | null
  ) {}
  /** The code (older Cinder releases returned `{ code }` from assertionForSignIn). */
  get code() {
    return this._code;
  }
}

class PhoneAssertion implements MultiFactorAssertion {
  readonly factorId = "phone" as const;
  constructor(readonly _credential: PhoneAuthCredential) {}
}

/** The secret of a TOTP enrolment in progress (TotpMultiFactorGenerator.generateSecret). */
export class TotpSecret {
  /** @internal */
  constructor(
    readonly secretKey: string,
    readonly hashingAlgorithm: string,
    readonly codeLength: number,
    readonly codeIntervalSeconds: number,
    readonly enrollmentCompletionDeadline: string,
    /** @internal */ readonly _sessionInfo: string,
    /** @internal */ readonly _accountName: string,
    /** @internal */ readonly _issuer: string
  ) {}
  /** An otpauth:// URL for authenticator apps (render it as a QR code). */
  generateQrCodeUrl(accountName?: string, issuer?: string): string {
    const name = accountName || this._accountName;
    const iss = issuer || this._issuer;
    const params = new URLSearchParams({ secret: this.secretKey, issuer: iss, algorithm: this.hashingAlgorithm, digits: String(this.codeLength), period: String(this.codeIntervalSeconds) });
    return `otpauth://totp/${encodeURIComponent(iss)}:${encodeURIComponent(name)}?${params.toString()}`;
  }
}

export const TotpMultiFactorGenerator = {
  FACTOR_ID: "totp" as const,
  /** Starts a TOTP enrolment for the signed-in user (needs a recent sign-in and a verified email). */
  async generateSecret(session: MultiFactorSession): Promise<TotpSecret> {
    if (!(session instanceof MultiFactorSession) || session.type !== "enroll" || !session._user) {
      throw new AuthError("auth/argument-error", "Pass multiFactor(user).getSession().");
    }
    const { data } = await callAs(session._user, "/mfa/totp/secret", {});
    return new TotpSecret(
      data.secretKey,
      data.hashingAlgorithm,
      data.codeLength,
      data.codeIntervalSeconds,
      data.enrollmentCompletionDeadline,
      data.sessionInfo,
      data.accountName,
      data.issuer
    );
  },
  assertionForEnrollment(secret: TotpSecret, oneTimePassword: string): MultiFactorAssertion {
    return new TotpAssertion(oneTimePassword, secret, null);
  },
  assertionForSignIn(enrollmentId: string, oneTimePassword: string): MultiFactorAssertion & { code: string } {
    return new TotpAssertion(oneTimePassword, null, enrollmentId);
  },
};

export const PhoneMultiFactorGenerator = {
  FACTOR_ID: "phone" as const,
  assertion(credential: PhoneAuthCredential): MultiFactorAssertion {
    if (!(credential instanceof PhoneAuthCredential)) throw new AuthError("auth/argument-error", "Pass PhoneAuthProvider.credential(verificationId, code).");
    return new PhoneAssertion(credential);
  },
};

export interface MultiFactorUser {
  readonly enrolledFactors: MultiFactorInfo[];
  getSession(): Promise<MultiFactorSession>;
  enroll(assertion: MultiFactorAssertion, displayName?: string | null): Promise<void>;
  unenroll(option: MultiFactorInfo | string): Promise<void>;
}

/** `multiFactor(user)`: the user's second factors, and enrolment. */
export function multiFactor(user: User): MultiFactorUser {
  const auth = user._authInstance;
  return {
    get enrolledFactors() {
      return (user._stored.enrolledFactors ?? []).map((f) => ({ ...f }));
    },
    async getSession() {
      auth._bearerFor(user);
      return new MultiFactorSession("enroll", auth, user, null);
    },
    async enroll(assertion, displayName) {
      let body: Record<string, unknown>;
      if (assertion instanceof TotpAssertion) {
        if (!assertion._secret) throw new AuthError("auth/argument-error", "Use TotpMultiFactorGenerator.assertionForEnrollment.");
        body = { factorId: "totp", sessionInfo: assertion._secret._sessionInfo, code: assertion._code };
      } else if (assertion instanceof PhoneAssertion) {
        body = { factorId: "phone", sessionInfo: assertion._credential.verificationId, code: assertion._credential.verificationCode };
      } else {
        throw new AuthError("auth/argument-error", "Unsupported multi-factor assertion.");
      }
      await callAs(user, "/mfa/enroll", { ...body, ...(displayName ? { displayName } : {}) });
      // Firebase signs the user in again after an enrolment (the token now carries the second factor).
      await Promise.allSettled([user.reload(), user.getIdToken(true)]);
    },
    async unenroll(option) {
      const factorUid = typeof option === "string" ? option : option?.uid;
      if (!factorUid) throw new AuthError("auth/argument-error", "Pass a MultiFactorInfo or its uid.");
      await callAs(user, "/mfa/unenroll", { factorUid });
      await Promise.allSettled([user.reload(), user.getIdToken(true)]);
    },
  };
}

export interface MultiFactorResolver {
  readonly hints: MultiFactorInfo[];
  readonly session: MultiFactorSession;
  /**
   * Completes the sign-in with a second factor: an assertion (TotpMultiFactorGenerator.assertionForSignIn,
   * PhoneMultiFactorGenerator.assertion), or a TOTP code string (a backup code with `{ backupCode: true }`).
   */
  resolveSignIn(assertion: MultiFactorAssertion | string | { code?: string; assertion?: string }, opts?: { backupCode?: boolean }): Promise<UserCredential>;
}

/** The two-factor challenge cookie, forwarded outside browsers (there `credentials: include` carries it). */
function challengeCookie(setCookie: string | null): string | null {
  return setCookie
    ? setCookie
        .split(/,(?=\s*[^;,=\s]+=)/)
        .map((c) => c.split(";")[0]!.trim())
        .filter(Boolean)
        .join("; ")
    : null;
}

async function multiFactorError(
  auth: Auth,
  setCookie: string | null,
  finish: (sessionToken: string) => Promise<UserCredential> = (t) => auth._signInWithSessionToken(t, "password"),
  operationType: "signIn" | "reauthenticate" | "link" = "signIn",
  pendingCredential?: unknown
): Promise<AuthError> {
  const cookie = challengeCookie(setCookie);
  const withCookie = cookie ? { headers: { cookie } } : {};
  // The pending sign-in: in the answer (mfaPendingCredential) and, where cookies work, the challenge cookie.
  const pending = typeof pendingCredential === "string" && pendingCredential ? pendingCredential : null;
  const withPending = pending ? { mfaPendingCredential: pending } : {};
  const session = new MultiFactorSession("signin", auth, null, cookie, pending);
  let hints: MultiFactorInfo[] = [{ uid: "totp", factorId: "totp", displayName: null, enrollmentTime: "" }];
  try {
    const { data } = await call(auth, "/mfa/sign-in/hints", { method: "POST", body: { ...withPending }, ...withCookie });
    if (Array.isArray(data?.hints) && data.hints.length) {
      hints = data.hints.map((f: any) => ({ uid: f.uid, factorId: f.factorId, displayName: f.displayName ?? null, enrollmentTime: f.enrollmentTime ?? "", ...(f.phoneNumber ? { phoneNumber: f.phoneNumber } : {}) }));
    }
  } catch {
    // An older server: only the Better Auth TOTP factor.
  }
  const resolver: MultiFactorResolver = {
    hints,
    session,
    async resolveSignIn(input, opts) {
      if (opts?.backupCode) {
        const code = typeof input === "string" ? input : (input as any).code ?? "";
        const { data, sessionToken } = await call(auth, "/two-factor/verify-backup-code", { method: "POST", body: { code }, ...withCookie });
        return finish(sessionToken ?? data.token);
      }
      let factorUid: string;
      let code: string;
      let sessionInfo: string | undefined;
      if (input instanceof PhoneAssertion) {
        factorUid = input._credential._factorUid ?? hints.find((h) => h.factorId === "phone")?.uid ?? "";
        code = input._credential.verificationCode;
        sessionInfo = input._credential.verificationId;
      } else {
        code = typeof input === "string" ? input : input instanceof TotpAssertion ? input._code : (input as any).code ?? (input as any).assertion ?? "";
        factorUid = (input instanceof TotpAssertion && input._enrollmentId) || hints.find((h) => h.factorId === "totp")?.uid || "totp";
      }
      if (factorUid === "totp") {
        const { data, sessionToken } = await call(auth, "/two-factor/verify-totp", { method: "POST", body: { code }, ...withCookie });
        return finish(sessionToken ?? data.token);
      }
      const { data } = await call(auth, "/mfa/sign-in/finalize", { method: "POST", body: { factorUid, code, ...(sessionInfo ? { sessionInfo } : {}), ...withPending }, ...withCookie });
      return finish(data.token);
    },
  };
  const err = new AuthError(AuthErrorCodes.MFA_REQUIRED, "Firebase: Error (auth/multi-factor-auth-required).", { appName: auth.name, operationType });
  (err as any).resolver = resolver;
  return err;
}

export function getMultiFactorResolver(_auth: Auth, error: AuthError): MultiFactorResolver {
  const r = (error as any)?.resolver;
  if (!r) throw new AuthError("auth/argument-error", "The error is not a multi-factor error.");
  return r;
}

// ---------------------------------------------------------------- OAuth providers

/** An OAuth credential: a provider ID token (and access token) the server verifies, or one returned by a sign-in. */
export class OAuthCredential implements AuthCredential {
  readonly signInMethod: string;
  /** @internal */
  constructor(
    readonly providerId: string,
    readonly idToken?: string,
    readonly accessToken?: string,
    readonly nonce?: string
  ) {
    this.signInMethod = providerId;
  }
  /** @internal */
  _idTokenBody() {
    if (!this.idToken) throw new AuthError("auth/argument-error", "This credential has no ID token; sign in with a popup or redirect instead.");
    return { token: this.idToken, ...(this.nonce ? { nonce: this.nonce } : {}), ...(this.accessToken ? { accessToken: this.accessToken } : {}) };
  }
  toJSON() {
    return { providerId: this.providerId, signInMethod: this.signInMethod };
  }
}

/** Firebase provider id (github.com, oidc.acme) -> the server's provider id (github, oidc.acme). */
function toBetterAuthProvider(providerId: string): string {
  const map: Record<string, string> = {
    "google.com": "google",
    "github.com": "github",
    "apple.com": "apple",
    "microsoft.com": "microsoft",
    "facebook.com": "facebook",
    "twitter.com": "twitter",
  };
  return map[providerId] ?? providerId;
}

function credentialFromTokenResponse(providerId: string, result: UserCredential | null | undefined): OAuthCredential | null {
  const t = result?._tokenResponse;
  if (!t || t.providerId !== providerId || (!t.oauthAccessToken && !t.oauthIdToken)) return null;
  return new OAuthCredential(providerId, t.oauthIdToken, t.oauthAccessToken);
}

/** Base of the Firebase OAuth providers: scopes and custom parameters for the provider's consent page. */
export class OAuthProvider {
  private _scopes: string[] = [];
  private _params: Record<string, string> = {};
  constructor(readonly providerId: string) {}
  addScope(scope: string) {
    if (!this._scopes.includes(scope)) this._scopes.push(scope);
    return this;
  }
  getScopes() {
    return [...this._scopes];
  }
  setCustomParameters(params: Record<string, string>) {
    this._params = { ...params };
    return this;
  }
  getCustomParameters() {
    return { ...this._params };
  }
  /** A credential from a provider ID token (for providers whose ID tokens the server verifies: Apple, Google, Microsoft). */
  credential(params: { idToken?: string; accessToken?: string; rawNonce?: string }): OAuthCredential {
    return new OAuthCredential(this.providerId, params.idToken, params.accessToken, params.rawNonce);
  }
  /** The provider's tokens of a popup or redirect sign-in (fetched for the session after the sign-in). */
  static credentialFromResult(result: UserCredential): OAuthCredential | null {
    return result?._tokenResponse ? credentialFromTokenResponse(result._tokenResponse.providerId, result) : null;
  }
  static credentialFromError(_error: unknown): OAuthCredential | null {
    return null;
  }
}

export class GoogleAuthProvider extends OAuthProvider {
  static readonly PROVIDER_ID = "google.com";
  static readonly GOOGLE_SIGN_IN_METHOD = "google.com";
  declare readonly providerId: "google.com";
  constructor() {
    super("google.com");
  }
  static credential(idToken?: string | null, accessToken?: string | null): OAuthCredential {
    return new OAuthCredential("google.com", idToken ?? undefined, accessToken ?? undefined);
  }
  static credentialFromResult(result: UserCredential): OAuthCredential | null {
    return credentialFromTokenResponse("google.com", result);
  }
}

export class GithubAuthProvider extends OAuthProvider {
  static readonly PROVIDER_ID = "github.com";
  static readonly GITHUB_SIGN_IN_METHOD = "github.com";
  declare readonly providerId: "github.com";
  constructor() {
    super("github.com");
  }
  static credentialFromResult(result: UserCredential): OAuthCredential | null {
    return credentialFromTokenResponse("github.com", result);
  }
}

export class FacebookAuthProvider extends OAuthProvider {
  static readonly PROVIDER_ID = "facebook.com";
  static readonly FACEBOOK_SIGN_IN_METHOD = "facebook.com";
  declare readonly providerId: "facebook.com";
  constructor() {
    super("facebook.com");
  }
  static credentialFromResult(result: UserCredential): OAuthCredential | null {
    return credentialFromTokenResponse("facebook.com", result);
  }
}

export class TwitterAuthProvider extends OAuthProvider {
  static readonly PROVIDER_ID = "twitter.com";
  static readonly TWITTER_SIGN_IN_METHOD = "twitter.com";
  declare readonly providerId: "twitter.com";
  constructor() {
    super("twitter.com");
  }
  static credentialFromResult(result: UserCredential): OAuthCredential | null {
    return credentialFromTokenResponse("twitter.com", result);
  }
}

/** The provider's OAuth tokens for this session (best effort; null when the server keeps none). */
async function tokenResponseFor(auth: Auth, sessionToken: string, providerId: string, isNewUser?: boolean): Promise<UserCredential["_tokenResponse"]> {
  try {
    const headers = { authorization: `Bearer ${sessionToken}` };
    const { data: accounts } = await call(auth, "/list-accounts", { method: "GET", headers });
    const providerKey = toBetterAuthProvider(providerId);
    const account = Array.isArray(accounts) ? accounts.find((a: any) => a?.providerId === providerKey) : null;
    if (!account?.id) return undefined;
    const { data } = await call(auth, "/get-access-token", { method: "POST", body: { accountId: account.id }, headers });
    if (!data?.accessToken && !data?.idToken) return undefined;
    return { providerId, ...(data.accessToken ? { oauthAccessToken: data.accessToken } : {}), ...(data.idToken ? { oauthIdToken: data.idToken } : {}), ...(isNewUser !== undefined ? { isNewUser } : {}) };
  } catch {
    return undefined;
  }
}

async function withTokenResponse(cred: Promise<UserCredential>, auth: Auth, sessionToken: string, providerId: string): Promise<UserCredential> {
  const [c, t] = await Promise.allSettled([cred, tokenResponseFor(auth, sessionToken, providerId)]);
  if (c.status === "rejected") throw c.reason;
  if (t.status === "fulfilled" && t.value) c.value._tokenResponse = t.value;
  return c.value;
}

const POPUP_MESSAGE_TYPE = "better-auth:oauth-popup";
const FLOW_MESSAGE_TYPE = "cinder:oauth";
const OAUTH_RESULT_PARAM = "cinder_oauth_result";
const REDIRECT_PENDING_PREFIX = "cinder:oauth-redirect:";

export async function signInWithPopup(auth: Auth, provider: OAuthProvider, _resolver?: unknown): Promise<UserCredential> {
  const finish = (t: string) => withTokenResponse(auth._signInWithSessionToken(t, provider.providerId), auth, t, provider.providerId);
  const token = await popupSessionToken(auth, provider).catch(async (e) => {
    if (e instanceof PopupSecondFactor) throw await multiFactorError(auth, null, finish, "signIn", e.credential);
    throw e;
  });
  return finish(token);
}

/** `reauthenticateWithPopup(user, provider)`: signs in with the provider again; it must be the same user. */
export async function reauthenticateWithPopup(user: User, provider: OAuthProvider, _resolver?: unknown): Promise<UserCredential> {
  const auth = user._authInstance;
  auth._bearerFor(user);
  const finish = (t: string) => withTokenResponse(auth._reauthenticateWithSessionToken(user, t, provider.providerId), auth, t, provider.providerId);
  const token = await popupSessionToken(auth, provider).catch(async (e) => {
    if (e instanceof PopupSecondFactor) throw await multiFactorError(auth, null, finish, "reauthenticate", e.credential);
    throw e;
  });
  return finish(token);
}

/** The popup's provider sign-in passed for a user with second factors: the pending sign-in it posted. */
class PopupSecondFactor extends Error {
  constructor(readonly credential: string) {
    super("A second factor is required.");
  }
}

function popupFeatures(): string {
  const w = 500;
  const h = 600;
  return `width=${w},height=${h},left=${window.screenX + (window.outerWidth - w) / 2},top=${window.screenY + (window.outerHeight - h) / 2}`;
}

function randomHex(bytes = 16): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64Url(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  let bin = "";
  for (const b of d) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Waits for the popup's message (origin and nonce checked) or its closing. */
function awaitPopup<T>(popup: Window | { closed: boolean; close(): void }, origin: string, accept: (data: any) => T | undefined | Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMessage);
      clearInterval(closedPoll);
      clearTimeout(timeout);
      try {
        if (!popup.closed) popup.close();
      } catch {}
      fn();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin) return;
      const out = accept(event.data);
      if (out === undefined) return;
      if (out instanceof Error) return finish(() => reject(out));
      finish(() => resolve(out));
    };
    const closedPoll = setInterval(() => {
      if (popup.closed) finish(() => reject(new AuthError(AuthErrorCodes.POPUP_CLOSED_BY_USER)));
    }, 500);
    const timeout = setTimeout(() => finish(() => reject(new AuthError("auth/timeout"))), 5 * 60 * 1000);
    window.addEventListener("message", onMessage);
  });
}

async function popupSessionToken(auth: Auth, provider: OAuthProvider): Promise<string> {
  if (typeof window === "undefined") throw new AuthError("auth/operation-not-supported-in-this-environment");
  const nonce = randomHex();
  const authUrl = new URL(authBaseURL(webConfig.popupBaseURL ?? auth._origin), window.location.origin);
  const start = new URL(`${authUrl.href.replace(/\/$/, "")}/oauth-popup/start`);
  start.searchParams.set("provider", toBetterAuthProvider(provider.providerId));
  start.searchParams.set("popupOrigin", window.location.origin);
  start.searchParams.set("popupNonce", nonce);
  if (provider.getScopes().length) start.searchParams.set("scopes", provider.getScopes().join(","));
  const popup = window.open(start.toString(), "cinder-oauth", popupFeatures());
  if (!popup) throw new AuthError(AuthErrorCodes.POPUP_BLOCKED);
  return awaitPopup<string>(popup, authUrl.origin, (data) => {
    if (data?.type !== POPUP_MESSAGE_TYPE || data.nonce !== nonce) return undefined;
    if (data.error?.code === "MFA_REQUIRED" && typeof data.error.description === "string" && /^2fa-[A-Za-z0-9]{32}$/.test(data.error.description)) {
      return new PopupSecondFactor(data.error.description);
    }
    if (data.error) return new AuthError(mapPopupError(data.error.code), data.error.description ?? data.error.code);
    return typeof data.token === "string" && data.token ? data.token : undefined;
  });
}

function mapPopupError(code: unknown): string {
  const c = String(code ?? "").toLowerCase();
  if (c === "account_not_linked" || c === "unable_to_link_account") return "auth/account-exists-with-different-credential";
  if (c === "access_denied") return "auth/user-cancelled";
  if (c === "signup_disabled") return AuthErrorCodes.ADMIN_ONLY_OPERATION;
  return AuthErrorCodes.INTERNAL_ERROR;
}

interface FlowResult {
  mode: "signIn" | "link" | "reauthenticate";
  providerId: string;
  token?: string;
  linked?: boolean;
  isNewUser?: boolean;
  profile?: Record<string, unknown>;
  username?: string;
  error?: { code: string; message: string };
  mfa?: { mfaPendingCredential: string; signInProvider: string };
}

/** Adds the flow's additionalUserInfo to a credential. */
function withFlowInfo(cred: UserCredential, r: FlowResult, providerId: string): UserCredential {
  cred._tokenResponse = {
    ...(cred._tokenResponse ?? { providerId }),
    isNewUser: !!r.isNewUser,
    ...(r.profile ? { rawUserInfo: JSON.stringify(r.profile) } : {}),
    ...(r.username ? { screenName: r.username } : {}),
  };
  return cred;
}

/** Turns a provider flow result into the UserCredential of its operation. */
async function finishOAuthResult(auth: Auth, r: FlowResult, expectedUid: string | null): Promise<UserCredential> {
  const providerId = String(r.providerId).includes(".") ? r.providerId : ({ google: "google.com", github: "github.com", apple: "apple.com", microsoft: "microsoft.com", facebook: "facebook.com", twitter: "twitter.com" } as Record<string, string>)[r.providerId] ?? r.providerId;
  if (r.error) throw new AuthError(r.error.code || AuthErrorCodes.INTERNAL_ERROR, r.error.message);
  if (r.mfa) {
    // The provider sign-in passed for a user with second factors: the resolver finishes it.
    const reauth = r.mode === "reauthenticate";
    const finish = async (t: string) => {
      if (!reauth) return withFlowInfo(await withTokenResponse(auth._signInWithSessionToken(t, providerId), auth, t, providerId), r, providerId);
      const user = auth.currentUser;
      if (!user) throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
      return withFlowInfo(await withTokenResponse(auth._reauthenticateWithSessionToken(user, t, providerId), auth, t, providerId), r, providerId);
    };
    throw await multiFactorError(auth, null, finish, reauth ? "reauthenticate" : "signIn", r.mfa.mfaPendingCredential);
  }
  if (r.mode === "link") {
    const user = auth.currentUser;
    if (!user || (expectedUid && user.uid !== expectedUid)) throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
    await Promise.allSettled([user.reload(), user.getIdToken(true)]);
    const t = await tokenResponseFor(auth, auth._bearerFor(user), providerId);
    return withFlowInfo({ user, providerId, operationType: "link", ...(t ? { _tokenResponse: t } : {}) }, r, providerId);
  }
  if (!r.token) throw new AuthError(AuthErrorCodes.INTERNAL_ERROR, "The provider sign-in did not produce a session.");
  if (r.mode === "reauthenticate") {
    const user = auth.currentUser;
    if (!user) throw new AuthError(AuthErrorCodes.TOKEN_EXPIRED, "User is signed out.");
    return withFlowInfo(await withTokenResponse(auth._reauthenticateWithSessionToken(user, r.token, providerId), auth, r.token, providerId), r, providerId);
  }
  return withFlowInfo(await withTokenResponse(auth._signInWithSessionToken(r.token, providerId), auth, r.token, providerId), r, providerId);
}

/** `linkWithPopup(user, provider)`: adds the provider account to the signed-in user (an anonymous user keeps its uid). */
export async function linkWithPopup(user: User, provider: OAuthProvider, _resolver?: unknown): Promise<UserCredential> {
  const auth = user._authInstance;
  const bearer = auth._bearerFor(user);
  if (typeof window === "undefined") throw new AuthError("auth/operation-not-supported-in-this-environment");
  if (user.providerData.some((p) => p.providerId === provider.providerId)) {
    throw new AuthError(AuthErrorCodes.PROVIDER_ALREADY_LINKED, "User can only be linked to one identity for the given provider.");
  }
  // Opened before any request, inside the click that started it, so popup blockers let it through.
  const popup = window.open("about:blank", "cinder-oauth", popupFeatures());
  if (!popup) throw new AuthError(AuthErrorCodes.POPUP_BLOCKED);
  const nonce = randomHex();
  let startUrl: string;
  try {
    ({ data: { startUrl } } = await call(auth, "/cinder-oauth/prepare", {
      method: "POST",
      body: { provider: toBetterAuthProvider(provider.providerId), mode: "link", transport: "popup", popupOrigin: window.location.origin, popupNonce: nonce, scopes: provider.getScopes() },
      headers: { authorization: `Bearer ${bearer}` },
    }));
  } catch (e) {
    try {
      popup.close();
    } catch {}
    throw e;
  }
  popup.location.href = startUrl;
  const result = await awaitPopup<FlowResult>(popup, new URL(startUrl).origin, (data) => (data?.type === FLOW_MESSAGE_TYPE && data.nonce === nonce ? data : undefined));
  return finishOAuthResult(auth, result, user.uid);
}

function redirectStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/** Drops the one-time result code from the address bar. */
function stripRedirectResultParam() {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  try {
    const u = new URL(window.location.href);
    u.searchParams.delete(OAUTH_RESULT_PARAM);
    window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
  } catch {}
}

async function startRedirect(auth: Auth, provider: OAuthProvider, mode: "signIn" | "link" | "reauthenticate", user: User | null): Promise<never> {
  if (typeof window === "undefined" || !window.location) throw new AuthError("auth/operation-not-supported-in-this-environment");
  const store = redirectStorage();
  if (!store) throw new AuthError("auth/web-storage-unsupported", "signInWithRedirect needs sessionStorage.");
  const nonce = randomHex(32);
  const { data } = await call(auth, "/cinder-oauth/prepare", {
    method: "POST",
    body: {
      provider: toBetterAuthProvider(provider.providerId),
      mode,
      transport: "redirect",
      redirectUrl: window.location.href,
      nonceHash: await sha256Base64Url(nonce),
      scopes: provider.getScopes(),
      ...(provider.getCustomParameters().login_hint ? { loginHint: provider.getCustomParameters().login_hint } : {}),
    },
    ...(user ? { headers: { authorization: `Bearer ${auth._bearerFor(user)}` } } : {}),
  });
  store.setItem(`${REDIRECT_PENDING_PREFIX}${auth.name}`, JSON.stringify({ nonce, mode, providerId: provider.providerId, uid: user?.uid ?? null }));
  window.location.assign(data.startUrl);
  // The page unloads; like Firebase, this promise never settles.
  return new Promise<never>(() => {});
}

/** `signInWithRedirect(auth, provider)`: leaves for the provider; back on this page, getRedirectResult has the result. */
export function signInWithRedirect(auth: Auth, provider: OAuthProvider, _resolver?: unknown): Promise<never> {
  return startRedirect(auth, provider, "signIn", null);
}

/** `linkWithRedirect(user, provider)`. */
export function linkWithRedirect(user: User, provider: OAuthProvider, _resolver?: unknown): Promise<never> {
  return startRedirect(user._authInstance, provider, "link", user);
}

/** `reauthenticateWithRedirect(user, provider)`. */
export function reauthenticateWithRedirect(user: User, provider: OAuthProvider, _resolver?: unknown): Promise<never> {
  return startRedirect(user._authInstance, provider, "reauthenticate", user);
}

/**
 * `getRedirectResult(auth)`: the UserCredential of the redirect operation this page load came back from (finished
 * while the auth started, as in Firebase), or null. A failed operation rejects with its error. Given out once.
 */
export async function getRedirectResult(auth: Auth, _resolver?: unknown): Promise<UserCredential | null> {
  await auth.authStateReady();
  const o = auth._takeRedirectOutcome();
  if (!o) return null;
  if (o.error) throw o.error;
  return o.result;
}

// ---------------------------------------------------------------- anonymous, linking, provider info

/** `signInAnonymously(auth)`: a new anonymous account (the server must allow it), or the current anonymous user. */
export async function signInAnonymously(auth: Auth): Promise<UserCredential> {
  await auth.authStateReady();
  if (auth.currentUser?.isAnonymous) return { user: auth.currentUser, providerId: null, operationType: "signIn" };
  const { data, sessionToken } = await call(auth, "/anonymous/sign-in", { method: "POST", body: {} });
  const cred = await auth._signInWithSessionToken(sessionToken ?? data.token, null);
  cred._tokenResponse = { providerId: "anonymous", isNewUser: true };
  return cred;
}

/**
 * `linkWithCredential(user, credential)`: adds a sign-in method to the user, keeping the uid (an anonymous account
 * becomes a permanent one). Email/password, phone and provider ID token credentials.
 */
export async function linkWithCredential(user: User, credential: AuthCredential): Promise<UserCredential> {
  const auth = user._authInstance;
  let providerId: string;
  if (credential instanceof EmailAuthCredential) {
    await callAs(user, "/account/link-credential", { email: credential._email, password: credential._password });
    providerId = "password";
  } else if (credential instanceof PhoneAuthCredential) {
    await callAs(user, "/phone/verify", { verificationId: credential.verificationId, code: credential.verificationCode, operation: "link" });
    providerId = "phone";
  } else if (credential instanceof OAuthCredential) {
    await callAs(user, "/link-social", { provider: toBetterAuthProvider(credential.providerId), idToken: credential._idTokenBody() });
    providerId = credential.providerId;
  } else {
    throw new AuthError("auth/argument-error", "Unsupported credential.");
  }
  await Promise.allSettled([user.reload(), user.getIdToken(true)]);
  return { user, providerId, operationType: "link" };
}

/** `unlink(user, providerId)`: removes a sign-in method from the user. */
export async function unlink(user: User, providerId: string): Promise<User> {
  await callAs(user, "/account/unlink", { providerId });
  await Promise.allSettled([user.reload(), user.getIdToken(true)]);
  return user;
}

/**
 * `fetchSignInMethodsForEmail(auth, email)`. With email enumeration protection on (the default, as for Firebase
 * projects since 2023) it answers [] for every address.
 */
export async function fetchSignInMethodsForEmail(auth: Auth, email: string): Promise<string[]> {
  const { data } = await call(auth, "/account/sign-in-methods", { method: "POST", body: { email: assertEmail(email) } });
  return Array.isArray(data?.methods) ? data.methods : [];
}

export const ActionCodeOperation = {
  EMAIL_SIGNIN: "EMAIL_SIGNIN",
  PASSWORD_RESET: "PASSWORD_RESET",
  RECOVER_EMAIL: "RECOVER_EMAIL",
  REVERT_SECOND_FACTOR_ADDITION: "REVERT_SECOND_FACTOR_ADDITION",
  VERIFY_AND_CHANGE_EMAIL: "VERIFY_AND_CHANGE_EMAIL",
  VERIFY_EMAIL: "VERIFY_EMAIL",
} as const;

export interface ActionCodeInfo {
  data: { email?: string | null; previousEmail?: string | null; multiFactorInfo?: MultiFactorInfo | null };
  operation: (typeof ActionCodeOperation)[keyof typeof ActionCodeOperation];
}

/** `checkActionCode(auth, oobCode)`: what an email action code does, without using it. */
export async function checkActionCode(auth: Auth, oobCode: string): Promise<ActionCodeInfo> {
  if (!oobCode) throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid.");
  const { data } = await call(auth, "/account/check-action-code", { method: "POST", body: { code: oobCode } }).catch((e: AuthError) => {
    if (e.code === AuthErrorCodes.EXPIRED_OOB_CODE || e.code === AuthErrorCodes.NETWORK_REQUEST_FAILED || e.code === AuthErrorCodes.TOO_MANY_ATTEMPTS_TRY_LATER) throw e;
    throw new AuthError(AuthErrorCodes.INVALID_OOB_CODE, "The action code is invalid or has expired.");
  });
  return { operation: data.operation, data: { email: data.data?.email ?? null, previousEmail: data.data?.previousEmail ?? null, multiFactorInfo: null } };
}

/** `beforeAuthStateChanged(auth, callback, onAbort)`. */
export const beforeAuthStateChanged = (auth: Auth, callback: (user: User | null) => void | Promise<void>, onAbort?: () => void) =>
  auth.beforeAuthStateChanged(callback, onAbort);

// ---------------------------------------------------------------- phone

/** Gives the app check token for an SMS (Firebase's ApplicationVerifier). */
export interface ApplicationVerifier {
  readonly type: string;
  verify(): Promise<string>;
}

/**
 * `new RecaptchaVerifier(auth, containerOrId, { size, callback, "expired-callback" })`: Google reCAPTCHA with the
 * site key the auth server announces (phone.recaptchaSiteKey). Pair it with `recaptchaVerifier({ secretKey })` on
 * the server.
 */
export class RecaptchaVerifier implements ApplicationVerifier {
  readonly type = "recaptcha";
  private _widgetId: number | null = null;
  private _pending: { resolve: (t: string) => void; reject: (e: unknown) => void } | null = null;
  private _cleared = false;
  constructor(
    private readonly _auth: Auth,
    private readonly _container: string | HTMLElement,
    private readonly _params: { size?: "invisible" | "normal" | "compact"; callback?: (token: string) => void; "expired-callback"?: () => void; [k: string]: unknown } = {}
  ) {}

  async render(): Promise<number> {
    if (this._cleared) throw new AuthError("auth/internal-error", "RecaptchaVerifier was cleared.");
    if (this._widgetId !== null) return this._widgetId;
    if (typeof window === "undefined" || typeof document === "undefined") throw new AuthError("auth/operation-not-supported-in-this-environment");
    const { data } = await call(this._auth, "/phone/recaptcha-params", { method: "GET" });
    if (!data?.recaptchaSiteKey) throw new AuthError("auth/invalid-app-credential", "The auth server has no reCAPTCHA site key (phone.recaptchaSiteKey).");
    const grecaptcha = await loadRecaptcha();
    const el = typeof this._container === "string" ? document.getElementById(this._container) : this._container;
    if (!el) throw new AuthError("auth/argument-error", "reCAPTCHA container not found.");
    this._widgetId = grecaptcha.render(el, {
      ...this._params,
      sitekey: data.recaptchaSiteKey,
      size: this._params.size ?? "invisible",
      callback: (token: string) => {
        this._pending?.resolve(token);
        this._pending = null;
        try {
          this._params.callback?.(token);
        } catch {}
      },
      "expired-callback": () => {
        try {
          this._params["expired-callback"]?.();
        } catch {}
      },
    });
    return this._widgetId!;
  }

  async verify(): Promise<string> {
    const id = await this.render();
    const grecaptcha = (window as any).grecaptcha;
    const existing = grecaptcha.getResponse(id);
    if (existing) return existing;
    return new Promise<string>((resolve, reject) => {
      this._pending = { resolve, reject };
      if ((this._params.size ?? "invisible") === "invisible") grecaptcha.execute(id);
    });
  }

  /** A fresh challenge for the next SMS (Firebase resets after each send). */
  _reset() {
    if (this._widgetId !== null && typeof window !== "undefined") (window as any).grecaptcha?.reset(this._widgetId);
  }

  clear() {
    this._cleared = true;
    this._pending?.reject(new AuthError("auth/internal-error", "RecaptchaVerifier was cleared."));
    this._pending = null;
    if (typeof this._container !== "string") this._container.innerHTML = "";
    else if (typeof document !== "undefined") {
      const el = document.getElementById(this._container);
      if (el) el.innerHTML = "";
    }
  }
}

let recaptchaLoad: Promise<any> | null = null;
function loadRecaptcha(): Promise<any> {
  const w = window as any;
  if (w.grecaptcha?.render) return Promise.resolve(w.grecaptcha);
  return (recaptchaLoad ??= new Promise((resolve, reject) => {
    const cb = `__cinderRecaptcha${randomHex(4)}`;
    w[cb] = () => resolve(w.grecaptcha);
    const script = document.createElement("script");
    script.src = `https://www.google.com/recaptcha/api.js?onload=${cb}&render=explicit`;
    script.async = true;
    script.onerror = () => {
      recaptchaLoad = null;
      reject(new AuthError(AuthErrorCodes.NETWORK_REQUEST_FAILED, "reCAPTCHA could not be loaded."));
    };
    document.head.appendChild(script);
  }));
}

async function appToken(auth: Auth, verifier: ApplicationVerifier | undefined | null): Promise<string | undefined> {
  if (auth.settings.appVerificationDisabledForTesting || !verifier) return undefined;
  const t = await verifier.verify();
  return typeof t === "string" && t ? t : undefined;
}

function resetVerifier(verifier: ApplicationVerifier | undefined | null) {
  if (verifier instanceof RecaptchaVerifier) verifier._reset();
}

/** `PhoneAuthProvider.credential(verificationId, code)`. */
export class PhoneAuthCredential implements AuthCredential {
  readonly providerId = "phone";
  readonly signInMethod = "phone";
  /** @internal */
  constructor(
    readonly verificationId: string,
    readonly verificationCode: string,
    /** @internal second factor this code was sent for */ readonly _factorUid: string | null = null
  ) {}
  toJSON() {
    return { providerId: this.providerId, signInMethod: this.signInMethod, verificationId: this.verificationId };
  }
}

const factorOfVerification = new Map<string, string>();

export type PhoneInfoOptions =
  | string
  | { phoneNumber: string; session?: MultiFactorSession }
  | { multiFactorHint: MultiFactorInfo; session: MultiFactorSession }
  | { multiFactorUid: string; session: MultiFactorSession };

export class PhoneAuthProvider {
  static readonly PROVIDER_ID = "phone";
  static readonly PHONE_SIGN_IN_METHOD = "phone";
  readonly providerId = "phone";
  constructor(private readonly _auth: Auth) {}

  /**
   * Sends the SMS and returns the verification id: for a sign-in (a phone number), a second factor enrolment
   * (`{ phoneNumber, session: await multiFactor(user).getSession() }`) or a second factor sign-in
   * (`{ multiFactorHint, session: resolver.session }`).
   */
  async verifyPhoneNumber(options: PhoneInfoOptions, appVerifier?: ApplicationVerifier): Promise<string> {
    const auth = this._auth;
    const token = await appToken(auth, appVerifier);
    try {
      if (typeof options === "string" || !options.session) {
        const phoneNumber = typeof options === "string" ? options : (options as any).phoneNumber;
        const { data } = await call(auth, "/phone/send-code", { method: "POST", body: { phoneNumber, ...(token ? { appToken: token } : {}) } });
        return data.verificationId;
      }
      const session = options.session;
      if (session.type === "enroll") {
        if (!("phoneNumber" in options)) throw new AuthError("auth/argument-error", "Enrolment needs a phoneNumber.");
        const { data } = await callAs(session._user!, "/mfa/phone/start-enrollment", { phoneNumber: options.phoneNumber, ...(token ? { appToken: token } : {}) });
        return data.sessionInfo;
      }
      const factorUid = "multiFactorHint" in options ? options.multiFactorHint?.uid : "multiFactorUid" in options ? options.multiFactorUid : undefined;
      if (!factorUid) throw new AuthError("auth/argument-error", "Pass the multiFactorHint to sign in with.");
      const { data } = await call(auth, "/mfa/sign-in/send-sms", {
        method: "POST",
        body: { factorUid, ...(token ? { appToken: token } : {}), ...(session._pending ? { mfaPendingCredential: session._pending } : {}) },
        ...(session._cookie ? { headers: { cookie: session._cookie } } : {}),
      });
      factorOfVerification.set(data.sessionInfo, factorUid);
      return data.sessionInfo;
    } finally {
      resetVerifier(appVerifier);
    }
  }

  static credential(verificationId: string, verificationCode: string): PhoneAuthCredential {
    return new PhoneAuthCredential(verificationId, verificationCode, factorOfVerification.get(verificationId) ?? null);
  }

  static credentialFromResult(_result: UserCredential): PhoneAuthCredential | null {
    return null;
  }
}

export interface ConfirmationResult {
  readonly verificationId: string;
  confirm(verificationCode: string): Promise<UserCredential>;
}

/** `signInWithPhoneNumber(auth, phoneNumber, appVerifier)`: sends the SMS; `confirm(code)` signs in. */
export async function signInWithPhoneNumber(auth: Auth, phoneNumber: string, appVerifier?: ApplicationVerifier): Promise<ConfirmationResult> {
  const verificationId = await new PhoneAuthProvider(auth).verifyPhoneNumber(phoneNumber, appVerifier);
  return {
    verificationId,
    confirm: (code) => signInWithCredential(auth, PhoneAuthProvider.credential(verificationId, code)),
  };
}

async function sendForUser(user: User, phoneNumber: string, purpose: "link" | "reauthenticate" | "update", appVerifier?: ApplicationVerifier): Promise<string> {
  const auth = user._authInstance;
  const token = await appToken(auth, appVerifier);
  try {
    const { data } = await callAs(user, "/phone/send-code", { phoneNumber, purpose, ...(token ? { appToken: token } : {}) });
    return data.verificationId;
  } finally {
    resetVerifier(appVerifier);
  }
}

/** `linkWithPhoneNumber(user, phoneNumber, appVerifier)`: `confirm(code)` adds the number to the user. */
export async function linkWithPhoneNumber(user: User, phoneNumber: string, appVerifier?: ApplicationVerifier): Promise<ConfirmationResult> {
  const verificationId = await sendForUser(user, phoneNumber, "link", appVerifier);
  return { verificationId, confirm: (code) => linkWithCredential(user, PhoneAuthProvider.credential(verificationId, code)) };
}

/** `reauthenticateWithPhoneNumber(user, phoneNumber, appVerifier)`. */
export async function reauthenticateWithPhoneNumber(user: User, phoneNumber: string, appVerifier?: ApplicationVerifier): Promise<ConfirmationResult> {
  const verificationId = await sendForUser(user, phoneNumber, "reauthenticate", appVerifier);
  return { verificationId, confirm: (code) => reauthenticateWithCredential(user, PhoneAuthProvider.credential(verificationId, code)) };
}

/** `updatePhoneNumber(user, PhoneAuthProvider.credential(verificationId, code))`. */
export async function updatePhoneNumber(user: User, credential: PhoneAuthCredential): Promise<void> {
  if (!(credential instanceof PhoneAuthCredential)) throw new AuthError("auth/argument-error", "Pass PhoneAuthProvider.credential(verificationId, code).");
  await callAs(user, "/phone/verify", { verificationId: credential.verificationId, code: credential.verificationCode, operation: "update" });
  await Promise.allSettled([user.reload(), user.getIdToken(true)]);
}

/** Query parameters of an email sign-in link (Firebase shape). */
export const EMAIL_LINK_PARAMS = ["mode", "oobCode", "apiKey", "continueUrl", "lang"] as const;

/**
 * Takes the email-link parameters (the one-time `oobCode` among them) out of the address bar with
 * history.replaceState, keeping the rest of the URL. `signInWithEmailLink()` does this itself when the link is the
 * current page; call it earlier (before analytics scripts load) to keep the code away from them as well. Returns the
 * original URL, so you can still pass it to `signInWithEmailLink(auth, email, url)`.
 */
export function stripEmailLinkParams(): string | null {
  if (typeof window === "undefined" || !window.location || !window.history?.replaceState) return null;
  const original = window.location.href;
  try {
    const u = new URL(original);
    if (u.searchParams.get("mode") !== "signIn" || !u.searchParams.get("oobCode")) return original;
    for (const k of EMAIL_LINK_PARAMS) u.searchParams.delete(k);
    window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
  } catch {}
  return original;
}

// ---------------------------------------------------------------- docstore integration

/**
 * Token provider for the @cinderdb/docstore browser SDK:
 *   setDocstoreAuthTokenProvider(docstoreAuthTokenProvider)
 * It returns the ID token of the Firebase app the docstore call runs under (`ctx.appName`).
 */
export async function docstoreAuthTokenProvider(ctx: { appName: string; forceRefresh: boolean }): Promise<string | null> {
  const user = getAuth({ name: ctx.appName }).currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken(ctx.forceRefresh);
  } catch {
    return null;
  }
}

/** Wires every app's token changes to the docstore SDK (pass its `notifyDocstoreAuthChanged`). */
export function bindDocstoreAuth(
  setProvider: (fn: typeof docstoreAuthTokenProvider) => void,
  notify: () => void,
  appNames: string[] = ["[DEFAULT]"]
): Unsubscribe {
  setProvider(docstoreAuthTokenProvider);
  // Only a change of signed-in user restarts the docstore sockets. The gateway checks the token once, in `hello`,
  // so a refreshed token for the same user (hourly, or fetched by the socket's own connect) needs no reconnect,
  // and restarting then tore down sockets that were still connecting ("closed before the connection is established").
  const unsubs = appNames.map((name) => {
    const auth = getAuth({ name });
    let lastUid: string | null = auth.currentUser?.uid ?? null;
    return onIdTokenChanged(auth, (user) => {
      const uid = user?.uid ?? null;
      if (uid === lastUid) return;
      lastUid = uid;
      notify();
    });
  });
  return () => unsubs.forEach((u) => u());
}
