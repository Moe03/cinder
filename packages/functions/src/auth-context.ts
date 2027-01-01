// Verifies the caller's Cinder ID token for callable functions (`request.auth` / `context.auth`).
//
// Default: `getAuth().verifyIdToken(token)` from @cinderdb/auth/admin, loaded on first use, configured from the
// environment as that package documents (CINDER_AUTH_DATABASE_URL, or CINDER_AUTH_JWKS_URL to verify with the auth
// server's public keys over HTTP). The host or your code can replace it with setTokenVerifier().

export interface DecodedToken {
  uid: string;
  [claim: string]: unknown;
}

export type TokenVerifier = (idToken: string) => Promise<DecodedToken>;

let verifier: TokenVerifier | null = null;

export function setTokenVerifier(v: TokenVerifier | null): void {
  verifier = v;
}

export async function verifyToken(idToken: string): Promise<DecodedToken> {
  if (!verifier) {
    const mod = await import("@cinderdb/auth/admin");
    const auth = mod.getAuth();
    verifier = (t) => auth.verifyIdToken(t) as Promise<DecodedToken>;
  }
  return verifier(idToken);
}
