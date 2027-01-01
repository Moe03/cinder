/**
 * Better Auth on PostgreSQL, configured to serve code written for Firebase Auth.
 *
 * - Google OAuth (redirect and popup), email + password, email OTP, email link, TOTP two-factor.
 * - Sessions in Postgres. Browsers use the bearer token (one per Firebase "app" name, so two named apps on one page
 *   keep separate sessions); cookies are set as well for same-origin use.
 * - ID tokens: short-lived Ed25519 JWTs from the `jwt` plugin (GET {basePath}/token), Firebase-shaped payload,
 *   verified by admin.ts `verifyIdToken` against the JWKS stored in Postgres, or by jwks-verify.ts over HTTP.
 * - Custom tokens: admin `createCustomToken(uid, claims)` mints an HS256 JWT; the browser redeems it at
 *   POST {basePath}/custom-token/sign-in for a session. The user is created on first use (Firebase does the same).
 * - User ids stay Firebase uids (imported as they are; new ones are 28-character Firebase-style ids).
 * - Firebase scrypt password hashes are verified on first sign-in, then re-hashed with Better Auth's default.
 *
 * Security defaults (each can be relaxed in the config, see AuthServerConfig):
 * - open email + password sign-up is off (`passwordSignUp`);
 * - email links have per-address limits (`magicLinkPerEmail`); a link to a new address creates the account when it
 *   is used, as in Firebase (the click proves the address; `emailLinkSignUp: false` limits links to existing accounts);
 * - stricter rate limits on one-time-token routes (`rateLimit.rules`);
 * - a TOTP code is accepted once: concurrent or repeated use of the same code fails (atomic claim in Postgres);
 * - /list-sessions answers without session tokens;
 * - /update-user checks name and image input (update-user-validation.ts);
 * - password reset, email verification and email change links go to existing accounts (an email change: to an
 *   address no account uses), within the same per-address limit as email links, and only to `emailLinkOrigins`;
 * - changing the password, the email address or deleting the account needs a sign-in in the last 5 minutes
 *   (`recentLoginMaxAge`), as Firebase's auth/requires-recent-login; a new password ends the user's other sessions.
 *
 * Mount `server.handler` (a fetch-style `(Request) => Response`) at `basePath` (default /api/auth), or use http.ts
 * for a ready-made HTTP server with CORS, health check and the admin RPC.
 */
import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, createEmailVerificationToken, getSessionFromCtx, isAPIError, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { bearer, emailOTP, genericOAuth, jwt, magicLink, oauthPopup, twoFactor } from "better-auth/plugins";
import { decodeJwt, jwtVerify } from "jose";
import { Pool } from "pg";
import * as z from "zod";
import { auditPlugin, auditSessionDeleted, auditUserCreated, type AuditLogger } from "./audit.ts";
import { cidrMatcher, CLIENT_IP_HEADER, resolveClientIp, resolveTrustedProxies } from "./client-ip.ts";
import {
  FIREBASE_HASH_PREFIX,
  STANDARD_SCRYPT_PREFIX,
  firebaseScryptParamsFromEnv,
  unpackFirebaseHash,
  verifyFirebaseScrypt,
  verifyStandardScrypt,
  type FirebaseScryptParams,
} from "./firebase-scrypt.ts";
import { FIREBASE_BRIDGE_PATH, firebaseBridgeConfigFromEnv, firebaseBridgePlugin, type FirebaseBridgeConfig } from "./firebase-bridge.ts";
import { updateUserValidationPlugin } from "./update-user-validation.ts";
import {
  assertValidClaims,
  customTokenKey,
  developerClaims,
  generateFirebaseUid,
  parseClaims,
  PLACEHOLDER_EMAIL_DOMAIN,
  placeholderEmail,
  realEmail,
  toFirebaseProviderId,
  verifyCustomToken,
} from "./shared.ts";
import { installEventsSchema } from "@cinderdb/triggers/events";
import {
  createBlockingHookClient,
  outboxEventSink,
  sendEventSafely,
  type AuthEventSink,
  type AuthUserEventData,
  type BlockingHookRequest,
  type BlockingHookResponse,
  type BlockingHooks,
} from "./events.ts";
import { identityPlugin, setSessionProvider } from "./identity.ts";
import { createPhoneCodes, phonePlugin, type PhoneAuthConfig } from "./phone.ts";
import { mfaPlugin } from "./mfa.ts";
import {
  endPendingSignIn,
  mfaGatePlugin,
  pendingSignInProvider,
  secondFactorRequired,
  SECOND_FACTOR_EXEMPT_PROVIDERS,
  sessionMeetsSecondFactor,
  startPendingSignIn,
  UNSUPPORTED_FIRST_FACTORS,
  unsupportedFirstFactor,
} from "./mfa-gate.ts";
import { createOAuthFlows, providerProfileStore, rememberProfileEmail } from "./oauth-flows.ts";
import { emulatorIdpPlugin } from "./emulator-idp.ts";
import { MFA_FACTOR_TABLE, PROVIDER_PROFILE_TABLE, userRecordJson } from "./user-record.ts";
import { DEFAULT_BASE_PATH, DEFAULT_PROJECT_ID } from "./shared-constants.ts";

export { DEFAULT_BASE_PATH, DEFAULT_PROJECT_ID };
export { isServerCaller, SERVER_KEY_HEADER } from "./client-ip.ts";
export { setAuditLogger, jsonLineAuditLogger, type AuditEvent, type AuditLogger } from "./audit.ts";
export { recaptchaVerifier, type PhoneAuthConfig, type PhoneCodePurpose } from "./phone.ts";
export { BlockingHookError, createBlockingHookClient, outboxEventSink } from "./events.ts";
export type { AuthEvent, AuthEventKind, AuthEventSink, AuthUserEventData, BlockingHookRequest, BlockingHookResponse, BlockingHooks } from "./events.ts";
export { mailerEmailSenders, type Mailer, type MailMessage } from "./mailer.ts";
export const ID_TOKEN_TTL_SECONDS = 3600;

export interface RateLimitRule {
  /** Window in seconds. */
  window: number;
  max: number;
}

/**
 * Per client address. Better Auth's defaults leave these at its global 100 per 10 s, or the magic-link plugin's 5 per
 * minute: enough to bomb an inbox with sign-in links or to hammer the one-time-token routes. Real people use each of
 * them a few times a day at most.
 */
export const TOKEN_ENDPOINT_RATE_LIMITS: Record<string, RateLimitRule> = {
  "/sign-in/magic-link": { window: 10 * 60, max: 3 },
  "/verify-email": { window: 10 * 60, max: 10 },
  "/reset-password": { window: 10 * 60, max: 10 },
  "/reset-password/*": { window: 10 * 60, max: 10 },
  // Each of these sends an email; the per-address limit (magicLinkPerEmail) applies on top.
  "/request-password-reset": { window: 10 * 60, max: 5 },
  "/send-verification-email": { window: 10 * 60, max: 5 },
  "/account/verify-before-update-email": { window: 10 * 60, max: 5 },
  "/account/password-reset-info": { window: 10 * 60, max: 10 },
  // One redemption per custom-token sign-in; an office behind one address can sign in many people.
  "/custom-token/sign-in": { window: 10 * 60, max: 30 },
  // Each creates an account (Firebase allows 100 anonymous sign-ups per hour per address).
  "/anonymous/sign-in": { window: 60 * 60, max: 100 },
  // Each sends an SMS (the per-number limit applies on top); wrong codes end a verification id after five tries.
  "/phone/send-code": { window: 10 * 60, max: 5 },
  "/phone/verify": { window: 10 * 60, max: 20 },
  "/phone/sign-in-with-proof": { window: 10 * 60, max: 20 },
  "/mfa/phone/start-enrollment": { window: 10 * 60, max: 5 },
  "/mfa/sign-in/send-sms": { window: 10 * 60, max: 5 },
  "/mfa/sign-in/finalize": { window: 10 * 60, max: 20 },
  "/account/sign-in-methods": { window: 10 * 60, max: 20 },
  "/account/check-action-code": { window: 10 * 60, max: 20 },
  "/cinder-oauth/redeem": { window: 10 * 60, max: 30 },
};

export interface MagicLinkPerEmailLimit {
  shortWindowMs: number;
  shortMax: number;
  dayMax: number;
}

/** Sign-in links per address: at most 3 per 15 minutes and 10 per day, whoever asks. */
export const MAGIC_LINK_PER_EMAIL: MagicLinkPerEmailLimit = { shortWindowMs: 15 * 60_000, shortMax: 3, dayMax: 10 };

/** Table holding spent TOTP codes (created by `migrate()`). */
export const TOTP_CLAIM_TABLE = "cinder_totp_claim";

export interface EmailSenders {
  /** Email link (Firebase `sendSignInLinkToEmail`). `url` already points at the app page with `?mode=signIn&oobCode=...`. */
  sendSignInLink?: (input: { email: string; url: string; token: string }) => Promise<void> | void;
  /** Email OTP (sign-in, verification, password reset). */
  sendOtp?: (input: { email: string; otp: string; type: string }) => Promise<void> | void;
  /**
   * Password reset link (Firebase `sendPasswordResetEmail`, POST /request-password-reset). `url` is the action page
   * with `?mode=resetPassword&oobCode=<token>` (see `emailActionUrl`); the page calls `confirmPasswordReset`.
   */
  sendResetPassword?: (input: { email: string; url: string; token: string }) => Promise<void> | void;
  /** Email verification link (Firebase `sendEmailVerification`), `?mode=verifyEmail&oobCode=...`; the page calls `applyActionCode`. */
  sendVerificationEmail?: (input: { email: string; url: string; token: string }) => Promise<void> | void;
  /**
   * Link to the new address of an email change (Firebase `verifyBeforeUpdateEmail`), `?mode=verifyAndChangeEmail&oobCode=...`.
   * `email` is the new address, `currentEmail` the one it replaces. Applying the code changes the address.
   */
  sendVerifyAndChangeEmail?: (input: { email: string; currentEmail: string | null; url: string; token: string }) => Promise<void> | void;
}

/** Extra ID token claims, computed when a token is minted. Reserved Firebase claim names are dropped. */
export type CustomClaimsHook = (input: { user: any; session: any }) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;

export interface AuthServerConfig {
  /** Postgres pool, or `databaseUrl`. Defaults to env CINDER_AUTH_DATABASE_URL, then DATABASE_URL. */
  pool?: Pool;
  databaseUrl?: string;
  /** Public origin of the auth server, e.g. https://auth.example.com. Env BETTER_AUTH_URL. */
  baseURL?: string;
  basePath?: string;
  /** Env BETTER_AUTH_SECRET (32+ random characters). */
  secret?: string;
  /**
   * Origins allowed to call the API (Better Auth's CSRF check) and to receive popup results. Better Auth patterns
   * such as https://*.example.com work. Env CINDER_AUTH_TRUSTED_ORIGINS (comma separated).
   */
  trustedOrigins?: string[];
  /**
   * Origins that may receive an email sign-in link (its code sits in the page URL until the page redeems it). Exact
   * origins only, no patterns. Default: the exact (non-pattern) entries of `trustedOrigins` plus the baseURL origin,
   * so a wildcard trusted origin, or a subdomain someone took over, never receives working codes.
   * Env CINDER_AUTH_EMAIL_LINK_ORIGINS (comma separated).
   */
  emailLinkOrigins?: string[];
  /** Lifetime of an email sign-in link, in seconds. Default 900 (15 minutes). Links work once. */
  emailLinkExpiresIn?: number;
  /**
   * The page that handles password reset, email verification and email change links (Firebase's custom action URL).
   * They arrive as `?mode=resetPassword|verifyEmail|verifyAndChangeEmail&oobCode=...&continueUrl=...`. Default: the
   * `actionCodeSettings.url` the app passed, else the baseURL origin. Its origin is added to `emailLinkOrigins`.
   * Env CINDER_AUTH_EMAIL_ACTION_URL.
   */
  emailActionUrl?: string;
  /**
   * Seconds since sign-in within which a session may change its password or email address or delete its account
   * (Firebase's auth/requires-recent-login). Default 300. Reauthenticate (sign in again) to start a fresh window.
   */
  recentLoginMaxAge?: number;
  /**
   * Env GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. Google is disabled when missing. Other keys go to Better Auth's Google
   * provider as they are.
   */
  google?: ({ clientId: string; clientSecret: string } & Record<string, unknown>) | null;
  /** ID token `aud` (Firebase's project id). Env CINDER_AUTH_PROJECT_ID. Default "cinder". */
  projectId?: string;
  /** @deprecated alias of projectId. */
  audience?: string;
  /** ID token `iss`. Env CINDER_AUTH_ISSUER. Default baseURL. */
  issuer?: string;
  /** Env CINDER_AUTH_CUSTOM_TOKEN_SECRET; derived from the Better Auth secret when unset. */
  customTokenSecret?: string;
  /** Env FIREBASE_SCRYPT_SIGNER_KEY / _SALT_SEPARATOR / _ROUNDS / _MEM_COST. Needed to verify imported passwords. */
  firebaseScrypt?: FirebaseScryptParams | null;
  /** TOTP issuer shown in authenticator apps. Env CINDER_AUTH_TOTP_ISSUER. Default the project id. */
  totpIssuer?: string;
  email?: EmailSenders;
  /**
   * Rate limiting (Better Auth's per-IP limiter, in memory). On by default, whatever NODE_ENV says; `false` (or env
   * CINDER_AUTH_RATE_LIMIT=off) turns it off. `rules` adds or replaces per-path rules on top of TOKEN_ENDPOINT_RATE_LIMITS;
   * `false` for a path turns its limit off. `storage: "database"` keeps counters in Postgres (several processes).
   */
  rateLimit?:
    | boolean
    | {
        enabled?: boolean;
        window?: number;
        max?: number;
        rules?: Record<string, RateLimitRule | false>;
        storage?: "memory" | "database";
      };
  /**
   * Where the client address for rate limiting comes from (client-ip.ts). Off (default): the socket address only,
   * X-Forwarded-For is ignored. On: X-Forwarded-For plus the socket address, read from the right, skipping
   * `trustedProxies`. Turn it on behind your own reverse proxy, or when the socket address is not available (a
   * framework route handler). Env CINDER_AUTH_TRUST_PROXY=1.
   */
  trustProxy?: boolean;
  /**
   * Your reverse proxies (CIDRs), skipped in the X-Forwarded-For walk when `trustProxy` is on.
   * Env CINDER_AUTH_TRUSTED_PROXIES. Loopback is always included.
   */
  trustedProxies?: string[];
  /** Requests for which rate limiting is skipped (server-to-server callers holding the server key). */
  rateLimitExempt?: (req: Request) => boolean | Promise<boolean>;
  /**
   * Firebase session bridge (POST {basePath}/firebase-bridge/sign-in, see firebase-bridge.ts). Default from env
   * CINDER_AUTH_FIREBASE_PROJECT_ID; off when unset. null turns it off.
   */
  firebaseBridge?: FirebaseBridgeConfig | null;
  /**
   * Open POST {basePath}/sign-up/email (`createUserWithEmailAndPassword`). Off by default (env
   * CINDER_AUTH_PASSWORD_SIGNUP=1 turns it on): it creates an account for an address nobody has proven, so anyone can
   * pre-register someone else's address with a password and keep that access after the real owner later signs in
   * with an email code, a link or Google. Password sign-in for existing accounts is unaffected. Turn it on only if you
   * accept that, or verify addresses before granting anything.
   */
  passwordSignUp?: boolean;
  /**
   * Whether an email sign-in link may create the account of a new address, as Firebase does (the click proves the
   * address, so nobody can claim someone else's). Default true; false sends links to existing accounts only. Env
   * CINDER_AUTH_EMAIL_LINK_SIGNUP=0 turns it off.
   */
  emailLinkSignUp?: boolean;
  /** Per-address limit for email links. null: no per-address limit (the per-IP rate limit still applies). */
  magicLinkPerEmail?: MagicLinkPerEmailLimit | null;
  /** Audit events (audit.ts). Default: the process-wide logger from setAuditLogger(), which drops events. */
  audit?: AuditLogger | null;
  /**
   * Extra claims for every ID token (roles, tenant ids...). Runs on each token mint, after the user's custom claims
   * (admin setCustomUserClaims) and the session's custom-token claims, so it can override them.
   */
  customClaims?: CustomClaimsHook;
  /** Anonymous sign-in (signInAnonymously). Off by default, like Firebase's provider switch. Env CINDER_AUTH_ANONYMOUS=1. */
  anonymous?: boolean;
  /**
   * OAuth providers besides Google, by Better Auth id: github, apple, microsoft, facebook, twitter (X). Each takes
   * Better Auth's provider options ({ clientId, clientSecret, ... }). Env <NAME>_CLIENT_ID / <NAME>_CLIENT_SECRET
   * (GITHUB_, APPLE_, MICROSOFT_, FACEBOOK_, TWITTER_) when not given. null turns one off.
   */
  oauth?: Partial<Record<"github" | "apple" | "microsoft" | "facebook" | "twitter", ({ clientId: string; clientSecret?: string } & Record<string, unknown>) | null>>;
  /**
   * Generic OpenID Connect providers (Firebase's OAuthProvider("oidc.<name>")), keyed by name. `issuer` (discovery at
   * <issuer>/.well-known/openid-configuration), or `discoveryUrl`, or the three endpoint URLs.
   */
  oidc?: Record<string, OidcProviderConfig>;
  /** Phone sign-in and SMS second factors (signInWithPhoneNumber). Off when unset. */
  phone?: PhoneAuthConfig | null;
  /**
   * fetchSignInMethodsForEmail answers [] whatever the address (Firebase's email enumeration protection, the default
   * for projects since 2023). Default true.
   */
  emailEnumerationProtection?: boolean;
  /**
   * The Firebase Auth emulator's fake identity providers (emulator-idp.ts), for test suites written against the
   * emulator: POST /emulator/idp-sign-in signs in with provider claims nobody verified. Never turn this on where real
   * users sign in; it is refused when NODE_ENV is production. Default false.
   */
  emulator?: boolean;
  /**
   * Where auth.user.created / auth.user.deleted go (events.ts). Default: the `cinder_events` outbox of the auth
   * database (`@cinderdb/triggers/events` publishEvent). null: no events.
   */
  onEvent?: AuthEventSink | null;
  /**
   * Blocking functions (beforeUserCreated / beforeUserSignedIn), the `BlockingHooks` of `@cinderdb/triggers/events`:
   * a functions host in this process (`host.blockingHooks`) or createBlockingHookClient(). Default: that client when
   * env CINDER_FUNCTIONS_URL and CINDER_FUNCTIONS_HOOK_SECRET are set, else none. null: none.
   */
  blockingHooks?: BlockingHooks | null;
}

export interface OidcProviderConfig {
  clientId: string;
  clientSecret?: string;
  issuer?: string;
  discoveryUrl?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  /** Default ["openid", "email", "profile"]. */
  scopes?: string[];
  pkce?: boolean;
  /** Extra Better Auth genericOAuth options for this provider. */
  options?: Record<string, unknown>;
}

/** Session list without the session tokens: a token is a bearer credential, and the list shows every device's. */
export function sessionsWithoutTokens(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((s) => {
    if (!s || typeof s !== "object") return s;
    const { token: _token, ...rest } = s as Record<string, unknown>;
    return rest;
  });
}

const originOf = (u: string): string | null => {
  try {
    const o = new URL(u).origin;
    return o === "null" ? null : o;
  } catch {
    return null;
  }
};

const splitList = (v: string | undefined) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);

function resolveConfig(config: AuthServerConfig) {
  const env = process.env;
  if (config.emulator === true && env.NODE_ENV === "production") {
    throw new Error("cinder auth: emulator mode signs in unverified identities and is refused with NODE_ENV=production");
  }
  const pool =
    config.pool ?? new Pool({ connectionString: config.databaseUrl ?? env.CINDER_AUTH_DATABASE_URL ?? env.DATABASE_URL, max: 10 });
  const baseURL = config.baseURL ?? env.BETTER_AUTH_URL ?? "http://localhost:3000";
  const secret = config.secret ?? env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("cinder auth: BETTER_AUTH_SECRET is required");
  if (secret.length < 32) throw new Error("cinder auth: BETTER_AUTH_SECRET must be at least 32 characters");
  const google =
    config.google === undefined
      ? env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
        : null
      : config.google;
  const projectId = config.projectId ?? config.audience ?? env.CINDER_AUTH_PROJECT_ID ?? DEFAULT_PROJECT_ID;
  const rl0 = typeof config.rateLimit === "object" ? config.rateLimit : { enabled: config.rateLimit };
  // On unless explicitly turned off (Better Auth alone would enable it only when NODE_ENV=production).
  const envOff = ["off", "0", "false"].includes(String(env.CINDER_AUTH_RATE_LIMIT ?? "").trim().toLowerCase());
  const rl = { ...rl0, enabled: rl0.enabled ?? !envOff };
  const trustedOrigins = config.trustedOrigins ?? splitList(env.CINDER_AUTH_TRUSTED_ORIGINS);
  const emailActionUrl = config.emailActionUrl ?? env.CINDER_AUTH_EMAIL_ACTION_URL ?? null;
  if (emailActionUrl && !originOf(emailActionUrl)) throw new Error("cinder auth: emailActionUrl must be an absolute URL");
  return {
    pool,
    baseURL,
    basePath: config.basePath ?? DEFAULT_BASE_PATH,
    secret,
    trustedOrigins,
    emailLinkOrigins: new Set(
      [
        ...(config.emailLinkOrigins ?? (env.CINDER_AUTH_EMAIL_LINK_ORIGINS ? splitList(env.CINDER_AUTH_EMAIL_LINK_ORIGINS) : [...trustedOrigins.filter((o) => !o.includes("*")), baseURL])),
        ...(emailActionUrl ? [emailActionUrl] : []),
      ]
        .map(originOf)
        .filter((o): o is string => !!o)
    ),
    emailLinkExpiresIn: config.emailLinkExpiresIn ?? 15 * 60,
    emailActionUrl,
    recentLoginMaxAge: config.recentLoginMaxAge ?? 300,
    google,
    issuer: config.issuer ?? env.CINDER_AUTH_ISSUER ?? baseURL,
    audience: projectId,
    customTokenKey: customTokenKey({ ...env, BETTER_AUTH_SECRET: secret }, config.customTokenSecret),
    firebaseScrypt: config.firebaseScrypt === undefined ? firebaseScryptParamsFromEnv(env) : config.firebaseScrypt,
    totpIssuer: config.totpIssuer ?? env.CINDER_AUTH_TOTP_ISSUER ?? projectId,
    email: config.email ?? {},
    rateLimit: rl,
    trustProxy: config.trustProxy ?? (env.CINDER_AUTH_TRUST_PROXY === "1" || env.CINDER_AUTH_TRUST_PROXY === "true"),
    trustedProxies: resolveTrustedProxies(config.trustedProxies, env),
    rateLimitExempt: config.rateLimitExempt,
    firebaseBridge: config.firebaseBridge === undefined ? firebaseBridgeConfigFromEnv(env) : config.firebaseBridge,
    passwordSignUp: config.passwordSignUp ?? env.CINDER_AUTH_PASSWORD_SIGNUP === "1",
    emailLinkSignUp: config.emailLinkSignUp ?? env.CINDER_AUTH_EMAIL_LINK_SIGNUP !== "0",
    // The emulator mails nobody, so a test may ask for as many codes as it likes.
    magicLinkPerEmail: config.magicLinkPerEmail === undefined ? (config.emulator ? null : MAGIC_LINK_PER_EMAIL) : config.magicLinkPerEmail,
    audit: config.audit,
    customClaims: config.customClaims,
    anonymous: config.anonymous ?? (env.CINDER_AUTH_ANONYMOUS === "1" || env.CINDER_AUTH_ANONYMOUS === "true"),
    oauth: resolveOAuthProviders(config.oauth, env),
    oidc: config.oidc ?? {},
    phone: config.phone ?? null,
    emailEnumerationProtection: config.emailEnumerationProtection ?? true,
    emulator: config.emulator === true,
    onEvent: config.onEvent === undefined ? outboxEventSink(pool) : config.onEvent,
    blockingHooks:
      config.blockingHooks !== undefined
        ? config.blockingHooks
        : env.CINDER_FUNCTIONS_URL && env.CINDER_FUNCTIONS_HOOK_SECRET
          ? createBlockingHookClient({ url: env.CINDER_FUNCTIONS_URL, secret: env.CINDER_FUNCTIONS_HOOK_SECRET })
          : null,
  };
}

const OAUTH_ENV: Record<string, string> = { github: "GITHUB", apple: "APPLE", microsoft: "MICROSOFT", facebook: "FACEBOOK", twitter: "TWITTER" };

function resolveOAuthProviders(given: AuthServerConfig["oauth"], env: Record<string, string | undefined>) {
  const out: Record<string, { clientId: string; clientSecret?: string } & Record<string, unknown>> = {};
  for (const [id, prefix] of Object.entries(OAUTH_ENV)) {
    const v = given && id in given ? (given as any)[id] : undefined;
    if (v === null) continue;
    if (v) out[id] = v;
    else if (env[`${prefix}_CLIENT_ID`] && env[`${prefix}_CLIENT_SECRET`]) {
      out[id] = { clientId: env[`${prefix}_CLIENT_ID`]!, clientSecret: env[`${prefix}_CLIENT_SECRET`]!, ...(id === "microsoft" && env.MICROSOFT_TENANT_ID ? { tenantId: env.MICROSOFT_TENANT_ID } : {}) };
    }
  }
  return out;
}

/** Maps the endpoint that created a session to Firebase's `firebase.sign_in_provider`. */
function signInProviderFor(ctx: any): string {
  const path: string = ctx?.path ?? "";
  if (path.startsWith("/callback/") || path.startsWith("/oauth2/callback/")) {
    const id = ctx?.params?.id ?? ctx?.params?.providerId ?? path.split("/").pop();
    return toFirebaseProviderId(String(id));
  }
  if (path === "/sign-in/social" || path === "/sign-in/oauth2") return ctx?.body?.provider ? toFirebaseProviderId(String(ctx.body.provider)) : "oauth";
  if (path.startsWith("/custom-token")) return "custom";
  if (path === "/anonymous/sign-in") return "anonymous";
  if (path.startsWith("/phone/")) return "phone";
  if (path.startsWith("/magic-link") || path.startsWith("/sign-in/magic-link")) return "emailLink";
  if (path.includes("email-otp")) return "emailOtp";
  return "password";
}

/** Email link sends per address (hashed), for the per-address limit; shared by every process on the database. */
export const EMAIL_LINK_SEND_TABLE = "cinder_email_link_send";

function createMagicLinkGate(pool: Pool, limit: MagicLinkPerEmailLimit | null) {
  /**
   * Whether a sign-in link may go to `email` now: `account` "required" (default) only to an existing account,
   * "absent" only to an address no account uses (an email change), "any" to either (email link sign-up); always
   * within the per-address limit. The count lives in Postgres, so it holds across processes and restarts; one
   * transaction with a per-address lock, so concurrent sends cannot both slip under it. A database error sends
   * nothing.
   */
  return async function mayBeSent(email: string, opts: { account?: "required" | "absent" | "any" } = {}): Promise<boolean> {
    const accountRule = opts.account ?? "required";
    const key = String(email).trim().toLowerCase();
    const keyHash = createHash("sha256").update(key).digest("hex");
    let client;
    try {
      client = await pool.connect();
    } catch (e) {
      console.warn("[cinder/auth] email link not sent: database unavailable", (e as Error)?.message);
      return false;
    }
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 7201))", [keyHash]);
      await client.query(`delete from ${EMAIL_LINK_SEND_TABLE} where key_hash = $1 and sent_at < now() - interval '24 hours'`, [keyHash]);
      if (limit) {
        const { rows } = await client.query(
          `select count(*)::int as day, count(*) filter (where sent_at > now() - make_interval(secs => $2::double precision / 1000))::int as short
             from ${EMAIL_LINK_SEND_TABLE} where key_hash = $1`,
          [keyHash, limit.shortWindowMs]
        );
        if (rows[0].day >= limit.dayMax || rows[0].short >= limit.shortMax) {
          await client.query("rollback");
          console.warn("[cinder/auth] email link not sent: per-address limit reached");
          return false;
        }
      }
      const { rowCount } = accountRule === "any" ? { rowCount: 0 } : await client.query(`select 1 from "user" where email = $1 limit 1`, [key]);
      if (accountRule === "required" ? !rowCount : accountRule === "absent" ? !!rowCount : false) {
        await client.query("rollback");
        return false;
      }
      await client.query(`insert into ${EMAIL_LINK_SEND_TABLE} (key_hash, sent_at) values ($1, now())`, [keyHash]);
      await client.query("commit");
      return true;
    } catch (e) {
      await client.query("rollback").catch(() => {});
      console.warn("[cinder/auth] email link not sent: database error", (e as Error)?.message);
      return false;
    } finally {
      client.release();
    }
  };
}

/**
 * Spends a TOTP code for a user, atomically: true the first time, false for any further use while the code could
 * still be valid. Better Auth accepts a code for its whole validity window, so without this the same code (seen over
 * a shoulder, or sent twice at once) passes more than once.
 */
export async function claimTotpCode(pool: Pool, userId: string, code: string, ttlSeconds = 120): Promise<boolean> {
  const codeHash = createHash("sha256").update(`${userId}\u0000${code}`).digest("base64url");
  // A row that has expired counts as unused (the same 6 digits can come round again much later).
  const { rowCount } = await pool.query(
    `insert into ${TOTP_CLAIM_TABLE} (user_id, code_hash, expires_at) values ($1, $2, now() + make_interval(secs => $3))
     on conflict (user_id, code_hash) do update set expires_at = excluded.expires_at
       where ${TOTP_CLAIM_TABLE}.expires_at < now()`,
    [userId, codeHash, ttlSeconds]
  );
  // Housekeeping only; a failure here changes nothing about the answer.
  await pool.query(`delete from ${TOTP_CLAIM_TABLE} where user_id = $1 and expires_at < now()`, [userId]).catch(() => {});
  return rowCount === 1;
}

export function createAuthServer(config: AuthServerConfig = {}) {
  const c = resolveConfig(config);
  const magicLinkMayBeSent = createMagicLinkGate(c.pool, c.magicLinkPerEmail);

  const customTokenPlugin = {
    id: "cinder-custom-token",
    endpoints: {
      signInWithCustomToken: createAuthEndpoint(
        "/custom-token/sign-in",
        { method: "POST", body: z.object({ token: z.string().min(1).max(8192) }) },
        async (ctx) => {
          let parsed: { uid: string; claims: Record<string, unknown> };
          try {
            parsed = await verifyCustomToken(c.customTokenKey, ctx.body.token);
          } catch (e: any) {
            throw new APIError("UNAUTHORIZED", { code: "INVALID_CUSTOM_TOKEN", message: e?.message ?? "invalid custom token" });
          }
          let user: any = await ctx.context.internalAdapter.findUserById(parsed.uid);
          const isNewUser = !user;
          if (!user) {
            const now = new Date();
            // Through the internal adapter, so the audit, the auth event and beforeCreate see custom-token users too.
            user = await ctx.context.internalAdapter.createUser({
              id: parsed.uid,
              email: placeholderEmail(parsed.uid),
              emailVerified: false,
              name: "",
              createdAt: now,
              updatedAt: now,
            } as any, { method: "custom-token" } as any);
            if (!user) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create the user" });
          }
          if (user.disabled) throw new APIError("FORBIDDEN", { code: "USER_DISABLED", message: "The user account has been disabled." });
          const session = await ctx.context.internalAdapter.createSession(user.id, false, {
            signInProvider: "custom",
            claims: Object.keys(parsed.claims).length ? JSON.stringify(parsed.claims) : null,
          } as any);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
          await setSessionCookie(ctx, { session, user });
          // isNewUser: this sign-in created the account (Firebase's additionalUserInfo.isNewUser).
          return ctx.json({ token: session.token, user: publicUser(user), isNewUser });
        }
      ),
    },
  } as const;

  const firebaseRehashPlugin = {
    id: "cinder-firebase-rehash",
    hooks: {
      after: [
        {
          matcher: (ctx: any) => ctx.path === "/sign-in/email",
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned;
            if (!returned || returned instanceof Error || isAPIError(returned)) return;
            if (returned instanceof Response && !returned.ok) return;
            const email = String((ctx.body as any)?.email ?? "").toLowerCase();
            const password = (ctx.body as any)?.password;
            if (!email || typeof password !== "string") return;
            const found = await ctx.context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
            const account = found?.accounts?.find((a: any) => a.providerId === "credential");
            const stored: string = account?.password ?? "";
            if (!stored.startsWith(FIREBASE_HASH_PREFIX) && !stored.startsWith(STANDARD_SCRYPT_PREFIX)) return;
            const rehashed = await ctx.context.password.hash(password);
            await ctx.context.internalAdapter.updatePassword(found!.user.id, rehashed);
          }),
        },
      ],
    },
  } as const;

  /** /list-sessions without the session tokens of every device. */
  const sessionListPlugin = {
    id: "cinder-session-list",
    hooks: {
      after: [
        {
          matcher: (ctx: any) => ctx.path === "/list-sessions",
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned;
            if (!Array.isArray(returned)) return;
            return ctx.json(sessionsWithoutTokens(returned) as Record<string, any>[] as any);
          }),
        },
      ],
    },
  } as const;

  /**
   * One use per TOTP code at sign-in (claimTotpCode). Runs after Better Auth accepted the code: a second use of the
   * same code fails, and the session the second request just got is deleted again.
   */
  const totpReplayPlugin = {
    id: "cinder-totp-replay",
    hooks: {
      after: [
        {
          matcher: (ctx: any) => ctx.path === "/two-factor/verify-totp",
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned;
            if (!returned || returned instanceof Error || isAPIError(returned)) return;
            if (returned instanceof Response && !returned.ok) return;
            // Only the sign-in step (it carries the two-factor challenge cookie). Enabling TOTP happens inside a session
            // and needs no replay guard; claiming there would also refuse the user's first sign-in with the same code.
            const challengeCookie = ctx.context.createAuthCookie("two_factor").name;
            const cookies = (ctx.headers as Headers | undefined)?.get("cookie") ?? "";
            if (!cookies.split(";").some((c) => c.trim().startsWith(challengeCookie + "="))) return;
            const newSession = ctx.context.newSession as any;
            const userId: string | undefined = newSession?.user?.id;
            const code = String((ctx.body as any)?.code ?? "");
            if (!userId || !code) return;
            let first = false;
            try {
              first = await claimTotpCode(c.pool, userId, code);
            } catch (e) {
              // Fails closed: a code that cannot be recorded as spent is not accepted.
              console.warn("[cinder/auth] TOTP claim failed", (e as Error)?.message);
            }
            if (first) return;
            if (newSession?.session?.token) await ctx.context.internalAdapter.deleteSession(newSession.session.token).catch(() => {});
            throw new APIError("UNAUTHORIZED", { code: "INVALID_CODE", message: "Invalid code" });
          }),
        },
      ],
    },
  } as const;

  /**
   * Firebase-style action link: the action page (emailActionUrl, else the app's continue URL, else the baseURL
   * origin) with mode, oobCode, apiKey and continueUrl. Refused unless the page and the continue URL are on an
   * `emailLinkOrigins` origin: the code sits in that page's URL until the page redeems it.
   */
  function actionLink(mode: string, token: string, continueUrl: string | null | undefined): string {
    const cont = continueUrl && continueUrl !== "/" ? continueUrl : null;
    // An address that is no URL at all, not a server error.
    if (cont && !URL.canParse(cont)) throw new APIError("BAD_REQUEST", { code: "INVALID_CALLBACK_URL", message: "The continue URL is not a valid URL." });
    const page = new URL(c.emailActionUrl ?? cont ?? new URL(c.baseURL).origin + "/");
    const contOrigin = cont ? originOf(cont) : null;
    if (!c.emailLinkOrigins.has(page.origin) || (cont && (!contOrigin || !c.emailLinkOrigins.has(contOrigin)))) {
      throw new APIError("BAD_REQUEST", { code: "EMAIL_LINK_ORIGIN_NOT_ALLOWED", message: "continue URL origin is not allowed for email links (emailLinkOrigins)" });
    }
    page.searchParams.set("apiKey", "cinder");
    page.searchParams.set("mode", mode);
    page.searchParams.set("oobCode", token);
    if (cont) page.searchParams.set("continueUrl", cont);
    return page.toString();
  }

  /** Throws auth/requires-recent-login (REQUIRES_RECENT_LOGIN) when the session started too long ago. */
  function assertRecentLogin(session: any) {
    const created = new Date(session?.session?.createdAt ?? 0).getTime();
    if (!(Date.now() - created <= c.recentLoginMaxAge * 1000)) {
      throw new APIError("FORBIDDEN", {
        code: "REQUIRES_RECENT_LOGIN",
        message: "This operation is sensitive and requires recent authentication. Log in again before retrying this request.",
      });
    }
  }

  /** The Firebase account operations Better Auth has no endpoint for in this shape (all need a recent sign-in). */
  const accountPlugin = {
    id: "cinder-account",
    endpoints: {
      updatePassword: createAuthEndpoint(
        "/account/update-password",
        { method: "POST", use: [sessionMiddleware], body: z.object({ newPassword: z.string() }) },
        async (ctx) => {
          const session = ctx.context.session as any;
          assertRecentLogin(session);
          const pw = ctx.body.newPassword;
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (pw.length < minPasswordLength) throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_SHORT", message: "Password too short" });
          if (pw.length > maxPasswordLength) throw new APIError("BAD_REQUEST", { code: "PASSWORD_TOO_LONG", message: "Password too long" });
          const userId: string = session.user.id;
          const hash = await ctx.context.password.hash(pw);
          const accounts: any[] = await ctx.context.internalAdapter.findAccounts(userId);
          const credential = accounts.find((a) => a.providerId === "credential");
          if (credential) await ctx.context.internalAdapter.updateAccount(credential.id, { password: hash });
          else await ctx.context.internalAdapter.linkAccount({ userId, providerId: "credential", accountId: userId, password: hash });
          await setSessionProvider(c.pool, session, "password");
          // Like Firebase: a new password ends the user's other sessions; this one stays signed in.
          await c.pool.query(`delete from session where "userId" = $1 and token <> $2`, [userId, session.session.token]);
          return ctx.json({ status: true });
        }
      ),
      deleteAccount: createAuthEndpoint("/account/delete", { method: "POST", use: [sessionMiddleware] }, async (ctx) => {
        const session = ctx.context.session as any;
        assertRecentLogin(session);
        const uid: string = session.user.id;
        const db = await c.pool.connect();
        try {
          await db.query("begin");
          const record = c.onEvent ? await userRecordJson(db, uid) : null;
          for (const table of ["session", "account", `"twoFactor"`]) await db.query(`delete from ${table} where "userId" = $1`, [uid]);
          await db.query(`delete from ${MFA_FACTOR_TABLE} where user_id = $1`, [uid]);
          await db.query(`delete from "user" where id = $1`, [uid]);
          // Delivered in the transaction: an outbox sink commits with the delete.
          if (c.onEvent && record) await c.onEvent({ kind: "auth.user.deleted", subject: uid, data: record }, db);
          await db.query("commit");
        } catch (e) {
          await db.query("rollback").catch(() => {});
          throw e;
        } finally {
          db.release();
        }
        return ctx.json({ status: true });
      }),
      verifyBeforeUpdateEmail: createAuthEndpoint(
        "/account/verify-before-update-email",
        { method: "POST", use: [sessionMiddleware], body: z.object({ newEmail: z.string().max(320), continueUrl: z.string().max(2048).optional() }) },
        async (ctx) => {
          const session = ctx.context.session as any;
          if (!c.email.sendVerifyAndChangeEmail) {
            throw new APIError("BAD_REQUEST", { code: "OPERATION_NOT_ALLOWED", message: "cinder auth: no sendVerifyAndChangeEmail configured" });
          }
          assertRecentLogin(session);
          const newEmail = ctx.body.newEmail.trim().toLowerCase();
          if (!z.email().safeParse(newEmail).success || newEmail.endsWith("@" + PLACEHOLDER_EMAIL_DOMAIN)) {
            throw new APIError("BAD_REQUEST", { code: "INVALID_EMAIL", message: "Invalid email" });
          }
          const currentEmail = String(session.user.email ?? "").toLowerCase();
          const token = await createEmailVerificationToken(c.secret, currentEmail, newEmail, 3600, {
            requestType: "change-email-verification",
            userId: session.user.id,
          });
          const url = actionLink("verifyAndChangeEmail", token, ctx.body.continueUrl);
          // The answer is the same whether or not an email went out, so it says nothing about the address.
          if (newEmail === currentEmail) return ctx.json({ status: true });
          if (!(await magicLinkMayBeSent(newEmail, { account: "absent" }))) return ctx.json({ status: true });
          await c.email.sendVerifyAndChangeEmail({ email: newEmail, currentEmail: realEmail(currentEmail) ?? null, url, token });
          return ctx.json({ status: true });
        }
      ),
      passwordResetInfo: createAuthEndpoint(
        "/account/password-reset-info",
        { method: "POST", body: z.object({ token: z.string().min(1).max(256) }) },
        async (ctx) => {
          const v: any = await ctx.context.internalAdapter.findVerificationValue(`reset-password:${ctx.body.token}`);
          if (!v || new Date(v.expiresAt) < new Date()) throw new APIError("BAD_REQUEST", { code: "INVALID_TOKEN", message: "Invalid token" });
          const user: any = await ctx.context.internalAdapter.findUserById(v.value);
          if (!user) throw new APIError("BAD_REQUEST", { code: "INVALID_TOKEN", message: "Invalid token" });
          return ctx.json({ email: realEmail(user.email) ?? null });
        }
      ),
    },
    hooks: {
      before: [
        {
          // A foreign continue URL fails the request (auth/unauthorized-continue-uri) instead of silently mailing nothing.
          matcher: (ctx: any) => ctx.path === "/request-password-reset" || ctx.path === "/send-verification-email",
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            const cont = typeof body.redirectTo === "string" ? body.redirectTo : typeof body.callbackURL === "string" ? body.callbackURL : null;
            actionLink("check", "-", cont);
          }),
        },
        {
          // Firebase sends a verification email only for the signed-in user; without a session the route would mail
          // any unverified account.
          matcher: (ctx: any) => ctx.path === "/send-verification-email",
          handler: createAuthMiddleware(async (ctx) => {
            // Before-hooks run ahead of the bearer plugin's header conversion, so a bearer is looked up directly.
            const bearer = ((ctx.headers as Headers | undefined)?.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
            const found: any = bearer ? await ctx.context.internalAdapter.findSession(bearer.split(".")[0]!).catch(() => null) : null;
            const live = found && new Date(found.session.expiresAt) > new Date() && !found.user?.disabled;
            if (!live && !(await getSessionFromCtx(ctx).catch(() => null))) {
              throw new APIError("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "Sign in first" });
            }
          }),
        },
        {
          // The new address may have got an account of its own since the link was sent: an answer, not a unique-index
          // error. Only for a code this server signed, so the route tells nobody else which addresses are taken.
          matcher: (ctx: any) => ctx.path === "/verify-email",
          handler: createAuthMiddleware(async (ctx) => {
            const code = String((ctx.query as any)?.token ?? "");
            const claims = await jwtVerify(code, new TextEncoder().encode(c.secret), { algorithms: ["HS256"] }).then((r) => r.payload, () => null);
            if (claims?.requestType !== "change-email-verification" || typeof claims.updateTo !== "string") return;
            const { rowCount } = await c.pool.query(`select 1 from "user" where email = $1 and id <> $2`, [claims.updateTo, String(claims.userId ?? "")]);
            if (rowCount) throw new APIError("BAD_REQUEST", { code: "USER_ALREADY_EXISTS", message: "The email address is already in use by another account." });
          }),
        },
      ],
      after: [
        {
          // An address proven by a link sent to it is verified (Better Auth keeps the old flag on an email change).
          matcher: (ctx: any) => ctx.path === "/verify-email",
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned;
            if (!returned || returned instanceof Error || isAPIError(returned)) return;
            if (returned instanceof Response && !returned.ok) return;
            let claims: Record<string, unknown>;
            try {
              claims = decodeJwt(String((ctx.query as any)?.token ?? ""));
            } catch {
              return;
            }
            if (claims.requestType !== "change-email-verification" || typeof claims.userId !== "string" || typeof claims.updateTo !== "string") return;
            await c.pool.query(`update "user" set "emailVerified" = true, "updatedAt" = now() where id = $1 and email = $2`, [claims.userId, claims.updateTo]);
          }),
        },
      ],
    },
  } as const;

  // ---------------------------------------------------------------- blocking hooks and events

  /** The user as a blocking function sees it (AuthUserEventData, the UserRecord JSON shape). */
  const blockingUser = (u: any, providerId: string | null): AuthUserEventData => {
    const claims = parseClaims(u?.customClaims);
    const email = realEmail(u.email);
    const created = u.createdAt ? new Date(u.createdAt) : new Date();
    return {
      uid: u.id,
      ...(email ? { email } : {}),
      emailVerified: !!u.emailVerified,
      ...(u.name ? { displayName: u.name } : {}),
      ...(u.image ? { photoURL: u.image } : {}),
      ...(u.phoneNumber ? { phoneNumber: u.phoneNumber } : {}),
      disabled: !!u.disabled,
      metadata: { creationTime: created.toUTCString(), lastSignInTime: u.lastSignInAt ? new Date(u.lastSignInAt).toUTCString() : null },
      providerData:
        providerId && providerId !== "anonymous" && providerId !== "custom"
          ? [{ uid: providerId === "password" || providerId === "emailLink" ? (email ?? u.id) : providerId === "phone" ? u.phoneNumber : u.id, providerId: providerId === "emailLink" ? "password" : providerId, ...(email ? { email } : {}), ...(u.phoneNumber ? { phoneNumber: u.phoneNumber } : {}) }]
          : [],
      ...(Object.keys(claims).length ? { customClaims: claims } : {}),
      tenantId: null,
    };
  };
  const blockingRequest = (ctx: any, user: AuthUserEventData, providerId: string, isNewUser: boolean): BlockingHookRequest => {
    const headers: Headers | undefined = ctx?.headers ?? ctx?.request?.headers;
    const ip = headers?.get?.(CLIENT_IP_HEADER);
    const ua = headers?.get?.("user-agent");
    const locale = headers?.get?.("accept-language")?.split(",")[0]?.trim();
    const remembered = providerProfileStore.getStore();
    return {
      user,
      providerId,
      ...(ip ? { ipAddress: ip } : {}),
      ...(ua ? { userAgent: ua } : {}),
      ...(locale ? { locale } : {}),
      additionalUserInfo: {
        providerId,
        isNewUser,
        ...(remembered?.profile ? { profile: remembered.profile } : {}),
        ...(remembered?.username ? { username: remembered.username } : {}),
      },
    };
  };
  /** A blocking function refused, or could not be asked: the operation fails closed with its message (auth/internal-error). */
  const blockedBy = (e: any) => {
    if (isAPIError(e)) return e;
    const status = String(e?.status ?? e?.code ?? "PERMISSION_DENIED").replace(/^functions\//, "").replace(/-/g, "_").toUpperCase();
    return new APIError("FORBIDDEN", {
      code: "BLOCKING_FUNCTION_ERROR_RESPONSE",
      message: `HTTP Cloud Function returned an error: ${JSON.stringify({ error: { message: String(e?.message ?? "blocked"), status } })}`,
    });
  };
  const askHook = async (fn: ((r: BlockingHookRequest) => Promise<BlockingHookResponse | null>) | undefined, req: BlockingHookRequest) => {
    if (!fn) return null;
    try {
      return (await fn(req)) ?? null;
    } catch (e) {
      throw blockedBy(e);
    }
  };

  // ---------------------------------------------------------------- feature plugins

  let authRef: any = null;
  const clientIpOf = (headers: Headers | undefined) => headers?.get(CLIENT_IP_HEADER) ?? null;
  const phoneCodes = c.phone ? createPhoneCodes(c.pool, c.phone, EMAIL_LINK_SEND_TABLE) : null;
  const oauthFlows = createOAuthFlows({ pool: c.pool, secret: c.secret, baseURL: c.baseURL, basePath: c.basePath, linkOrigins: c.emailLinkOrigins, auth: () => authRef });
  const featurePlugins = [
    identityPlugin({
      pool: c.pool,
      secret: c.secret,
      anonymous: c.anonymous,
      passwordSignUp: c.passwordSignUp,
      emailEnumerationProtection: c.emailEnumerationProtection,
      assertRecentLogin,
      publicUser,
    }),
    ...(c.emulator ? [emulatorIdpPlugin({ pool: c.pool, publicUser })] : []),
    ...(phoneCodes ? [phonePlugin({ pool: c.pool, codes: phoneCodes, clientIp: clientIpOf, assertRecentLogin, publicUser })] : []),
    mfaPlugin({
      pool: c.pool,
      issuer: c.totpIssuer,
      phone: phoneCodes,
      assertRecentLogin,
      claimTotpCode: (userId, code) => claimTotpCode(c.pool, userId, code),
      clientIp: clientIpOf,
      publicUser,
    }),
  ];
  const oidcConfigs = Object.entries(c.oidc).map(([name, o]) => ({
    providerId: name.startsWith("oidc.") ? name : `oidc.${name}`,
    clientId: o.clientId,
    ...(o.clientSecret ? { clientSecret: o.clientSecret } : {}),
    ...(o.discoveryUrl || o.issuer ? { discoveryUrl: o.discoveryUrl ?? `${o.issuer!.replace(/\/+$/, "")}/.well-known/openid-configuration` } : {}),
    ...(o.authorizationUrl ? { authorizationUrl: o.authorizationUrl } : {}),
    ...(o.tokenUrl ? { tokenUrl: o.tokenUrl } : {}),
    ...(o.userInfoUrl ? { userInfoUrl: o.userInfoUrl } : {}),
    scopes: o.scopes ?? ["openid", "email", "profile"],
    ...(o.pkce === undefined ? {} : { pkce: o.pkce }),
    ...rememberProfileEmail(o.options ?? {}),
  }));

  const customRules: Record<string, any> = {
    // Public signing keys: static, cached by every verifier.
    "/jwks": false,
  };
  const rules: Record<string, RateLimitRule | false> = { ...TOKEN_ENDPOINT_RATE_LIMITS, ...(c.rateLimit.rules ?? {}) };
  for (const [path, rule] of Object.entries(rules)) {
    // Server-to-server callers with the server key stay exempt.
    customRules[path] = c.rateLimitExempt && rule ? async (req: Request) => ((await c.rateLimitExempt!(req)) ? false : rule) : rule;
  }
  // Everything else keeps its normal rule unless a server-to-server caller sent the server key.
  if (c.rateLimitExempt) customRules["/**"] = async (req: Request) => ((await c.rateLimitExempt!(req)) ? false : (undefined as any));

  const options = {
    database: c.pool,
    baseURL: c.baseURL,
    basePath: c.basePath,
    secret: c.secret,
    trustedOrigins: c.trustedOrigins,
    telemetry: { enabled: false },
    rateLimit: {
      enabled: c.rateLimit.enabled,
      ...(c.rateLimit.window ? { window: c.rateLimit.window } : {}),
      ...(c.rateLimit.max ? { max: c.rateLimit.max } : {}),
      ...(c.rateLimit.storage ? { storage: c.rateLimit.storage } : {}),
      customRules,
    },
    advanced: {
      // One address per request, resolved by `handler` below (client-ip.ts); never a header the client wrote.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      database: { generateId: ({ model }: { model: string }) => (model === "user" ? generateFirebaseUid() : crypto.randomUUID()) },
    },
    user: {
      additionalFields: {
        customClaims: { type: "string", required: false, input: false },
        disabled: { type: "boolean", required: false, defaultValue: false, input: false },
        isAnonymous: { type: "boolean", required: false, defaultValue: false, input: false },
        phoneNumber: { type: "string", required: false, input: false },
        lastSignInAt: { type: "date", required: false, input: false },
        tokensValidAfter: { type: "date", required: false, input: false },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      additionalFields: {
        signInProvider: { type: "string", required: false, input: false },
        signInSecondFactor: { type: "string", required: false, input: false },
        signInSecondFactorId: { type: "string", required: false, input: false },
        claims: { type: "string", required: false, input: false },
      },
    },
    // allowDifferentEmails: an explicit link (linkWithPopup / linkWithRedirect) needs the user's session and the
    // provider's sign-in, so the addresses may differ (an anonymous account has none), as in Firebase.
    account: { accountLinking: { enabled: true, trustedProviders: ["google", "email-password"], allowDifferentEmails: true } },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !c.passwordSignUp,
      autoSignIn: true,
      // Without a sender Better Auth answers 400 on /request-password-reset, so it is only set when one is configured.
      // Like Firebase: a password reset ends every session of the account.
      revokeSessionsOnPasswordReset: true,
      // Like Firebase: a reset code was delivered to the address, so using it proves the address (emailVerified).
      onPasswordReset: async ({ user }: { user: { id: string } }) => {
        await c.pool.query(`update "user" set "emailVerified" = true, "updatedAt" = now() where id = $1 and not "emailVerified"`, [user.id]);
      },
      ...(c.email.sendResetPassword
        ? {
            resetPasswordTokenExpiresIn: 60 * 60,
            sendResetPassword: async ({ user, url, token }: { user: { email: string }; url: string; token: string }) => {
              const link = actionLink("resetPassword", token, new URL(url).searchParams.get("callbackURL"));
              if (!(await magicLinkMayBeSent(user.email))) return;
              await c.email.sendResetPassword!({ email: user.email, url: link, token });
            },
          }
        : {}),
      password: {
        hash: (password: string) => hashPassword(password),
        verify: async ({ hash, password }: { hash: string; password: string }) => {
          const fb = unpackFirebaseHash(hash, c.secret);
          if (fb) {
            const params = fb.params ?? c.firebaseScrypt;
            if (!params) return false;
            return verifyFirebaseScrypt(password, fb.hash, fb.salt, params);
          }
          const std = await verifyStandardScrypt(password, hash);
          if (std !== null) return std;
          return verifyPassword({ hash, password });
        },
      },
    },
    ...(c.email.sendVerificationEmail
      ? {
          emailVerification: {
            expiresIn: 60 * 60,
            sendVerificationEmail: async ({ user, url, token }: { user: { email: string }; url: string; token: string }) => {
              const link = actionLink("verifyEmail", token, new URL(url).searchParams.get("callbackURL"));
              if (!(await magicLinkMayBeSent(user.email))) return;
              await c.email.sendVerificationEmail!({ email: user.email, url: link, token });
            },
          },
        }
      : {}),
    socialProviders: {
      ...(c.google ? { google: rememberProfileEmail({ prompt: "select_account" as const, ...c.google }) } : {}),
      ...Object.fromEntries(Object.entries(c.oauth).map(([id, o]) => [id, rememberProfileEmail(o)])),
    },
    databaseHooks: {
      user: {
        create: {
          // Firebase beforeUserCreated: may change the new account, or block it by throwing.
          before: async (user: any, ctx: any) => {
            const store = providerProfileStore.getStore();
            const hooks = c.blockingHooks;
            if (!hooks?.beforeCreate) {
              if (store) store.createdUserId = user.id ?? "pending";
              return;
            }
            const draft = { ...user, id: user.id ?? generateFirebaseUid() };
            if (store) store.createdUserId = draft.id;
            const providerId = ctx ? signInProviderFor(ctx) : "password";
            const r = await askHook(hooks.beforeCreate.bind(hooks), blockingRequest(ctx, blockingUser(draft, providerId), providerId, true));
            if (r?.customClaims) assertValidClaims(r.customClaims);
            return {
              data: {
                ...draft,
                ...(r?.displayName !== undefined ? { name: r.displayName } : {}),
                ...(r?.photoURL !== undefined ? { image: r.photoURL } : {}),
                ...(r?.disabled !== undefined ? { disabled: !!r.disabled } : {}),
                ...(r?.emailVerified !== undefined ? { emailVerified: !!r.emailVerified } : {}),
                ...(r?.customClaims ? { customClaims: JSON.stringify(r.customClaims) } : {}),
              },
            };
          },
          // Audit (audit.ts) and the auth.user.created event: every new account, whatever the sign-up method.
          after: async (user: any, ctx: any) => {
            auditUserCreated(c.audit, user, ctx);
            if (!c.onEvent) return;
            // After Better Auth's commit; see events.ts for the delivery guarantee.
            const data = (await userRecordJson(c.pool, user.id).catch(() => null)) ?? { uid: user.id };
            await sendEventSafely(c.onEvent, { kind: "auth.user.created", subject: user.id, data });
          },
        },
      },
      session: {
        // Audit: the sign-out row, with the user of the session being ended. Never throws.
        delete: { after: async (session: any, ctx: any) => auditSessionDeleted(c.audit, session, ctx) },
        create: {
          before: async (session: any, ctx: any) => {
            const { cinderSecondFactorWaived: waived, ...fields } = session;
            session = fields;
            const user = ctx
              ? await ctx.context.internalAdapter.findUserById(session.userId)
              : (await c.pool.query(`select id, disabled, "twoFactorEnabled", "createdAt", "lastSignInAt" from "user" where id = $1`, [session.userId])).rows[0] ?? null;
            if (user?.disabled) throw new APIError("FORBIDDEN", { code: "USER_DISABLED", message: "The user account has been disabled." });
            const path: string = ctx?.path ?? "";
            let signInProvider = session.signInProvider ?? signInProviderFor(ctx);
            let secondFactorId = session.signInSecondFactorId ?? null;
            let secondFactor =
              session.signInSecondFactor ??
              (path === "/two-factor/verify-totp" || path === "/two-factor/verify-backup-code" ? "totp" : path === "/two-factor/verify-otp" ? "phone" : undefined);
            if (secondFactor && path.startsWith("/two-factor/verify-") && ctx) {
              // Better Auth's own challenge: the first factor is in the pending sign-in the gate recorded.
              const credential = await ctx.getSignedCookie(ctx.context.createAuthCookie("two_factor").name, ctx.context.secret).catch(() => null);
              if (credential) {
                signInProvider = await pendingSignInProvider(c.pool, credential);
                await endPendingSignIn(c.pool, credential).catch(() => {});
              }
            }
            // The second-factor gate (mfa-gate.ts): no session for a user with second factors before one passes.
            if (user?.twoFactorEnabled && !secondFactor && !waived && !SECOND_FACTOR_EXEMPT_PROVIDERS.has(signInProvider)) {
              const current: any = ctx?.context?.session;
              if (current?.user?.id === user.id && current.session?.signInSecondFactor) {
                // A session replacing the caller's own (a password change rotates it) keeps what that one passed.
                secondFactor = current.session.signInSecondFactor;
                secondFactorId = current.session.signInSecondFactorId ?? null;
                signInProvider = current.session.signInProvider ?? signInProvider;
              } else if (UNSUPPORTED_FIRST_FACTORS.has(signInProvider)) {
                throw unsupportedFirstFactor();
              } else {
                // The Firebase bridge hands sessions to a client that cannot answer a challenge: a plain refusal.
                if (ctx && path !== FIREBASE_BRIDGE_PATH) await startPendingSignIn(c.pool, ctx, user.id, signInProvider);
                throw new APIError("UNAUTHORIZED", { code: "MFA_REQUIRED", message: "A second factor is required to finish the sign-in." });
              }
            }
            let claims = session.claims;
            // Firebase beforeUserSignedIn: may change the user or this session's claims, or refuse the sign-in. For a
            // user with second factors it runs when the second factor completes the sign-in (the gate above).
            const hooks = c.blockingHooks;
            if (hooks?.beforeSignIn && user && ctx) {
              const isNewUser = Date.now() - new Date(user.createdAt).getTime() < 60_000 && !user.lastSignInAt;
              const r = await askHook(hooks.beforeSignIn.bind(hooks), blockingRequest(ctx, blockingUser(user, signInProvider), signInProvider, isNewUser));
              if (r?.customClaims) assertValidClaims(r.customClaims);
              const sets: string[] = [];
              const vals: unknown[] = [user.id];
              const set = (col: string, v: unknown) => {
                vals.push(v);
                sets.push(`${col} = $${vals.length}`);
              };
              if (r?.customClaims) set(`"customClaims"`, JSON.stringify(r.customClaims));
              if (r?.displayName !== undefined) set("name", r.displayName ?? "");
              if (r?.photoURL !== undefined) set("image", r.photoURL);
              if (r?.emailVerified !== undefined) set(`"emailVerified"`, !!r.emailVerified);
              if (r?.disabled !== undefined) set("disabled", !!r.disabled);
              if (sets.length) await c.pool.query(`update "user" set ${sets.join(", ")}, "updatedAt" = now() where id = $1`, vals);
              if (r?.disabled) throw new APIError("FORBIDDEN", { code: "USER_DISABLED", message: "The user account has been disabled." });
              if (r?.sessionClaims) {
                assertValidClaims(r.sessionClaims);
                claims = JSON.stringify({ ...parseClaims(claims), ...r.sessionClaims });
              }
            }
            return { data: { ...session, signInProvider, ...(secondFactor ? { signInSecondFactor: secondFactor } : {}), ...(secondFactorId ? { signInSecondFactorId: secondFactorId } : {}), ...(claims ? { claims } : {}) } };
          },
          after: async (session: any, ctx: any) => {
            if (!ctx) return;
            await ctx.context.adapter.update({
              model: "user",
              where: [{ field: "id", value: session.userId }],
              update: { lastSignInAt: new Date() },
            });
          },
        },
      },
    },
    plugins: [
      bearer(),
      jwt({
        jwks: { keyPairConfig: { alg: "EdDSA", crv: "Ed25519" } },
        jwt: {
          issuer: c.issuer,
          audience: c.audience,
          expirationTime: `${ID_TOKEN_TTL_SECONDS}s`,
          definePayload: async ({ user, session }) => {
            // Backstop of the second-factor gate: a session that skipped it gets no ID token.
            if (!(await sessionMeetsSecondFactor(c.pool, user as any, session))) throw secondFactorRequired();
            const { rows: accounts } = await c.pool.query(`select "providerId", "accountId" from account where "userId" = $1`, [user.id]).catch(() => ({ rows: [] as any[] }));
            const base = idTokenPayload(user, session, accounts);
            if (!c.customClaims) return base;
            const extra = await c.customClaims({ user, session });
            return { ...base, ...withoutReservedClaims(extra) };
          },
        },
      }),
      magicLink({
        expiresIn: c.emailLinkExpiresIn,
        // A link to a new address creates the account when it is used (Firebase behaviour), unless emailLinkSignUp is off.
        disableSignUp: !c.emailLinkSignUp,
        sendMagicLink: async ({ email, url, token }) => {
          if (!c.email.sendSignInLink) throw new APIError("INTERNAL_SERVER_ERROR", { message: "cinder auth: no sendSignInLink configured" });
          // The answer is the same either way, so a skipped send says nothing about the address.
          const link = firebaseStyleLink(url, token);
          // Emulator mode takes any continue URL, like the Auth emulator: its codes are readable on /emulator/v1 anyway.
          if (!c.emulator && !c.emailLinkOrigins.has(new URL(link).origin)) {
            throw new APIError("BAD_REQUEST", { code: "EMAIL_LINK_ORIGIN_NOT_ALLOWED", message: "callbackURL origin is not allowed for email links (emailLinkOrigins)" });
          }
          if (!(await magicLinkMayBeSent(email, { account: c.emailLinkSignUp ? "any" : "required" }))) return;
          await c.email.sendSignInLink({ email, url: link, token });
        },
      }),
      emailOTP({
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (!c.email.sendOtp) throw new APIError("INTERNAL_SERVER_ERROR", { message: "cinder auth: no sendOtp configured" });
          await c.email.sendOtp({ email, otp, type });
        },
      }),
      twoFactor({ issuer: c.totpIssuer }),
      mfaGatePlugin({ pool: c.pool }),
      oauthPopup(),
      // After oauthPopup: on a callback that started at /cinder-oauth/start, this one answers.
      oauthFlows.plugin,
      ...(oidcConfigs.length ? [genericOAuth({ config: oidcConfigs as any })] : []),
      ...featurePlugins,
      customTokenPlugin,
      accountPlugin,
      firebaseRehashPlugin,
      updateUserValidationPlugin(),
      sessionListPlugin,
      totpReplayPlugin,
      auditPlugin(c.audit),
      ...(c.firebaseBridge ? [firebaseBridgePlugin(c.firebaseBridge, { pool: c.pool })] : []),
    ],
  } as const;

  const auth = betterAuth(options as any);
  authRef = auth;
  const flowStartPath = c.basePath.replace(/\/+$/, "") + "/cinder-oauth/start";
  const isTrustedProxy = cidrMatcher(c.trustedProxies);
  const rateLimitOff = c.rateLimit.enabled === false;

  /**
   * Sets CLIENT_IP_HEADER to the resolved client address (replacing whatever the client sent), then hands the
   * request to Better Auth. Without an address (no socket address and trustProxy off, or no usable hop) the request
   * is refused instead of sharing one rate-limit bucket with every other such request.
   */
  async function handler(request: Request, info?: { ip?: string | null }): Promise<Response> {
    const ip = resolveClientIp(request.headers, info?.ip, { trustProxy: c.trustProxy, isTrustedProxy });
    const headers = new Headers(request.headers);
    if (ip) headers.set(CLIENT_IP_HEADER, ip);
    else headers.delete(CLIENT_IP_HEADER);
    if (!ip && !rateLimitOff) {
      return Response.json(
        {
          code: "CLIENT_ADDRESS_UNKNOWN",
          message: info?.ip === undefined && !c.trustProxy
            ? "client address unknown: pass the socket address (handler(req, { ip })) or set trustProxy behind your proxy"
            : "client address unknown",
        },
        { status: 400 }
      );
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const forwarded = new Request(request.url, {
      method: request.method,
      headers,
      ...(hasBody ? { body: await request.arrayBuffer() } : {}),
      signal: request.signal,
      redirect: request.redirect,
    });
    // Request scope for the provider profile an OAuth callback saw (oauth-flows.ts).
    return providerProfileStore.run({}, () =>
      request.method === "GET" && new URL(request.url).pathname === flowStartPath ? oauthFlows.start(forwarded) : auth.handler(forwarded)
    );
  }

  return {
    auth,
    /**
     * Fetch-style handler; mount at `basePath`. Pass the socket address as `info.ip` (Bun: server.requestIP(req)
     * ?.address, node:http: req.socket.remoteAddress); http.ts does this for you.
     */
    handler,
    /** The client address the server uses for rate limits (client-ip.ts, same trustProxy settings). For logs and audit. */
    clientIp: (headers: Headers, socketIp?: string | null): string | null =>
      resolveClientIp(headers, socketIp, { trustProxy: c.trustProxy, isTrustedProxy }),
    /** Whether the per-IP rate limiter is on. */
    rateLimitEnabled: !rateLimitOff,
    pool: c.pool,
    options,
    basePath: c.basePath,
    baseURL: c.baseURL,
    issuer: c.issuer,
    audience: c.audience,
    projectId: c.audience,
    /** fetchSignInMethodsForEmail answers [] and sign-in errors do not tell a wrong password from an unknown address. */
    emailEnumerationProtection: c.emailEnumerationProtection,
    /** The Firebase Auth emulator's fake identity providers are on (config.emulator). */
    emulator: c.emulator,
    /** Creates or updates the tables (user, session, account, verification, jwks, twoFactor, TOTP claims, email link sends). */
    async migrate() {
      const { runMigrations } = await getMigrations(options as any);
      await runMigrations();
      await c.pool.query(
        `create table if not exists ${TOTP_CLAIM_TABLE} (
           user_id text not null,
           code_hash text not null,
           expires_at timestamptz not null,
           primary key (user_id, code_hash)
         )`
      );
      await c.pool.query(
        `create table if not exists ${EMAIL_LINK_SEND_TABLE} (key_hash text not null, sent_at timestamptz not null default now());
         create index if not exists ${EMAIL_LINK_SEND_TABLE}_key on ${EMAIL_LINK_SEND_TABLE} (key_hash, sent_at)`
      );
      await c.pool.query(
        `create table if not exists ${MFA_FACTOR_TABLE} (
           id text primary key,
           user_id text not null references "user"(id) on delete cascade,
           factor_id text not null check (factor_id in ('totp', 'phone')),
           display_name text,
           phone_number text,
           totp_secret text,
           enrolled_at timestamptz not null default now()
         );
         create index if not exists ${MFA_FACTOR_TABLE}_user on ${MFA_FACTOR_TABLE} (user_id);
         create index if not exists user_phone_number on "user" ("phoneNumber") where "phoneNumber" is not null;
         create index if not exists account_provider_account on account ("providerId", "accountId")`
      );
      await c.pool.query(
        `create table if not exists ${PROVIDER_PROFILE_TABLE} (
           account_id text primary key references account(id) on delete cascade,
           display_name text,
           email text,
           photo_url text,
           phone_number text
         )`
      );
      // The outbox the auth events go to (@cinderdb/triggers/events); idempotent.
      await installEventsSchema(c.pool);
    },
  };
}

export type AuthServer = ReturnType<typeof createAuthServer>;

let singleton: AuthServer | null = null;
/** Process-wide instance built from env. */
export function getAuthServer(): AuthServer {
  return (singleton ??= createAuthServer());
}

function withoutReservedClaims(claims: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!claims || typeof claims !== "object") return {};
  return developerClaims(claims);
}

/** Firebase-shaped ID token payload (the JWT plugin adds iss, aud, sub, iat, exp). */
export function idTokenPayload(user: any, session: any, accounts: { providerId: string; accountId: string }[] = []): Record<string, unknown> {
  // Identity claims (email, email_verified, name, ...) only ever come from the user record below.
  const userClaims = developerClaims(user.customClaims);
  const sessionClaims = developerClaims(session.claims);
  const email = realEmail(user.email);
  // An email link signs in as "password" in Firebase's ID tokens, and its address is the "email" identity.
  const provider = session.signInProvider === "emailLink" ? "password" : session.signInProvider ?? "password";
  // Firebase lists every linked identity: { email: [..], phone: [..], "google.com": [<sub>], ... }.
  const identities: Record<string, string[]> = {};
  for (const a of accounts) {
    if (a.providerId === "credential" || a.providerId === "emailLink") continue;
    (identities[toFirebaseProviderId(a.providerId)] ??= []).push(String(a.accountId));
  }
  if (email) identities.email = [email];
  if (user.phoneNumber) identities.phone = [user.phoneNumber];
  return {
    ...userClaims,
    ...sessionClaims,
    ...(user.name ? { name: user.name } : {}),
    ...(user.image ? { picture: user.image } : {}),
    ...(email ? { email, email_verified: !!user.emailVerified } : {}),
    ...(user.phoneNumber ? { phone_number: user.phoneNumber } : {}),
    ...(provider === "anonymous" ? { provider_id: "anonymous" } : {}),
    user_id: user.id,
    sid: session.id,
    auth_time: Math.floor(new Date(session.createdAt).getTime() / 1000),
    firebase: {
      identities,
      sign_in_provider: provider,
      ...(session.signInSecondFactor ? { sign_in_second_factor: session.signInSecondFactor } : {}),
      ...(session.signInSecondFactor && session.signInSecondFactorId ? { second_factor_identifier: session.signInSecondFactorId } : {}),
    },
  };
}

/** Public, Firebase-like view of a Better Auth user row. */
export function publicUser(user: any) {
  return {
    uid: user.id,
    email: realEmail(user.email) ?? null,
    emailVerified: !!user.emailVerified,
    displayName: user.name || null,
    photoURL: user.image || null,
    phoneNumber: user.phoneNumber || null,
    isAnonymous: !!user.isAnonymous,
    createdAt: user.createdAt,
    lastSignInAt: user.lastSignInAt ?? null,
  };
}

/**
 * Rewrites the Better Auth magic-link URL into a Firebase email-link shape: the page the caller passed
 * as `actionCodeSettings.url` (Better Auth's callbackURL) with `mode=signIn&oobCode=<token>&apiKey=cinder` and that
 * page as `continueUrl`,
 * so `isSignInWithEmailLink` / `signInWithEmailLink` work on that page unchanged.
 */
function firebaseStyleLink(betterAuthUrl: string, token: string): string {
  const u = new URL(betterAuthUrl);
  const callback = u.searchParams.get("callbackURL");
  const target = new URL(callback && callback !== "/" ? callback : u.origin + "/", u.origin);
  const page = target.toString();
  target.searchParams.set("apiKey", "cinder");
  target.searchParams.set("mode", "signIn");
  target.searchParams.set("oobCode", token);
  target.searchParams.set("continueUrl", page);
  return target.toString();
}
