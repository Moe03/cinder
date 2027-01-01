// ID token checks from the auth server's public keys (jwks-verify.ts): a server without the auth database verifies tokens locally
// instead of one admin RPC per request. Real Better Auth server for issued tokens, plus a key server under test
// control for rotation and outages.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { Auth } from "../src/admin";
import { createAuthAdminRpcHandler, jwksConfigFromEnv, RemoteAuth, remoteAuthFromEnv } from "../src/admin-rpc";
import { createJwksVerifier, JwksUnavailableError } from "../src/jwks-verify";
import { api, AUDIENCE, idTokenFor, startHarness, type Harness } from "./helpers";

const KEY = "j".repeat(48);
let h: Harness;
let rpcServer: ReturnType<typeof Bun.serve>;
let rpcCalls: string[] = [];
let idToken = "";

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e.code ?? e.name;
  }
  return "no-error";
}

beforeAll(async () => {
  h = await startHarness();
  const rpc = createAuthAdminRpcHandler({ auth: h.admin as any, serverKey: KEY, onError: () => {} });
  rpcServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const body = await req.clone().json().catch(() => ({}));
      rpcCalls.push(String(body?.method));
      return rpc(req);
    },
  });
  await h.admin.createUser({ uid: "jwksUser0001", email: "jwks@example.com", password: "pw-123456" });
  const r = await api(h, "/sign-in/email", { body: { email: "jwks@example.com", password: "pw-123456" } });
  idToken = await idTokenFor(h, r.token!);
});
afterAll(async () => {
  rpcServer?.stop(true);
  await h?.close();
});

const jwksUrl = () => `${h.baseURL}/api/auth/jwks`;

describe("createJwksVerifier against the auth server's /api/auth/jwks", () => {
  test("accepts a real ID token, same shape as admin verifyIdToken", async () => {
    const v = createJwksVerifier({ jwksUrl: jwksUrl(), issuer: h.baseURL, audience: AUDIENCE });
    const decoded = await v.verifyIdToken(idToken);
    const viaDb = await h.admin.verifyIdToken(idToken);
    expect(decoded.uid).toBe("jwksUser0001");
    expect(decoded).toEqual(viaDb as any);
    expect("sid" in decoded).toBe(false);
    expect((await v.verifyPayload(idToken)).sid).toBeTruthy();
  });

  test("rejects wrong issuer, wrong audience and garbage with firebase codes", async () => {
    const wrongIss = createJwksVerifier({ jwksUrl: jwksUrl(), issuer: "https://elsewhere.test", audience: AUDIENCE });
    const wrongAud = createJwksVerifier({ jwksUrl: jwksUrl(), issuer: h.baseURL, audience: "other" });
    expect(await code(wrongIss.verifyIdToken(idToken))).toBe("auth/argument-error");
    expect(await code(wrongAud.verifyIdToken(idToken))).toBe("auth/argument-error");
    expect(await code(wrongIss.verifyIdToken("garbage"))).toBe("auth/argument-error");
    expect(await code(wrongIss.verifyIdToken(""))).toBe("auth/argument-error");
  });

  test("an unreachable key set is JwksUnavailableError, not a rejection", async () => {
    const v = createJwksVerifier({ jwksUrl: "http://127.0.0.1:9/api/auth/jwks", issuer: h.baseURL, audience: AUDIENCE, timeoutMs: 1000 });
    const e = await v.verifyIdToken(idToken).catch((x) => x);
    expect(e).toBeInstanceOf(JwksUnavailableError);
  });

  test("pool-based Auth with jwksUrl verifies without its own jwks table", async () => {
    const noDb = { query: () => Promise.reject(new Error("must not touch the database")) } as any;
    const a = new Auth({ pool: noDb, issuer: h.baseURL, audience: AUDIENCE, jwksUrl: jwksUrl(), checkRevoked: false });
    expect((await a.verifyIdToken(idToken)).uid).toBe("jwksUser0001");
    expect(await code(a.verifyIdToken("garbage"))).toBe("auth/argument-error");
    const down = new Auth({ pool: noDb, issuer: h.baseURL, audience: AUDIENCE, jwksUrl: "http://127.0.0.1:9/jwks", checkRevoked: false });
    expect(await code(down.verifyIdToken(idToken))).toBe("auth/internal-error");
  });
});

describe("key rotation and caching", () => {
  test("unknown kid refetches the key set once; known kids use the cache", async () => {
    const issuer = "https://auth.test";
    const k1 = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    const k2 = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    const pub = async (k: CryptoKeyPair, kid: string): Promise<JWK> => ({ ...(await exportJWK(k.publicKey)), kid, alg: "EdDSA" });
    let keys: JWK[] = [await pub(k1, "kid-1")];
    let fetches = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        fetches++;
        return Response.json({ keys });
      },
    });
    const sign = (k: CryptoKeyPair, kid: string, sub = "u1") =>
      new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid }).setSubject(sub).setIssuer(issuer).setAudience(AUDIENCE).setIssuedAt().setExpirationTime("5m").sign(k.privateKey);
    try {
      // No pooled connection: in a full run another file's stopped server may have held this port, and a reused
      // keep-alive socket to it answers Malformed_HTTP_Response (flaked in the combined test run).
      const fresh: typeof fetch = ((u: any, init?: any) => fetch(u, { ...init, keepalive: false })) as typeof fetch;
      const v = createJwksVerifier({ jwksUrl: `http://127.0.0.1:${srv.port}/jwks`, issuer, audience: AUDIENCE, cooldownMs: 0, fetch: fresh });
      expect((await v.verifyIdToken(await sign(k1, "kid-1"))).uid).toBe("u1");
      expect((await v.verifyIdToken(await sign(k1, "kid-1", "u2"))).uid).toBe("u2");
      expect(fetches).toBe(1);
      // The auth server rotates: kid-2 appears (kid-1 kept for its grace period).
      keys = [await pub(k2, "kid-2"), await pub(k1, "kid-1")];
      expect((await v.verifyIdToken(await sign(k2, "kid-2", "u3"))).uid).toBe("u3");
      expect(fetches).toBe(2);
      // A kid the server does not publish is rejected (after one refetch), never accepted.
      const k3 = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
      expect(await code(v.verifyIdToken(await sign(k3, "kid-x")))).toBe("auth/argument-error");
      // Expired token: firebase's expired code.
      const expired = await new SignJWT({})
        .setProtectedHeader({ alg: "EdDSA", kid: "kid-2" })
        .setSubject("u4")
        .setIssuer(issuer)
        .setAudience(AUDIENCE)
        .setIssuedAt(Math.floor(Date.now() / 1000) - 600)
        .setExpirationTime(Math.floor(Date.now() / 1000) - 300)
        .sign(k2.privateKey);
      expect(await code(v.verifyIdToken(expired))).toBe("auth/id-token-expired");
    } finally {
      srv.stop(true);
    }
  });
});

describe("RemoteAuth with local JWKS verification", () => {
  test("verifyIdToken is local (no RPC); checkRevoked still goes to the auth server", async () => {
    const remote = new RemoteAuth({
      url: `http://127.0.0.1:${rpcServer.port}`,
      serverKey: KEY,
      jwks: { url: jwksUrl(), issuer: h.baseURL, audience: AUDIENCE },
    });
    rpcCalls = [];
    expect((await remote.verifyIdToken(idToken)).uid).toBe("jwksUser0001");
    expect((await remote.verifyIdToken(idToken)).uid).toBe("jwksUser0001");
    expect(rpcCalls).toEqual([]);
    expect(remote.stats.localVerified).toBe(2);
    expect(await code(remote.verifyIdToken("garbage"))).toBe("auth/argument-error");
    expect(rpcCalls).toEqual([]);
    expect((await remote.verifyIdToken(idToken, true)).uid).toBe("jwksUser0001");
    expect(rpcCalls).toEqual(["verifyIdToken"]);
  });

  test("falls back to the RPC while the key set cannot be fetched", async () => {
    const remote = new RemoteAuth({
      url: `http://127.0.0.1:${rpcServer.port}`,
      serverKey: KEY,
      jwks: { url: "http://127.0.0.1:9/api/auth/jwks", issuer: h.baseURL, audience: AUDIENCE },
    });
    rpcCalls = [];
    expect((await remote.verifyIdToken(idToken)).uid).toBe("jwksUser0001");
    expect(rpcCalls).toEqual(["verifyIdToken"]);
    expect(remote.stats.rpcFallbacks).toBe(1);
  });

  test("without jwks config every call is an RPC (the default)", async () => {
    const remote = new RemoteAuth({ url: `http://127.0.0.1:${rpcServer.port}`, serverKey: KEY });
    rpcCalls = [];
    await remote.verifyIdToken(idToken);
    expect(rpcCalls).toEqual(["verifyIdToken"]);
  });

  test("env: CINDER_AUTH_JWKS_URL needs the issuer; unset keeps the RPC path", () => {
    expect(jwksConfigFromEnv({})).toBeUndefined();
    expect(() => jwksConfigFromEnv({ CINDER_AUTH_JWKS_URL: "https://auth.test/api/auth/jwks" })).toThrow(/CINDER_AUTH_ISSUER/);
    expect(
      jwksConfigFromEnv({ CINDER_AUTH_JWKS_URL: "https://auth.test/api/auth/jwks", CINDER_AUTH_ISSUER: "https://auth.test", CINDER_AUTH_JWKS_CACHE_MS: "60000" })
    ).toEqual({ url: "https://auth.test/api/auth/jwks", issuer: "https://auth.test", audience: "cinder", cacheMaxAgeMs: 60000 });
    const r = remoteAuthFromEnv({ CINDER_AUTH_REMOTE_URL: "https://auth.test", CINDER_AUTH_SERVER_KEY: KEY });
    expect(r).toBeInstanceOf(RemoteAuth);
  });
});
