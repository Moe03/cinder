/**
 * Pieces shared by server.ts (Better Auth) and admin.ts (the firebase-admin/auth replacement). Server only.
 */
import { createHmac } from "node:crypto";
import { SignJWT, jwtVerify, errors as joseErrors } from "jose";

/** Firebase-shaped error (`error.code` is what existing catch blocks test). */
export class AdminAuthError extends Error {
  readonly code: string;
  readonly codePrefix = "auth";
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "FirebaseAuthError";
    this.code = code.startsWith("auth/") ? code : `auth/${code}`;
  }
  get errorInfo() {
    return { code: this.code, message: this.message };
  }
  toJSON() {
    return this.errorInfo;
  }
}

/**
 * Better Auth requires a unique, non-null email on every user, Firebase does not.
 * Users without an email (e.g. `createUser({ uid })`, custom-token users) get a placeholder
 * that is never returned to callers.
 */
export const PLACEHOLDER_EMAIL_DOMAIN = "no-email.cinder.invalid";
export const placeholderEmail = (uid: string) => `${uid.toLowerCase()}.${randomSuffix()}@${PLACEHOLDER_EMAIL_DOMAIN}`;
export const isPlaceholderEmail = (email: string | null | undefined) =>
  !!email && email.toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
export const realEmail = (email: string | null | undefined) => (email && !isPlaceholderEmail(email) ? email : undefined);
function randomSuffix() {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(36).padStart(2, "0")).join("").slice(0, 6);
}

/** Better Auth provider id -> Firebase provider id. */
export function toFirebaseProviderId(providerId: string): string {
  switch (providerId) {
    case "credential":
      return "password";
    case "google":
      return "google.com";
    case "facebook":
      return "facebook.com";
    case "apple":
      return "apple.com";
    case "github":
      return "github.com";
    case "microsoft":
      return "microsoft.com";
    case "twitter":
      return "twitter.com";
    default:
      return providerId;
  }
}

/** Firebase provider id -> Better Auth provider id. */
export function fromFirebaseProviderId(providerId: string): string {
  switch (providerId) {
    case "password":
      return "credential";
    default:
      return providerId.replace(/\.com$/, "");
  }
}

/** Firebase-style uid: 28 chars of [A-Za-z0-9]. */
export function generateFirebaseUid(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(28);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += alphabet[b % 62];
  return out;
}

// Claims Firebase refuses in custom tokens / custom claims.
export const RESERVED_CLAIMS = new Set([
  "acr", "amr", "at_hash", "aud", "auth_time", "azp", "cnf", "c_hash", "exp", "iat", "iss", "jti",
  "nbf", "nonce", "sub", "firebase", "user_id", "uid", "sid",
]);

/**
 * Claims that describe who the user is. The server sets them from the user record; a developer claim with one of
 * these names could make a user without an email look like the owner of any address (`email` +
 * `email_verified: true`), so they are refused in custom claims and custom tokens and dropped from stored claims.
 * Firebase does not reserve these; this is stricter on purpose.
 */
export const IDENTITY_CLAIMS = new Set(["email", "email_verified", "phone_number", "name", "picture"]);

/** Stored developer claims without reserved or identity names (claims imported or saved before the rule). */
export function developerClaims(claims: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parseClaims(claims))) if (!RESERVED_CLAIMS.has(k) && !IDENTITY_CLAIMS.has(k)) out[k] = v;
  return out;
}

export function assertValidClaims(claims: Record<string, unknown> | null | undefined) {
  if (claims == null) return;
  if (typeof claims !== "object" || Array.isArray(claims)) {
    throw new AdminAuthError("auth/argument-error", "Custom claims must be a plain object.");
  }
  for (const key of Object.keys(claims)) {
    if (RESERVED_CLAIMS.has(key) || IDENTITY_CLAIMS.has(key)) {
      throw new AdminAuthError("auth/argument-error", `Developer claim "${key}" is reserved and cannot be specified.`);
    }
  }
  if (JSON.stringify(claims).length > 1000) {
    throw new AdminAuthError("auth/claims-too-large", "Custom claims payload must not exceed 1000 characters.");
  }
}

export function parseClaims(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------------------------
// Custom tokens (they work like Firebase custom tokens): HS256 JWT, 1 hour, reusable while valid
// (same as Firebase). Minted by admin.createCustomToken, redeemed by POST {basePath}/custom-token/sign-in.
// ---------------------------------------------------------------------------------------------

export const CUSTOM_TOKEN_AUDIENCE = "cinder:custom-token";
export const CUSTOM_TOKEN_TTL_SECONDS = 3600;

export function customTokenKey(env: Record<string, string | undefined> = process.env, explicit?: string): Uint8Array {
  const direct = explicit ?? env.CINDER_AUTH_CUSTOM_TOKEN_SECRET;
  if (direct) return new TextEncoder().encode(direct);
  const base = env.BETTER_AUTH_SECRET;
  if (!base) throw new AdminAuthError("auth/internal-error", "Set CINDER_AUTH_CUSTOM_TOKEN_SECRET or BETTER_AUTH_SECRET.");
  return new Uint8Array(createHmac("sha256", base).update("cinder-custom-token-v1").digest());
}

export async function signCustomToken(
  key: Uint8Array,
  uid: string,
  claims?: Record<string, unknown> | null
): Promise<string> {
  if (typeof uid !== "string" || !uid || uid.length > 128) {
    throw new AdminAuthError("auth/invalid-uid", "The uid must be a non-empty string with at most 128 characters.");
  }
  assertValidClaims(claims);
  return new SignJWT({ uid, ...(claims && Object.keys(claims).length ? { claims } : {}) })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setAudience(CUSTOM_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${CUSTOM_TOKEN_TTL_SECONDS}s`)
    .sign(key);
}

export async function verifyCustomToken(
  key: Uint8Array,
  token: string
): Promise<{ uid: string; claims: Record<string, unknown> }> {
  try {
    const { payload } = await jwtVerify(token, key, { audience: CUSTOM_TOKEN_AUDIENCE, algorithms: ["HS256"] });
    if (typeof payload.uid !== "string" || !payload.uid) throw new Error("missing uid");
    return { uid: payload.uid, claims: parseClaims(payload.claims) };
  } catch (e) {
    if (e instanceof joseErrors.JWTExpired) throw new AdminAuthError("auth/invalid-custom-token", "The custom token has expired.");
    throw new AdminAuthError("auth/invalid-custom-token", "The custom token format is incorrect or it was not signed by this server.");
  }
}
