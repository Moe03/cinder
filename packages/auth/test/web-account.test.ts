// Browser account management (firebase/auth shape) against a real auth server on a throwaway Postgres database:
// updateProfile, password reset, email verification, email change, updatePassword, reauthentication, deleteUser,
// and the app object from @cinderdb/web/app.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  applyActionCode,
  configureWebAuth,
  confirmPasswordReset,
  deleteUser,
  EmailAuthProvider,
  getAuth,
  getMultiFactorResolver,
  reauthenticateWithCredential,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithCredential,
  signInWithEmailAndPassword,
  signOut,
  updateEmail,
  updatePassword,
  updateProfile,
  verifyBeforeUpdateEmail,
  verifyPasswordResetCode,
  type Auth,
} from "../src/web";
import { api, startHarness, type Harness } from "./helpers";
import { secretFromUri, totp } from "./totp";

type Sent = { kind: string; email: string; url: string; token: string; currentEmail?: string | null };

let h: Harness;
const sent: Sent[] = [];
const map = new Map<string, string>();

beforeAll(async () => {
  h = await startHarness({
    email: {
      sendSignInLink: ({ email, url, token }) => void sent.push({ kind: "signIn", email, url, token }),
      sendOtp: () => {},
      sendResetPassword: ({ email, url, token }) => void sent.push({ kind: "reset", email, url, token }),
      sendVerificationEmail: ({ email, url, token }) => void sent.push({ kind: "verify", email, url, token }),
      sendVerifyAndChangeEmail: ({ email, currentEmail, url, token }) => void sent.push({ kind: "change", email, currentEmail, url, token }),
    },
  });
  configureWebAuth({
    baseURL: h.baseURL,
    storage: { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) },
    autoRefresh: false,
  });
});
afterAll(async () => {
  await h?.close();
});
beforeEach(async () => {
  await getAuth().signOut().catch(() => {});
  _resetAuthInstances();
});

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

let seq = 0;
async function newUser(opts: { emailVerified?: boolean } = {}) {
  const n = ++seq;
  const email = `acct-${n}@example.com`;
  const password = `acct-password-${n}`;
  const user = await h.admin.createUser({ uid: `acctUser${String(n).padStart(4, "0")}`, email, password, emailVerified: opts.emailVerified ?? false });
  return { uid: user.uid, email, password };
}

async function signIn(auth: Auth, u: { email: string; password: string }) {
  return (await signInWithEmailAndPassword(auth, u.email, u.password)).user;
}

/** Makes every session of `uid` look as if it started `minutes` ago. */
async function ageSessions(uid: string, minutes: number) {
  await h.pool.query(`update session set "createdAt" = now() - make_interval(mins => $2) where "userId" = $1`, [uid, minutes]);
}

const lastSent = (kind: string, email: string) => sent.filter((m) => m.kind === kind && m.email === email).at(-1);

describe("updateProfile", () => {
  test("sets and clears displayName and photoURL, refreshes the ID token, and rejects bad input", async () => {
    const u = await newUser();
    const auth = getAuth();
    const user = await signIn(auth, u);
    await updateProfile(user, { displayName: "  Ada Lovelace ", photoURL: "https://images.example.com/ada.png" });
    expect(user.displayName).toBe("Ada Lovelace");
    expect(user.photoURL).toBe("https://images.example.com/ada.png");
    const claims = (await user.getIdTokenResult()).claims;
    expect(claims.name).toBe("Ada Lovelace");
    expect(claims.picture).toBe("https://images.example.com/ada.png");
    expect((await h.admin.getUser(u.uid)).displayName).toBe("Ada Lovelace");

    await updateProfile(user, { photoURL: null });
    expect(user.photoURL).toBeNull();
    expect(user.displayName).toBe("Ada Lovelace");
    expect((await h.admin.getUser(u.uid)).photoURL ?? null).toBeNull();

    expect(await codeOf(updateProfile(user, { photoURL: "http://localhost/x.png" }))).toBe("auth/invalid-photo-url");
    expect(await codeOf(updateProfile(user, { displayName: "<script>" }))).toBe("auth/invalid-display-name");
    await signOut(auth);
    expect(await codeOf(updateProfile(user, { displayName: "x" }))).toBe("auth/user-token-expired");
  });
});

describe("password reset", () => {
  test("send, verify the code, confirm: the new password works, the old one and every session do not", async () => {
    const u = await newUser();
    const auth = getAuth();
    const before = await signIn(auth, u);
    const oldSession = auth.sessionToken!;
    await sendPasswordResetEmail(auth, u.email, { url: "http://app.test/after-reset" });
    const mail = lastSent("reset", u.email)!;
    const link = new URL(mail.url);
    expect(link.origin).toBe("http://app.test");
    expect(link.searchParams.get("mode")).toBe("resetPassword");
    expect(link.searchParams.get("continueUrl")).toBe("http://app.test/after-reset");
    const code = link.searchParams.get("oobCode")!;
    expect(code).toBe(mail.token);

    expect(await verifyPasswordResetCode(auth, code)).toBe(u.email);
    expect(await codeOf(verifyPasswordResetCode(auth, "not-a-code"))).toBe("auth/invalid-action-code");
    expect(await codeOf(confirmPasswordReset(auth, code, "123"))).toBe("auth/weak-password");
    await confirmPasswordReset(auth, code, "brand-new-password-1");
    expect(await codeOf(confirmPasswordReset(auth, code, "brand-new-password-2"))).toBe("auth/invalid-action-code");
    // Every session of the account ended.
    expect((await api(h, "/get-session", { token: oldSession })).json).toBeNull();
    expect(before.uid).toBe(u.uid);

    expect(await codeOf(signInWithEmailAndPassword(auth, u.email, u.password))).toBe("auth/invalid-credential");
    expect((await signInWithEmailAndPassword(auth, u.email, "brand-new-password-1")).user.uid).toBe(u.uid);
  });

  test("unknown addresses resolve without an email; bad input and foreign continue URLs are refused", async () => {
    const auth = getAuth();
    const count = sent.length;
    await sendPasswordResetEmail(auth, "nobody-here@example.com");
    expect(sent.length).toBe(count);
    expect(await codeOf(sendPasswordResetEmail(auth, "not-an-email"))).toBe("auth/invalid-email");
    const u = await newUser();
    expect(await codeOf(sendPasswordResetEmail(auth, u.email, { url: "https://evil.example/x" }))).not.toBe("no-error");
    expect(lastSent("reset", u.email)).toBeUndefined();
  });

  test("the per-address limit applies to reset emails", async () => {
    const u = await newUser();
    const auth = getAuth();
    for (let i = 0; i < 5; i++) await sendPasswordResetEmail(auth, u.email);
    expect(sent.filter((m) => m.kind === "reset" && m.email === u.email).length).toBe(3);
  });
});

describe("email verification", () => {
  test("sendEmailVerification + applyActionCode marks the address verified", async () => {
    const u = await newUser();
    const auth = getAuth();
    const user = await signIn(auth, u);
    expect(user.emailVerified).toBe(false);
    await sendEmailVerification(user, { url: "http://app.test/verified" });
    const mail = lastSent("verify", u.email)!;
    const link = new URL(mail.url);
    expect(link.searchParams.get("mode")).toBe("verifyEmail");
    expect(link.searchParams.get("continueUrl")).toBe("http://app.test/verified");
    await applyActionCode(auth, link.searchParams.get("oobCode")!);
    expect(user.emailVerified).toBe(true);
    expect((await user.getIdTokenResult(true)).claims.email_verified).toBe(true);
    // Already verified: no error, no email.
    const count = sent.length;
    await sendEmailVerification(user);
    expect(sent.length).toBe(count);
    expect(await codeOf(applyActionCode(auth, "garbage"))).toBe("auth/invalid-action-code");
  });

  test("the route refuses callers without a session", async () => {
    const u = await newUser();
    const r = await api(h, "/send-verification-email", { body: { email: u.email } });
    expect(r.res.status).toBe(401);
    expect(lastSent("verify", u.email)).toBeUndefined();
  });
});

describe("email change", () => {
  test("verifyBeforeUpdateEmail mails the new address; applying the code changes and verifies it", async () => {
    const u = await newUser();
    const auth = getAuth();
    const user = await signIn(auth, u);
    expect(await codeOf(updateEmail(user, "x@example.com"))).toBe("auth/operation-not-allowed");
    expect(await codeOf(verifyBeforeUpdateEmail(user, "bad address"))).toBe("auth/invalid-email");
    const next = `changed-${seq}@example.com`;
    await verifyBeforeUpdateEmail(user, next, { url: "http://app.test/changed" });
    const mail = lastSent("change", next)!;
    expect(mail.currentEmail).toBe(u.email);
    const link = new URL(mail.url);
    expect(link.searchParams.get("mode")).toBe("verifyAndChangeEmail");
    expect(user.email).toBe(u.email);
    await applyActionCode(auth, link.searchParams.get("oobCode")!);
    expect(user.email).toBe(next);
    expect(user.emailVerified).toBe(true);
    expect((await h.admin.getUser(u.uid)).email).toBe(next);
    // The code is bound to the old address: it does not apply twice.
    expect(await codeOf(applyActionCode(auth, link.searchParams.get("oobCode")!))).toBe("auth/invalid-action-code");
  });

  test("an address another account uses gets no email, and the answer is the same", async () => {
    const a = await newUser();
    const b = await newUser();
    const user = await signIn(getAuth(), a);
    await verifyBeforeUpdateEmail(user, b.email);
    expect(lastSent("change", b.email)).toBeUndefined();
  });

  test("needs a recent sign-in", async () => {
    const u = await newUser();
    const user = await signIn(getAuth(), u);
    await ageSessions(u.uid, 10);
    expect(await codeOf(verifyBeforeUpdateEmail(user, `late-${seq}@example.com`))).toBe("auth/requires-recent-login");
  });
});

describe("updatePassword, reauthentication and deleteUser", () => {
  test("updatePassword ends other sessions, keeps this one, and enforces the password policy", async () => {
    const u = await newUser();
    const other = await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } });
    const auth = getAuth();
    const user = await signIn(auth, u);
    expect(await codeOf(updatePassword(user, "short"))).toBe("auth/weak-password");
    await updatePassword(user, "updated-password-1");
    expect((await api(h, "/get-session", { token: other.token! })).json).toBeNull();
    expect((await api(h, "/get-session", { token: auth.sessionToken! })).json?.user?.id).toBe(u.uid);
    await signOut(auth);
    expect((await signInWithEmailAndPassword(auth, u.email, "updated-password-1")).user.uid).toBe(u.uid);
  });

  test("an old session gets auth/requires-recent-login; reauthenticateWithCredential opens the window again", async () => {
    const u = await newUser();
    const auth = getAuth();
    const user = await signIn(auth, u);
    const oldSession = auth.sessionToken!;
    await ageSessions(u.uid, 10);
    expect(await codeOf(updatePassword(user, "too-late-password"))).toBe("auth/requires-recent-login");
    expect(await codeOf(user.delete())).toBe("auth/requires-recent-login");

    expect(await codeOf(reauthenticateWithCredential(user, EmailAuthProvider.credential(u.email, "wrong-password")))).toBe("auth/invalid-credential");
    const cred = await reauthenticateWithCredential(user, EmailAuthProvider.credential(u.email, u.password));
    expect(cred.operationType).toBe("reauthenticate");
    expect(cred.user).toBe(user);
    expect(auth.currentUser).toBe(user);
    expect(auth.sessionToken).not.toBe(oldSession);
    expect((await api(h, "/get-session", { token: oldSession })).json).toBeNull();
    await updatePassword(user, "after-reauth-password");
  });

  test("reauthenticating as someone else is auth/user-mismatch and keeps the current session", async () => {
    const a = await newUser();
    const b = await newUser();
    const auth = getAuth();
    const user = await signIn(auth, a);
    const session = auth.sessionToken;
    expect(await codeOf(reauthenticateWithCredential(user, EmailAuthProvider.credential(b.email, b.password)))).toBe("auth/user-mismatch");
    expect(auth.sessionToken).toBe(session);
    expect(auth.currentUser?.uid).toBe(a.uid);
  });

  test("reauthentication with TOTP goes through the multi-factor resolver", async () => {
    const u = await newUser();
    const login = await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } });
    const enable = await api(h, "/two-factor/enable", { body: { password: u.password }, token: login.token! });
    const secret = secretFromUri(enable.json.totpURI);
    await api(h, "/two-factor/verify-totp", { body: { code: totp(secret) }, token: login.token! });
    const auth = getAuth();
    let err: any;
    try {
      await signInWithEmailAndPassword(auth, u.email, u.password);
    } catch (e) {
      err = e;
    }
    // Sign in with a code from the previous 30-second step, so the reauthentication can use the current one.
    const user = (await getMultiFactorResolver(auth, err).resolveSignIn(totp(secret, Date.now() - 30_000))).user;
    try {
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(u.email, u.password));
      err = null;
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe("auth/multi-factor-auth-required");
    const cred = await getMultiFactorResolver(auth, err).resolveSignIn(totp(secret));
    expect(cred.operationType).toBe("reauthenticate");
    expect(cred.user).toBe(user);
  });

  test("deleteUser removes the account and signs out", async () => {
    const u = await newUser();
    const auth = getAuth();
    const user = (await signInWithCredential(auth, EmailAuthProvider.credential(u.email, u.password))).user;
    const states: (string | null)[] = [];
    auth.onAuthStateChanged((x) => states.push(x?.uid ?? null));
    await auth.authStateReady();
    await deleteUser(user);
    expect(auth.currentUser).toBeNull();
    expect(states.at(-1)).toBeNull();
    expect(await codeOf(h.admin.getUser(u.uid))).toBe("auth/user-not-found");
    expect(await codeOf(signInWithEmailAndPassword(auth, u.email, u.password))).toBe("auth/invalid-credential");
    expect(EmailAuthProvider.credential("a@b.co", "secret").toJSON()).toEqual({ email: "a@b.co", providerId: "password", signInMethod: "password" });
  });
});

describe("app object from @cinderdb/web/app", () => {
  test("getAuth(app) uses options.cinder.authUrl and hands its ID token to the app; deleteApp shuts it down", async () => {
    const { initializeApp, deleteApp } = await import("../../web/src/app");
    configureWebAuth({ baseURL: "http://127.0.0.1:9" }); // unreachable: only the app's authUrl can work
    try {
      const app = initializeApp({ projectId: "demo-project", cinder: { authUrl: h.baseURL } }, "acct-app");
      const hooks = (app as any)._cinder;
      const auth = getAuth(app);
      expect(getAuth(app)).toBe(auth);
      expect(await hooks.getToken()).toBeNull();
      const u = await newUser();
      const user = await signIn(auth, u);
      const token = await hooks.getToken();
      expect(token).toBe(await user.getIdToken());
      expect((await h.admin.verifyIdToken(token)).uid).toBe(u.uid);
      await deleteApp(app);
      expect(getAuth({ name: "acct-app" })).not.toBe(auth);
    } finally {
      configureWebAuth({ baseURL: h.baseURL });
    }
  });
});
