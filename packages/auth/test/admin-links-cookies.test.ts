// Admin email action links (completed with the web SDK), checkActionCode, the mailer adapter and session cookies.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import {
  _resetAuthInstances,
  ActionCodeOperation,
  applyActionCode,
  checkActionCode,
  configureWebAuth,
  confirmPasswordReset,
  getAuth,
  signInWithEmailAndPassword,
  signInWithEmailLink,
  signOut,
} from "../src/web";
import { mailerEmailSenders, type MailMessage } from "../src/mailer";
import { api, idTokenFor, startHarness, type Harness } from "./helpers";

let h: Harness;
const sent: MailMessage[] = [];
const APP = "http://app.test";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

const oob = (link: string) => new URL(link).searchParams.get("oobCode")!;

beforeAll(async () => {
  h = await startHarness({
    email: mailerEmailSenders({ send: (m) => void sent.push(m) }, { appName: "Cinder Test" }),
  });
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
});
afterAll(async () => {
  _resetAuthInstances();
  await h?.close();
});

describe("generate*Link", () => {
  test("password reset link: checkActionCode, then confirmPasswordReset", async () => {
    await h.admin.createUser({ uid: "linkReset001", email: "reset@example.test", password: "old-password-1" });
    const link = await h.admin.generatePasswordResetLink("reset@example.test", { url: `${APP}/done` });
    const u = new URL(link);
    expect(u.origin).toBe(APP);
    expect(u.searchParams.get("mode")).toBe("resetPassword");
    expect(u.searchParams.get("continueUrl")).toBe(`${APP}/done`);
    const info = await checkActionCode(getAuth(), oob(link));
    expect(info.operation).toBe(ActionCodeOperation.PASSWORD_RESET);
    expect(info.data.email).toBe("reset@example.test");
    await confirmPasswordReset(getAuth(), oob(link), "new-password-2");
    const cred = await signInWithEmailAndPassword(getAuth(), "reset@example.test", "new-password-2");
    expect(cred.user.uid).toBe("linkReset001");
    // The code went to the address, so using it verifies the address (Firebase does the same).
    expect(cred.user.emailVerified).toBe(true);
    expect((await h.admin.getUser("linkReset001")).emailVerified).toBe(true);
    await signOut(getAuth());
    expect(await codeOf(h.admin.generatePasswordResetLink("nobody@example.test"))).toBe("auth/email-not-found");
    expect(await codeOf(checkActionCode(getAuth(), "garbage"))).toBe("auth/invalid-action-code");
  });

  test("email verification link marks the address verified", async () => {
    await h.admin.createUser({ uid: "linkVerify01", email: "verify@example.test" });
    const link = await h.admin.generateEmailVerificationLink("verify@example.test");
    expect(new URL(link).searchParams.get("mode")).toBe("verifyEmail");
    expect((await checkActionCode(getAuth(), oob(link))).operation).toBe("VERIFY_EMAIL");
    await applyActionCode(getAuth(), oob(link));
    expect((await h.admin.getUser("linkVerify01")).emailVerified).toBe(true);
  });

  test("verify-and-change link moves the account to the new address", async () => {
    await h.admin.createUser({ uid: "linkChange01", email: "before@example.test" });
    const link = await h.admin.generateVerifyAndChangeEmailLink("before@example.test", "after@example.test");
    const info = await checkActionCode(getAuth(), oob(link));
    expect(info).toEqual({ operation: "VERIFY_AND_CHANGE_EMAIL", data: { email: "after@example.test", previousEmail: "before@example.test", multiFactorInfo: null } });
    await applyActionCode(getAuth(), oob(link));
    const u = await h.admin.getUser("linkChange01");
    expect(u.email).toBe("after@example.test");
    expect(u.emailVerified).toBe(true);
    expect(await codeOf(h.admin.generateVerifyAndChangeEmailLink("after@example.test", "verify@example.test"))).toBe("auth/email-already-exists");
  });

  test("sign-in link signs in an existing user, and creates the account for a new address", async () => {
    await h.admin.createUser({ uid: "linkSignIn01", email: "signin@example.test" });
    const link = await h.admin.generateSignInWithEmailLink("signin@example.test", { url: `${APP}/finish`, handleCodeInApp: true });
    expect(new URL(link).origin + new URL(link).pathname).toBe(`${APP}/finish`);
    const cred = await signInWithEmailLink(getAuth(), "signin@example.test", link);
    expect(cred.user.uid).toBe("linkSignIn01");
    await signOut(getAuth());

    const fresh = await h.admin.generateSignInWithEmailLink("brand.new@example.test", { url: `${APP}/finish`, handleCodeInApp: true });
    expect((await checkActionCode(getAuth(), oob(fresh))).operation).toBe("EMAIL_SIGNIN");
    // Like Firebase's links: the page comes back as continueUrl, and handleCodeInApp is not required by the admin API.
    expect(new URL(fresh).searchParams.get("continueUrl")).toBe(`${APP}/finish`);
    const plain = await h.admin.generateSignInWithEmailLink("signin@example.test", { url: `${APP}/finish?a=1`, handleCodeInApp: false });
    expect(new URL(plain).searchParams.get("continueUrl")).toBe(`${APP}/finish?a=1`);
    const created = await signInWithEmailLink(getAuth(), "brand.new@example.test", fresh);
    expect(created.user.email).toBe("brand.new@example.test");
    expect(created.user.emailVerified).toBe(true);
    await signOut(getAuth());
    expect(await codeOf(h.admin.generateSignInWithEmailLink("x@example.test", {} as any))).toBe("auth/invalid-continue-uri");
  });

  test("the mailer adapter sends the auth server's emails with the default templates", async () => {
    await h.admin.createUser({ uid: "mailerUser01", email: "mailer@example.test", password: "mailer-pass-1" });
    const r = await api(h, "/request-password-reset", { body: { email: "mailer@example.test", redirectTo: `${APP}/reset` } });
    expect(r.res.status).toBe(200);
    const m = sent.find((x) => x.to === "mailer@example.test")!;
    expect(m.kind).toBe("resetPassword");
    expect(m.subject).toBe("Reset your password for Cinder Test");
    expect(m.text).toContain("mode=resetPassword");
    expect(m.html).toContain("<a href=");
  });
});

describe("session cookies", () => {
  test("a cookie from an ID token verifies, survives sign-out, and fails after revokeRefreshTokens", async () => {
    await h.admin.createUser({ uid: "cookieUser01", email: "cookie@example.test", password: "cookie-pass-1" });
    const session = (await api(h, "/sign-in/email", { body: { email: "cookie@example.test", password: "cookie-pass-1" } })).token!;
    const idToken = await idTokenFor(h, session);
    const cookie = await h.admin.createSessionCookie(idToken, { expiresIn: 60 * 60 * 1000 });
    const decoded = await h.admin.verifySessionCookie(cookie);
    expect(decoded.uid).toBe("cookieUser01");
    expect(decoded.email).toBe("cookie@example.test");
    expect(decoded.exp - decoded.iat).toBe(3600);
    expect(decoded.firebase.sign_in_provider).toBe("password");
    // Firebase's cookies keep every claim of the ID token but its timing and issuer, user_id included.
    expect((decoded as any).user_id).toBe("cookieUser01");

    // Not an ID token, and an ID token is not a session cookie.
    expect(await codeOf(h.admin.verifyIdToken(cookie))).toBe("auth/argument-error");
    expect(await codeOf(h.admin.verifySessionCookie(idToken))).toBe("auth/argument-error");
    expect(await codeOf(h.admin.verifySessionCookie(cookie.slice(0, -2) + "xx"))).toBe("auth/argument-error");

    await api(h, "/sign-out", { body: {}, token: session });
    expect((await h.admin.verifySessionCookie(cookie)).uid).toBe("cookieUser01");

    await new Promise((r) => setTimeout(r, 1100)); // tokensValidAfter has second precision
    await h.admin.revokeRefreshTokens("cookieUser01");
    expect(await codeOf(h.admin.verifySessionCookie(cookie))).toBe("auth/session-cookie-revoked");
    expect((await h.admin.verifySessionCookie(cookie, false)).uid).toBe("cookieUser01");
  });

  test("duration limits, disabled users and expiry", async () => {
    await h.admin.createUser({ uid: "cookieUser02", email: "cookie2@example.test", password: "cookie-pass-2" });
    const session = (await api(h, "/sign-in/email", { body: { email: "cookie2@example.test", password: "cookie-pass-2" } })).token!;
    const idToken = await idTokenFor(h, session);
    expect(await codeOf(h.admin.createSessionCookie(idToken, { expiresIn: 60_000 }))).toBe("auth/invalid-session-cookie-duration");
    expect(await codeOf(h.admin.createSessionCookie(idToken, { expiresIn: 15 * 24 * 3600_000 }))).toBe("auth/invalid-session-cookie-duration");
    expect(await codeOf(h.admin.createSessionCookie("not-a-token", { expiresIn: 3600_000 }))).toBe("auth/argument-error");
    const cookie = await h.admin.createSessionCookie(idToken, { expiresIn: 5 * 60 * 1000 });
    await h.admin.updateUser("cookieUser02", { disabled: true });
    expect(await codeOf(h.admin.verifySessionCookie(cookie))).toBe("auth/user-disabled");
    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    try {
      expect(await codeOf(h.admin.verifySessionCookie(cookie, false))).toBe("auth/session-cookie-expired");
    } finally {
      setSystemTime();
    }
  });
});
