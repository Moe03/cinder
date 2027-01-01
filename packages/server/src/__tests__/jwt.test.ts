// The default JWT authenticator: issuer and audience are required, and a token from another issuer or for another
// audience signed by the same JWKS is refused. No Postgres needed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { jwtAuthenticator } from "../jwt";

let server: ReturnType<typeof Bun.serve>;
let jwksUrl = "";
let key: CryptoKey;

beforeAll(async () => {
  const kp = await generateKeyPair("RS256", { extractable: true });
  key = kp.privateKey as CryptoKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ keys: [jwk] }) });
  jwksUrl = `http://127.0.0.1:${server.port}/jwks.json`;
});
afterAll(() => server?.stop(true));

const mint = (iss: string, aud: string, sub = "victim", extra: Record<string, unknown> = {}) =>
  new SignJWT({ email: "victim@example.com", email_verified: true, ...extra })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);

describe("jwtAuthenticator", () => {
  test("refuses to build without issuer and audience unless explicitly insecure", () => {
    expect(() => jwtAuthenticator({ jwksUrl })).toThrow(/issuer.*audience/);
    expect(() => jwtAuthenticator({ jwksUrl, issuer: "https://securetoken.google.com/mine" })).toThrow();
    expect(() => jwtAuthenticator({ jwksUrl, insecureAnyIssuer: true })).not.toThrow();
  });

  test("a token another project minted with the shared keys is refused", async () => {
    const auth = jwtAuthenticator({ jwksUrl, issuer: "https://securetoken.google.com/mine", audience: "mine" });
    expect(await auth(await mint("https://securetoken.google.com/attacker", "attacker"))).toBeNull();
    expect(await auth(await mint("https://securetoken.google.com/mine", "attacker"))).toBeNull();
    expect(await auth(await mint("https://securetoken.google.com/attacker", "mine"))).toBeNull();
    const ok = await auth(await mint("https://securetoken.google.com/mine", "mine", "alice"));
    expect(ok).toMatchObject({ uid: "alice", claims: { email_verified: true } });
    expect(typeof ok!.expiresAt).toBe("number");
  });

  test("algorithms are pinned", async () => {
    const auth = jwtAuthenticator({ jwksUrl, issuer: "i", audience: "a", algorithms: ["EdDSA"] });
    expect(await auth(await mint("i", "a"))).toBeNull();
  });
});

describe("cinder", () => {
  test("refuses to start with a JWKS URL but no issuer or audience", async () => {
    const proc = Bun.spawn(["bun", "src/cli.ts", "--config", "examples/cinder.config.ts"], {
      cwd: `${import.meta.dir}/../..`,
      env: { PATH: process.env.PATH ?? "", CINDER_DATABASE_URL: "postgres://localhost:1/none", CINDER_AUTH_JWKS_URL: jwksUrl },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(await proc.exited).toBe(64);
    expect(await new Response(proc.stderr).text()).toContain("CINDER_AUTH_ISSUER and CINDER_AUTH_AUDIENCE are required");
  });
});
