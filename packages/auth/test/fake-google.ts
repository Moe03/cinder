// A local stand-in for Google's Firebase token infrastructure, for the session-bridge tests:
// - a JWKS endpoint with an RS256 key (what www.googleapis.com/service_accounts/v1/jwk/securetoken@... serves),
// - a securetoken "refresh_token" endpoint that answers like securetoken.googleapis.com/v1/token,
// - a minter for Firebase-shaped ID tokens, with knobs to forge every way a token can be wrong.
// Synthetic users only.
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";

export const PROJECT_ID = "demo-bridge-project";
export const ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
export const API_KEY = "AIzaSyTestBridgeKey0000000000000000000";

export interface RefreshEntry {
  uid: string;
  provider: string;
  claims?: Record<string, unknown>;
  email?: string;
  /** Answer the refresh with this error instead (e.g. "TOKEN_EXPIRED", "USER_DISABLED"). */
  error?: string;
}

export interface FakeGoogle {
  jwksUrl: string;
  securetokenUrl: string;
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
  /** refresh token -> user */
  refresh: Map<string, RefreshEntry>;
  /** Requests the securetoken endpoint got. */
  refreshCalls: { key: string | null; refreshToken: string }[];
  jwksCalls: number;
  mint(input: MintInput): Promise<string>;
  close(): void;
}

export interface MintInput {
  uid?: string;
  provider?: string;
  claims?: Record<string, unknown>;
  email?: string;
  iat?: number;
  exp?: number;
  authTime?: number;
  aud?: string;
  iss?: string;
  kid?: string | null;
  key?: CryptoKey;
  omitSub?: boolean;
  omitProvider?: boolean;
}

export async function startFakeGoogle(): Promise<FakeGoogle> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const kid = "fake-google-" + Math.random().toString(36).slice(2, 10);
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  const refresh = new Map<string, RefreshEntry>();
  const refreshCalls: FakeGoogle["refreshCalls"] = [];
  let jwksCalls = 0;

  async function mint(i: MintInput): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const iat = i.iat ?? now;
    const payload: Record<string, unknown> = {
      ...(i.claims ?? {}),
      ...(i.email ? { email: i.email, email_verified: true } : {}),
      auth_time: i.authTime ?? iat,
      user_id: i.uid ?? "uid",
      ...(i.omitProvider ? {} : { firebase: { identities: {}, sign_in_provider: i.provider ?? "password" } }),
    };
    const jwt = new SignJWT(payload)
      .setProtectedHeader({ alg: "RS256", typ: "JWT", ...(i.kid === null ? {} : { kid: i.kid ?? kid }) })
      .setIssuer(i.iss ?? ISSUER)
      .setAudience(i.aud ?? PROJECT_ID)
      .setIssuedAt(iat)
      .setExpirationTime(i.exp ?? iat + 3600);
    if (!i.omitSub) jwt.setSubject(i.uid ?? "uid");
    return jwt.sign(i.key ?? privateKey);
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (url.pathname === "/jwks") {
        jwksCalls++;
        return Response.json({ keys: [publicJwk] }, { headers: cors });
      }
      if (url.pathname === "/v1/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        const rt = form.get("refresh_token") ?? "";
        refreshCalls.push({ key: url.searchParams.get("key"), refreshToken: rt });
        if (form.get("grant_type") !== "refresh_token") return Response.json({ error: { code: 400, message: "INVALID_GRANT_TYPE" } }, { status: 400, headers: cors });
        const entry = refresh.get(rt);
        if (!entry) return Response.json({ error: { code: 400, message: "INVALID_REFRESH_TOKEN" } }, { status: 400, headers: cors });
        if (entry.error) return Response.json({ error: { code: 400, message: entry.error } }, { status: 400, headers: cors });
        const idToken = await mint({ uid: entry.uid, provider: entry.provider, claims: entry.claims, email: entry.email });
        return Response.json(
          { id_token: idToken, access_token: idToken, refresh_token: rt, expires_in: "3600", token_type: "Bearer", user_id: entry.uid, project_id: "0" },
          { headers: cors }
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  const base = `http://localhost:${server.port}`;
  return {
    jwksUrl: `${base}/jwks`,
    securetokenUrl: `${base}/v1/token`,
    kid,
    privateKey,
    publicJwk,
    refresh,
    refreshCalls,
    get jwksCalls() {
      return jwksCalls;
    },
    mint,
    close: () => server.stop(true),
  };
}
