// Second factors over the Identity Toolkit wire, driven by the official firebase/auth SDK (Node build): every first
// factor of a user with an enrolled factor answers with mfaPendingCredential and no tokens, and the SDK's own
// getMultiFactorResolver finishes it with TOTP or SMS. Firebase's js-sdk TOTP suite skips itself in emulator mode,
// so this is where Cinder runs it. The Node build has no phone classes (they need reCAPTCHA), so for SMS the
// mfaSignIn:start and finalize requests the browser build sends go over REST, inside the official resolver. Firebase behaviour cited from the
// Auth emulator source (firebase-tools 15.11.0, emulator/auth/operations.js). Skips without Postgres. Synthetic
// data only.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { createHmac, generateKeyPairSync, sign, verify } from "node:crypto";
import { pgGate } from "@cinderdb/core/testing";
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import * as fa from "firebase/auth";
import { createAuthEmulatorStore } from "../identity-emulator";
import { startAuthCinder, type AuthCinder } from "./auth-harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const PROJECT = "demo-wire";

let emu: AuthCinder;
let plain: AuthCinder;
const store = createAuthEmulatorStore();
const sms: { phoneNumber: string; code: string }[] = [];
const apps: FirebaseApp[] = [];
const rnd = () => Math.random().toString(36).slice(2, 10);
let phoneSeq = 0;
const nextPhone = () => `+1555020${String(1000 + phoneSeq++)}`;
const codeFor = (phone: string) => [...sms].reverse().find((m) => m.phoneNumber === phone)!.code;
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());

// Google ID tokens for the non-emulator instance (google.verifyIdToken checks this key).
const idp = generateKeyPairSync("rsa", { modulusLength: 2048 });
function googleToken(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString("base64url");
  const b = Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "test-client", iat: now, exp: now + 600, email_verified: true, ...claims })).toString("base64url");
  return `${h}.${b}.${sign("RSA-SHA256", Buffer.from(`${h}.${b}`), idp.privateKey).toString("base64url")}`;
}
function verifyGoogle(token: string): any | null {
  const [h, b, s] = token.split(".");
  if (!s || !verify("RSA-SHA256", Buffer.from(`${h}.${b}`), idp.publicKey, Buffer.from(s, "base64url"))) return null;
  const c = JSON.parse(Buffer.from(b!, "base64url").toString());
  return c.aud === "test-client" && c.exp > Date.now() / 1000 ? c : null;
}

beforeAll(async () => {
  const sendSms = (m: any) => {
    sms.push(m);
    return store.sendSms(m);
  };
  const [a, b] = await Promise.allSettled([
    startAuthCinder(
      {},
      {
        emulator: true,
        anonymous: true,
        emailEnumerationProtection: false,
        email: store.email,
        phone: { sendSms, appVerification: false, perNumber: null },
        trustedOrigins: ["http://localhost"],
        emailLinkOrigins: ["http://localhost"],
      },
      { emulator: store }
    ),
    startAuthCinder(
      {},
      {
        anonymous: true,
        phone: { sendSms: (m: any) => void sms.push(m), appVerification: false, perNumber: null },
        google: {
          clientId: "test-client",
          clientSecret: "test-secret",
          verifyIdToken: async (t: string) => !!verifyGoogle(t),
          getUserInfo: async (t: any) => {
            const c = verifyGoogle(t.idToken);
            return c ? { user: { id: c.sub, email: c.email, name: c.name ?? "", emailVerified: true }, data: c } : null;
          },
        },
      } as any
    ),
  ]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  emu = a.value;
  plain = b.value;
});
afterAll(async () => {
  await Promise.allSettled(apps.map((x) => deleteApp(x)));
  await Promise.allSettled([emu?.close(), plain?.close()]);
});

const base = (c: AuthCinder) => `http://127.0.0.1:${c.port}`;
async function post(c: AuthCinder, path: string, body: unknown): Promise<{ status: number; json: any; error: string }> {
  const r = await fetch(`${base(c)}${path}?key=fake-api-key`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json: any = await r.json();
  return { status: r.status, json, error: String(json?.error?.message ?? "") };
}
const v1 = (c: AuthCinder, m: string, b: unknown) => post(c, `/identitytoolkit.googleapis.com/v1/accounts:${m}`, b);
const v2 = (c: AuthCinder, m: string, b: unknown) => post(c, `/identitytoolkit.googleapis.com/v2/accounts/${m}`, b);

function client(c: AuthCinder): fa.Auth {
  const app = initializeApp({ apiKey: "fake-api-key", projectId: PROJECT, authDomain: "localhost" }, `mfa-${rnd()}`);
  apps.push(app);
  const auth = fa.getAuth(app);
  fa.connectAuthEmulator(auth, base(c), { disableWarnings: true });
  return auth;
}
async function caught(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}
/** A first-factor answer with a pending credential and nothing to sign in with. */
function expectPending(r: { status: number; json: any }) {
  expect(r.status).toBe(200);
  expect(typeof r.json.mfaPendingCredential).toBe("string");
  expect(r.json.mfaInfo.length).toBeGreaterThan(0);
  expect(r.json.idToken).toBeUndefined();
  expect(r.json.refreshToken).toBeUndefined();
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) of a base32 secret. */
function totp(base32: string, at: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const off = mac[mac.length - 1]! & 15;
  return String((mac.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A password user with a verified email and a TOTP factor enrolled through the SDK; signed out. */
async function totpUser(c: AuthCinder) {
  const auth = client(c);
  const email = `totp-${rnd()}@example.com`;
  const password = "correct-horse-1";
  const u = (await fa.createUserWithEmailAndPassword(auth, email, password)).user;
  await c.admin.updateUser(u.uid, { emailVerified: true });
  await u.reload();
  const secret = await fa.TotpMultiFactorGenerator.generateSecret(await fa.multiFactor(u).getSession());
  await fa.multiFactor(u).enroll(fa.TotpMultiFactorGenerator.assertionForEnrollment(secret, totp(secret.secretKey, Date.now())), "Authenticator");
  await fa.signOut(auth);
  // The enrolment code is spent: sign-ins use the neighbouring periods' codes.
  const codes = [totp(secret.secretKey, Date.now() + 30_000), totp(secret.secretKey, Date.now() - 30_000)];
  return { auth, uid: u.uid, email, password, nextCode: () => codes.shift()! };
}

/** Enrols an SMS factor for the user of `idToken` over REST. */
async function enrolSms(c: AuthCinder, idToken: string, phone: string) {
  const start = await v2(c, "mfaEnrollment:start", { idToken, phoneEnrollmentInfo: { phoneNumber: phone, recaptchaToken: "x" } });
  expect(start.status).toBe(200);
  const fin = await v2(c, "mfaEnrollment:finalize", { idToken, displayName: "Phone", phoneVerificationInfo: { sessionInfo: start.json.phoneSessionInfo.sessionInfo, code: codeFor(phone) } });
  expect(fin.status).toBe(200);
  return fin.json;
}

/** A password user with an SMS factor; signed out. */
async function smsUser(c: AuthCinder) {
  const email = `sms-${rnd()}@example.com`;
  const password = "correct-horse-2";
  const su = (await v1(c, "signUp", { email, password, returnSecureToken: true })).json;
  await c.admin.updateUser(su.localId, { emailVerified: true });
  const fresh = (await v1(c, "signInWithPassword", { email, password, returnSecureToken: true })).json;
  const phone = nextPhone();
  await enrolSms(c, fresh.idToken, phone);
  return { uid: su.localId as string, email, password, phone };
}

/** The official resolver with a TOTP code. */
async function resolveTotp(auth: fa.Auth, err: any, code: string) {
  expect(err?.code).toBe("auth/multi-factor-auth-required");
  const resolver = fa.getMultiFactorResolver(auth, err);
  const hint = resolver.hints.find((x) => x.factorId === "totp")!;
  return resolver.resolveSignIn(fa.TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code));
}

/** The official resolver with an SMS code; the SMS goes out over REST with the resolver's pending credential. */
async function resolveSms(c: AuthCinder, auth: fa.Auth, err: any, phone: string) {
  expect(err?.code).toBe("auth/multi-factor-auth-required");
  const resolver = fa.getMultiFactorResolver(auth, err);
  const hint = resolver.hints.find((x) => x.factorId === "phone") as fa.PhoneMultiFactorInfo;
  expect(hint.phoneNumber).toBe(`+*******${phone.slice(-4)}`);
  const pending = (resolver.session as any).credential as string;
  const start = await v2(c, "mfaSignIn:start", { mfaPendingCredential: pending, mfaEnrollmentId: hint.uid, phoneSignInInfo: { recaptchaToken: "x" } });
  expect(start.status).toBe(200);
  // PhoneMultiFactorGenerator is a stub in the Node build. Its browser assertion sends exactly this finalize
  // request (phoneVerificationInfo: { sessionInfo, code }); the resolver handles the answer as with any factor.
  const assertion: any = fa.TotpMultiFactorGenerator.assertionForSignIn(hint.uid, "000000");
  assertion.factorId = "phone";
  assertion._finalizeSignIn = async (_auth: unknown, mfaPendingCredential: string) => {
    const r = await v2(c, "mfaSignIn:finalize", { mfaPendingCredential, phoneVerificationInfo: { sessionInfo: start.json.phoneResponseInfo.sessionInfo, code: codeFor(phone) } });
    if (r.status !== 200) throw new Error(`mfaSignIn:finalize: ${r.error}`);
    return r.json;
  };
  return resolver.resolveSignIn(assertion);
}

const emailLink = (oobCode: string) => `http://localhost/done?apiKey=fake-api-key&oobCode=${encodeURIComponent(oobCode)}&mode=signIn&lang=en`;
async function oobFor(email: string): Promise<string> {
  const r = await v1(emu, "sendOobCode", { requestType: "EMAIL_SIGNIN", email, continueUrl: "http://localhost/done", canHandleCodeInApp: true });
  expect(r.status).toBe(200);
  const codes = ((await (await fetch(`${base(emu)}/emulator/v1/projects/${PROJECT}/oobCodes`)).json()) as any).oobCodes as { email: string; oobCode: string }[];
  return [...codes].reverse().find((x) => x.email === email)!.oobCode;
}
const fakeIdp = (claims: Record<string, unknown>) => fa.GoogleAuthProvider.credential(JSON.stringify(claims));

describe("password", () => {
  test("signInWithPassword answers with a pending credential and no tokens", async () => {
    const u = await totpUser(emu);
    const r = await v1(emu, "signInWithPassword", { email: u.email, password: u.password, returnSecureToken: true });
    expectPending(r);
    expect(r.json.localId).toBe(u.uid);
    expect(r.json.mfaInfo[0]).toMatchObject({ displayName: "Authenticator", totpInfo: {} });
    const err = await caught(fa.signInWithEmailAndPassword(u.auth, u.email, u.password));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(u.auth.currentUser).toBeNull();
  });

  test("TOTP: the official resolver finishes it", async () => {
    const u = await totpUser(emu);
    const err = await caught(fa.signInWithEmailAndPassword(u.auth, u.email, u.password));
    const done = await resolveTotp(u.auth, err, u.nextCode());
    expect(done.user.uid).toBe(u.uid);
    const r = await done.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["password", "totp"]);
    await fa.signOut(u.auth);
  });

  test("SMS: the official resolver finishes it", async () => {
    const u = await smsUser(emu);
    const auth = client(emu);
    const done = await resolveSms(emu, auth, await caught(fa.signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    expect(done.user.uid).toBe(u.uid);
    const r = await done.user.getIdTokenResult();
    expect(r.signInSecondFactor).toBe("phone");
    // The factor itself, by the uid the user's enrolled factors list.
    const { multiFactor } = await emu.admin.getUser(u.uid);
    expect((r.claims.firebase as any).second_factor_identifier).toBe(multiFactor!.enrolledFactors[0]!.uid);
    await fa.signOut(auth);
  });
});

describe("email link (operations.js signInWithEmailLink: mfaPending)", () => {
  test("the link answers with a pending credential and no tokens", async () => {
    const u = await totpUser(emu);
    expectPending(await v1(emu, "signInWithEmailLink", { email: u.email, oobCode: await oobFor(u.email) }));
    const err = await caught(fa.signInWithEmailLink(u.auth, u.email, emailLink(await oobFor(u.email))));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(u.auth.currentUser).toBeNull();
  });

  test("TOTP finishes it", async () => {
    const u = await totpUser(emu);
    const err = await caught(fa.signInWithEmailLink(u.auth, u.email, emailLink(await oobFor(u.email))));
    const done = await resolveTotp(u.auth, err, u.nextCode());
    expect(done.user.uid).toBe(u.uid);
    expect((await done.user.getIdTokenResult()).signInSecondFactor).toBe("totp");
    await fa.signOut(u.auth);
  });
});

describe("identity providers (operations.js signInWithIdp: mfaPending)", () => {
  test("emulator IdP credential: a pending credential and no tokens", async () => {
    const auth = client(emu);
    const sub = `g-${rnd()}`;
    const first = await fa.signInWithCredential(auth, fakeIdp({ sub, email: `${sub}@example.com`, email_verified: true }));
    const phone = nextPhone();
    await enrolSms(emu, await first.user.getIdToken(), phone);
    await fa.signOut(auth);
    expectPending(await v1(emu, "signInWithIdp", { postBody: `providerId=google.com&id_token=${encodeURIComponent(JSON.stringify({ sub, email: `${sub}@example.com`, email_verified: true }))}`, requestUri: "http://localhost", returnSecureToken: true }));
    expect((await caught(fa.signInWithCredential(auth, fakeIdp({ sub, email: `${sub}@example.com`, email_verified: true })))).code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser).toBeNull();
  });

  test("emulator IdP credential: SMS finishes it as google.com", async () => {
    const auth = client(emu);
    const sub = `g-${rnd()}`;
    const claims = { sub, email: `${sub}@example.com`, email_verified: true };
    const first = await fa.signInWithCredential(auth, fakeIdp(claims));
    const phone = nextPhone();
    await enrolSms(emu, await first.user.getIdToken(), phone);
    await fa.signOut(auth);
    const done = await resolveSms(emu, auth, await caught(fa.signInWithCredential(auth, fakeIdp(claims))), phone);
    expect(done.user.uid).toBe(first.user.uid);
    const r = await done.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["google.com", "phone"]);
    await fa.signOut(auth);
  });

  test("Google ID token (verified by the server): a pending credential and no tokens", async () => {
    const auth = client(plain);
    const sub = `real-${rnd()}`;
    const tok = googleToken({ sub, email: `${sub}@example.com` });
    const first = await fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(tok));
    await enrolSms(plain, await first.user.getIdToken(), nextPhone());
    await fa.signOut(auth);
    expectPending(await v1(plain, "signInWithIdp", { postBody: `providerId=google.com&id_token=${tok}`, requestUri: "http://localhost", returnSecureToken: true }));
    expect((await caught(fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(tok)))).code).toBe("auth/multi-factor-auth-required");
  });

  test("Google ID token (verified by the server): SMS finishes it", async () => {
    const auth = client(plain);
    const sub = `real-${rnd()}`;
    const tok = googleToken({ sub, email: `${sub}@example.com` });
    const first = await fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(tok));
    const phone = nextPhone();
    await enrolSms(plain, await first.user.getIdToken(), phone);
    await fa.signOut(auth);
    const done = await resolveSms(plain, auth, await caught(fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(tok))), phone);
    expect(done.user.uid).toBe(first.user.uid);
    expect((await done.user.getIdTokenResult()).signInSecondFactor).toBe("phone");
    await fa.signOut(auth);
  });
});

describe("linking (operations.js: an email link or provider linked to such a user is mfaPending too)", () => {
  test("linking an email link answers with a pending credential and no tokens", async () => {
    const u = await totpUser(emu);
    const signedIn = await resolveTotp(u.auth, await caught(fa.signInWithEmailAndPassword(u.auth, u.email, u.password)), u.nextCode());
    const r = await v1(emu, "signInWithEmailLink", { email: u.email, oobCode: await oobFor(u.email), idToken: await signedIn.user.getIdToken() });
    expectPending(r);
    expect(r.json.localId).toBe(u.uid);
  });

  // The official SDK's linkWithCredential does not wrap this error in a MultiFactorError (no operationType), so it
  // offers no resolver for a link: against Firebase too the caller sees auth/multi-factor-auth-required. The
  // emulator links the provider first and then answers mfaPending without tokens; Cinder does the same.
  test("linkWithCredential(email link): auth/multi-factor-auth-required, no tokens; the pending credential finishes", async () => {
    const auth = client(emu);
    const sub = `el-${rnd()}`;
    const email = `${sub}@example.com`;
    const u = (await fa.signInWithCredential(auth, fakeIdp({ sub, email, email_verified: true }))).user;
    const secret = await fa.TotpMultiFactorGenerator.generateSecret(await fa.multiFactor(u).getSession());
    await fa.multiFactor(u).enroll(fa.TotpMultiFactorGenerator.assertionForEnrollment(secret, totp(secret.secretKey, Date.now())), "Authenticator");
    const err = await caught(fa.linkWithCredential(auth.currentUser!, fa.EmailAuthProvider.credentialWithLink(email, emailLink(await oobFor(email)))));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser?.uid).toBe(u.uid);
    // The same link request over REST: the pending credential, then TOTP.
    const r = await v1(emu, "signInWithEmailLink", { email, oobCode: await oobFor(email), idToken: await auth.currentUser!.getIdToken() });
    expectPending(r);
    const fin = await v2(emu, "mfaSignIn:finalize", { mfaPendingCredential: r.json.mfaPendingCredential, mfaEnrollmentId: r.json.mfaInfo[0].mfaEnrollmentId, totpVerificationInfo: { verificationCode: totp(secret.secretKey, Date.now() + 30_000) } });
    expect(fin.status).toBe(200);
    expect(claimsOf(fin.json.idToken)).toMatchObject({ sub: u.uid, firebase: { sign_in_second_factor: "totp" } });
    await fa.signOut(auth);
  });

  test("linking a provider: auth/multi-factor-auth-required and no tokens; the pending credential finishes with SMS", async () => {
    const u = await smsUser(emu);
    const auth = client(emu);
    const signedIn = await resolveSms(emu, auth, await caught(fa.signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    const sub = `lk-${rnd()}`;
    expect((await caught(fa.linkWithCredential(signedIn.user, fakeIdp({ sub, email: u.email, email_verified: true })))).code).toBe("auth/multi-factor-auth-required");
    const sub2 = `lk-${rnd()}`;
    const r = await v1(emu, "signInWithIdp", { postBody: `providerId=facebook.com&id_token=${encodeURIComponent(JSON.stringify({ sub: sub2, email: u.email, email_verified: true }))}`, requestUri: "http://localhost", returnSecureToken: true, idToken: await signedIn.user.getIdToken() });
    expectPending(r);
    const start = await v2(emu, "mfaSignIn:start", { mfaPendingCredential: r.json.mfaPendingCredential, mfaEnrollmentId: r.json.mfaInfo[0].mfaEnrollmentId, phoneSignInInfo: { recaptchaToken: "x" } });
    const fin = await v2(emu, "mfaSignIn:finalize", { mfaPendingCredential: r.json.mfaPendingCredential, phoneVerificationInfo: { sessionInfo: start.json.phoneResponseInfo.sessionInfo, code: codeFor(u.phone) } });
    expect(claimsOf(fin.json.idToken)).toMatchObject({ sub: u.uid, firebase: { sign_in_second_factor: "phone" } });
    await fa.signOut(auth);
  });
});

describe("first factors without a second factor (operations.js MFA_INELIGIBLE_PROVIDER)", () => {
  test("custom token: signs in without one, as the emulator", async () => {
    const u = await smsUser(emu);
    const auth = client(emu);
    const cred = await fa.signInWithCustomToken(auth, JSON.stringify({ uid: u.uid }));
    expect(cred.user.uid).toBe(u.uid);
    expect((await cred.user.getIdTokenResult()).signInSecondFactor).toBeNull();
    await fa.signOut(auth);
  });

  test("custom token: that session cannot enrol (UNSUPPORTED_FIRST_FACTOR)", async () => {
    const uid = `ct-${rnd()}`;
    await emu.admin.createUser({ uid, email: `${uid}@example.com`, emailVerified: true });
    const s = await v1(emu, "signInWithCustomToken", { token: JSON.stringify({ uid }), returnSecureToken: true });
    const r = await v2(emu, "mfaEnrollment:start", { idToken: s.json.idToken, phoneEnrollmentInfo: { phoneNumber: nextPhone(), recaptchaToken: "x" } });
    expect(r.error).toStartWith("UNSUPPORTED_FIRST_FACTOR");
  });

  test("phone: the number of a user with second factors is no first factor", async () => {
    const u = await smsUser(emu);
    const number = nextPhone();
    await emu.admin.updateUser(u.uid, { phoneNumber: number });
    expect((await v1(emu, "sendVerificationCode", { phoneNumber: number, recaptchaToken: "x" })).error).toStartWith("UNSUPPORTED_FIRST_FACTOR");
  });

  test("phone: a user without second factors signs in", async () => {
    const number = nextPhone();
    const s = await v1(emu, "sendVerificationCode", { phoneNumber: number, recaptchaToken: "x" });
    const r = await v1(emu, "signInWithPhoneNumber", { sessionInfo: s.json.sessionInfo, code: codeFor(number) });
    expect(r.status).toBe(200);
    expect(typeof r.json.idToken).toBe("string");
  });

  test("anonymous: cannot enrol (UNSUPPORTED_FIRST_FACTOR); signs in as before", async () => {
    const anon = await v1(emu, "signUp", { returnSecureToken: true });
    expect(typeof anon.json.idToken).toBe("string");
    const r = await v2(emu, "mfaEnrollment:start", { idToken: anon.json.idToken, phoneEnrollmentInfo: { phoneNumber: nextPhone(), recaptchaToken: "x" } });
    expect(r.error).toStartWith("UNSUPPORTED_FIRST_FACTOR");
  });
});

describe("side doors", () => {
  test("temporary proof: refused for a user who has second factors by now", async () => {
    const number = nextPhone();
    const owner = await v1(emu, "signUp", { email: `own-${rnd()}@example.com`, password: "correct-horse-3", returnSecureToken: true });
    await emu.admin.updateUser(owner.json.localId, { phoneNumber: number, emailVerified: true });
    const anon = await v1(emu, "signUp", { returnSecureToken: true });
    const s = await v1(emu, "sendVerificationCode", { phoneNumber: number, recaptchaToken: "x" });
    const proof = await v1(emu, "signInWithPhoneNumber", { sessionInfo: s.json.sessionInfo, code: codeFor(number), idToken: anon.json.idToken });
    expect(typeof proof.json.temporaryProof).toBe("string");
    const fresh = await v1(emu, "signInWithPassword", { email: (await emu.admin.getUser(owner.json.localId)).email, password: "correct-horse-3", returnSecureToken: true });
    await enrolSms(emu, fresh.json.idToken, nextPhone());
    const r = await v1(emu, "signInWithPhoneNumber", { phoneNumber: number, temporaryProof: proof.json.temporaryProof });
    expect(r.error).toStartWith("UNSUPPORTED_FIRST_FACTOR");
    expect(r.json.idToken).toBeUndefined();
  });

  test("temporary proof: signs in a user without second factors", async () => {
    const number = nextPhone();
    const owner = await v1(emu, "signUp", { email: `own-${rnd()}@example.com`, password: "correct-horse-3", returnSecureToken: true });
    await emu.admin.updateUser(owner.json.localId, { phoneNumber: number });
    const anon = await v1(emu, "signUp", { returnSecureToken: true });
    const s = await v1(emu, "sendVerificationCode", { phoneNumber: number, recaptchaToken: "x" });
    const proof = await v1(emu, "signInWithPhoneNumber", { sessionInfo: s.json.sessionInfo, code: codeFor(number), idToken: anon.json.idToken });
    const r = await v1(emu, "signInWithPhoneNumber", { phoneNumber: number, temporaryProof: proof.json.temporaryProof });
    expect(r.json.localId).toBe(owner.json.localId);
  });

  const refresh = (c: AuthCinder, rt: string) =>
    fetch(`${base(c)}/securetoken.googleapis.com/v1/token?key=k`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(rt)}` }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));

  test("token refresh: a pending credential, or a session that skipped the gate, refreshes nothing", async () => {
    const u = await smsUser(emu);
    const pw = await v1(emu, "signInWithPassword", { email: u.email, password: u.password, returnSecureToken: true });
    expect((await refresh(emu, pw.json.mfaPendingCredential)).json.error.message).toBe("INVALID_REFRESH_TOKEN");
    // A session dated after the enrolment without a second factor (as if some path had skipped the gate).
    await emu.db.pool.query(`update "user" set "twoFactorEnabled" = false where id = $1`, [u.uid]);
    const s = await v1(emu, "signInWithPassword", { email: u.email, password: u.password, returnSecureToken: true });
    await emu.db.pool.query(`update "user" set "twoFactorEnabled" = true where id = $1`, [u.uid]);
    await emu.db.pool.query(`update session set "createdAt" = now() + interval '1 second' where token = $1`, [s.json.refreshToken]);
    expect((await refresh(emu, s.json.refreshToken)).json.error.message).toBe("TOKEN_EXPIRED");
  });

  test("token refresh: the session that passed the second factor refreshes and keeps it", async () => {
    const u = await smsUser(emu);
    const auth = client(emu);
    const done = await resolveSms(emu, auth, await caught(fa.signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    const r = await refresh(emu, done.user.refreshToken);
    expect(r.status).toBe(200);
    expect(claimsOf(r.json.id_token).firebase.sign_in_second_factor).toBe("phone");
    await fa.signOut(auth);
  });

  test("pending credentials are single use and bound to their user", async () => {
    const a = await smsUser(emu);
    const b = await smsUser(emu);
    const pa = (await v1(emu, "signInWithPassword", { email: a.email, password: a.password, returnSecureToken: true })).json;
    const pb = (await v1(emu, "signInWithPassword", { email: b.email, password: b.password, returnSecureToken: true })).json;
    // a's credential with b's enrolment.
    expect((await v2(emu, "mfaSignIn:start", { mfaPendingCredential: pa.mfaPendingCredential, mfaEnrollmentId: pb.mfaInfo[0].mfaEnrollmentId, phoneSignInInfo: { recaptchaToken: "x" } })).error).toBe("MFA_ENROLLMENT_NOT_FOUND");
    const start = await v2(emu, "mfaSignIn:start", { mfaPendingCredential: pa.mfaPendingCredential, mfaEnrollmentId: pa.mfaInfo[0].mfaEnrollmentId, phoneSignInInfo: { recaptchaToken: "x" } });
    const info = { sessionInfo: start.json.phoneResponseInfo.sessionInfo, code: codeFor(a.phone) };
    // b's credential with a's code.
    expect((await v2(emu, "mfaSignIn:finalize", { mfaPendingCredential: pb.mfaPendingCredential, phoneVerificationInfo: info })).status).toBe(400);
    const first = await v2(emu, "mfaSignIn:finalize", { mfaPendingCredential: pa.mfaPendingCredential, phoneVerificationInfo: info });
    expect(claimsOf(first.json.idToken).sub).toBe(a.uid);
    expect((await v2(emu, "mfaSignIn:finalize", { mfaPendingCredential: pa.mfaPendingCredential, phoneVerificationInfo: info })).status).toBe(400);
  });
});
