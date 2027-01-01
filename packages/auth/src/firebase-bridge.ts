/**
 * Firebase session bridge (server side): trades a Firebase Auth ID token for a session on this server, so users who
 * are signed in on your Firebase build stay signed in after you switch the app over.
 *
 *   POST {basePath}/firebase-bridge/sign-in   { idToken }   ->   { token, user, signInProvider }
 *
 * Off unless you configure it (`firebaseBridge: { projectId }` or env CINDER_AUTH_FIREBASE_PROJECT_ID).
 *
 * The ID token must be a real Firebase ID token of the configured project:
 * - signed RS256 by one of Google's securetoken keys (JWKS fetched from Google at runtime, cached, refetched on an
 *   unknown kid), so unsigned (`alg: none`), HMAC (`HS256` with the public key as secret) and self-signed tokens fail;
 * - `iss` = https://securetoken.google.com/<projectId>, `aud` = <projectId>, not expired, `iat` / `auth_time` not
 *   in the future, `sub` a non-empty uid of at most 128 characters.
 * The Firebase uid maps to the user with the same id (import-firebase-users.ts keeps uids). The user must exist,
 * except for custom-token users, which are created on first use exactly like `/custom-token/sign-in` does. Disabled
 * users are refused, and so are tokens issued before the user's `tokensValidAfter` (revocation). Anonymous users are
 * refused.
 *
 * Custom-token sessions keep their developer claims on the session, the same place `/custom-token/sign-in` puts them,
 * so the ID tokens of this server carry them on.
 *
 * Abuse protection: a body size cap, Better Auth's per-IP rate limit for the path, and an in-process limiter here
 * (per IP: requests per minute and failures per 15 minutes; per uid: sessions per hour). Failures answer with one
 * generic code per class and never echo the token.
 *
 * After the Firebase project is gone (stale grace): a browser can no longer refresh its Firebase ID token at
 * securetoken.googleapis.com (that needs the project's API key), so the newest ID token it holds is expired. With
 * `staleGraceSec` > 0 (env CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS) a token that expired at most that long ago is
 * still accepted, with every other check unchanged (Google's signature, project, uid, disabled, revocation), and each
 * such stale token works ONCE (its hash is kept in the verification table until its grace ends). Off by default: it
 * is a deliberate trade (an ID token leaked within the grace window could be replayed once).
 *
 * Google stops publishing a signing key some time after it rotates it, so an old token can name a key that is no
 * longer in the live set. `archiveKeys` lets you pass a JWK set you saved earlier (Google's keys are public); it is
 * only consulted for a kid the live set does not have, or while the live set cannot be fetched.
 */
import { createHash } from "node:crypto";
import { createLocalJWKSet, createRemoteJWKSet, customFetch, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JWK, type JWTVerifyGetKey } from "jose";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Pool } from "pg";
import * as z from "zod";
import { CLIENT_IP_HEADER, ipBucket, normalizeIp } from "./client-ip.ts";
import { IDENTITY_CLAIMS, isPlaceholderEmail, parseClaims, placeholderEmail, RESERVED_CLAIMS } from "./shared.ts";
import { secondFactorsSince } from "./mfa-gate.ts";

export const FIREBASE_BRIDGE_PATH = "/firebase-bridge/sign-in";
/** Google's public keys for Firebase ID tokens (securetoken@system.gserviceaccount.com), as a JWK set. */
export const GOOGLE_SECURETOKEN_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
/** Firebase ID tokens are well under this; anything bigger is not one. */
export const MAX_ID_TOKEN_LENGTH = 4096;
/** Upper bound for the stale grace (env and config), so a typo cannot accept year-old tokens. */
export const MAX_STALE_GRACE_SEC = 90 * 86_400;
/** Verification-table identifier prefix for stale tokens already used once. */
export const STALE_USED_PREFIX = "firebase-bridge-stale:";

export interface FirebaseBridgeLimits {
  /** Requests per IP per minute (default 30). */
  ipPerMinute: number;
  /** Failed requests per IP per 15 minutes before the IP is refused for the rest of the window (default 20). */
  ipFailuresPer15Min: number;
  /** Sessions minted per uid per hour (default 20: two apps, several browsers and tabs). */
  uidPerHour: number;
}

export interface FirebaseBridgeConfig {
  /** Firebase project id (`aud`, and the `iss` suffix). */
  projectId: string;
  /** Key source; default Google's JWKS. Tests pass a local key set. */
  jwksUrl?: string;
  keys?: JWTVerifyGetKey;
  /**
   * Fallback key set used when the primary set has no matching kid or cannot be loaded: a JWK set of Google's public
   * securetoken keys you saved earlier (`{ keys: [...] }`), or a jose key function. Default none.
   */
  archiveKeys?: JWTVerifyGetKey | { keys: JWK[] } | null;
  /**
   * Seconds after `exp` during which an expired token is still accepted, once per token (see the header). 0 = off.
   * Capped at MAX_STALE_GRACE_SEC.
   */
  staleGraceSec?: number;
  fetch?: typeof fetch;
  limits?: Partial<FirebaseBridgeLimits>;
  /**
   * Headers that carry the client IP as one address, first match wins. Default: the address the auth server resolved
   * (client-ip.ts CLIENT_IP_HEADER). Only list a header your own proxy overwrites on every request.
   */
  ipHeaders?: string[];
  /** Clock for the limiter and time checks (tests). */
  now?: () => number;
  log?: (level: "info" | "warn", event: string, fields: Record<string, unknown>) => void;
}

/** Firebase-shaped verification failure; `reason` is for logs only and never sent to the caller. */
export class FirebaseBridgeTokenError extends Error {
  constructor(readonly reason: string) {
    super("invalid Firebase ID token");
    this.name = "FirebaseBridgeTokenError";
  }
}

/** The key set could not be loaded (Google unreachable): neither accepted nor rejected. */
export class FirebaseBridgeKeysUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FirebaseBridgeKeysUnavailable";
  }
}

export interface VerifiedFirebaseToken {
  uid: string;
  signInProvider: string;
  authTime: number;
  claims: Record<string, any>;
  /** The token expired (accepted only inside the stale grace); its `exp` in seconds. */
  stale?: { exp: number };
}

const TOKEN_ERRORS = [
  joseErrors.JWTExpired,
  joseErrors.JWTClaimValidationFailed,
  joseErrors.JWTInvalid,
  joseErrors.JWSInvalid,
  joseErrors.JWSSignatureVerificationFailed,
  joseErrors.JWKSNoMatchingKey,
  joseErrors.JWKSMultipleMatchingKeys,
  joseErrors.JOSEAlgNotAllowed,
  joseErrors.JOSENotSupported,
];

/** Verifies Firebase ID tokens of one project against Google's keys (or `cfg.keys`). */
export function createFirebaseIdTokenVerifier(
  cfg: Pick<FirebaseBridgeConfig, "projectId" | "jwksUrl" | "keys" | "archiveKeys" | "staleGraceSec" | "fetch" | "now">
) {
  if (!cfg.projectId) throw new Error("firebase bridge: projectId is required");
  const issuer = `https://securetoken.google.com/${cfg.projectId}`;
  const primary =
    cfg.keys ??
    createRemoteJWKSet(new URL(cfg.jwksUrl ?? GOOGLE_SECURETOKEN_JWKS_URL), {
      cacheMaxAge: 60 * 60_000,
      cooldownDuration: 30_000,
      timeoutDuration: 5_000,
      ...(cfg.fetch ? { [customFetch]: cfg.fetch } : {}),
    });
  const archive: JWTVerifyGetKey | null = !cfg.archiveKeys
    ? null
    : typeof cfg.archiveKeys === "function"
      ? cfg.archiveKeys
      : createLocalJWKSet(cfg.archiveKeys);
  // Primary first; the archive only answers for a kid the primary does not have (or when the primary is down).
  const keys: JWTVerifyGetKey = archive
    ? async (header, token) => {
        try {
          return await primary(header, token);
        } catch (e) {
          try {
            return await archive(header, token);
          } catch {
            throw e;
          }
        }
      }
    : primary;
  const now = cfg.now ?? Date.now;
  const graceSec = Math.max(0, Math.min(MAX_STALE_GRACE_SEC, Math.floor(cfg.staleGraceSec ?? 0)));

  return async function verify(idToken: unknown): Promise<VerifiedFirebaseToken> {
    if (typeof idToken !== "string" || !idToken || idToken.length > MAX_ID_TOKEN_LENGTH) throw new FirebaseBridgeTokenError("format");
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(idToken);
    } catch {
      throw new FirebaseBridgeTokenError("format");
    }
    // Checked before any key lookup, so a forged alg or kid never reaches the key set.
    if (header.alg !== "RS256") throw new FirebaseBridgeTokenError("alg");
    if (typeof header.kid !== "string" || !header.kid) throw new FirebaseBridgeTokenError("kid");

    let payload: Record<string, any> = {};
    const verifyWith = (clockTolerance: number) =>
      jwtVerify(idToken, keys, { issuer, audience: cfg.projectId, algorithms: ["RS256"], currentDate: new Date(now()), clockTolerance });
    const classify = (e: unknown): never => {
      if (e instanceof joseErrors.JWTExpired) throw new FirebaseBridgeTokenError("expired");
      if (TOKEN_ERRORS.some((C) => e instanceof C)) throw new FirebaseBridgeTokenError((e as any)?.code ?? "signature");
      throw new FirebaseBridgeKeysUnavailable(`firebase bridge keys: ${(e as Error)?.message ?? e}`);
    };
    let stale: VerifiedFirebaseToken["stale"];
    try {
      ({ payload } = await verifyWith(5));
    } catch (e) {
      if (!(e instanceof joseErrors.JWTExpired) || graceSec <= 0) classify(e);
      // Expired: the same verification again with the grace as clock tolerance (signature, iss, aud all re-checked).
      try {
        ({ payload } = await verifyWith(graceSec));
      } catch (e2) {
        classify(e2);
      }
      stale = { exp: Number(payload!.exp) };
    }

    const nowS = Math.floor(now() / 1000);
    const sub = payload.sub;
    if (typeof sub !== "string" || !sub || sub.length > 128) throw new FirebaseBridgeTokenError("sub");
    if (typeof payload.iat !== "number" || payload.iat > nowS + 5) throw new FirebaseBridgeTokenError("iat");
    const authTime = payload.auth_time;
    if (typeof authTime !== "number" || authTime > nowS + 5) throw new FirebaseBridgeTokenError("auth_time");
    const provider = payload.firebase?.sign_in_provider;
    if (typeof provider !== "string" || !/^[a-z0-9.]{1,32}$/i.test(provider)) throw new FirebaseBridgeTokenError("provider");
    if (provider === "anonymous") throw new FirebaseBridgeTokenError("anonymous");
    if (stale && (!Number.isFinite(stale.exp) || typeof payload.exp !== "number")) throw new FirebaseBridgeTokenError("exp");
    return { uid: sub, signInProvider: provider, authTime, claims: payload, ...(stale ? { stale } : {}) };
  };
}


/**
 * Developer claims to keep on the bridged session. Only custom-token sessions have any (Firebase puts the custom
 * token's claims into its ID tokens); claims that are the user's own custom claims stay on the user, where they
 * are kept up to date, and are not copied.
 */
export function sessionClaimsFromFirebase(token: VerifiedFirebaseToken, userCustomClaims: unknown): Record<string, unknown> {
  if (token.signInProvider !== "custom") return {};
  const userClaims = parseClaims(userCustomClaims);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(token.claims)) {
    // Identity claims describe the user, not the session, and only ever come from the user record.
    if (RESERVED_CLAIMS.has(k) || IDENTITY_CLAIMS.has(k)) continue;
    if (k in userClaims && JSON.stringify(userClaims[k]) === JSON.stringify(v)) continue;
    out[k] = v;
  }
  return JSON.stringify(out).length > 1000 ? {} : out;
}

// ------------------------------------------------------------------ limiter

const DEFAULT_LIMITS: FirebaseBridgeLimits = { ipPerMinute: 30, ipFailuresPer15Min: 20, uidPerHour: 20 };
const MAX_KEYS = 50_000;

/** Fixed-window counters in memory, bounded, per process (run several processes and each counts on its own). */
export class WindowCounter {
  private m = new Map<string, { start: number; n: number }>();
  constructor(private readonly windowMs: number, private readonly now: () => number) {}
  count(key: string): number {
    const e = this.m.get(key);
    return e && this.now() - e.start < this.windowMs ? e.n : 0;
  }
  hit(key: string): number {
    const t = this.now();
    let e = this.m.get(key);
    if (!e || t - e.start >= this.windowMs) {
      if (this.m.size >= MAX_KEYS) this.sweep(t);
      e = { start: t, n: 0 };
      this.m.set(key, e);
    }
    return ++e.n;
  }
  private sweep(t: number) {
    for (const [k, e] of this.m) if (t - e.start >= this.windowMs) this.m.delete(k);
    // Still full (a flood of distinct keys): drop the oldest half rather than grow without bound.
    if (this.m.size >= MAX_KEYS) {
      let i = 0;
      for (const k of this.m.keys()) {
        if (i++ >= MAX_KEYS / 2) break;
        this.m.delete(k);
      }
    }
  }
}

/**
 * Client address for the limiter: the address the auth server resolved for this request (CLIENT_IP_HEADER, set from
 * the socket or the trusted-proxy walk in client-ip.ts, never from what the client wrote), by /64 for IPv6.
 */
function clientIp(headers: Headers | undefined, names: string[]): string {
  if (!headers) return "unknown";
  for (const name of names) {
    const v = headers.get(name)?.trim();
    if (v && !v.includes(",") && normalizeIp(v)) return ipBucket(v);
  }
  return "unknown";
}

// ------------------------------------------------------------------ Better Auth plugin

export function firebaseBridgePlugin(cfg: FirebaseBridgeConfig, deps: { pool?: Pool } = {}) {
  const verify = createFirebaseIdTokenVerifier(cfg);
  const limits = { ...DEFAULT_LIMITS, ...cfg.limits };
  const now = cfg.now ?? Date.now;
  const ipRequests = new WindowCounter(60_000, now);
  const ipFailures = new WindowCounter(15 * 60_000, now);
  const uidSessions = new WindowCounter(60 * 60_000, now);
  const ipHeaders = cfg.ipHeaders ?? [CLIENT_IP_HEADER];
  const log = cfg.log ?? ((level, event, fields) => console[level === "warn" ? "warn" : "log"](JSON.stringify({ level, event, ...fields })));

  const refuse = (ip: string, status: "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND", code: string, fields: Record<string, unknown>) => {
    ipFailures.hit(ip);
    log("warn", "firebase_bridge.refused", { code, ip, ...fields });
    return new APIError(status, { code, message: "The session could not be moved. Please sign in again." });
  };

  return {
    id: "cinder-firebase-bridge",
    endpoints: {
      firebaseBridgeSignIn: createAuthEndpoint(
        FIREBASE_BRIDGE_PATH,
        { method: "POST", body: z.object({ idToken: z.string().min(1).max(MAX_ID_TOKEN_LENGTH) }) },
        async (ctx) => {
          const ip = clientIp(ctx.request?.headers ?? (ctx.headers as Headers | undefined), ipHeaders);
          if (ipFailures.count(ip) >= limits.ipFailuresPer15Min || ipRequests.hit(ip) > limits.ipPerMinute) {
            log("warn", "firebase_bridge.rate_limited", { ip });
            throw new APIError("TOO_MANY_REQUESTS", { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." });
          }

          let token: VerifiedFirebaseToken;
          try {
            token = await verify(ctx.body.idToken);
          } catch (e) {
            if (e instanceof FirebaseBridgeKeysUnavailable) {
              log("warn", "firebase_bridge.keys_unavailable", { error: e.message });
              throw new APIError("SERVICE_UNAVAILABLE", { code: "KEYS_UNAVAILABLE", message: "Please try again later." });
            }
            throw refuse(ip, "UNAUTHORIZED", "INVALID_FIREBASE_TOKEN", { reason: (e as FirebaseBridgeTokenError)?.reason ?? "unknown" });
          }

          if (uidSessions.count(token.uid) >= limits.uidPerHour) {
            log("warn", "firebase_bridge.rate_limited_uid", { uid: token.uid, ip });
            throw new APIError("TOO_MANY_REQUESTS", { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." });
          }

          const internal = ctx.context.internalAdapter;
          let user: any = await internal.findUserById(token.uid);
          if (!user) {
            if (token.signInProvider !== "custom") {
              throw refuse(ip, "NOT_FOUND", "USER_NOT_FOUND", { uid: token.uid, provider: token.signInProvider });
            }
            // Same as /custom-token/sign-in: a custom-token uid is created on first use.
            const t = new Date(now());
            user = await ctx.context.adapter.create({
              model: "user",
              data: { id: token.uid, email: placeholderEmail(token.uid), emailVerified: false, name: "", createdAt: t, updatedAt: t },
              forceAllowId: true,
            } as any);
            log("info", "firebase_bridge.user_created", { uid: token.uid });
          }
          if (user.disabled) throw refuse(ip, "FORBIDDEN", "USER_DISABLED", { uid: token.uid });
          const validAfter = user.tokensValidAfter ? new Date(user.tokensValidAfter).getTime() : 0;
          if (validAfter && token.authTime * 1000 < validAfter) {
            throw refuse(ip, "UNAUTHORIZED", "TOKEN_REVOKED", { uid: token.uid });
          }

          if (token.stale) {
            // A stale token works once: a second use (replay, or a second tab racing past the client lock) is refused.
            const identifier = STALE_USED_PREFIX + createHash("sha256").update(ctx.body.idToken).digest("base64url");
            const used = await internal.findVerificationValue(identifier).catch(() => null);
            if (used) throw refuse(ip, "UNAUTHORIZED", "INVALID_FIREBASE_TOKEN", { reason: "stale-reused", uid: token.uid });
            const graceEnd = (token.stale.exp + Math.min(MAX_STALE_GRACE_SEC, Math.floor(cfg.staleGraceSec ?? 0)) + 60) * 1000;
            await internal.createVerificationValue({ identifier, value: token.uid, expiresAt: new Date(graceEnd) } as any);
          }

          const claims = sessionClaimsFromFirebase(token, user.customClaims);
          const signInProvider = token.signInProvider;
          // The second factor Firebase checked comes along. A Firebase session older than the user's first enrolment
          // here keeps working, as its refresh token would at Firebase; any other session of a user with second
          // factors is refused by the session gate (mfa-gate.ts) and gets a pending sign-in.
          const secondFactor = typeof (token.claims as any)?.firebase?.sign_in_second_factor === "string" ? String((token.claims as any).firebase.sign_in_second_factor) : undefined;
          const since = user.twoFactorEnabled && !secondFactor && deps.pool ? await secondFactorsSince(deps.pool, user.id) : null;
          const session = await internal.createSession(user.id, false, {
            signInProvider,
            ...(secondFactor ? { signInSecondFactor: secondFactor } : {}),
            ...(since && token.authTime * 1000 < since.getTime() ? { cinderSecondFactorWaived: true } : {}),
            claims: Object.keys(claims).length ? JSON.stringify(claims) : null,
          } as any);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
          uidSessions.hit(token.uid);
          await setSessionCookie(ctx, { session, user });
          log("info", "firebase_bridge.ok", {
            uid: user.id,
            provider: signInProvider,
            ip,
            ...(token.stale ? { stale: true, expiredForSec: Math.floor(now() / 1000) - token.stale.exp } : {}),
          });
          return ctx.json({ token: session.token, signInProvider, user: bridgePublicUser(user) });
        }
      ),
    },
    rateLimit: [{ pathMatcher: (path: string) => path === FIREBASE_BRIDGE_PATH, window: 60, max: limits.ipPerMinute }],
  } as const;
}

function bridgePublicUser(user: any) {
  const email = typeof user.email === "string" && !isPlaceholderEmail(user.email) ? user.email : null;
  return { uid: user.id, email, emailVerified: !!user.emailVerified, displayName: user.name || null, photoURL: user.image || null };
}

/**
 * Bridge config from env, or null (off): CINDER_AUTH_FIREBASE_PROJECT_ID (unset, "" or "off" disables) and
 * CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS (default 0 = off; at most 90; a bad value is off).
 */
export function firebaseBridgeConfigFromEnv(env: Record<string, string | undefined> = process.env): FirebaseBridgeConfig | null {
  const projectId = (env.CINDER_AUTH_FIREBASE_PROJECT_ID ?? "").trim();
  if (!projectId || projectId === "off") return null;
  // The key source is not configurable from env on purpose: only Google's keys are trusted.
  const days = Number(String(env.CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS ?? "").trim() || "0");
  const staleGraceSec = Number.isFinite(days) && days > 0 ? Math.min(MAX_STALE_GRACE_SEC, Math.floor(days * 86_400)) : 0;
  return staleGraceSec ? { projectId, staleGraceSec } : { projectId };
}
