import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { idTokenPayload } from "../src/server";
import { api, idTokenFor, startHarness, type Harness } from "./helpers";
import { secretFromUri, totp } from "./totp";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.close();
});

describe("server: Better Auth configuration", () => {
  test("email sign-up gets a Firebase-style uid and a 1 hour ID token", async () => {
    const r = await api(h, "/sign-up/email", { body: { email: "signup@example.com", password: "signup-pass", name: "Sig" } });
    expect(r.res.status).toBe(200);
    expect(r.json.user.id).toMatch(/^[A-Za-z0-9]{28}$/);
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, r.token!));
    expect(decoded.uid).toBe(r.json.user.id);
    expect(decoded.exp - decoded.iat).toBe(3600);
  });

  test("open email + password sign-up is off by default (address pre-registration)", async () => {
    const off = await startHarness({ passwordSignUp: undefined });
    try {
      const r = await api(off, "/sign-up/email", { body: { email: "prereg@example.com", password: "prereg-pass", name: "P" } });
      expect(r.res.status).not.toBe(200);
      expect(r.token).toBeFalsy();
    } finally {
      await off.close();
    }
  });

  test("JWKS endpoint publishes the signing key", async () => {
    const r = await api(h, "/jwks");
    expect(r.json.keys.length).toBeGreaterThan(0);
    expect(r.json.keys[0].kty).toBe("OKP");
  });

  test("custom token sign-in rejects bad tokens and disabled users", async () => {
    expect((await api(h, "/custom-token/sign-in", { body: { token: "nope" } })).res.status).toBe(401);
    await h.admin.createUser({ uid: "disabledCT01" });
    await h.admin.updateUser("disabledCT01", { disabled: true });
    const r = await api(h, "/custom-token/sign-in", { body: { token: await h.admin.createCustomToken("disabledCT01") } });
    expect(r.res.status).toBe(403);
    expect(r.json.code).toBe("USER_DISABLED");
  });

  test("magic link emails a Firebase-style link to the caller's page and signs in", async () => {
    // Links go to existing accounts only (sign-up through links is off).
    await h.admin.createUser({ uid: "linkSrv00001", email: "link@example.com", emailVerified: true });
    const send = await api(h, "/sign-in/magic-link", { body: { email: "link@example.com", callbackURL: "http://app.test/finish?x=1" } });
    expect(send.res.status).toBe(200);
    const mail = h.mail.links.find((m) => m.email === "link@example.com")!;
    const url = new URL(mail.url);
    expect(url.origin + url.pathname).toBe("http://app.test/finish");
    expect(url.searchParams.get("x")).toBe("1");
    expect(url.searchParams.get("mode")).toBe("signIn");
    const oob = url.searchParams.get("oobCode")!;
    const verify = await api(h, `/magic-link/verify?token=${encodeURIComponent(oob)}`);
    expect(verify.json.user.email).toBe("link@example.com");
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, verify.json.token));
    // Firebase's ID tokens call an email link sign-in "password".
    expect(decoded.firebase.sign_in_provider).toBe("password");
    // Single use.
    const reuse = await api(h, `/magic-link/verify?token=${encodeURIComponent(oob)}`);
    expect(reuse.json?.token).toBeUndefined();
  });

  test("email OTP sign-in", async () => {
    const send = await api(h, "/email-otp/send-verification-otp", { body: { email: "otp@example.com", type: "sign-in" } });
    expect(send.res.status).toBe(200);
    const otp = h.mail.otps.find((m) => m.email === "otp@example.com")!.otp;
    expect(otp).toMatch(/^\d{6}$/);
    const bad = await api(h, "/sign-in/email-otp", { body: { email: "otp@example.com", otp: otp === "000000" ? "111111" : "000000" } });
    expect(bad.res.status).toBe(400);
    const r = await api(h, "/sign-in/email-otp", { body: { email: "otp@example.com", otp } });
    expect(r.res.status).toBe(200);
    expect((await h.admin.verifyIdToken(await idTokenFor(h, r.token!))).email).toBe("otp@example.com");
  });

  test("two-factor TOTP: enable, then sign-in requires the code", async () => {
    await h.admin.createUser({ uid: "mfaUser00001", email: "mfa@example.com", password: "mfa-pass-1" });
    const login = await api(h, "/sign-in/email", { body: { email: "mfa@example.com", password: "mfa-pass-1" } });
    const enable = await api(h, "/two-factor/enable", { body: { password: "mfa-pass-1" }, token: login.token! });
    expect(enable.res.status).toBe(200);
    const secret = secretFromUri(enable.json.totpURI);
    const confirm = await api(h, "/two-factor/verify-totp", { body: { code: totp(secret) }, token: login.token! });
    expect(confirm.res.status).toBe(200);
    expect((await h.admin.getUser("mfaUser00001")).multiFactor?.enrolledFactors).toHaveLength(1);

    const second = await api(h, "/sign-in/email", { body: { email: "mfa@example.com", password: "mfa-pass-1" } });
    expect(second.json.twoFactorRedirect).toBe(true);
    // Better Auth may still echo a set-auth-token here, but it must not be a live session.
    if (second.token) expect((await api(h, "/get-session", { token: second.token })).json).toBeNull();
    const cookie = (second.res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const wrong = await api(h, "/two-factor/verify-totp", { body: { code: "000000" }, headers: { cookie } });
    expect(wrong.res.status).toBe(401);
    const ok = await api(h, "/two-factor/verify-totp", { body: { code: totp(secret) }, headers: { cookie } });
    expect(ok.res.status).toBe(200);
    expect(ok.token).toBeTruthy();
  });

  test("Google popup start redirects to Google with our client id", async () => {
    const r = await api(h, "/oauth-popup/start?provider=google&popupOrigin=http%3A%2F%2Fapp.test&popupNonce=abc123");
    expect([301, 302, 303, 307]).toContain(r.res.status);
    const loc = new URL(r.res.headers.get("location")!);
    expect(loc.host).toBe("accounts.google.com");
    expect(loc.searchParams.get("client_id")).toBe("test-client-id.apps.googleusercontent.com");
    const untrusted = await api(h, "/oauth-popup/start?provider=google&popupOrigin=http%3A%2F%2Fevil.test&popupNonce=abc123");
    expect(untrusted.res.headers.get("location") ?? "").not.toContain("accounts.google.com");
  });

  test("idTokenPayload merges user and session claims and maps providers", () => {
    const p = idTokenPayload(
      { id: "u1", email: "x@no-email.cinder.invalid", name: "", customClaims: '{"a":1,"b":1}' },
      { id: "s1", createdAt: new Date(1_000_000), signInProvider: "google.com", claims: '{"b":2}' }
    );
    expect(p.a).toBe(1);
    expect(p.b).toBe(2);
    expect(p.email).toBeUndefined();
    expect(p.auth_time).toBe(1000);
    expect((p.firebase as any).sign_in_provider).toBe("google.com");
  });
});
