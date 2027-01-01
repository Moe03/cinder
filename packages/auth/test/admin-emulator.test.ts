// AdminAuth({ emulator: true }): the Firebase Auth emulator's token formats (unsigned ID tokens and session cookies),
// for the official SDK test suites. Off by default; synthetic data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Auth as AdminAuth, unsignedJwt } from "../src/admin";
import { api, idTokenFor, SECRET, startHarness, type Harness } from "./helpers";

let h: Harness;
let emu: AdminAuth;

beforeAll(async () => {
  h = await startHarness();
  emu = new AdminAuth({ pool: h.pool, secret: SECRET, issuer: h.baseURL, audience: "cinder-test", audit: null, onEvent: null, emulator: true });
});
afterAll(async () => {
  await h?.close();
});

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
    return "ok";
  } catch (e: any) {
    return e?.code ?? String(e);
  }
}

/** The signed ID token of a fresh session, and the same claims unsigned (what the emulator hands out). */
async function tokens(uid: string, email: string) {
  await h.admin.createUser({ uid, email, password: "emulator-pass-1" });
  const session = (await api(h, "/sign-in/email", { body: { email, password: "emulator-pass-1" } })).token!;
  const signed = await idTokenFor(h, session);
  const payload = JSON.parse(Buffer.from(signed.split(".")[1]!, "base64url").toString());
  return { session, signed, payload, unsigned: unsignedJwt(payload) };
}

describe("emulator token formats", () => {
  test("unsigned ID tokens pass only with emulator: true, with the usual claim and revocation checks", async () => {
    const t = await tokens("emuUser00001", "emu1@example.test");
    expect(await codeOf(h.admin.verifyIdToken(t.unsigned))).toBe("auth/argument-error");
    expect((await emu.verifyIdToken(t.unsigned)).uid).toBe("emuUser00001");
    // Signed tokens still verify in emulator mode.
    expect((await emu.verifyIdToken(t.signed)).uid).toBe("emuUser00001");
    // Wrong issuer, audience or a signature segment: refused.
    expect(await codeOf(emu.verifyIdToken(unsignedJwt({ ...t.payload, iss: "https://evil.example" })))).toBe("auth/argument-error");
    expect(await codeOf(emu.verifyIdToken(unsignedJwt({ ...t.payload, aud: "other-project" })))).toBe("auth/argument-error");
    expect(await codeOf(emu.verifyIdToken(t.unsigned + "c2ln"))).toBe("auth/argument-error");
    expect(await codeOf(emu.verifyIdToken(unsignedJwt({ ...t.payload, exp: Math.floor(Date.now() / 1000) - 5 })))).toBe("auth/id-token-expired");
    await new Promise((r) => setTimeout(r, 1100)); // tokensValidAfter has second precision
    await emu.revokeRefreshTokens("emuUser00001");
    expect(await codeOf(emu.verifyIdToken(t.unsigned, true))).toBe("auth/id-token-revoked");
  });

  test("session cookies are minted and verified unsigned, with Firebase's session issuer", async () => {
    const t = await tokens("emuUser00002", "emu2@example.test");
    const cookie = await emu.createSessionCookie(t.unsigned, { expiresIn: 60 * 60 * 1000 });
    const [head, body, sig] = cookie.split(".");
    expect(JSON.parse(Buffer.from(head!, "base64url").toString()).alg).toBe("none");
    expect(sig).toBe("");
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString());
    expect(claims.iss).toBe("https://session.firebase.google.com/cinder-test");
    expect(claims.user_id).toBe("emuUser00002");
    expect(claims.exp - claims.iat).toBe(3600);
    expect((await emu.verifySessionCookie(cookie)).uid).toBe("emuUser00002");
    // Without emulator mode an unsigned cookie is no cookie.
    expect(await codeOf(h.admin.verifySessionCookie(cookie))).toBe("auth/argument-error");
    await emu.updateUser("emuUser00002", { disabled: true });
    expect(await codeOf(emu.verifySessionCookie(cookie, true))).toBe("auth/user-disabled");
  });
});
