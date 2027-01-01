// Default authenticate for cinder: JWT ID tokens verified against a JWKS (any OIDC provider, or
// @cinderdb/auth). Standard claims are removed; the rest become the policy's claims.
//
// Issuer and audience are required: a JWKS is often shared by many issuers or tenants (Google's securetoken keys
// sign ID tokens for every Firebase project), so a token checked only against the keys can come from anyone's
// project with any uid and any claims.

import { createRemoteJWKSet, jwtVerify } from "jose";
import type { PolicyContext } from "@cinderdb/policy";

export const DEFAULT_JWT_ALGORITHMS = ["EdDSA", "ES256", "RS256"];

export interface JwtAuthOptions {
  jwksUrl: string;
  /** Required `iss` (exact match). */
  issuer?: string;
  /** Required `aud` (exact match, or one of the token's audiences). */
  audience?: string;
  /** Accepted signature algorithms (default EdDSA, ES256, RS256). */
  algorithms?: string[];
  /**
   * Local development only: accept tokens from any issuer and for any audience. Anyone who can get a token signed by
   * a key in the JWKS can then sign in as any user.
   */
  insecureAnyIssuer?: boolean;
}

export function jwtAuthenticator(o: JwtAuthOptions): (token: string | undefined) => Promise<(PolicyContext & { expiresAt?: number }) | null> {
  if (!o.insecureAnyIssuer && (!o.issuer || !o.audience)) {
    throw new Error("jwtAuthenticator: `issuer` and `audience` are required (insecureAnyIssuer is for local development only)");
  }
  if (o.insecureAnyIssuer && process.env.NODE_ENV === "production") {
    throw new Error("jwtAuthenticator: insecureAnyIssuer is refused with NODE_ENV=production");
  }
  const algorithms = o.algorithms?.length ? o.algorithms : DEFAULT_JWT_ALGORITHMS;
  const jwks = createRemoteJWKSet(new URL(o.jwksUrl));
  return async (token) => {
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer: o.issuer || undefined, audience: o.audience || undefined, algorithms });
      if (typeof payload.sub !== "string" || !payload.sub) return null;
      const { sub, iss, aud, iat, exp, nbf, jti, ...claims } = payload;
      return { uid: sub, claims, ...(typeof exp === "number" ? { expiresAt: exp * 1000 } : {}) };
    } catch {
      return null;
    }
  };
}
