// Phone sign-in with a fake SMS sender and a fake app verifier, linking and unlinking. Synthetic numbers only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  configureWebAuth,
  EmailAuthProvider,
  fetchSignInMethodsForEmail,
  getAuth,
  linkWithCredential,
  linkWithPhoneNumber,
  PhoneAuthProvider,
  reauthenticateWithPhoneNumber,
  signInWithEmailAndPassword,
  signInWithPhoneNumber,
  signOut,
  unlink,
  updatePhoneNumber,
  type ApplicationVerifier,
} from "../src/web";
import { createPhoneCodes, recaptchaVerifier } from "../src/phone";
import { startHarness, type Harness } from "./helpers";

let h: Harness;
const sms: { phoneNumber: string; code: string; purpose: string }[] = [];
const GOOD_TOKEN = "app-check-ok";
const verifier: ApplicationVerifier = { type: "recaptcha", verify: async () => GOOD_TOKEN };
const badVerifier: ApplicationVerifier = { type: "recaptcha", verify: async () => "forged" };
const lastCode = (phone: string) => [...sms].reverse().find((s) => s.phoneNumber === phone)!.code;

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
  h = await startHarness({
    emailEnumerationProtection: false,
    phone: {
      sendSms: ({ phoneNumber, code, purpose }) => void sms.push({ phoneNumber, code, purpose }),
      verifyAppToken: ({ token }) => token === GOOD_TOKEN,
      testNumbers: { "+15555550199": "123456" },
      perNumber: { shortWindowMs: 60_000, shortMax: 3, dayMax: 10 },
    },
  });
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
});
afterAll(async () => {
  _resetAuthInstances();
  await h?.close();
});

describe("phone sign-in", () => {
  test("SMS code signs in (new account), the same number signs into the same account again", async () => {
    const auth = getAuth();
    const confirmation = await signInWithPhoneNumber(auth, "+15555550101", verifier);
    expect(sms.at(-1)).toMatchObject({ phoneNumber: "+15555550101", purpose: "signIn" });
    expect(lastCode("+15555550101")).toMatch(/^\d{6}$/);
    expect(await codeOf(confirmation.confirm("000000"))).toBe("auth/invalid-verification-code");
    const cred = await confirmation.confirm(lastCode("+15555550101"));
    expect(cred.user.phoneNumber).toBe("+15555550101");
    expect(cred.providerId).toBe("phone");
    expect(cred.user.providerData).toEqual([{ uid: "+15555550101", email: null, displayName: null, photoURL: null, phoneNumber: "+15555550101", providerId: "phone" }]);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("phone");
    // A used code is spent.
    expect(await codeOf(confirmation.confirm(lastCode("+15555550101")))).toBe("auth/code-expired");
    const uid = cred.user.uid;
    await signOut(auth);

    const again = await signInWithPhoneNumber(auth, "+1 (555) 555-0101", verifier);
    const second = await again.confirm(lastCode("+15555550101"));
    expect(second.user.uid).toBe(uid);
    expect((await h.admin.getUserByPhoneNumber("+15555550101")).uid).toBe(uid);
    expect((await h.admin.getUserByProviderUid("phone", "+15555550101")).uid).toBe(uid);
    await signOut(auth);
  });

  test("app verification and number checks", async () => {
    const auth = getAuth();
    expect(await codeOf(signInWithPhoneNumber(auth, "+15555550102"))).toBe("auth/missing-app-credential");
    expect(await codeOf(signInWithPhoneNumber(auth, "+15555550102", badVerifier))).toBe("auth/invalid-app-credential");
    expect(await codeOf(signInWithPhoneNumber(auth, "5550102", verifier))).toBe("auth/invalid-phone-number");
    expect(await codeOf(signInWithPhoneNumber(auth, "", verifier))).toBe("auth/missing-phone-number");
    expect(sms.filter((s) => s.phoneNumber === "+15555550102")).toEqual([]);
  });

  test("per-number limit, and five wrong codes end a verification id", async () => {
    const auth = getAuth();
    const phone = "+15555550103";
    const first = await signInWithPhoneNumber(auth, phone, verifier);
    await signInWithPhoneNumber(auth, phone, verifier);
    await signInWithPhoneNumber(auth, phone, verifier);
    expect(await codeOf(signInWithPhoneNumber(auth, phone, verifier))).toBe("auth/too-many-requests");
    expect(sms.filter((s) => s.phoneNumber === phone).length).toBe(3);
    for (let i = 0; i < 5; i++) expect(await codeOf(first.confirm("99999" + i))).toBe("auth/invalid-verification-code");
    expect(await codeOf(first.confirm(sms.find((s) => s.phoneNumber === phone)!.code))).toBe("auth/code-expired");
  });

  test("test numbers use their fixed code and send nothing", async () => {
    const auth = getAuth();
    const before = sms.length;
    const c = await signInWithPhoneNumber(auth, "+15555550199");
    const cred = await c.confirm("123456");
    expect(cred.user.phoneNumber).toBe("+15555550199");
    expect(sms.length).toBe(before);
    await signOut(auth);
  });

  test("a code from one process works in another: codes live in Postgres", async () => {
    const codes = createPhoneCodes(h.pool, { sendSms: (m) => void sms.push(m), appVerification: false, perNumber: null }, "cinder_email_link_send");
    const id = await codes.send({ phone: "+15555550104", purpose: "signIn", ip: null });
    const cred = await signInWithCredentialFromId(id, lastCode("+15555550104"));
    expect(cred.user.phoneNumber).toBe("+15555550104");
    await signOut(getAuth());
  });
});

async function signInWithCredentialFromId(verificationId: string, code: string) {
  const { signInWithCredential } = await import("../src/web");
  return signInWithCredential(getAuth(), PhoneAuthProvider.credential(verificationId, code));
}

describe("linking and unlinking", () => {
  test("link a phone number to a password account, reauthenticate with it, unlink it", async () => {
    const auth = getAuth();
    await h.admin.createUser({ uid: "linkUser0001", email: "link@example.test", password: "link-pass-1", emailVerified: true });
    const { user } = await signInWithEmailAndPassword(auth, "link@example.test", "link-pass-1");

    const c = await linkWithPhoneNumber(user, "+15555550110", verifier);
    expect(sms.at(-1)!.purpose).toBe("link");
    const linked = await c.confirm(lastCode("+15555550110"));
    expect(linked.operationType).toBe("link");
    expect(linked.user.uid).toBe("linkUser0001");
    expect(user.phoneNumber).toBe("+15555550110");
    expect(user.providerData.map((p) => p.providerId).sort()).toEqual(["password", "phone"]);

    const re = await reauthenticateWithPhoneNumber(user, "+15555550110", verifier);
    const reCred = await re.confirm(lastCode("+15555550110"));
    expect(reCred.operationType).toBe("reauthenticate");
    expect(reCred.user).toBe(user);
    expect((await user.getIdTokenResult()).signInProvider).toBe("phone");

    // The number belongs to this account now: another account cannot take it.
    await h.admin.createUser({ uid: "linkUser0002", email: "link2@example.test", password: "link-pass-2" });
    await signOut(auth);
    const other = await signInWithEmailAndPassword(auth, "link2@example.test", "link-pass-2");
    const steal = await linkWithPhoneNumber(other.user, "+15555550110", verifier);
    expect(await codeOf(steal.confirm(lastCode("+15555550110")))).toBe("auth/credential-already-in-use");
    expect(await codeOf(h.admin.updateUser("linkUser0002", { phoneNumber: "+15555550110" }))).toBe("auth/phone-number-already-exists");

    // updatePhoneNumber moves this account to a new number.
    const id = await new PhoneAuthProvider(auth).verifyPhoneNumber("+15555550111", verifier);
    await updatePhoneNumber(other.user, PhoneAuthProvider.credential(id, lastCode("+15555550111")));
    expect(other.user.phoneNumber).toBe("+15555550111");
    await signOut(auth);

    const back = await signInWithEmailAndPassword(auth, "link@example.test", "link-pass-1");
    expect(await codeOf(unlink(back.user, "google.com"))).toBe("auth/no-such-provider");
    await unlink(back.user, "phone");
    expect(back.user.phoneNumber).toBeNull();
    expect(back.user.providerData.map((p) => p.providerId)).toEqual(["password"]);
    await signOut(auth);
  });

  test("fetchSignInMethodsForEmail lists methods when enumeration protection is off", async () => {
    const auth = getAuth();
    expect(await fetchSignInMethodsForEmail(auth, "link@example.test")).toEqual(["password"]);
    expect(await fetchSignInMethodsForEmail(auth, "nobody@example.test")).toEqual([]);
    expect(await codeOf(fetchSignInMethodsForEmail(auth, "not-an-email"))).toBe("auth/invalid-email");
  });

  test("a phone account links email/password and keeps its uid", async () => {
    const auth = getAuth();
    const c = await signInWithPhoneNumber(auth, "+15555550120", verifier);
    const { user } = await c.confirm(lastCode("+15555550120"));
    const uid = user.uid;
    await linkWithCredential(user, EmailAuthProvider.credential("phone.first@example.test", "phone-first-1"));
    expect(user.uid).toBe(uid);
    expect(user.providerData.map((p) => p.providerId).sort()).toEqual(["password", "phone"]);
    await signOut(auth);
  });
});

describe("recaptchaVerifier", () => {
  test("asks siteverify and checks success, score and hostname", async () => {
    const sent: URLSearchParams[] = [];
    let reply: Record<string, unknown> = {};
    const fetch = (async (_url: string, init: any) => {
      sent.push(new URLSearchParams(String(init.body)));
      return Response.json(reply);
    }) as unknown as typeof globalThis.fetch;
    const verify = recaptchaVerifier({ secretKey: "rc-secret", minScore: 0.5, hostnames: ["app.test"], fetch });
    const ask = () => verify({ token: "tok", phoneNumber: "+15555550100", ip: "203.0.113.9" });
    reply = { success: true, score: 0.9, hostname: "app.test" };
    expect(await ask()).toBe(true);
    expect(Object.fromEntries(sent[0]!)).toEqual({ secret: "rc-secret", response: "tok", remoteip: "203.0.113.9" });
    reply = { success: false };
    expect(await ask()).toBe(false);
    reply = { success: true, score: 0.1, hostname: "app.test" };
    expect(await ask()).toBe(false);
    reply = { success: true, score: 0.9, hostname: "evil.test" };
    expect(await ask()).toBe(false);
    reply = { success: true, score: 0.9 };
    expect(await ask()).toBe(false);
    const broken = recaptchaVerifier({ secretKey: "rc-secret", fetch: (async () => { throw new Error("down"); }) as any });
    expect(await broken({ token: "tok", phoneNumber: "+15555550100", ip: null })).toBe(false);
  });
});
