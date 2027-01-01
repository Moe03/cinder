// Credentials of Realtime Database clients.
//
// - End users present a Firebase-style ID token (the `auth` message, `?auth=` or `Authorization: Bearer` on REST).
//   `authenticate(token)` verifies it (the same function the gateway and wire roles use) and the result becomes the
//   rules' `auth` variable: { uid, provider, token: claims }.
// - Trusted servers present one of `adminTokens` and skip the rules. firebase-admin sends `owner` when
//   FIREBASE_DATABASE_EMULATOR_HOST is set; "owner" is no secret, so it is accepted only in emulatorMode.
//   firebase-admin's databaseAuthVariableOverride arrives as `authvar` (rules run with that auth) or `noauth`.
// - In emulatorMode, the unsigned tokens of connectDatabaseEmulator(db, host, port, { mockUserToken }) are accepted.

import { timingSafeEqual } from "node:crypto";
import type { Principal } from "./engine";
import type { RuleAuth } from "./rules";

export interface AuthResult {
  uid: string | null;
  claims?: Record<string, unknown>;
  /** Milliseconds since the epoch. */
  expiresAt?: number;
}

export interface CredentialOptions {
  authenticate?: (token: string) => Promise<AuthResult | null>;
  adminTokens?: string[];
  emulatorMode?: boolean;
}

export interface Credential {
  principal: Principal;
  /** The `auth` object returned to the SDK (null for admins and anonymous). */
  authObject: Record<string, unknown> | null;
  /** Milliseconds since the epoch, or null for no expiry. */
  expiresAt: number | null;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function decodeUnsigned(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (header?.alg !== "none") return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}

const STANDARD = new Set(["iss", "aud", "iat", "exp", "nbf", "jti"]);

export function ruleAuth(uid: string, claims: Record<string, unknown>): RuleAuth {
  const firebase = (claims.firebase ?? {}) as Record<string, unknown>;
  const provider = typeof firebase.sign_in_provider === "string" ? (firebase.sign_in_provider as string) : "custom";
  const token: Record<string, unknown> = { ...claims, sub: claims.sub ?? uid };
  if (!("uid" in token)) token.uid = uid;
  return { uid, provider, token };
}

export function isAdminToken(opts: CredentialOptions, token: string): boolean {
  if (opts.emulatorMode && token === "owner") return true;
  return (opts.adminTokens ?? []).some((t) => t !== "owner" && safeEqual(t, token));
}

/**
 * Resolves a credential. `authvar` / `noauth` (firebase-admin's databaseAuthVariableOverride) only take effect with
 * an admin token. Returns null for a token that does not verify.
 */
export async function resolveCredential(opts: CredentialOptions, token: string, extra: { authvar?: unknown; noauth?: boolean } = {}): Promise<Credential | null> {
  if (isAdminToken(opts, token)) {
    if (extra.noauth) return { principal: { admin: false, auth: null }, authObject: null, expiresAt: null };
    if (extra.authvar && typeof extra.authvar === "object") {
      const av = extra.authvar as Record<string, unknown>;
      const auth = { ...av } as unknown as RuleAuth;
      return { principal: { admin: false, auth }, authObject: av, expiresAt: null };
    }
    return { principal: { admin: true }, authObject: null, expiresAt: null };
  }
  if (opts.emulatorMode) {
    const p = decodeUnsigned(token);
    if (p) {
      const uid = String(p.user_id ?? p.sub ?? p.uid ?? "");
      if (!uid) return null;
      const claims: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(p)) if (!STANDARD.has(k)) claims[k] = v;
      const auth = ruleAuth(uid, { ...claims, ...p });
      const exp = typeof p.exp === "number" ? p.exp * 1000 : null;
      return { principal: { admin: false, auth }, authObject: auth as unknown as Record<string, unknown>, expiresAt: exp };
    }
  }
  if (!opts.authenticate) return null;
  let r: AuthResult | null;
  try {
    r = await opts.authenticate(token);
  } catch {
    return null;
  }
  if (!r) return null;
  if (r.expiresAt !== undefined && r.expiresAt < Date.now()) return null;
  if (!r.uid) return { principal: { admin: false, auth: null }, authObject: null, expiresAt: r.expiresAt ?? null };
  const auth = ruleAuth(r.uid, r.claims ?? {});
  return { principal: { admin: false, auth }, authObject: auth as unknown as Record<string, unknown>, expiresAt: r.expiresAt ?? null };
}
