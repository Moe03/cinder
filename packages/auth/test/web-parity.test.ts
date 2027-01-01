// Web SDK details that must match firebase/auth: auth/invalid-email everywhere an address goes in, providerData,
// useDeviceLanguage outside browsers, email link sign-up, getAdditionalUserInfo. Synthetic data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  configureWebAuth,
  createUserWithEmailAndPassword,
  fetchSignInMethodsForEmail,
  getAdditionalUserInfo,
  getAuth,
  sendPasswordResetEmail,
  sendSignInLinkToEmail,
  signInAnonymously,
  signInWithEmailAndPassword,
  signInWithEmailLink,
  signOut,
} from "../src/web";
import { startHarness, type Harness } from "./helpers";

let h: Harness;
let closed: Harness;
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
const LINK = { url: "http://app.test/finish", handleCodeInApp: true };

beforeAll(async () => {
  [h, closed] = await Promise.all([startHarness({ anonymous: true }), startHarness({ emailLinkSignUp: false })]);
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
});
afterAll(async () => {
  _resetAuthInstances();
  await Promise.allSettled([h?.close(), closed?.close()]);
});

describe("firebase/auth parity", () => {
  test("a badly formatted address is auth/invalid-email on every entry point", async () => {
    const auth = getAuth();
    expect(await codeOf(signInWithEmailAndPassword(auth, "bad", "pass-123456"))).toBe("auth/invalid-email");
    expect(await codeOf(createUserWithEmailAndPassword(auth, "bad", "pass-123456"))).toBe("auth/invalid-email");
    expect(await codeOf(sendPasswordResetEmail(auth, "bad"))).toBe("auth/invalid-email");
    expect(await codeOf(sendSignInLinkToEmail(auth, "bad", LINK))).toBe("auth/invalid-email");
    expect(await codeOf(fetchSignInMethodsForEmail(auth, "bad"))).toBe("auth/invalid-email");
  });

  test("providerData and getAdditionalUserInfo after a password sign-up and sign-in", async () => {
    const auth = getAuth();
    const created = await createUserWithEmailAndPassword(auth, "parity@example.test", "parity-pass-1");
    expect(created.user.providerData).toEqual([
      { uid: "parity@example.test", email: "parity@example.test", displayName: null, photoURL: null, phoneNumber: null, providerId: "password" },
    ]);
    expect(getAdditionalUserInfo(created)).toEqual({ isNewUser: true, profile: {}, providerId: "password" });
    await signOut(auth);
    const again = await signInWithEmailAndPassword(auth, "parity@example.test", "parity-pass-1");
    expect(getAdditionalUserInfo(again)).toEqual({ isNewUser: false, profile: {}, providerId: "password" });
    await signOut(auth);
    const anon = await signInAnonymously(auth);
    expect(getAdditionalUserInfo(anon)).toEqual({ isNewUser: true, profile: {}, providerId: null });
    await signOut(auth);
  });

  test("useDeviceLanguage outside a browser: the runtime locale, never undefined", () => {
    const auth = getAuth();
    auth.useDeviceLanguage();
    expect(auth.languageCode).not.toBeUndefined();
    expect(auth.languageCode).toBe(Intl.DateTimeFormat().resolvedOptions().locale || null);
  });

  test("an email link to a new address creates the account when used (Firebase behaviour)", async () => {
    const auth = getAuth();
    await sendSignInLinkToEmail(auth, "first.link@example.test", LINK);
    const sent = h.mail.links.find((l) => l.email === "first.link@example.test")!;
    expect(sent).toBeTruthy();
    const cred = await signInWithEmailLink(auth, "first.link@example.test", sent.url);
    expect(cred.user.email).toBe("first.link@example.test");
    expect(cred.user.emailVerified).toBe(true);
    expect((await h.admin.getUserByEmail("first.link@example.test")).uid).toBe(cred.user.uid);
    await signOut(auth);
  });

  test("emailLinkSignUp: false sends links to existing accounts only, with the same answer", async () => {
    _resetAuthInstances();
    configureWebAuth({ baseURL: closed.baseURL, storage: mem(), autoRefresh: false });
    await sendSignInLinkToEmail(getAuth(), "nobody.yet@example.test", LINK);
    expect(closed.mail.links).toEqual([]);
    await closed.admin.createUser({ email: "exists@example.test" });
    await sendSignInLinkToEmail(getAuth(), "exists@example.test", LINK);
    expect(closed.mail.links.map((l) => l.email)).toEqual(["exists@example.test"]);
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
  });
});
