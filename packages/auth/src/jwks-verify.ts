/**
 * ID token verification from the auth server's public keys (JWKS over HTTP), for servers that do not hold the
 * auth database: they verify ID tokens locally instead of making one admin RPC per request.
 *
 * - Keys come from `GET {auth origin}/api/auth/jwks` (Better Auth jwt plugin). jose's remote key set caches them
 *   (`cacheMaxAgeMs`, default 10 min) and refetches at once when a token names an unknown `kid` (key rotation),
 *   at most once per `cooldownMs` (default 30 s), so a flood of forged kids cannot hammer the auth server.
 * - Same checks and the same firebase-admin error codes as admin.ts `Auth.verifyIdToken` (issuer, audience, expiry,
 *   signature, `sub`). Revocation (`checkRevoked`) needs the session table and stays with the auth server.
 * - When the key set cannot be fetched (network, timeout, non-200, bad JSON) it throws `JwksUnavailableError`, so a
 *   caller with an RPC path can fall back to it instead of rejecting a valid token.
 *
 * Only fetch, URL and Web Crypto (through jose): runs on Node, Bun and edge runtimes.
 */
import { createRemoteJWKSet, customFetch, errors as joseErrors, jwtVerify } from "jose";

/**
 * Signature algorithms accepted for ID tokens: the jwt plugin signs with Ed25519 (server.ts keyPairConfig,
 * header `alg: "EdDSA"`; jose 6 also names it "Ed25519"). Pinned so a key set entry can never make jose accept another
 * algorithm. A key rotation to another algorithm must add it here first.
 */
export const ID_TOKEN_ALGORITHMS = ["EdDSA", "Ed25519"] as const;

export interface JwksVerifierConfig {
  /** Full JWKS URL, e.g. https://auth.example.com/api/auth/jwks */
  jwksUrl: string;
  /** Expected `iss` (the auth server's issuer, default its BETTER_AUTH_URL). */
  issuer: string;
  /** Expected `aud` (the auth server's project id). */
  audience: string;
  cacheMaxAgeMs?: number;
  cooldownMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** firebase-admin shaped auth error (same shape as admin.ts AdminAuthError / admin-rpc RemoteAuthError). */
export class IdTokenError extends Error {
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

/** The key set could not be loaded; the token was neither accepted nor rejected. */
export class JwksUnavailableError extends Error {
  readonly code = "auth/internal-error";
  constructor(message: string) {
    super(message);
    this.name = "JwksUnavailableError";
  }
}

/** Errors that say something about the token itself (anything else is a key-set problem). */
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

export interface IdTokenVerifier {
  /** Verified raw JWT payload (all claims, `sub` checked). */
  verifyPayload(idToken: string): Promise<Record<string, any>>;
  /** Decoded payload with `uid` (= sub), without the internal `user_id` / `sid` claims, like Auth.verifyIdToken. */
  verifyIdToken(idToken: string): Promise<Record<string, any> & { uid: string }>;
}

export function createJwksVerifier(cfg: JwksVerifierConfig): IdTokenVerifier {
  if (!cfg.jwksUrl) throw new Error("cinder auth jwks: jwksUrl is required");
  if (!cfg.issuer) throw new Error("cinder auth jwks: issuer is required (the issuer of the auth server)");
  const keys = createRemoteJWKSet(new URL(cfg.jwksUrl), {
    cacheMaxAge: cfg.cacheMaxAgeMs ?? 10 * 60_000,
    cooldownDuration: cfg.cooldownMs ?? 30_000,
    timeoutDuration: cfg.timeoutMs ?? 5_000,
    ...(cfg.fetch ? { [customFetch]: cfg.fetch } : {}),
  });
  async function verifyPayload(idToken: string): Promise<Record<string, any>> {
    if (typeof idToken !== "string" || !idToken) {
      throw new IdTokenError("auth/argument-error", "First argument to verifyIdToken() must be a Firebase ID token string.");
    }
    let payload: Record<string, any>;
    try {
      ({ payload } = await jwtVerify(idToken, keys, {
        issuer: cfg.issuer,
        audience: cfg.audience,
        algorithms: [...ID_TOKEN_ALGORITHMS],
      }));
    } catch (e) {
      if (e instanceof joseErrors.JWTExpired) {
        throw new IdTokenError(
          "auth/id-token-expired",
          "Firebase ID token has expired. Get a fresh ID token from your client app and try again."
        );
      }
      if (TOKEN_ERRORS.some((C) => e instanceof C)) {
        throw new IdTokenError("auth/argument-error", "Firebase ID token has invalid signature or format.");
      }
      throw new JwksUnavailableError(`cinder auth jwks: ${(e as Error)?.message ?? e}`);
    }
    if (typeof payload.sub !== "string" || !payload.sub) {
      throw new IdTokenError("auth/argument-error", 'Firebase ID token has no "sub" (subject) claim.');
    }
    return payload;
  }
  return {
    verifyPayload,
    async verifyIdToken(idToken) {
      const payload = await verifyPayload(idToken);
      const { user_id: _userId, sid: _sid, ...rest } = payload;
      return { ...rest, uid: payload.sub };
    },
  };
}
