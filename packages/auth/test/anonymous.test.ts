// Anonymous sign-in and upgrading the anonymous account (the uid stays). Synthetic data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  configureWebAuth,
  EmailAuthProvider,
  getAuth,
  linkWithCredential,
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut,
} from "../src/web";
import { startHarness, type Harness } from "./helpers";

let h: Harness;
let off: Harness;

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

beforeAll(async () => {
  [h, off] = await Promise.all([startHarness({ anonymous: true }), startHarness()]);
});
afterAll(async () => {
  _resetAuthInstances();
  await Promise.allSettled([h?.close(), off?.close()]);
});

describe("anonymous sign-in", () => {
  test("refused with auth/operation-not-allowed while the server has it off", async () => {
    _resetAuthInstances();
    configureWebAuth({ baseURL: off.baseURL, storage: mem(), autoRefresh: false });
    expect(await codeOf(signInAnonymously(getAuth()))).toBe("auth/operation-not-allowed");
  });

  test("creates an anonymous user with an anonymous ID token; a second call keeps that user", async () => {
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
    const auth = getAuth();
    const cred = await signInAnonymously(auth);
    expect(cred.user.isAnonymous).toBe(true);
    expect(cred.providerId).toBeNull();
    expect(cred.user.email).toBeNull();
    expect(cred.user.providerData).toEqual([]);
    const r = await cred.user.getIdTokenResult();
    expect(r.signInProvider).toBe("anonymous");
    expect(r.claims.provider_id).toBe("anonymous");
    const decoded = await h.admin.verifyIdToken(r.token);
    expect(decoded.uid).toBe(cred.user.uid);

    const again = await signInAnonymously(auth);
    expect(again.user.uid).toBe(cred.user.uid);
    await signOut(auth);
  });

  test("linkWithCredential upgrades the anonymous account to email/password and keeps the uid", async () => {
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
    const auth = getAuth();
    const { user } = await signInAnonymously(auth);
    const uid = user.uid;

    const linked = await linkWithCredential(user, EmailAuthProvider.credential("anon.upgrade@example.test", "upgrade-pass-1"));
    expect(linked.operationType).toBe("link");
    expect(linked.providerId).toBe("password");
    expect(linked.user.uid).toBe(uid);
    expect(linked.user.isAnonymous).toBe(false);
    expect(linked.user.email).toBe("anon.upgrade@example.test");
    expect(linked.user.providerData.map((p) => p.providerId)).toEqual(["password"]);
    expect((await linked.user.getIdTokenResult(true)).signInProvider).toBe("password");

    const record = await h.admin.getUser(uid);
    expect(record.email).toBe("anon.upgrade@example.test");
    expect(record.providerData.map((p) => p.providerId)).toEqual(["password"]);

    // A second password is refused, and so is an address another account has.
    expect(await codeOf(linkWithCredential(user, EmailAuthProvider.credential("anon.upgrade@example.test", "other-pass-2")))).toBe("auth/provider-already-linked");
    await signOut(auth);

    const back = await signInWithEmailAndPassword(auth, "anon.upgrade@example.test", "upgrade-pass-1");
    expect(back.user.uid).toBe(uid);
    expect(back.user.isAnonymous).toBe(false);
    await signOut(auth);

    const other = await signInAnonymously(auth);
    expect(other.user.uid).not.toBe(uid);
    expect(await codeOf(linkWithCredential(other.user, EmailAuthProvider.credential("anon.upgrade@example.test", "taken-pass-3")))).toBe("auth/email-already-in-use");
    await signOut(auth);
  });
});
