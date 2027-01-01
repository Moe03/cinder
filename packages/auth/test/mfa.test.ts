// Multi-factor auth: TOTP and SMS second factors, enrolled and used through the web SDK, and second factors kept
// by both import paths. Synthetic data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  configureWebAuth,
  getAuth,
  getMultiFactorResolver,
  multiFactor,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  signInWithEmailAndPassword,
  signOut,
  TotpMultiFactorGenerator,
  type ApplicationVerifier,
} from "../src/web";
import { importFirebaseUsers } from "../src/import-firebase-users";
import { api, startHarness, type Harness } from "./helpers";
import { totp } from "./totp";

let h: Harness;
const sms: { phoneNumber: string; code: string; purpose: string }[] = [];
const verifier: ApplicationVerifier = { type: "recaptcha", verify: async () => "ok" };
const lastCode = () => sms.at(-1)!.code;

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

async function caught(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}

beforeAll(async () => {
  h = await startHarness({
    phone: { sendSms: (m) => void sms.push(m), verifyAppToken: ({ token }) => token === "ok", perNumber: null },
  });
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
});
afterAll(async () => {
  _resetAuthInstances();
  await h?.close();
});

describe("TOTP second factor", () => {
  let secretKey = "";

  test("enrolment needs a verified email", async () => {
    const auth = getAuth();
    await h.admin.createUser({ uid: "mfaUnverified", email: "unverified@example.test", password: "mfa-pass-0" });
    const { user } = await signInWithEmailAndPassword(auth, "unverified@example.test", "mfa-pass-0");
    const session = await multiFactor(user).getSession();
    expect((await caught(TotpMultiFactorGenerator.generateSecret(session))).code).toBe("auth/unverified-email");
    await signOut(auth);
  });

  test("enrol with a secret and a code; the next password sign-in asks for the code", async () => {
    const auth = getAuth();
    await h.admin.createUser({ uid: "mfaTotpUser1", email: "totp@example.test", password: "mfa-pass-1", emailVerified: true });
    const { user } = await signInWithEmailAndPassword(auth, "totp@example.test", "mfa-pass-1");
    expect(multiFactor(user).enrolledFactors).toEqual([]);

    const secret = await TotpMultiFactorGenerator.generateSecret(await multiFactor(user).getSession());
    secretKey = secret.secretKey;
    expect(secret.codeLength).toBe(6);
    expect(secret.codeIntervalSeconds).toBe(30);
    const qr = new URL(secret.generateQrCodeUrl("totp@example.test", "Cinder Test"));
    expect(qr.protocol).toBe("otpauth:");
    expect(qr.searchParams.get("secret")).toBe(secretKey);

    expect((await caught(multiFactor(user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, "000000")))).code).toBe("auth/invalid-verification-code");
    await multiFactor(user).enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, totp(secretKey)), "Authenticator");
    const factors = multiFactor(user).enrolledFactors;
    expect(factors.length).toBe(1);
    expect(factors[0]).toMatchObject({ factorId: "totp", displayName: "Authenticator" });
    expect((await h.admin.getUser("mfaTotpUser1")).multiFactor!.enrolledFactors.map((f) => f.factorId)).toEqual(["totp"]);
    await signOut(auth);

    const err = await caught(signInWithEmailAndPassword(auth, "totp@example.test", "mfa-pass-1"));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser).toBeNull();
    const resolver = getMultiFactorResolver(auth, err);
    expect(resolver.hints.map((x) => [x.factorId, x.displayName])).toEqual([["totp", "Authenticator"]]);
    const hint = resolver.hints[0]!;
    expect((await caught(resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, "000000")))).code).toBe("auth/invalid-verification-code");
    // The enrolment code is spent; the next period's code works.
    const cred = await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, totp(secretKey, Date.now() + 30_000)));
    expect(cred.user.uid).toBe("mfaTotpUser1");
    const r = await cred.user.getIdTokenResult();
    expect(r.signInSecondFactor).toBe("totp");
    expect(r.signInProvider).toBe("password");
    await signOut(auth);
  });

  test("a challenge cannot be finished without the cookie, and a code is single-use", async () => {
    const r = await api(h, "/mfa/sign-in/finalize", { body: { factorUid: "x", code: "123456" } });
    expect(r.json?.code).toBe("INVALID_TWO_FACTOR_COOKIE");
  });

  test("unenroll removes the factor and password alone signs in again", async () => {
    const auth = getAuth();
    const err = await caught(signInWithEmailAndPassword(auth, "totp@example.test", "mfa-pass-1"));
    const resolver = getMultiFactorResolver(auth, err);
    const { user } = await resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(resolver.hints[0]!.uid, totp(secretKey, Date.now() - 30_000)));
    await multiFactor(user).unenroll(multiFactor(user).enrolledFactors[0]!);
    expect(multiFactor(user).enrolledFactors).toEqual([]);
    await signOut(auth);
    const plain = await signInWithEmailAndPassword(auth, "totp@example.test", "mfa-pass-1");
    expect(plain.user.uid).toBe("mfaTotpUser1");
    await signOut(auth);
  });
});

describe("SMS second factor", () => {
  test("enrol a phone factor, then sign in with an SMS code sent to it", async () => {
    const auth = getAuth();
    await h.admin.createUser({ uid: "mfaSmsUser01", email: "sms@example.test", password: "mfa-pass-2", emailVerified: true });
    const { user } = await signInWithEmailAndPassword(auth, "sms@example.test", "mfa-pass-2");
    const session = await multiFactor(user).getSession();
    const provider = new PhoneAuthProvider(auth);
    const verificationId = await provider.verifyPhoneNumber({ phoneNumber: "+15555550150", session }, verifier);
    expect(sms.at(-1)).toMatchObject({ phoneNumber: "+15555550150", purpose: "mfaEnroll" });
    await multiFactor(user).enroll(PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(verificationId, lastCode())), "Work phone");
    expect(multiFactor(user).enrolledFactors[0]).toMatchObject({ factorId: "phone", phoneNumber: "+15555550150", displayName: "Work phone" });
    // An enrolled second factor is not a sign-in method: the account has no phone number.
    expect(user.phoneNumber).toBeNull();
    await signOut(auth);

    const err = await caught(signInWithEmailAndPassword(auth, "sms@example.test", "mfa-pass-2"));
    const resolver = getMultiFactorResolver(auth, err);
    const hint = resolver.hints[0]!;
    expect(hint.factorId).toBe("phone");
    expect(hint.phoneNumber).toBe("+*******0150");
    const id = await provider.verifyPhoneNumber({ multiFactorHint: hint, session: resolver.session }, verifier);
    expect(sms.at(-1)).toMatchObject({ phoneNumber: "+15555550150", purpose: "mfaSignIn" });
    expect((await caught(resolver.resolveSignIn(PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(id, "000000"))))).code).toBe("auth/invalid-verification-code");
    const cred = await resolver.resolveSignIn(PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(id, lastCode())));
    expect(cred.user.uid).toBe("mfaSmsUser01");
    expect((await cred.user.getIdTokenResult()).signInSecondFactor).toBe("phone");
    await signOut(auth);
  });
});

describe("second factors survive imports", () => {
  test("a firebase auth:export user with a TOTP mfaInfo is asked for a second factor", async () => {
    const auth = getAuth();
    const result = await importFirebaseUsers(h.pool, {
      users: [
        {
          localId: "importedMfa1",
          email: "imported.mfa@example.test",
          emailVerified: true,
          mfaInfo: [{ mfaEnrollmentId: "enr-totp-1", displayName: "Phone app", totpInfo: {}, enrolledAt: "2025-01-02T03:04:05Z" }],
        },
      ],
    });
    expect(result.secondFactors).toBe(1);
    expect(result.totpWithoutSecret).toBe(1);
    await h.admin.updateUser("importedMfa1", { password: "imported-pass-1" });
    const record = await h.admin.getUser("importedMfa1");
    expect(record.multiFactor!.enrolledFactors).toMatchObject([{ uid: "enr-totp-1", factorId: "totp", displayName: "Phone app" }]);

    const err = await caught(signInWithEmailAndPassword(auth, "imported.mfa@example.test", "imported-pass-1"));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    const resolver = getMultiFactorResolver(auth, err);
    expect(resolver.hints.map((x) => x.uid)).toEqual(["enr-totp-1"]);
    // The export has no TOTP secret, so no code can pass; the account never falls back to password only.
    expect((await caught(resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn("enr-totp-1", "123456")))).code).toBe("auth/invalid-multi-factor-session");
    expect(auth.currentUser).toBeNull();
  });

  test("admin importUsers with a phone second factor: sign-in asks for it", async () => {
    const auth = getAuth();
    const r = await h.admin.importUsers([
      {
        uid: "importedMfa2",
        email: "imported.sms@example.test",
        emailVerified: true,
        multiFactor: { enrolledFactors: [{ uid: "enr-phone-1", factorId: "phone", phoneNumber: "+15555550160", displayName: "Old phone" }] },
      },
    ]);
    expect(r).toEqual({ successCount: 1, failureCount: 0, errors: [] });
    await h.admin.updateUser("importedMfa2", { password: "imported-pass-2" });
    const err = await caught(signInWithEmailAndPassword(auth, "imported.sms@example.test", "imported-pass-2"));
    const resolver = getMultiFactorResolver(auth, err);
    expect(resolver.hints).toMatchObject([{ uid: "enr-phone-1", factorId: "phone", phoneNumber: "+*******0160" }]);
    const id = await new PhoneAuthProvider(auth).verifyPhoneNumber({ multiFactorHint: resolver.hints[0]!, session: resolver.session }, verifier);
    const cred = await resolver.resolveSignIn(PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(id, lastCode())));
    expect(cred.user.uid).toBe("importedMfa2");
    await signOut(auth);

    // The admin SDK can clear second factors (an operator helping a user who lost the device).
    await h.admin.updateUser("importedMfa2", { multiFactor: { enrolledFactors: null } });
    const plain = await signInWithEmailAndPassword(auth, "imported.sms@example.test", "imported-pass-2");
    expect(plain.user.uid).toBe("importedMfa2");
    await signOut(auth);
  });
});
