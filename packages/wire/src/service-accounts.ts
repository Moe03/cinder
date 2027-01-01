// Trusted service accounts for the Firestore wire server: Google's server libraries (firebase-admin,
// @google-cloud/firestore and the other Cloud clients) with service account credentials sign their own access token,
// a self-signed JWT (RS256, iss = sub = client_email, aud = the URL called, or a scope claim), instead of asking
// Google for one. A server that lists the account's public key admits those tokens as trusted servers (admin), so
// the unmodified SDKs connect with their normal credentials, over gRPC and over REST (preferRest), without the
// emulator's "owner" token.

import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";

/** A service account trusted as a server: its client_email and its public key, certificate or private key (PEM). */
export interface TrustedServiceAccount {
  clientEmail?: string;
  client_email?: string;
  publicKey?: string;
  certificate?: string;
  privateKey?: string;
  private_key?: string;
}

/** Scopes that cover Firestore; a scoped self-signed token must carry one of them. */
const SCOPES = new Set(["https://www.googleapis.com/auth/datastore", "https://www.googleapis.com/auth/cloud-platform"]);
const SKEW_S = 60;
/** Google's libraries sign tokens valid for an hour. */
const MAX_LIFETIME_S = 3600;

export function trustedAccountKeys(list: readonly TrustedServiceAccount[] | undefined): Map<string, KeyObject> {
  const out = new Map<string, KeyObject>();
  for (const sa of list ?? []) {
    const email = sa.clientEmail ?? sa.client_email;
    const pem = sa.publicKey ?? sa.certificate ?? sa.privateKey ?? sa.private_key;
    if (!email || !pem) throw new Error("cinder wire: a trusted service account needs clientEmail and a key or certificate");
    out.set(email, createPublicKey(pem));
  }
  return out;
}

function b64json(s: string): any {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * The client_email of a trusted service account when `token` is a valid self-signed access token from it for this
 * server, else null. `host` is the request's Host (or :authority): a token whose audience is a URL must name this
 * host (or Firestore's own), so a token minted for another service does not open this one.
 */
export function verifyServiceAccountToken(token: string, keys: Map<string, KeyObject>, host: string | undefined, nowMs = Date.now()): string | null {
  if (!keys.size) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = b64json(parts[0]);
  const claims = b64json(parts[1]);
  if (!header || !claims || header.alg !== "RS256") return null;
  const iss = claims.iss;
  if (typeof iss !== "string" || claims.sub !== iss) return null;
  const key = keys.get(iss);
  if (!key) return null;
  const ok = cryptoVerify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
  if (!ok) return null;
  const now = nowMs / 1000;
  const { iat, exp } = claims;
  if (typeof iat !== "number" || typeof exp !== "number") return null;
  if (exp < now - SKEW_S || iat > now + SKEW_S || exp - iat > MAX_LIFETIME_S + SKEW_S) return null;
  if (typeof claims.aud === "string") {
    let aud: URL;
    try {
      aud = new URL(claims.aud);
    } catch {
      return null;
    }
    const want = (host ?? "").toLowerCase();
    if (aud.host.toLowerCase() !== want && aud.hostname !== "firestore.googleapis.com") return null;
    return iss;
  }
  const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/) : [];
  return scopes.some((s: string) => SCOPES.has(s)) ? iss : null;
}
