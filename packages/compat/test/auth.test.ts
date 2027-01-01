// Compat Auth on a local cinder auth server: v8 call shapes (observers, UserCredential, providers, persistence)
// over @cinderdb/auth/web. Error codes are Firebase's. Skipped without a local Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import * as authWeb from "@cinderdb/auth/web";
import firebase, { getModularInstance } from "../src/index";
import { startStack, type Stack } from "./stack";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

let stack: Stack;
let app: ReturnType<typeof firebase.initializeApp>;
let auth: firebase.auth.Auth;
let n = 0;
const email = () => `user${Date.now().toString(36)}${++n}@example.com`;
const PASSWORD = "auth-test-password-1";
const codeOf = (p: Promise<unknown>) => p.then(() => "ok", (e) => e?.code ?? String(e));

beforeAll(async () => {
  stack = await startStack();
  app = firebase.initializeApp(stack.config, "compat-auth");
  auth = app.auth();
}, 30000);

afterAll(async () => {
  await app?.delete().catch(() => {});
  await stack?.close();
});

describe("instance", () => {
  test("firebase.auth(app) and app.auth() are one Auth over the modular one", () => {
    expect(firebase.auth(app)).toBe(auth);
    expect(auth.app).toBe(app);
    expect(getModularInstance(auth)).toBe(authWeb.getAuth(getModularInstance(app) as never));
    expect(firebase.auth.Auth.Persistence).toEqual({ LOCAL: "local", SESSION: "session", NONE: "none" });
    expect(typeof firebase.auth.EmailAuthProvider.credential).toBe("function");
    expect(firebase.auth.EmailAuthProvider.PROVIDER_ID).toBe("password");
    expect(new firebase.auth.GoogleAuthProvider().providerId).toBe("google.com");
  });
});

describe("email and password", () => {
  test("create, sign out, sign in: v8 UserCredential shapes and a stable user wrapper", async () => {
    const e = email();
    const created = await auth.createUserWithEmailAndPassword(e, PASSWORD);
    expect(created.operationType).toBe("signIn");
    expect(created.credential).toBeNull();
    expect(created.additionalUserInfo).toEqual({ isNewUser: true, profile: null, providerId: "password" });
    expect(created.user!.email).toBe(e);
    expect(created.user).toBe(auth.currentUser);
    expect(getModularInstance(created.user!)).toBe(authWeb.getAuth(getModularInstance(app) as never).currentUser!);
    await auth.signOut();
    expect(auth.currentUser).toBeNull();
    const signedIn = await auth.signInWithEmailAndPassword(e, PASSWORD);
    expect(signedIn.additionalUserInfo!.isNewUser).toBe(false);
    expect(signedIn.user!.uid).toBe(created.user!.uid);
    expect(signedIn.user!.providerData.map((p) => p!.providerId)).toEqual(["password"]);
    expect(signedIn.user!.isAnonymous).toBe(false);
    const token = await signedIn.user!.getIdToken();
    const result = await signedIn.user!.getIdTokenResult();
    expect(result.token.split(".")).toHaveLength(3);
    expect(result.claims.sub).toBe(signedIn.user!.uid);
    expect(token.split(".")).toHaveLength(3);
    expect(signedIn.user!.toJSON()).toMatchObject({ uid: signedIn.user!.uid, email: e });
  });

  test("errors carry Firebase codes", async () => {
    const e = email();
    await auth.createUserWithEmailAndPassword(e, PASSWORD);
    await auth.signOut();
    expect(await codeOf(auth.createUserWithEmailAndPassword(e, PASSWORD))).toBe("auth/email-already-in-use");
    expect(await codeOf(auth.signInWithEmailAndPassword(e, "wrong-password-123"))).toMatch(/^auth\/(wrong-password|invalid-credential|invalid-login-credentials)$/);
    expect(await codeOf(auth.signInWithEmailAndPassword(email(), PASSWORD))).toMatch(/^auth\/(user-not-found|invalid-credential|invalid-login-credentials)$/);
    expect(await codeOf(auth.createUserWithEmailAndPassword(email(), "123"))).toBe("auth/weak-password");
  });

  test("updateProfile, updatePassword and reauthenticateWithCredential", async () => {
    const e = email();
    const { user } = await auth.createUserWithEmailAndPassword(e, PASSWORD);
    await user!.updateProfile({ displayName: "Ada", photoURL: "https://example.com/ada.png" });
    expect(auth.currentUser!.displayName).toBe("Ada");
    await user!.reload();
    expect(user!.displayName).toBe("Ada");
    expect(user!.photoURL).toBe("https://example.com/ada.png");
    const cred = firebase.auth.EmailAuthProvider.credential(e, PASSWORD);
    const re = await user!.reauthenticateWithCredential(cred);
    expect(re.operationType).toBe("reauthenticate");
    expect(re.user).toBe(user);
    await user!.updatePassword("auth-test-password-2");
    await auth.signOut();
    expect(await codeOf(auth.signInWithEmailAndPassword(e, PASSWORD))).not.toBe("ok");
    const viaCred = await auth.signInWithCredential(firebase.auth.EmailAuthProvider.credential(e, "auth-test-password-2"));
    expect(viaCred.user!.uid).toBe(user!.uid);
  });

  test("password reset: sendPasswordResetEmail, verifyPasswordResetCode, confirmPasswordReset", async () => {
    const e = email();
    await auth.createUserWithEmailAndPassword(e, PASSWORD);
    await auth.signOut();
    const before = stack.mail.actions.length;
    await auth.sendPasswordResetEmail(e);
    const mail = stack.mail.actions.slice(before).find((m) => m.kind === "resetPassword" && m.email === e)!;
    expect(mail).toBeDefined();
    const code = new URL(mail.url).searchParams.get("oobCode")!;
    expect(await auth.verifyPasswordResetCode(code)).toBe(e);
    await auth.confirmPasswordReset(code, "auth-reset-password-3");
    const signedIn = await auth.signInWithEmailAndPassword(e, "auth-reset-password-3");
    expect(signedIn.user!.email).toBe(e);
    await auth.signOut();
  });

  test("sendEmailVerification and applyActionCode mark the email verified", async () => {
    const e = email();
    const { user } = await auth.createUserWithEmailAndPassword(e, PASSWORD);
    expect(user!.emailVerified).toBe(false);
    const before = stack.mail.actions.length;
    await user!.sendEmailVerification();
    const mail = stack.mail.actions.slice(before).find((m) => m.kind === "verifyEmail" && m.email === e)!;
    await auth.applyActionCode(new URL(mail.url).searchParams.get("oobCode")!);
    await user!.reload();
    expect(user!.emailVerified).toBe(true);
  });

  test("user.delete() removes the account", async () => {
    const e = email();
    const { user } = await auth.createUserWithEmailAndPassword(e, PASSWORD);
    await user!.delete();
    expect(auth.currentUser).toBeNull();
    expect(await codeOf(auth.signInWithEmailAndPassword(e, PASSWORD))).not.toBe("ok");
  });
});

describe("other sign-in methods", () => {
  test("signInWithCustomToken redeems an admin custom token with its claims", async () => {
    const uid = `custom-${Date.now().toString(36)}`;
    const token = await stack.admin.createCustomToken(uid, { role: "editor" });
    const cred = await auth.signInWithCustomToken(token);
    expect(cred.user!.uid).toBe(uid);
    expect(cred.operationType).toBe("signIn");
    expect((await cred.user!.getIdTokenResult()).claims.role).toBe("editor");
    await auth.signOut();
  });

  test("email link: sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink", async () => {
    const e = email();
    // No account yet: as in Firebase, the link creates it.
    const before = stack.mail.links.length;
    await auth.sendSignInLinkToEmail(e, { url: "https://app.example.com/finish", handleCodeInApp: true });
    const link = stack.mail.links.slice(before).find((m) => m.email === e)!.url;
    expect(auth.isSignInWithEmailLink(link)).toBe(true);
    expect(auth.isSignInWithEmailLink("https://app.example.com/finish")).toBe(false);
    const cred = await auth.signInWithEmailLink(e, link);
    expect(cred.user!.email).toBe(e);
    expect(cred.user!.emailVerified).toBe(true);
    expect(cred.additionalUserInfo!.isNewUser).toBe(true);
    await auth.signOut();
  });

  test("signInAnonymously, then linkWithCredential upgrades the same uid to email and password", async () => {
    const anon = await auth.signInAnonymously();
    expect(anon.user!.isAnonymous).toBe(true);
    expect(anon.user!.email).toBeNull();
    expect(anon.additionalUserInfo!.isNewUser).toBe(true);
    expect(anon.operationType).toBe("signIn");
    const e = email();
    const linked = await anon.user!.linkWithCredential(firebase.auth.EmailAuthProvider.credential(e, PASSWORD));
    expect(linked.operationType).toBe("link");
    expect(linked.user!.uid).toBe(anon.user!.uid);
    expect(linked.user).toBe(auth.currentUser);
    expect(auth.currentUser!.isAnonymous).toBe(false);
    expect(auth.currentUser!.email).toBe(e);
    await auth.signOut();
    expect((await auth.signInWithEmailAndPassword(e, PASSWORD)).user!.uid).toBe(anon.user!.uid);
    await auth.signOut();
  });

  test("fetchSignInMethodsForEmail and checkActionCode", async () => {
    const e = email();
    await auth.createUserWithEmailAndPassword(e, PASSWORD);
    await auth.signOut();
    // Email enumeration protection is on by default (as for Firebase projects since 2023): [] for every address.
    expect(await auth.fetchSignInMethodsForEmail(e)).toEqual([]);
    expect(await auth.fetchSignInMethodsForEmail(email())).toEqual([]);
    const before = stack.mail.actions.length;
    await auth.sendPasswordResetEmail(e);
    const mail = stack.mail.actions.slice(before).find((m) => m.kind === "resetPassword" && m.email === e)!;
    const info = await auth.checkActionCode(new URL(mail.url).searchParams.get("oobCode")!);
    expect(info.operation).toBe("PASSWORD_RESET");
    expect(info.data.email).toBe(e);
    expect(await codeOf(auth.checkActionCode("not-a-real-code"))).toMatch(/^auth\/(invalid-action-code|expired-action-code)$/);
  });

  test("phone: signInWithPhoneNumber with a v8 verifier object; confirm() resolves a v8 UserCredential", async () => {
    const phone = `+1555${String(Date.now()).slice(-7)}`;
    const verifier = { type: "recaptcha", verify: async () => "test-token" };
    const before = stack.mail.sms.length;
    const confirmation = await auth.signInWithPhoneNumber(phone, verifier);
    expect(typeof confirmation.verificationId).toBe("string");
    const sms = stack.mail.sms.slice(before).find((m) => m.phoneNumber === phone)!;
    expect(await codeOf(confirmation.confirm("000000"))).toBe("auth/invalid-verification-code");
    const cred = await confirmation.confirm(sms.code);
    expect(cred.user!.phoneNumber).toBe(phone);
    expect(cred.user).toBe(auth.currentUser);
    expect(cred.additionalUserInfo!.isNewUser).toBe(true);
    await auth.signOut();
    // The same number through PhoneAuthProvider and signInWithCredential, as v8 code also does it.
    const provider = new firebase.auth.PhoneAuthProvider(auth);
    expect(provider.providerId).toBe("phone");
    const n = stack.mail.sms.length;
    const verificationId = await provider.verifyPhoneNumber(phone, verifier);
    const code = stack.mail.sms.slice(n).find((m) => m.phoneNumber === phone)!.code;
    const again = await auth.signInWithCredential(firebase.auth.PhoneAuthProvider.credential(verificationId, code));
    expect(again.user!.uid).toBe(cred.user!.uid);
    expect(again.user!.providerData.map((p) => p!.providerId)).toContain("phone");
    await auth.signOut();
  });

  test("v8 constructors: PhoneAuthProvider() takes the compat Auth, RecaptchaVerifier(container, params, app)", () => {
    expect(new firebase.auth.PhoneAuthProvider(auth)).toBeInstanceOf(firebase.auth.PhoneAuthProvider);
    expect(firebase.auth.PhoneAuthProvider.PROVIDER_ID).toBe("phone");
    const v = new firebase.auth.RecaptchaVerifier("recaptcha-container", { size: "invisible" }, app);
    expect(v.type).toBe("recaptcha");
    v.clear();
  });

  test("getRedirectResult without a pending redirect resolves with no user", async () => {
    expect(await auth.getRedirectResult()).toMatchObject({ user: null, credential: null });
  });

  test("signInWithPopup outside a browser: auth/operation-not-supported-in-this-environment", async () => {
    expect(await codeOf(auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()))).toBe("auth/operation-not-supported-in-this-environment");
  });
});

describe("observers and settings", () => {
  test("onAuthStateChanged and onIdTokenChanged, with functions and with observers", async () => {
    const fnSeen: Array<string | null> = [];
    const obsSeen: Array<string | null> = [];
    const tokenSeen: Array<string | null> = [];
    const off1 = auth.onAuthStateChanged((u) => fnSeen.push(u?.email ?? null));
    const off2 = auth.onAuthStateChanged({ next: (u) => obsSeen.push(u?.email ?? null), error: () => {}, complete: () => {} });
    const off3 = auth.onIdTokenChanged((u) => tokenSeen.push(u?.email ?? null));
    await new Promise((r) => setTimeout(r, 20));
    const e = email();
    const { user } = await auth.createUserWithEmailAndPassword(e, PASSWORD);
    await new Promise((r) => setTimeout(r, 1100)); // a token minted in the same second can be byte-identical
    await user!.getIdToken(true);
    await auth.signOut();
    await new Promise((r) => setTimeout(r, 20));
    off1();
    off2();
    off3();
    await auth.signInWithEmailAndPassword(e, PASSWORD);
    await auth.signOut();
    expect(fnSeen).toEqual([null, e, null]);
    expect(obsSeen).toEqual([null, e, null]);
    expect(tokenSeen[0]).toBeNull();
    expect(tokenSeen.filter((x) => x === e).length).toBeGreaterThanOrEqual(2); // sign-in, then the forced refresh
    expect(tokenSeen.at(-1)).toBeNull();
  });

  test("the observed user is the same wrapper as currentUser", async () => {
    let observed: firebase.User | null = null;
    const off = auth.onAuthStateChanged((u) => {
      if (u) observed = u;
    });
    await auth.createUserWithEmailAndPassword(email(), PASSWORD);
    await new Promise((r) => setTimeout(r, 20));
    off();
    expect(observed as firebase.User | null).toBe(auth.currentUser);
    await auth.signOut();
  });

  test("useEmulator(url) points the Auth at a local Cinder auth server, as connectAuthEmulator", async () => {
    const dead = { ...stack.config, cinder: { ...stack.config.cinder, authUrl: "http://127.0.0.1:9" } };
    const other = firebase.initializeApp(dead, "compat-auth-emu");
    try {
      const a = other.auth();
      a.useEmulator(stack.emulators.auth);
      const e = email();
      expect((await a.createUserWithEmailAndPassword(e, PASSWORD)).user!.email).toBe(e);
      expect(() => a.useEmulator("not a url")).toThrow(expect.objectContaining({ code: "auth/invalid-emulator-scheme" }));
    } finally {
      await other.delete();
    }
  });

  test("setPersistence takes the v8 strings and rejects others with auth/invalid-persistence-type", async () => {
    await auth.setPersistence(firebase.auth.Auth.Persistence.NONE);
    await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
    expect(await codeOf(auth.setPersistence("bogus" as never))).toBe("auth/invalid-persistence-type");
  });

  test("languageCode, useDeviceLanguage, tenantId and settings", () => {
    auth.languageCode = "fr";
    expect(auth.languageCode).toBe("fr");
    auth.useDeviceLanguage();
    expect(auth.languageCode === null || typeof auth.languageCode === "string").toBe(true);
    expect(auth.tenantId).toBeNull();
    expect(typeof auth.settings.appVerificationDisabledForTesting).toBe("boolean");
  });
});
