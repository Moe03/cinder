import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { Auth, getAuth, auth as authNs, AdminAuthError } from "../src/admin";
import { api, AUDIENCE, idTokenFor, SECRET, startHarness, type Harness } from "./helpers";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

async function sessionFor(email: string, password: string) {
  const r = await api(h, "/sign-in/email", { body: { email, password } });
  if (!r.token) throw new Error("sign-in failed: " + r.text);
  return r.token;
}

describe("admin auth: users", () => {
  test("createUser keeps the given uid and returns a Firebase-shaped record", async () => {
    const u = await h.admin.createUser({ uid: "uidCreate0001", email: "Create@Example.com", emailVerified: true, displayName: "Cee", photoURL: "https://img.test/a.png" });
    expect(u.uid).toBe("uidCreate0001");
    expect(u.email).toBe("create@example.com");
    expect(u.emailVerified).toBe(true);
    expect(u.displayName).toBe("Cee");
    expect(u.photoURL).toBe("https://img.test/a.png");
    expect(u.disabled).toBe(false);
    expect(u.providerData).toEqual([]);
    expect(typeof u.metadata.creationTime).toBe("string");
    expect(u.metadata.lastSignInTime).toBeNull();
    expect(JSON.parse(JSON.stringify(u)).uid).toBe("uidCreate0001");
  });

  test("createUser without uid generates a 28-char Firebase-style uid", async () => {
    const u = await h.admin.createUser({ email: "auto@example.com" });
    expect(u.uid).toMatch(/^[A-Za-z0-9]{28}$/);
  });

  test("createUser({ uid }) without email works and hides the placeholder email", async () => {
    const u = await h.admin.createUser({ uid: "noEmailUser01" });
    expect(u.email).toBeUndefined();
    const again = await h.admin.getUser("noEmailUser01");
    expect(again.email).toBeUndefined();
  });

  test("createUser errors use Firebase codes", async () => {
    expect(await code(h.admin.createUser({ uid: "uidCreate0001" }))).toBe("auth/uid-already-exists");
    expect(await code(h.admin.createUser({ email: "create@example.com" }))).toBe("auth/email-already-exists");
    expect(await code(h.admin.createUser({ email: "not-an-email" }))).toBe("auth/invalid-email");
    expect(await code(h.admin.createUser({ email: "pw@example.com", password: "123" }))).toBe("auth/invalid-password");
    expect(await code(h.admin.createUser({ phoneNumber: "12345" }))).toBe("auth/invalid-phone-number");
  });

  test("getUser / getUserByEmail", async () => {
    expect((await h.admin.getUserByEmail("CREATE@example.com")).uid).toBe("uidCreate0001");
    expect(await code(h.admin.getUser("missing-uid"))).toBe("auth/user-not-found");
    expect(await code(h.admin.getUserByEmail("missing@example.com"))).toBe("auth/user-not-found");
    expect(await code(h.admin.getUserByEmail("bad"))).toBe("auth/invalid-email");
    const err = await h.admin.getUser("missing-uid").catch((e) => e);
    expect(err).toBeInstanceOf(AdminAuthError);
    expect(err.errorInfo.code).toBe("auth/user-not-found");
  });

  test("createUser with password allows email sign-in and shows the password provider", async () => {
    await h.admin.createUser({ uid: "pwUser000001", email: "pw-user@example.com", password: "s3cret-pass" });
    const u = await h.admin.getUser("pwUser000001");
    expect(u.providerData.map((p) => p.providerId)).toEqual(["password"]);
    expect(u.providerData[0]!.uid).toBe("pw-user@example.com");
    const token = await sessionFor("pw-user@example.com", "s3cret-pass");
    expect(token).toBeTruthy();
    expect((await h.admin.getUser("pwUser000001")).metadata.lastSignInTime).not.toBeNull();
  });

  test("updateUser changes profile, email, password and disabled", async () => {
    await h.admin.createUser({ uid: "updUser00001", email: "upd@example.com", password: "first-pass" });
    const u = await h.admin.updateUser("updUser00001", {
      email: "Upd2@example.com",
      emailVerified: true,
      displayName: "Upd",
      photoURL: null,
      phoneNumber: "+15555550100",
      password: "second-pass",
    });
    expect(u.email).toBe("upd2@example.com");
    expect(u.emailVerified).toBe(true);
    expect(u.displayName).toBe("Upd");
    expect(u.photoURL).toBeUndefined();
    expect(u.phoneNumber).toBe("+15555550100");
    expect(await sessionFor("upd2@example.com", "second-pass")).toBeTruthy();
    expect(await code(h.admin.updateUser("updUser00001", { email: "create@example.com" }))).toBe("auth/email-already-exists");
    expect(await code(h.admin.updateUser("nope-uid", { displayName: "x" }))).toBe("auth/user-not-found");

    const disabled = await h.admin.updateUser("updUser00001", { disabled: true });
    expect(disabled.disabled).toBe(true);
    const r = await api(h, "/sign-in/email", { body: { email: "upd2@example.com", password: "second-pass" } });
    expect(r.res.status).toBe(403);
  });

  test("deleteUser removes the user and its sessions", async () => {
    await h.admin.createUser({ uid: "delUser00001", email: "del@example.com", password: "del-pass-1" });
    const token = await sessionFor("del@example.com", "del-pass-1");
    await h.admin.deleteUser("delUser00001");
    expect(await code(h.admin.getUser("delUser00001"))).toBe("auth/user-not-found");
    expect((await api(h, "/get-session", { token })).json).toBeNull();
    expect(await code(h.admin.deleteUser("delUser00001"))).toBe("auth/user-not-found");
  });

  test("setCustomUserClaims stores claims and rejects reserved ones", async () => {
    await h.admin.setCustomUserClaims("uidCreate0001", { admin: true, tier: "gold" });
    expect((await h.admin.getUser("uidCreate0001")).customClaims).toEqual({ admin: true, tier: "gold" });
    expect(await code(h.admin.setCustomUserClaims("uidCreate0001", { sub: "x" }))).toBe("auth/argument-error");
    await h.admin.setCustomUserClaims("uidCreate0001", null);
    // Firebase (and its emulator) report {} once claims were cleared, never undefined again.
    expect((await h.admin.getUser("uidCreate0001")).customClaims).toEqual({});
    expect((await h.admin.createUser({})).customClaims).toBeUndefined();
  });

  test("getAuth() and auth() return cached instances", () => {
    expect(getAuth()).toBe(getAuth());
    expect(authNs()).toBe(getAuth());
    expect(getAuth({ name: "other" })).not.toBe(getAuth());
  });
});

describe("admin auth: tokens", () => {
  test("verifyIdToken returns a Firebase-shaped decoded token with custom claims", async () => {
    await h.admin.createUser({ uid: "tokUser00001", email: "tok@example.com", password: "tok-pass-1", displayName: "Tok", photoURL: "https://img.test/t.png", emailVerified: true });
    await h.admin.setCustomUserClaims("tokUser00001", { role: "owner" });
    const session = await sessionFor("tok@example.com", "tok-pass-1");
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, session));
    expect(decoded.uid).toBe("tokUser00001");
    expect(decoded.sub).toBe("tokUser00001");
    expect(decoded.email).toBe("tok@example.com");
    expect(decoded.email_verified).toBe(true);
    expect(decoded.name).toBe("Tok");
    expect(decoded.picture).toBe("https://img.test/t.png");
    expect(decoded.role).toBe("owner");
    expect(decoded.firebase.sign_in_provider).toBe("password");
    expect(decoded.aud).toBe("cinder-test");
    expect(decoded.iss).toBe(h.baseURL);
    expect(decoded.exp - decoded.iat).toBe(3600);
    expect(decoded.auth_time).toBeLessThanOrEqual(decoded.iat);
  });

  test("verifyIdToken rejects garbage, tampered and expired tokens", async () => {
    expect(await code(h.admin.verifyIdToken(""))).toBe("auth/argument-error");
    expect(await code(h.admin.verifyIdToken("not.a.jwt"))).toBe("auth/argument-error");
    const session = await sessionFor("tok@example.com", "tok-pass-1");
    const token = await idTokenFor(h, session);
    const [hd, , sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "someone-else", aud: "cinder-test", iss: h.baseURL, exp: 9999999999 })).toString("base64url");
    expect(await code(h.admin.verifyIdToken(`${hd}.${forged}.${sig}`))).toBe("auth/argument-error");
    // A custom token is not an ID token.
    expect(await code(h.admin.verifyIdToken(await h.admin.createCustomToken("tokUser00001")))).toBe("auth/argument-error");
    setSystemTime(new Date(Date.now() + 2 * 3600 * 1000));
    try {
      expect(await code(h.admin.verifyIdToken(token))).toBe("auth/id-token-expired");
    } finally {
      setSystemTime();
    }
  });

  test("checkRevoked: sign-out, revokeRefreshTokens and disabled users", async () => {
    await h.admin.createUser({ uid: "revUser00001", email: "rev@example.com", password: "rev-pass-1" });
    let session = await sessionFor("rev@example.com", "rev-pass-1");
    let token = await idTokenFor(h, session);
    expect((await h.admin.verifyIdToken(token, true)).uid).toBe("revUser00001");

    await api(h, "/sign-out", { body: {}, token: session });
    expect((await h.admin.verifyIdToken(token, false)).uid).toBe("revUser00001"); // still valid without the check
    expect(await code(h.admin.verifyIdToken(token, true))).toBe("auth/id-token-revoked");
    // The default checks (unlike firebase-admin); checkRevoked: false in the config restores Firebase's default.
    expect(await code(h.admin.verifyIdToken(token))).toBe("auth/id-token-revoked");
    const firebaseDefault = new Auth({ pool: h.pool, secret: SECRET, issuer: h.baseURL, audience: AUDIENCE, checkRevoked: false });
    expect((await firebaseDefault.verifyIdToken(token)).uid).toBe("revUser00001");

    session = await sessionFor("rev@example.com", "rev-pass-1");
    token = await idTokenFor(h, session);
    await h.admin.revokeRefreshTokens("revUser00001");
    expect(await code(h.admin.verifyIdToken(token, true))).toBe("auth/id-token-revoked");
    expect((await api(h, "/get-session", { token: session })).json).toBeNull();

    await new Promise((r) => setTimeout(r, 1100)); // auth_time has second precision
    session = await sessionFor("rev@example.com", "rev-pass-1");
    token = await idTokenFor(h, session);
    expect((await h.admin.verifyIdToken(token, true)).uid).toBe("revUser00001");
    await h.admin.updateUser("revUser00001", { disabled: true });
    expect(await code(h.admin.verifyIdToken(token, true))).toBe("auth/user-disabled");
  });

  test("a password or address set by an admin signs the user out everywhere; other changes do not", async () => {
    await h.admin.createUser({ uid: "resetUser001", email: "reset@example.com", password: "old-pass-1" });
    let session = await sessionFor("reset@example.com", "old-pass-1");
    let token = await idTokenFor(h, session);
    await h.admin.updateUser("resetUser001", { displayName: "Reset", email: "Reset@example.com", emailVerified: true });
    expect((await h.admin.verifyIdToken(token, true)).uid).toBe("resetUser001");

    await h.admin.updateUser("resetUser001", { password: "new-pass-1" });
    expect(await code(h.admin.verifyIdToken(token, true))).toBe("auth/id-token-revoked");
    expect((await api(h, "/get-session", { token: session })).json).toBeNull();
    expect((await h.admin.getUser("resetUser001")).tokensValidAfterTime).toBeTruthy();

    await new Promise((r) => setTimeout(r, 1100)); // auth_time has second precision
    session = await sessionFor("reset@example.com", "new-pass-1");
    token = await idTokenFor(h, session);
    expect((await h.admin.verifyIdToken(token, true)).uid).toBe("resetUser001");
    await h.admin.updateUser("resetUser001", { email: "moved@example.com" });
    expect(await code(h.admin.verifyIdToken(token, true))).toBe("auth/id-token-revoked");
  });

  test("createCustomToken validates input", async () => {
    expect(await code(h.admin.createCustomToken(""))).toBe("auth/invalid-uid");
    expect(await code(h.admin.createCustomToken("x".repeat(129)))).toBe("auth/invalid-uid");
    expect(await code(h.admin.createCustomToken("abc", { iss: "x" }))).toBe("auth/argument-error");
    expect(await code(h.admin.createCustomToken("abc", { big: "x".repeat(1200) }))).toBe("auth/claims-too-large");
    expect((await h.admin.createCustomToken("abc", { isGuest: true })).split(".")).toHaveLength(3);
  });

  test("custom token round trip: same uid, claims in ID token, provider custom", async () => {
    const ct = await h.admin.createCustomToken("ctUser000001", { isGuest: true, orgId: "org1" });
    const r = await api(h, "/custom-token/sign-in", { body: { token: ct } });
    expect(r.res.status).toBe(200);
    expect(r.json.user.uid).toBe("ctUser000001");
    expect(r.json.user.email).toBeNull();
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, r.token!));
    expect(decoded.uid).toBe("ctUser000001");
    expect(decoded.isGuest).toBe(true);
    expect(decoded.orgId).toBe("org1");
    expect(decoded.firebase.sign_in_provider).toBe("custom");
    expect(decoded.email).toBeUndefined();
    // Existing users keep their profile; the token can be reused while valid (Firebase semantics).
    const again = await api(h, "/custom-token/sign-in", { body: { token: ct } });
    expect(again.json.user.uid).toBe("ctUser000001");
    expect((await h.admin.getUser("ctUser000001")).providerData).toEqual([]);
  });
});
