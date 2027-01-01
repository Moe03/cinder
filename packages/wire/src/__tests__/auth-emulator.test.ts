// The Identity Toolkit REST API in Auth emulator mode, and the Firebase behaviours the official SDK suites
// (packages/conformance/auth) check through it: the /emulator/v1 endpoints, JSON custom tokens, fake identity
// providers, linking a password or an email link to the signed-in user, updateEmail and the sign-in errors without
// email enumeration protection, createAuthUri, deleteProvider. Plus what stays refused outside emulator mode.
// Skips without Postgres. Synthetic data only.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { createAuthServer } from "@cinderdb/auth";
import { Auth as AdminAuth } from "@cinderdb/auth/admin";
import { createAuthEmulatorStore } from "../identity-emulator";
import { createIdentityToolkitHandler } from "../identity";
import { startAuthCinder, AUTH_SECRET, type AuthCinder } from "./auth-harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const PROJECT = "demo-wire";

let emu: AuthCinder;
let plain: AuthCinder;
const store = createAuthEmulatorStore();

beforeAll(async () => {
  const [a, b] = await Promise.allSettled([
    startAuthCinder(
      {},
      {
        emulator: true,
        anonymous: true,
        emailEnumerationProtection: false,
        email: store.email,
        phone: { sendSms: store.sendSms, appVerification: false, perNumber: null },
        trustedOrigins: ["http://localhost"],
        emailLinkOrigins: ["http://localhost"],
      },
      { emulator: store }
    ),
    startAuthCinder({}, { anonymous: true, trustedOrigins: ["http://localhost"], emailLinkOrigins: ["http://localhost"] }),
  ]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  emu = a.value;
  plain = b.value;
});
afterAll(async () => {
  await Promise.allSettled([emu?.close(), plain?.close()]);
});

const api = (c: AuthCinder) => async (verb: string, body: unknown) => {
  const r = await fetch(`http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v1/accounts:${verb}?key=k`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as any };
};
const errorOf = (r: { json: any }) => String(r.json?.error?.message ?? "");
const claimsOf = (idToken: string) => JSON.parse(Buffer.from(idToken.split(".")[1]!, "base64url").toString());
const rnd = () => Math.random().toString(36).slice(2, 10);
const idpBody = (providerId: string, claims: Record<string, unknown>, extra: Record<string, unknown> = {}, param = "id_token") => ({
  postBody: `providerId=${providerId}&${param}=${encodeURIComponent(JSON.stringify(claims))}`,
  requestUri: "http://localhost",
  returnSecureToken: true,
  ...extra,
});
const emulatorGet = async (c: AuthCinder, what: string) =>
  (await (await fetch(`http://127.0.0.1:${c.port}/emulator/v1/projects/${PROJECT}/${what}`)).json()) as any;
async function linkFor(c: AuthCinder, email: string): Promise<string> {
  const r = await api(c)("sendOobCode", { requestType: "EMAIL_SIGNIN", email, continueUrl: "http://localhost/done", canHandleCodeInApp: true });
  expect(r.status).toBe(200);
  const codes = (await emulatorGet(c, "oobCodes")).oobCodes as { email: string; oobCode: string }[];
  return codes.reverse().find((x) => x.email === email)!.oobCode;
}

describe("Auth emulator mode", () => {
  test("refuses an auth server without emulator: true", () => {
    const server = createAuthServer({ pool: emu.db.pool, baseURL: "http://127.0.0.1:1", secret: AUTH_SECRET, firebaseBridge: null, onEvent: null } as any);
    const admin = new AdminAuth({ pool: emu.db.pool, secret: AUTH_SECRET, issuer: "http://127.0.0.1:1", audience: PROJECT, audit: null, emulator: true });
    expect(() => createIdentityToolkitHandler({ server, admin, emulator: createAuthEmulatorStore() })).toThrow(/emulator: true/);
  });

  test("refuses emulator: true with NODE_ENV=production", () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => createAuthServer({ pool: emu.db.pool, baseURL: "http://127.0.0.1:1", secret: AUTH_SECRET, emulator: true } as any)).toThrow(/production/);
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  test("JSON custom tokens sign in; isNewUser is true only for the sign-in that created the account", async () => {
    const uid = `custom-${rnd()}`;
    const first = await api(emu)("signInWithCustomToken", { token: JSON.stringify({ uid, claims: { role: "x" } }), returnSecureToken: true });
    expect(first.status).toBe(200);
    expect(first.json.isNewUser).toBe(true);
    expect(claimsOf(first.json.idToken)).toMatchObject({ user_id: uid, role: "x" });
    const again = await api(emu)("signInWithCustomToken", { token: JSON.stringify({ uid }), returnSecureToken: true });
    expect(again.json.isNewUser).toBe(false);
    // Outside emulator mode a JSON token is no custom token.
    expect(errorOf(await api(plain)("signInWithCustomToken", { token: JSON.stringify({ uid }), returnSecureToken: true }))).toBe("INVALID_CUSTOM_TOKEN");
  });

  test("a signed custom token is read without its key, as the emulator does; refused outside emulator mode", async () => {
    const uid = `signed-${rnd()}`;
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = (over: object) => `${part({ alg: "RS256", typ: "JWT" })}.${part({ aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit", iss: "sa@x.test", sub: "sa@x.test", iat: 1, exp: 2, uid, claims: { role: "y" }, ...over })}.c2ln`;
    const r = await api(emu)("signInWithCustomToken", { token: token({}), returnSecureToken: true });
    expect(r.status).toBe(200);
    expect(claimsOf(r.json.idToken)).toMatchObject({ user_id: uid, role: "y" });
    expect(errorOf(await api(emu)("signInWithCustomToken", { token: token({ aud: "other" }), returnSecureToken: true }))).toBe("INVALID_CUSTOM_TOKEN");
    expect(errorOf(await api(plain)("signInWithCustomToken", { token: token({}), returnSecureToken: true }))).toBe("INVALID_CUSTOM_TOKEN");
  });

  test("second factors come back in the order they were given; a user without providers has no providerUserInfo", async () => {
    const phones = Array.from({ length: 5 }, (_, i) => `+1650555${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}${i}`);
    const enrolledFactors = phones.map((phoneNumber) => ({ phoneNumber, factorId: "phone" as const }));
    const u = await emu.admin.createUser({ email: `order-${rnd()}@example.com`, emailVerified: true, password: "password", multiFactor: { enrolledFactors } } as any);
    const got = (await emu.admin.getUser(u.uid)).multiFactor!.enrolledFactors as any[];
    expect(got.map((f) => f.phoneNumber)).toEqual(phones);
    // Written back as read (times now to the second), reversed.
    const back = [...got].reverse().map((f) => ({ uid: f.uid, phoneNumber: f.phoneNumber, factorId: "phone", enrollmentTime: got[0].enrollmentTime }));
    await emu.admin.updateUser(u.uid, { multiFactor: { enrolledFactors: back } } as any);
    expect(((await emu.admin.getUser(u.uid)).multiFactor!.enrolledFactors as any[]).map((f) => f.phoneNumber)).toEqual([...phones].reverse());

    const bare = await emu.admin.createUser({});
    const res = await fetch(`http://127.0.0.1:${emu.port}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:lookup`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: JSON.stringify({ localId: [bare.uid] }),
    });
    const [info] = ((await res.json()) as any).users;
    expect(info.localId).toBe(bare.uid);
    expect("providerUserInfo" in info).toBe(false);
  });

  test("signUp with an idToken links email and password to that user", async () => {
    for (const c of [emu, plain]) {
      const anon = await api(c)("signUp", { returnSecureToken: true });
      const email = `link-${rnd()}@example.com`;
      const linked = await api(c)("signUp", { idToken: anon.json.idToken, email, password: "secret-pw-1", returnSecureToken: true });
      expect(linked.status).toBe(200);
      expect(linked.json.localId).toBe(anon.json.localId);
      const back = await api(c)("signInWithPassword", { email, password: "secret-pw-1", returnSecureToken: true });
      expect(back.json.localId).toBe(anon.json.localId);
      // An address another account has is refused.
      const other = await api(c)("signUp", { returnSecureToken: true });
      expect(errorOf(await api(c)("signUp", { idToken: other.json.idToken, email, password: "secret-pw-1", returnSecureToken: true }))).toBe("EMAIL_EXISTS");
    }
  });

  test("updateEmail works without email enumeration protection and stays refused with it", async () => {
    const anon = await api(emu)("signUp", { returnSecureToken: true });
    const email = `upd-${rnd()}@example.com`;
    const r = await api(emu)("update", { idToken: anon.json.idToken, email, returnSecureToken: true });
    expect(r.status).toBe(200);
    expect(r.json.email).toBe(email);
    expect(claimsOf(r.json.idToken).email).toBe(email);
    await api(emu)("update", { idToken: r.json.idToken, password: "secret-pw-2", returnSecureToken: true });
    expect((await api(emu)("signInWithPassword", { email, password: "secret-pw-2", returnSecureToken: true })).json.localId).toBe(anon.json.localId);

    const p = await api(plain)("signUp", { returnSecureToken: true });
    expect(errorOf(await api(plain)("update", { idToken: p.json.idToken, email: `x-${rnd()}@example.com` }))).toMatch(/^OPERATION_NOT_ALLOWED/);
  });

  test("password sign-in tells an unknown address from a wrong password only without enumeration protection", async () => {
    const email = `pw-${rnd()}@example.com`;
    await Promise.allSettled([emu, plain].map((c) => api(c)("signUp", { email, password: "secret-pw-3", returnSecureToken: true })));
    expect(errorOf(await api(emu)("signInWithPassword", { email: `none-${rnd()}@example.com`, password: "x-secret-pw", returnSecureToken: true }))).toBe("EMAIL_NOT_FOUND");
    expect(errorOf(await api(emu)("signInWithPassword", { email, password: "wrong-pw-xx", returnSecureToken: true }))).toBe("INVALID_PASSWORD");
    expect(errorOf(await api(plain)("signInWithPassword", { email: `none-${rnd()}@example.com`, password: "x-secret-pw", returnSecureToken: true }))).toBe("INVALID_LOGIN_CREDENTIALS");
    expect(errorOf(await api(plain)("signInWithPassword", { email, password: "wrong-pw-xx", returnSecureToken: true }))).toBe("INVALID_LOGIN_CREDENTIALS");
  });

  test("email links: the address must match, a code works once, linking keeps the uid, sign-in methods list emailLink", async () => {
    const email = `el-${rnd()}@example.com`;
    const wrong = await linkFor(emu, email);
    expect(errorOf(await api(emu)("signInWithEmailLink", { email: `other-${rnd()}@example.com`, oobCode: wrong, returnSecureToken: true }))).toStartWith("INVALID_EMAIL : ");
    const signedIn = await api(emu)("signInWithEmailLink", { email, oobCode: wrong, returnSecureToken: true });
    expect(signedIn.status).toBe(200);
    expect(signedIn.json.isNewUser).toBe(true);
    expect(errorOf(await api(emu)("signInWithEmailLink", { email, oobCode: wrong, returnSecureToken: true }))).toBe("INVALID_OOB_CODE");
    const methods = await api(emu)("createAuthUri", { identifier: email, continueUri: "http://localhost" });
    expect(methods.json).toMatchObject({ registered: true, signinMethods: ["emailLink"], allProviders: ["password"] });
    await api(emu)("update", { idToken: signedIn.json.idToken, password: "secret-pw-4", returnSecureToken: true });
    const both = await api(emu)("createAuthUri", { identifier: email, continueUri: "http://localhost" });
    expect([...both.json.signinMethods].sort()).toEqual(["emailLink", "password"]);
    const info = await api(emu)("lookup", { idToken: signedIn.json.idToken });
    expect(info.json.users[0].providerUserInfo.map((p: any) => p.providerId)).toEqual(["password"]);

    const anon = await api(emu)("signUp", { returnSecureToken: true });
    const email2 = `el2-${rnd()}@example.com`;
    const linked = await api(emu)("signInWithEmailLink", { idToken: anon.json.idToken, email: email2, oobCode: await linkFor(emu, email2), returnSecureToken: true });
    expect(linked.status).toBe(200);
    expect(linked.json.localId).toBe(anon.json.localId);
    const after = await api(emu)("lookup", { idToken: linked.json.idToken });
    expect(after.json.users[0]).toMatchObject({ email: email2, emailVerified: true });
    expect((await api(emu)("createAuthUri", { identifier: `none-${rnd()}@example.com`, continueUri: "http://localhost" })).json.registered).toBe(false);
  });

  test("using up an email verification code answers with the verified address, as Firebase does", async () => {
    const email = `ve-${rnd()}@example.com`;
    const up = await api(emu)("signUp", { email, password: "secret-pw-5", returnSecureToken: true });
    expect(up.status).toBe(200);
    const sent = await api(emu)("sendOobCode", { requestType: "VERIFY_EMAIL", idToken: up.json.idToken, continueUrl: "http://localhost/done" });
    expect(sent.json.error?.message).toBeUndefined();
    const codes = (await emulatorGet(emu, "oobCodes")).oobCodes as { email: string; oobCode: string; requestType: string }[];
    const { oobCode } = codes.reverse().find((x) => x.email === email && x.requestType === "VERIFY_EMAIL")!;
    const done = await api(emu)("update", { oobCode });
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({ email, emailVerified: true });
    expect((await api(emu)("lookup", { idToken: up.json.idToken })).json.users[0].emailVerified).toBe(true);
    const bad = await api(emu)("update", { oobCode: "not-a-code" });
    expect(bad.status).toBe(400);
    expect(bad.json.email).toBeUndefined();
  });

  test("fake identity providers: Firebase's one-account-per-email rules, linking and unlinking", async () => {
    const email = `idp-${rnd()}@example.com`;
    const g = await api(emu)("signInWithIdp", idpBody("google.com", { sub: `g-${email}`, email, email_verified: true, name: "Gee" }));
    expect(g.status).toBe(200);
    expect(g.json).toMatchObject({ providerId: "google.com", email, emailVerified: true, isNewUser: true, federatedId: `https://accounts.google.com/g-${email}` });
    expect(claimsOf(g.json.idToken).firebase.sign_in_provider).toBe("google.com");
    // The same identity again: the same user, not new.
    const again = await api(emu)("signInWithIdp", idpBody("google.com", { sub: `g-${email}`, email, email_verified: true }));
    expect(again.json).toMatchObject({ localId: g.json.localId, isNewUser: false });
    // A verified address joins the account (as an access token, the way GithubAuthProvider.credential sends it).
    const gh = await api(emu)("signInWithIdp", idpBody("github.com", { sub: `gh-${email}`, email, email_verified: true }, {}, "access_token"));
    expect(gh.json.localId).toBe(g.json.localId);
    expect(gh.json.oauthAccessToken).toBeTruthy();
    // An unverified one does not.
    const fb = await api(emu)("signInWithIdp", idpBody("facebook.com", { sub: `fb-${email}`, email }));
    expect(fb.json).toMatchObject({ needConfirmation: true, providerId: "facebook.com" });
    expect(fb.json.idToken).toBeUndefined();
    // Linking with the user's ID token, then unlinking.
    const linked = await api(emu)("signInWithIdp", idpBody("facebook.com", { sub: `fb-${email}`, email: `fb-${email}` }, { idToken: g.json.idToken }));
    expect(linked.json.localId).toBe(g.json.localId);
    const ids = async (idToken: string) => ((await api(emu)("lookup", { idToken })).json.users[0].providerUserInfo as any[]).map((p) => p.providerId).sort();
    expect(await ids(linked.json.idToken)).toEqual(["facebook.com", "github.com", "google.com"]);
    const unlinked = await api(emu)("update", { idToken: linked.json.idToken, deleteProvider: ["google.com"], returnSecureToken: true });
    expect(unlinked.status).toBe(200);
    expect(await ids(unlinked.json.idToken)).toEqual(["facebook.com", "github.com"]);
    // An identity linked to someone else cannot be linked again.
    const other = await api(emu)("signUp", { returnSecureToken: true });
    expect(errorOf(await api(emu)("signInWithIdp", idpBody("github.com", { sub: `gh-${email}` }, { idToken: other.json.idToken })))).toBe("FEDERATED_USER_ID_ALREADY_LINKED");
  });

  test("a verified identity takes over an account whose address was never verified", async () => {
    const email = `take-${rnd()}@example.com`;
    const pw = await api(emu)("signUp", { email, password: "secret-pw-5", returnSecureToken: true });
    const g = await api(emu)("signInWithIdp", idpBody("google.com", { sub: `t-${email}`, email, email_verified: true }));
    expect(g.json).toMatchObject({ localId: pw.json.localId, emailVerified: true, isNewUser: false });
    expect(errorOf(await api(emu)("signInWithPassword", { email, password: "secret-pw-5", returnSecureToken: true }))).toBe("INVALID_PASSWORD");
  });

  const adminCall = async (c: AuthCinder, path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as any };
  };
  const provider = (r: { json: any }) => claimsOf(r.json.idToken).firebase.sign_in_provider;

  test("new ID tokens name the credential just linked, and an email link is the password provider", async () => {
    const email = `prov-${rnd()}@example.com`;
    const byLink = await api(emu)("signInWithEmailLink", { email, oobCode: await linkFor(emu, email) });
    expect(claimsOf(byLink.json.idToken).firebase).toEqual({ sign_in_provider: "password", identities: { email: [email] } });
    const google = await api(emu)("signInWithIdp", idpBody("google.com", { sub: `p-${email}`, name: "P" }, { idToken: byLink.json.idToken }));
    expect(provider(google)).toBe("google.com");
    // The refreshed token too: it is the session that changed.
    const again = await fetch(`http://127.0.0.1:${emu.port}/securetoken.googleapis.com/v1/token?key=k`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=refresh_token&refresh_token=${google.json.refreshToken}`,
    });
    expect(claimsOf(((await again.json()) as any).id_token).firebase.sign_in_provider).toBe("google.com");

    const sent = await api(emu)("sendVerificationCode", { phoneNumber: `+1555${String(Math.random()).slice(2, 9)}` });
    const codes = (await emulatorGet(emu, "verificationCodes")).verificationCodes as any[];
    const phone = await api(emu)("signInWithPhoneNumber", codes.find((x) => x.sessionInfo === sent.json.sessionInfo));
    expect(provider(phone)).toBe("phone");
    expect(provider(await api(emu)("signUp", { idToken: phone.json.idToken, email: `ph-${email}`, password: "secret-pw-7" }))).toBe("password");
    const anon = await api(emu)("signUp", { returnSecureToken: true });
    expect(provider(await api(emu)("update", { idToken: anon.json.idToken, email: `an-${email}`, password: "secret-pw-7", returnSecureToken: true }))).toBe("password");
  });

  test("linking an identity: another account's address is refused, one's own becomes verified, the same identity twice is no sign-in", async () => {
    const [a, b] = [`own-${rnd()}@example.com`, `other-${rnd()}@example.com`];
    const [mine] = await Promise.all([a, b].map((email) => api(emu)("signUp", { email, password: "secret-pw-8", returnSecureToken: true })));
    const link = (sub: string, email: string) => api(emu)("signInWithIdp", idpBody("google.com", { sub, email, email_verified: true }, { idToken: mine!.json.idToken }));
    expect(errorOf(await link(`x-${b}`, b))).toBe("EMAIL_EXISTS");
    const own = await link(`x-${a}`, a);
    expect(own.json).toMatchObject({ localId: mine!.json.localId, emailVerified: true });
    const twice = await link(`x-${a}`, a);
    expect(twice.status).toBe(200);
    expect(twice.json.errorMessage).toBe("FEDERATED_USER_ID_ALREADY_LINKED");
    expect(twice.json.idToken).toBeUndefined();
    // An identity cannot be linked on the client's word.
    expect(errorOf(await api(emu)("update", { idToken: mine!.json.idToken, linkProviderUserInfo: { providerId: "github.com", rawId: "1" } }))).toStartWith("OPERATION_NOT_ALLOWED");
    await emu.admin.updateUser(mine!.json.localId, { disabled: true });
    expect(errorOf(await api(emu)("update", { idToken: mine!.json.idToken, linkProviderUserInfo: { providerId: "github.com", rawId: "1" } }))).toBe("USER_DISABLED");
  });

  test("an ended session's refresh token is TOKEN_EXPIRED, a made-up one INVALID_REFRESH_TOKEN", async () => {
    const refresh = async (token: string) => {
      const r = await fetch(`http://127.0.0.1:${plain.port}/securetoken.googleapis.com/v1/token?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grantType: "refresh_token", refreshToken: token }) });
      return ((await r.json()) as any).error?.message;
    };
    const u = await api(plain)("signUp", { returnSecureToken: true });
    expect(await refresh(u.json.refreshToken)).toBeUndefined();
    await plain.admin.updateUser(u.json.localId, { disabled: true });
    expect(await refresh(u.json.refreshToken)).toBe("TOKEN_EXPIRED");
    expect(await refresh("made-up")).toBe("INVALID_REFRESH_TOKEN");
  });

  test("checkActionCode tells every code's purpose; a used email change names the account", async () => {
    const [email, next] = [`act-${rnd()}@example.com`, `act2-${rnd()}@example.com`];
    const u = await api(emu)("signUp", { email, password: "secret-pw-9", returnSecureToken: true });
    // requestType by its protobuf number, as the Android SDK sends it: 1, 4, 6, 7.
    const sent = await Promise.all([1, 4, 7].map((requestType) => api(emu)("sendOobCode", { requestType, email, newEmail: next, idToken: u.json.idToken, continueUrl: "http://localhost/done" })));
    expect(sent.map((r) => r.json.email)).toEqual([email, email, email]);
    const taken = await api(emu)("signUp", { email: `taken-${next}`, password: "secret-pw-9", returnSecureToken: true });
    expect(taken.status).toBe(200);
    expect(errorOf(await api(emu)("sendOobCode", { requestType: "VERIFY_AND_CHANGE_EMAIL", newEmail: `taken-${next}`, idToken: u.json.idToken }))).toBe("EMAIL_EXISTS");
    // With email enumeration protection the same request says nothing.
    const p = await api(plain)("signUp", { email, password: "secret-pw-9", returnSecureToken: true });
    if (p.status === 200) expect(errorOf(await api(plain)("sendOobCode", { requestType: "VERIFY_AND_CHANGE_EMAIL", newEmail: email, idToken: p.json.idToken }))).not.toBe("EMAIL_EXISTS");
    const link = await linkFor(emu, `act3-${email}`);
    expect((await api(emu)("resetPassword", { oobCode: link })).json).toEqual({ kind: "identitytoolkit#ResetPasswordResponse", requestType: "EMAIL_SIGNIN" });
    const codes = ((await emulatorGet(emu, "oobCodes")).oobCodes as any[]).filter((c) => c.email === email);
    for (const c of codes) {
      const r = await api(emu)("resetPassword", { oobCode: c.oobCode });
      expect(r.json).toMatchObject({ requestType: c.requestType, email });
    }
    expect(codes.map((c) => c.requestType).sort()).toEqual(["PASSWORD_RESET", "VERIFY_AND_CHANGE_EMAIL", "VERIFY_EMAIL"]);
    const change = codes.find((c) => c.requestType === "VERIFY_AND_CHANGE_EMAIL");
    expect(change.newEmail).toBe(next);
    expect((await api(emu)("update", { oobCode: change.oobCode })).json).toMatchObject({ localId: u.json.localId, email: next, emailVerified: true });
    expect(errorOf(await api(emu)("sendOobCode", { requestType: "PASSWORD_RESET", email: next, continueUrl: "noSchemeOrHost" }))).toBe("INVALID_CONTINUE_URI");

    // The new address got an account of its own before the link was opened.
    const [late, wanted] = [`late-${email}`, `wanted-${email}`];
    const l = await api(emu)("signUp", { email: late, password: "secret-pw-9", returnSecureToken: true });
    await api(emu)("sendOobCode", { requestType: "VERIFY_AND_CHANGE_EMAIL", newEmail: wanted, idToken: l.json.idToken, continueUrl: "http://localhost/done" });
    const lateCode = ((await emulatorGet(emu, "oobCodes")).oobCodes as any[]).find((c) => c.newEmail === wanted).oobCode;
    await api(emu)("signUp", { email: wanted, password: "secret-pw-9", returnSecureToken: true });
    const r = await api(emu)("update", { oobCode: lateCode });
    expect([r.status, errorOf(r)]).toEqual([400, "EMAIL_EXISTS"]);
    expect((await emu.admin.getUser(l.json.localId)).email).toBe(late);
  });

  test("a new address ends the user's other sessions, not this one", async () => {
    const email = `sess-${rnd()}@example.com`;
    const one = await api(emu)("signUp", { email, password: "secret-pw-a", returnSecureToken: true });
    const two = await api(emu)("signInWithPassword", { email, password: "secret-pw-a", returnSecureToken: true });
    expect((await api(emu)("update", { idToken: one.json.idToken, email: `n-${email}`, returnSecureToken: true })).status).toBe(200);
    expect((await api(emu)("lookup", { idToken: one.json.idToken })).json.users[0].email).toBe(`n-${email}`);
    expect(errorOf(await api(emu)("lookup", { idToken: two.json.idToken }))).toBe("TOKEN_EXPIRED");
  });

  test("sign-up refuses what only an admin may set, and an empty address is no anonymous sign-in", async () => {
    for (const c of [emu, plain]) {
      expect(errorOf(await api(c)("signUp", { localId: "chosen", returnSecureToken: true }))).toBe("UNEXPECTED_PARAMETER : User ID");
      expect(errorOf(await api(c)("signUp", { email: "", password: "", returnSecureToken: true }))).toBe("INVALID_EMAIL");
    }
    const mfaInfo = [{ phoneInfo: "+15555550177" }, { phoneInfo: "+15555550177" }];
    expect(errorOf(await api(plain)("signUp", { email: `m-${rnd()}@example.com`, password: "secret-pw-b", mfaInfo }))).toStartWith("OPERATION_NOT_ALLOWED");
    const email = `m-${rnd()}@example.com`;
    const u = await api(emu)("signUp", { email, password: "secret-pw-b", mfaInfo });
    expect((await api(emu)("lookup", { idToken: u.json.idToken })).json.users[0].mfaInfo).toHaveLength(1);
    const next = await api(emu)("signInWithPassword", { email, password: "secret-pw-b" });
    expect(next.json.idToken).toBeUndefined();
    expect(next.json.mfaPendingCredential).toBeTruthy();
  });

  test("imports: no overwriting unless asked, contradictions refuse the whole import, a password in the clear signs in", async () => {
    const id = `imp-${rnd()}`;
    const user = { localId: id, email: `${id}@example.com`, displayName: "One", rawPassword: "secret-pw-c" };
    expect((await adminCall(emu, ":batchCreate", { users: [user] })).json).toEqual({});
    expect((await api(emu)("signInWithPassword", { email: user.email, password: user.rawPassword })).json.localId).toBe(id);
    expect((await adminCall(emu, ":batchCreate", { users: [{ localId: id, displayName: "Two" }] })).json.error).toEqual([{ index: 0, message: "localId belongs to an existing account - can not overwrite." }]);
    expect((await emu.admin.getUser(id)).displayName).toBe("One");
    expect((await adminCall(emu, ":batchCreate", { allowOverwrite: true, users: [{ ...user, displayName: "Two" }] })).json).toEqual({});
    expect((await emu.admin.getUser(id)).displayName).toBe("Two");
    const refused = async (body: object) => (await adminCall(emu, ":batchCreate", body)).json.error.message;
    expect(await refused({ users: [] })).toBe("MISSING_USER_ACCOUNT");
    expect(await refused({ users: [{ localId: "a" }, { localId: "a" }] })).toBe("DUPLICATE_LOCAL_ID : a");
    expect(await refused({ sanityCheck: true, users: [{ localId: "a", email: "s@example.com" }, { localId: "b", email: "s@example.com" }] })).toBe("DUPLICATE_EMAIL : s@example.com");
  });

  test("batchDelete without force deletes only disabled accounts", async () => {
    const [on, off] = [`on-${rnd()}`, `off-${rnd()}`];
    await Promise.all([emu.admin.createUser({ uid: on }), emu.admin.createUser({ uid: off, disabled: true })]);
    const r = await adminCall(emu, ":batchDelete", { localIds: ["none", on, off] });
    expect(r.json.errors).toEqual([{ index: 1, localId: on, message: "NOT_DISABLED : Disable the account before batch deletion." }]);
    const left = await emu.admin.getUsers([{ uid: on }, { uid: off }]);
    expect(left.users.map((u) => u.uid)).toEqual([on]);
    expect((await adminCall(emu, ":batchDelete", { localIds: [] })).json.error.message).toBe("LOCAL_ID_LIST_EXCEEDS_LIMIT");
  });

  test("second factors over the admin API: a malformed list changes nothing, a repeated number is one factor", async () => {
    const uid = `mf-${rnd()}`;
    await emu.admin.createUser({ uid, email: `${uid}@example.com`, emailVerified: true });
    const enrolledAt = "2023-04-05T06:07:28.000Z";
    const phone = { phoneInfo: "+15555550178", mfaEnrollmentId: `${uid}-1`, enrolledAt };
    const factors = async () => (await adminCall(emu, ":lookup", { localId: [uid] })).json.users[0].mfaInfo;
    expect((await adminCall(emu, ":update", { localId: uid, mfa: { enrollments: [phone, { ...phone, mfaEnrollmentId: `${uid}-2` }] } })).status).toBe(200);
    expect(await factors()).toEqual([{ mfaEnrollmentId: `${uid}-1`, phoneInfo: phone.phoneInfo, unobfuscatedPhoneInfo: phone.phoneInfo, enrolledAt }]);
    expect((await adminCall(emu, ":update", { localId: uid, mfa: { enrollments: "none" } })).status).toBe(400);
    // An entry of neither kind is no TOTP factor.
    expect((await adminCall(emu, ":update", { localId: uid, mfa: { enrollments: [{ mfaEnrollmentId: "x" }] } })).json.error.message).toBe("INVALID_MFA_PHONE_NUMBER : Invalid format.");
    const same = await adminCall(emu, ":update", { localId: uid, mfa: { enrollments: [phone, { ...phone, phoneInfo: "+15555550179" }] } });
    expect(same.json.error.message).toBe("DUPLICATE_MFA_ENROLLMENT_ID");
    expect(await factors()).toHaveLength(1);
    // A factor id another user has: said as such, not as an address in use.
    await emu.admin.createUser({ uid: `${uid}-b` });
    expect((await adminCall(emu, ":update", { localId: `${uid}-b`, mfa: { enrollments: [phone] } })).json.error.message).toBe("DUPLICATE_MFA_ENROLLMENT_ID");
    expect((await adminCall(emu, ":update", { localId: uid, mfa: {} })).status).toBe(200);
    expect(await factors()).toBeUndefined();
  });

  test("fake identity tokens are refused outside emulator mode", async () => {
    const r = await api(plain)("signInWithIdp", idpBody("google.com", { sub: "nope", email: "nope@example.com", email_verified: true }));
    expect(r.status).toBe(400);
    expect(r.json.idToken).toBeUndefined();
  });

  test("a phone number: updatePhoneNumber replaces it; one another account has gives a temporary proof for that account", async () => {
    const codeFor = async (phoneNumber: string) => {
      const sent = await api(emu)("sendVerificationCode", { phoneNumber, recaptchaToken: "fake" });
      const all = (await emulatorGet(emu, "verificationCodes")).verificationCodes as any[];
      return { sessionInfo: sent.json.sessionInfo as string, code: all.find((x) => x.sessionInfo === sent.json.sessionInfo).code as string };
    };
    const n = () => `+1555${Math.floor(1000000 + Math.random() * 8999999)}`;
    const [a, b] = [n(), n()];
    const owner = await api(emu)("signInWithPhoneNumber", { ...(await codeFor(a)) });
    expect(owner.json.isNewUser).toBe(true);
    const moved = await api(emu)("signInWithPhoneNumber", { idToken: owner.json.idToken, ...(await codeFor(b)) });
    expect(moved.status).toBe(200);
    expect(moved.json.phoneNumber).toBe(b);
    const anon = await api(emu)("signUp", { returnSecureToken: true });
    const taken = await api(emu)("signInWithPhoneNumber", { idToken: anon.json.idToken, ...(await codeFor(b)) });
    expect(taken.status).toBe(200);
    expect(taken.json.idToken).toBeUndefined();
    expect(taken.json.phoneNumber).toBe(b);
    const proof = taken.json.temporaryProof as string;
    expect(proof).toBeTruthy();
    expect(errorOf(await api(emu)("signInWithPhoneNumber", { phoneNumber: a, temporaryProof: proof }))).toBe("INVALID_TEMPORARY_PROOF");
    // That wrong try used it up as well: a proof works once.
    const again = await api(emu)("signInWithPhoneNumber", { idToken: anon.json.idToken, ...(await codeFor(b)) });
    const signedIn = await api(emu)("signInWithPhoneNumber", { phoneNumber: b, temporaryProof: again.json.temporaryProof });
    expect(signedIn.json).toMatchObject({ localId: owner.json.localId, isNewUser: false, phoneNumber: b });
    expect(errorOf(await api(emu)("signInWithPhoneNumber", { phoneNumber: b, temporaryProof: again.json.temporaryProof }))).toBe("INVALID_TEMPORARY_PROOF");
  });

  test("admin lookups hand out the password hash and salt, as the emulator does", async () => {
    const email = `hash-${rnd()}@example.com`;
    const u = await api(emu)("signUp", { email, password: "secret-pw-6", returnSecureToken: true });
    const r = await fetch(`http://127.0.0.1:${emu.port}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:lookup`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: JSON.stringify({ localId: [u.json.localId] }),
    });
    const user = ((await r.json()) as any).users[0];
    const { rows } = await emu.db.pool.query(`select password from account where "userId" = $1 and "providerId" = 'credential'`, [u.json.localId]);
    const [salt, key] = String(rows[0].password).split(":");
    expect(user.passwordHash).toBe(Buffer.from(key!, "hex").toString("base64"));
    expect(user.salt).toBe(Buffer.from(salt!, "hex").toString("base64"));
  });

  test("admin calls without a project in the path, an email link without a continue URL, camelCase refresh fields", async () => {
    const post = async (c: AuthCinder, path: string, body: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`http://127.0.0.1:${c.port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const owner = { authorization: "Bearer owner" };
    const uid = `bare-${rnd()}`;
    const V1 = "/identitytoolkit.googleapis.com/v1/accounts";
    expect((await post(emu, `${V1}:signUp`, { localId: uid, displayName: "Bare" }, owner)).json.localId).toBe(uid);
    expect((await post(emu, `${V1}:lookup`, { localId: [uid] }, owner)).json.users[0].displayName).toBe("Bare");
    // Without the emulator mode a bearer token changes nothing: the call is a client's, and has no ID token.
    expect((await post(plain, `${V1}:lookup`, { localId: [uid] }, owner)).json.error.message).toBe("MISSING_ID_TOKEN");
    expect((await post(emu, `${V1}:lookup`, { localId: [uid] })).json.error.message).toBe("MISSING_ID_TOKEN");

    const made = await post(emu, `${V1}:sendOobCode`, { email: `made-${rnd()}@example.com`, requestType: "EMAIL_SIGNIN", returnOobLink: true }, owner);
    expect(made.json.oobCode).toBe(new URL(made.json.oobLink).searchParams.get("oobCode"));
    const listed = async () => ((await emulatorGet(emu, "oobCodes")).oobCodes as any[]).filter((x) => x.oobCode === made.json.oobCode).map((x) => x.requestType);
    expect(await listed()).toEqual(["EMAIL_SIGNIN"]);
    expect((await api(emu)("signInWithEmailLink", { email: made.json.email, oobCode: made.json.oobCode })).status).toBe(200);
    expect(await listed()).toEqual([]);

    const email = `link-${rnd()}@example.com`;
    expect((await api(emu)("sendOobCode", { email, requestType: "EMAIL_SIGNIN" })).json.email).toBe(email);
    expect(errorOf(await api(plain)("sendOobCode", { email, requestType: "EMAIL_SIGNIN" }))).toBe("MISSING_CONTINUE_URI");

    const { json: user } = await api(emu)("signUp", { returnSecureToken: true });
    const STS = "/securetoken.googleapis.com/v1/token";
    expect((await post(emu, STS, { grantType: "refresh_token", refreshToken: user.refreshToken })).json.user_id).toBe(user.localId);
    expect((await post(emu, STS, { refreshToken: user.refreshToken })).json.error.message).toBe("MISSING_GRANT_TYPE");
    expect((await post(emu, STS, { grantType: "refresh_token" })).json.error.message).toBe("MISSING_REFRESH_TOKEN");
  });

  test("importing users: an unreadable entry is an error of that entry, the others are imported; session cookies last 14 days by default", async () => {
    const admin = async (verb: string, body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${emu.port}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}${verb}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer owner" }, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const id = rnd();
    const r = await admin("/accounts:batchCreate", {
      users: [
        { localId: `${id}-a`, customAttributes: "not json" },
        { localId: `${id}-b`, displayName: "B" },
        { localId: `${id}-c`, providerUserInfo: [{ providerId: "google.com" }] },
        { localId: `${id}-d`, email: "not an email" },
        { localId: `${id}-e`, displayName: "E" },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.json.error.map((e: any) => e.index)).toEqual([0, 2, 3]);
    const found = await admin("/accounts:lookup", { localId: ["a", "b", "c", "d", "e"].map((x) => `${id}-${x}`) });
    expect(found.json.users.map((u: any) => u.displayName).sort()).toEqual(["B", "E"]);

    const { json: user } = await api(emu)("signUp", { returnSecureToken: true });
    const { sessionCookie } = (await admin(":createSessionCookie", { idToken: user.idToken })).json;
    const c = claimsOf(sessionCookie);
    expect(c.exp - c.iat).toBe(14 * 24 * 3600);
    expect((await admin(":createSessionCookie", {})).json.error.message).toBe("MISSING_ID_TOKEN");
  });

  test("the emulator endpoints: codes by sessionInfo, a fake reCAPTCHA key, and clearing every account", async () => {
    const send = await api(emu)("sendVerificationCode", { phoneNumber: "+15555550100", recaptchaToken: "fake" });
    const codes = (await emulatorGet(emu, "verificationCodes")).verificationCodes as any[];
    const mine = codes.find((x) => x.sessionInfo === send.json.sessionInfo);
    expect(mine?.phoneNumber).toBe("+15555550100");
    // A used code leaves the list, so the next one for the number is found first.
    expect((await api(emu)("signInWithPhoneNumber", { sessionInfo: mine.sessionInfo, code: mine.code })).status).toBe(200);
    expect(((await emulatorGet(emu, "verificationCodes")).verificationCodes as any[]).some((x) => x.sessionInfo === mine.sessionInfo)).toBe(false);
    const params = await (await fetch(`http://127.0.0.1:${emu.port}/identitytoolkit.googleapis.com/v1/recaptchaParams?key=k`)).json();
    expect((params as any).recaptchaSiteKey).toBeTruthy();
    const plainParams = await (await fetch(`http://127.0.0.1:${plain.port}/identitytoolkit.googleapis.com/v1/recaptchaParams?key=k`)).json();
    expect((plainParams as any).recaptchaSiteKey).toBeUndefined();
    expect((await fetch(`http://127.0.0.1:${plain.port}/emulator/v1/projects/${PROJECT}/oobCodes`)).status).toBe(404);

    const del = await fetch(`http://127.0.0.1:${emu.port}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await emu.admin.listUsers(10)).users).toEqual([]);
    expect((await emulatorGet(emu, "oobCodes")).oobCodes).toEqual([]);
  });
});
