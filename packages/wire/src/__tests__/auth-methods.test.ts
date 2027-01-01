// firebase/auth sign-in methods beyond email and password, against the Auth emulator (WIRE_AUTH_EMULATOR_HOST) and
// cinder's Identity Toolkit endpoints: anonymous, phone (sign-in, link, reauthenticate), provider ID tokens
// (signInWithCredential / signInWithIdp), and SMS second factors (enrol, sign in, withdraw). Records must be
// identical. TOTP second factors, which the emulator does not have, run against cinder alone.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import * as fa from "firebase/auth";
import { startAuthCinder, type AuthCinder } from "./auth-harness";

const AUTH_EMU = process.env.WIRE_AUTH_EMULATOR_HOST || "127.0.0.1:19999";
const authUp = await fetch(`http://${AUTH_EMU}/`, { signal: AbortSignal.timeout(1500) }).then((r) => r.status < 500, () => false);
if (!authUp) console.warn(`[wire tests] Auth emulator not reachable at ${AUTH_EMU}: sign-in method parity skipped`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const parityTest = authUp ? test : (T.skip as typeof T);
const PROJECT = "demo-wire";

// A provider's ID token signer: cinder verifies it with this key (google.verifyIdToken), the emulator takes any.
const idp = generateKeyPairSync("rsa", { modulusLength: 2048 });
function providerToken(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString("base64url");
  const b = Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "test-client", iat: now, exp: now + 600, ...claims })).toString("base64url");
  return `${h}.${b}.${sign("RSA-SHA256", Buffer.from(`${h}.${b}`), idp.privateKey).toString("base64url")}`;
}
function verifyProviderToken(token: string): any | null {
  const [h, b, s] = token.split(".");
  const { verify } = require("node:crypto");
  if (!s || !verify("RSA-SHA256", Buffer.from(`${h}.${b}`), idp.publicKey, Buffer.from(s, "base64url"))) return null;
  const c = JSON.parse(Buffer.from(b, "base64url").toString());
  return c.aud === "test-client" && c.exp > Date.now() / 1000 ? c : null;
}

async function attempt(fn: () => Promise<unknown>) {
  try {
    await fn();
    return "ok";
  } catch (e: any) {
    return e?.code ?? String(e);
  }
}

const userView = (u: fa.User | null) =>
  u && {
    email: u.email,
    emailVerified: u.emailVerified,
    displayName: u.displayName,
    isAnonymous: u.isAnonymous,
    phoneNumber: u.phoneNumber,
    providers: u.providerData.map((p) => [p.providerId, p.email, p.phoneNumber]).sort(),
    factors: fa.multiFactor(u).enrolledFactors.map((f) => [f.factorId, f.displayName, (f as any).phoneNumber ?? null]),
  };

interface Target {
  auth: fa.Auth;
  /** Base URL of the Identity Toolkit host. */
  base: string;
  /** The last SMS code sent to `phone`. */
  code(phone: string): Promise<string>;
  verifyEmail(uid: string): Promise<void>;
}

/** firebase/auth (Node build): anonymous sign-in and provider ID tokens. */
async function sdkScenario(t: Target, rec: (l: string, v: unknown) => void, p: string) {
  const { auth } = t;
  const anon = await fa.signInAnonymously(auth);
  rec("anonymous", { user: userView(anon.user), provider: (await anon.user.getIdTokenResult()).signInProvider, isNew: fa.getAdditionalUserInfo(anon)?.isNewUser });
  await fa.signOut(auth);
  const tok = providerToken({ sub: `g-${p}`, email: `${p}.g@example.com`, email_verified: true, name: "Gee" });
  const g = await fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(tok));
  const gInfo = fa.getAdditionalUserInfo(g);
  rec("google id token", { user: userView(g.user), isNew: gInfo?.isNewUser, providerId: gInfo?.providerId, provider: (await g.user.getIdTokenResult()).signInProvider });
  const g2 = await fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(tok));
  rec("google id token again", { same: g2.user.uid === g.user.uid, isNew: fa.getAdditionalUserInfo(g2)?.isNewUser });
  await fa.signOut(auth);
}

/**
 * Phone sign-in and SMS second factors over the wire, the requests firebase/auth's browser build sends (its Node build
 * refuses phone auth): accounts:sendVerificationCode, accounts:signInWithPhoneNumber, v2 mfaEnrollment / mfaSignIn.
 */
async function phoneScenario(t: Target, rec: (l: string, v: unknown) => void, p: string) {
  const n = String(parseInt(p.slice(3), 36) % 1e6).padStart(6, "0");
  const phone = (k: number) => `+1555${n}${k}`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${t.base}${path}?key=fake-api-key`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j: any = await r.json();
    return r.ok ? { ok: j } : { error: String(j?.error?.message ?? r.status).split(" ")[0] };
  };
  const v1 = (m: string, b: unknown) => post(`/identitytoolkit.googleapis.com/v1/accounts:${m}`, b);
  const v2 = (m: string, b: unknown) => post(`/identitytoolkit.googleapis.com/v2/accounts/${m}`, b);
  const send = async (ph: string) => (await v1("sendVerificationCode", { phoneNumber: ph, recaptchaToken: "test-app-token" })).ok?.sessionInfo as string;
  const user = async (idToken: string) => {
    const u = (await v1("lookup", { idToken })).ok.users[0];
    return { phoneNumber: u.phoneNumber ?? null, email: u.email ?? null, providers: (u.providerUserInfo ?? []).map((x: any) => x.providerId).sort(), mfa: (u.mfaInfo ?? []).map((m: any) => [m.displayName ?? null, m.phoneInfo ?? null]) };
  };
  const shape = (r: any) => (r.ok ? { keys: Object.keys(r.ok).filter((k) => !["kind", "expiresIn"].includes(k)).sort(), isNewUser: r.ok.isNewUser ?? null, phoneNumber: r.ok.phoneNumber ?? null } : r);

  rec("invalid phone number", await v1("sendVerificationCode", { phoneNumber: "12", recaptchaToken: "x" }));
  rec("missing phone number", await v1("sendVerificationCode", { recaptchaToken: "x" }));
  const s1 = await send(phone(2));
  rec("wrong code", await v1("signInWithPhoneNumber", { sessionInfo: s1, code: "000000" }));
  // Not compared: an unknown sessionInfo is INVALID_SESSION_INFO on the emulator and SESSION_EXPIRED on cinder, which
  // deletes used codes and so cannot tell an unknown one from a used one.
  expect((await v1("signInWithPhoneNumber", { sessionInfo: "nope", code: "123456" })).error).toMatch(/^(INVALID_SESSION_INFO|SESSION_EXPIRED)$/);
  const s2 = await send(phone(2));
  const first = await v1("signInWithPhoneNumber", { sessionInfo: s2, code: await t.code(phone(2)) });
  rec("phone sign-in new", shape(first));
  const s3 = await send(phone(2));
  const again = await v1("signInWithPhoneNumber", { sessionInfo: s3, code: await t.code(phone(2)) });
  rec("phone sign-in existing", { ...shape(again), same: again.ok.localId === first.ok.localId });
  const s4 = await send(phone(2));
  const re = await v1("signInWithPhoneNumber", { sessionInfo: s4, code: await t.code(phone(2)), operation: "REAUTH" });
  rec("reauthenticate", { ...shape(re), same: re.ok?.localId === first.ok.localId });
  // Not compared: the emulator signs an unknown number up even when reauthenticating; cinder answers USER_NOT_FOUND
  // (reauthentication never creates an account). See reauthTest below.
  // An anonymous account takes a phone number (linkWithPhoneNumber).
  const anon = (await v1("signUp", { returnSecureToken: true })).ok;
  const s6 = await send(phone(1));
  const linked = await v1("signInWithPhoneNumber", { sessionInfo: s6, code: await t.code(phone(1)), idToken: anon.idToken });
  rec("link phone", { ...shape(linked), same: linked.ok?.localId === anon.localId, user: await user(linked.ok.idToken) });
  const s7 = await send(phone(2));
  // The emulator answers with a temporaryProof, cinder with CREDENTIAL_ALREADY_IN_USE: firebase/auth throws
  // auth/credential-already-in-use for both.
  const taken = await v1("signInWithPhoneNumber", { sessionInfo: s7, code: await t.code(phone(2)), idToken: linked.ok.idToken });
  rec("link a number another account has", taken.ok?.temporaryProof || taken.error === "CREDENTIAL_ALREADY_IN_USE" ? "auth/credential-already-in-use" : taken);

  // SMS second factor.
  const email = `${p}.mfa@example.com`;
  const su = (await v1("signUp", { email, password: "correct-horse-1", returnSecureToken: true })).ok;
  rec("enrol without verified email", await v2("mfaEnrollment:start", { idToken: su.idToken, phoneEnrollmentInfo: { phoneNumber: phone(5), recaptchaToken: "x" } }));
  await t.verifyEmail(su.localId);
  const fresh = (await v1("signInWithPassword", { email, password: "correct-horse-1", returnSecureToken: true })).ok;
  const start = await v2("mfaEnrollment:start", { idToken: fresh.idToken, phoneEnrollmentInfo: { phoneNumber: phone(5), recaptchaToken: "x" } });
  rec("enrol start", Object.keys(start.ok ?? start));
  const fin = await v2("mfaEnrollment:finalize", { idToken: fresh.idToken, displayName: "Work phone", phoneVerificationInfo: { sessionInfo: start.ok.phoneSessionInfo.sessionInfo, code: await t.code(phone(5)) } });
  rec("enrol finalize", Object.keys(fin.ok ?? fin).sort());
  rec("enrolled", await user(fin.ok.idToken));
  const pw = await v1("signInWithPassword", { email, password: "correct-horse-1", returnSecureToken: true });
  rec("password sign-in asks for the second factor", {
    hasPending: !!pw.ok.mfaPendingCredential,
    idToken: pw.ok.idToken ?? null,
    localId: pw.ok.localId === su.localId,
    hints: pw.ok.mfaInfo.map((m: any) => [m.displayName ?? null, m.phoneInfo ?? null, !!m.mfaEnrollmentId, !!m.enrolledAt]),
  });
  const pending = pw.ok.mfaPendingCredential;
  const enrollmentId = pw.ok.mfaInfo[0].mfaEnrollmentId;
  const sStart = await v2("mfaSignIn:start", { mfaPendingCredential: pending, mfaEnrollmentId: enrollmentId, phoneSignInInfo: { recaptchaToken: "x" } });
  rec("sign-in start", Object.keys(sStart.ok ?? sStart));
  const sInfo = sStart.ok.phoneResponseInfo.sessionInfo;
  rec("wrong second factor code", await v2("mfaSignIn:finalize", { mfaPendingCredential: pending, phoneVerificationInfo: { sessionInfo: sInfo, code: "000000" } }));
  const sFin = await v2("mfaSignIn:finalize", { mfaPendingCredential: pending, phoneVerificationInfo: { sessionInfo: sInfo, code: await t.code(phone(5)) } });
  rec("second factor sign-in", Object.keys(sFin.ok ?? sFin).sort());
  const claims = JSON.parse(Buffer.from(sFin.ok.idToken.split(".")[1], "base64url").toString());
  rec("second factor claims", { sub: claims.sub === su.localId, provider: claims.firebase?.sign_in_provider, second: claims.firebase?.sign_in_second_factor });
  rec("forged pending credential", await v2("mfaSignIn:start", { mfaPendingCredential: "Zm9yZ2Vk", mfaEnrollmentId: enrollmentId, phoneSignInInfo: { recaptchaToken: "x" } }).then((r) => !!r.error));
  const wd = await v2("mfaEnrollment:withdraw", { idToken: sFin.ok.idToken, mfaEnrollmentId: enrollmentId });
  rec("withdraw", Object.keys(wd.ok ?? wd).sort());
  rec("withdrawn", await user(wd.ok.idToken));
  rec("password sign-in after withdraw", !!(await v1("signInWithPassword", { email, password: "correct-horse-1", returnSecureToken: true })).ok?.idToken);
}

describe("firebase/auth sign-in methods", () => {
  let c: AuthCinder;
  const sms: { phoneNumber: string; code: string }[] = [];
  const apps: FirebaseApp[] = [];
  beforeAll(async () => {
    c = await startAuthCinder(
      {},
      {
        anonymous: true,
        phone: { sendSms: (m: { phoneNumber: string; code: string }) => void sms.push(m), appVerification: false, perNumber: null },
        google: {
          clientId: "test-client",
          clientSecret: "test-secret",
          verifyIdToken: async (token: string) => !!verifyProviderToken(token),
          getUserInfo: async (t: any) => {
            const cl = verifyProviderToken(t.idToken);
            return cl ? { user: { id: cl.sub, email: cl.email, name: cl.name, emailVerified: !!cl.email_verified }, data: cl } : null;
          },
        },
      } as any
    );
  });
  afterAll(async () => {
    for (const a of apps) await deleteApp(a).catch(() => {});
    await c?.close();
  });
  const client = (url: string) => {
    const app = initializeApp({ apiKey: "fake-api-key", projectId: PROJECT, authDomain: "localhost" }, `m-${Math.random()}`);
    apps.push(app);
    const auth = fa.getAuth(app);
    fa.connectAuthEmulator(auth, url, { disableWarnings: true });
    return auth;
  };

  parityTest("anonymous, phone, provider ID tokens, SMS second factors: emulator vs cinder", async () => {
    const p = `mth${Date.now().toString(36)}`;
    const emulator: Target = {
      auth: client(`http://${AUTH_EMU}`),
      base: `http://${AUTH_EMU}`,
      async code(phone) {
        const r: any = await (await fetch(`http://${AUTH_EMU}/emulator/v1/projects/${PROJECT}/verificationCodes`)).json();
        return [...r.verificationCodes].reverse().find((v: any) => v.phoneNumber === phone).code;
      },
      async verifyEmail(uid) {
        await fetch(`http://${AUTH_EMU}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:update`, {
          method: "POST",
          headers: { authorization: "Bearer owner", "content-type": "application/json" },
          body: JSON.stringify({ localId: uid, emailVerified: true }),
        });
      },
    };
    const cinder: Target = {
      auth: client(`http://127.0.0.1:${c.port}`),
      base: `http://127.0.0.1:${c.port}`,
      async code(phone) {
        return [...sms].reverse().find((m) => m.phoneNumber === phone)!.code;
      },
      async verifyEmail(uid) {
        await c.admin.updateUser(uid, { emailVerified: true });
      },
    };
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    for (const [name, t] of [["emulator", emulator], ["cinder", cinder]] as const) {
      await sdkScenario(t, (l, v) => out[name].push([l, v]), p);
      await phoneScenario(t, (l, v) => out[name].push([l, v]), p);
    }
    expect(out.cinder).toEqual(out.emulator);
  }, 90_000);

  test("phone reauthentication with a number no account has is refused and creates no account", async () => {
    const base = `http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v1/accounts`;
    const post = async (m: string, b: unknown) => (await fetch(`${base}:${m}?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json() as any;
    const phone = `+1555${String(Date.now() % 1e6).padStart(6, "0")}9`;
    const { sessionInfo } = await post("sendVerificationCode", { phoneNumber: phone, recaptchaToken: "x" });
    const r = await post("signInWithPhoneNumber", { sessionInfo, code: [...sms].reverse().find((m) => m.phoneNumber === phone)!.code, operation: "REAUTH" });
    expect(r.error.message).toBe("USER_NOT_FOUND");
    expect(await c.admin.getUserByPhoneNumber(phone).then(() => "found", (e) => e.code)).toBe("auth/user-not-found");
  });

  test("TOTP second factor: enrol, sign in, wrong and replayed codes", async () => {
    const auth = client(`http://127.0.0.1:${c.port}`);
    const email = `totp.${Date.now().toString(36)}@example.com`;
    const u = (await fa.createUserWithEmailAndPassword(auth, email, "correct-horse-1")).user;
    await c.admin.updateUser(u.uid, { emailVerified: true });
    await u.reload();
    const secret = await fa.TotpMultiFactorGenerator.generateSecret(await fa.multiFactor(u).getSession());
    const code = (at = Date.now()) => totp(secret.secretKey, at);
    await fa.multiFactor(u).enroll(fa.TotpMultiFactorGenerator.assertionForEnrollment(secret, code()), "Authenticator");
    await u.reload();
    expect(fa.multiFactor(u).enrolledFactors.map((f) => [f.factorId, f.displayName])).toEqual([["totp", "Authenticator"]]);
    await fa.signOut(auth);
    const err: any = await fa.signInWithEmailAndPassword(auth, email, "correct-horse-1").then(() => null, (e) => e);
    expect(err?.code).toBe("auth/multi-factor-auth-required");
    const resolver = fa.getMultiFactorResolver(auth, err);
    expect(resolver.hints.map((h) => h.factorId)).toEqual(["totp"]);
    const uid = resolver.hints[0].uid;
    expect(await attempt(() => resolver.resolveSignIn(fa.TotpMultiFactorGenerator.assertionForSignIn(uid, "000000")))).toBe("auth/invalid-verification-code");
    // The enrolment code is spent; the next period's code signs in.
    const next = code(Date.now() + 30_000);
    const done = await resolver.resolveSignIn(fa.TotpMultiFactorGenerator.assertionForSignIn(uid, next));
    expect(done.user.uid).toBe(u.uid);
    expect((await done.user.getIdTokenResult()).signInSecondFactor).toBe("totp");
    // A forged pending credential is refused.
    const forged = await fetch(`http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v2/accounts/mfaSignIn:finalize?key=k`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mfaPendingCredential: Buffer.from("better-auth.two_factor=forged").toString("base64url"), mfaEnrollmentId: uid, totpVerificationInfo: { verificationCode: next } }),
    });
    expect(forged.status).toBe(400);
  });

  test("provider ID tokens that do not verify are refused; access tokens alone are not accepted", async () => {
    const auth = client(`http://127.0.0.1:${c.port}`);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const [h, b] = providerToken({ sub: "x", email: "x@example.com" }).split(".");
    const forged = `${h}.${b}.${sign("RSA-SHA256", Buffer.from(`${h}.${b}`), other.privateKey).toString("base64url")}`;
    expect(await attempt(() => fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(forged)))).toBe("auth/invalid-credential");
    expect(await attempt(() => fa.signInWithCredential(auth, fa.GoogleAuthProvider.credential(null, "an-access-token")))).toBe("auth/operation-not-allowed");
    expect(await attempt(() => fa.signInWithCredential(auth, fa.GithubAuthProvider.credential("gh-token")))).toBe("auth/operation-not-allowed");
  });
});

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) of a base32 secret. */
function totp(base32: string, at: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const off = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
