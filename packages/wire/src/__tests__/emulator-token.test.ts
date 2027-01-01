// Emulator tokens (cinder emulators:start): the unsigned mockUserToken JWTs the Firebase SDKs build are accepted
// whatever their exp, as the emulators do.
import { describe, expect, test } from "bun:test";
import { decodeEmulatorToken, emulatorTokenAuth } from "../emulator";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const mock = (claims: Record<string, unknown>) => `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`;

describe("emulator tokens", () => {
  test("a mock token (iat 0, exp 3600) never expires: expiresAt is finite and far ahead", () => {
    const r = decodeEmulatorToken(mock({ sub: "alice", iat: 0, exp: 3600, email: "a@x.test" }))!;
    expect(r.uid).toBe("alice");
    expect((r.claims as any).email).toBe("a@x.test");
    // Non-finite would make the wire server fall back to the exp claim (1970), refusing the token.
    expect(Number.isFinite(r.expiresAt)).toBe(true);
    expect(r.expiresAt!).toBeGreaterThan(Date.now() + 365 * 24 * 3600 * 1000);
  });

  test("user_id is the uid when sub is missing; no uid, not a JWT or bad JSON gives null", () => {
    expect(decodeEmulatorToken(mock({ user_id: "bob" }))?.uid).toBe("bob");
    expect(decodeEmulatorToken(mock({ email: "x" }))).toBeNull();
    expect(decodeEmulatorToken("owner")).toBeNull();
    expect(decodeEmulatorToken("a.b.c")).toBeNull();
  });

  test("emulatorTokenAuth tries the verifier first, then the unverified decode", async () => {
    const auth = emulatorTokenAuth(async (t) => (t === "real" ? { uid: "verified", claims: {} } : null));
    expect((await auth("real"))?.uid).toBe("verified");
    expect((await auth(mock({ sub: "carol" })))?.uid).toBe("carol");
    expect(await auth("garbage")).toBeNull();
  });
});
