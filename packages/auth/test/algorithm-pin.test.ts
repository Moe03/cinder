// ID token verifiers accept only the algorithm the auth server signs with
// (EdDSA / Ed25519), even when the key set holds a key for another algorithm. Synthetic keys and a throwaway database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { createJwksVerifier, ID_TOKEN_ALGORITHMS } from "../src/jwks-verify";
import { api, AUDIENCE, idTokenFor, startHarness, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e.code ?? e.name;
  }
  return "no-error";
}

const sign = (alg: string, key: CryptoKey, kid: string, issuer: string) =>
  new SignJWT({ auth_time: Math.floor(Date.now() / 1000) })
    .setProtectedHeader({ alg, kid })
    .setSubject("pinUser00001")
    .setIssuer(issuer)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);

describe("ID token algorithm pin", () => {
  test("the pinned set is the auth server's algorithm", () => {
    expect([...ID_TOKEN_ALGORITHMS]).toEqual(["EdDSA", "Ed25519"]);
  });

  test("real tokens from the auth server still verify (admin and JWKS verifier)", async () => {
    await h.admin.createUser({ uid: "pinReal00001", email: "pin-real@example.test", password: "pin-pass-123" });
    const r = await api(h, "/sign-in/email", { body: { email: "pin-real@example.test", password: "pin-pass-123" } });
    const token = await idTokenFor(h, r.token!);
    expect((await h.admin.verifyIdToken(token)).uid).toBe("pinReal00001");
    const v = createJwksVerifier({ jwksUrl: `${h.baseURL}/api/auth/jwks`, issuer: h.baseURL, audience: AUDIENCE });
    expect((await v.verifyIdToken(token)).uid).toBe("pinReal00001");
  });

  test("admin.verifyIdToken refuses an ES256 token even when the jwks table holds its key", async () => {
    const k = await generateKeyPair("ES256", { extractable: true });
    const pub: JWK = await exportJWK(k.publicKey);
    // The planted row stands for an attacker-written or misconfigured key: the verifier must not follow its alg.
    await h.pool.query(`insert into jwks (id, "publicKey", "privateKey", "createdAt", alg, crv) values ($1, $2, $3, now(), 'ES256', 'P-256')`, [
      "planted-es256",
      JSON.stringify(pub),
      "unused",
    ]);
    const token = await sign("ES256", k.privateKey, "planted-es256", h.baseURL);
    expect(await code(h.admin.verifyIdToken(token))).toBe("auth/argument-error");
  });

  test("the JWKS verifier refuses an RS256 token from a key set that publishes its key", async () => {
    const issuer = "https://auth.test";
    const k = await generateKeyPair("RS256", { extractable: true });
    const keys: JWK[] = [{ ...(await exportJWK(k.publicKey)), kid: "rsa-1", alg: "RS256" }];
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys }) });
    try {
      const fresh: typeof fetch = ((u: any, init?: any) => fetch(u, { ...init, keepalive: false })) as typeof fetch;
      const v = createJwksVerifier({ jwksUrl: `http://127.0.0.1:${srv.port}/jwks`, issuer, audience: AUDIENCE, fetch: fresh });
      expect(await code(v.verifyIdToken(await sign("RS256", k.privateKey, "rsa-1", issuer)))).toBe("auth/argument-error");
      // An Ed25519 key from the same server is fine.
      const e = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
      keys.push({ ...(await exportJWK(e.publicKey)), kid: "ed-1", alg: "EdDSA" });
      const v2 = createJwksVerifier({ jwksUrl: `http://127.0.0.1:${srv.port}/jwks`, issuer, audience: AUDIENCE, fetch: fresh });
      expect((await v2.verifyIdToken(await sign("EdDSA", e.privateKey, "ed-1", issuer))).uid).toBe("pinUser00001");
    } finally {
      srv.stop(true);
    }
  });
});
