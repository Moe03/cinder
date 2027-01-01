// The second-factor gate (mfa-gate.ts): a user with an enrolled second factor gets no session, ID token, refresh
// token or cookie from any first factor until the second factor passes. One test that the first factor alone gets
// nothing and one that the second factor completes it, per sign-in method and per side door, through the web SDK
// and the auth API. A database trigger records every session row ever inserted, so a session that was created and
// dropped again (Better Auth's own password challenge did that) counts too. Synthetic users only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  _resetAuthInstances,
  configureWebAuth,
  getAuth,
  getMultiFactorResolver,
  getRedirectResult,
  GithubAuthProvider,
  GoogleAuthProvider,
  linkWithCredential,
  OAuthProvider,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  reauthenticateWithCredential,
  sendSignInLinkToEmail,
  signInAnonymously,
  signInWithCredential,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signInWithEmailLink,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type ApplicationVerifier,
  type Auth,
  type UserCredential,
} from "../src/web";
import { api, CookieJar, fakeWindow, idTokenFor, startHarness, type Harness } from "./helpers";

let h: Harness;
let oidc: ReturnType<typeof Bun.serve>;
const realFetch = globalThis.fetch;
const sms: { phoneNumber: string; code: string; purpose: string }[] = [];
const verifier: ApplicationVerifier = { type: "recaptcha", verify: async () => "ok" };
const codeFor = (phone: string) => sms.filter((m) => m.phoneNumber === phone).at(-1)!.code;
let phoneSeq = 100;
const nextPhone = () => `+1555010${String(phoneSeq++).padStart(4, "0")}`;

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
const until = async (fn: () => unknown, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());

// Google ID tokens the test signs (the server's google.verifyIdToken checks them).
const G_KEY = "mfa-gate-test-google-key";
function googleToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "test-client-id.apps.googleusercontent.com", iat: now, exp: now + 600, email_verified: true, ...claims })).toString("base64url");
  return `${head}.${body}.${createHmac("sha256", G_KEY).update(`${head}.${body}`).digest("base64url")}`;
}
function verifyGoogle(token: string): any | null {
  const [head, body, sig] = token.split(".");
  if (!sig || createHmac("sha256", G_KEY).update(`${head}.${body}`).digest("base64url") !== sig) return null;
  const c = JSON.parse(Buffer.from(body!, "base64url").toString());
  return c.exp > Date.now() / 1000 ? c : null;
}

// The fake GitHub (one user per authorization code) and a fake OIDC provider.
const githubUsers = new Map<string, { id: number; login: string; name: string; email: string }>();
const githubTokens = new Map<string, string>();
const oidcUsers = new Map<string, { sub: string; email: string; name: string }>();
const oidcTokens = new Map<string, string>();

/** The provider's consent page: back to the callback with `code`. */
async function consent(jar: CookieJar, startUrl: string, code: string): Promise<Response> {
  const start = await jar.fetch(startUrl);
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("location")!);
  const back = new URL(authorize.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authorize.searchParams.get("state")!);
  return jar.fetch(back.toString());
}

/** Every session row ever inserted for `uid` (the trigger below), including ones deleted again. */
async function sessionsMade(uid: string): Promise<number> {
  const { rows } = await h.pool.query(`select count(*)::int as n from test_session_log where user_id = $1`, [uid]);
  return rows[0].n;
}

/** Enrols an SMS second factor for the session `token`; returns the factor uid. */
async function enrolSms(token: string, phone: string): Promise<string> {
  const start = await api(h, "/mfa/phone/start-enrollment", { body: { phoneNumber: phone }, token });
  expect(start.res.status).toBe(200);
  const done = await api(h, "/mfa/enroll", { body: { factorId: "phone", sessionInfo: start.json.sessionInfo, code: codeFor(phone), displayName: "Phone" }, token });
  expect(done.res.status).toBe(200);
  return done.json.factor.uid;
}

/** A password user with a verified email and an SMS second factor. */
async function mfaUser(uid: string, opts: { phone?: string } = {}) {
  const email = `${uid.toLowerCase()}@example.test`;
  const password = `pw-${uid}-0`;
  const phone = opts.phone ?? nextPhone();
  await h.admin.createUser({ uid, email, password, emailVerified: true });
  const r = await api(h, "/sign-in/email", { body: { email, password } });
  const factor = await enrolSms(r.json.token, phone);
  return { uid, email, password, phone, factor, session: r.json.token as string };
}

/** Finishes a multi-factor error with an SMS code (the web resolver). */
async function resolveSms(auth: Auth, err: any, phone: string): Promise<UserCredential> {
  expect(err?.code).toBe("auth/multi-factor-auth-required");
  const resolver = getMultiFactorResolver(auth, err);
  const hint = resolver.hints.find((x) => x.factorId === "phone")!;
  expect(hint.phoneNumber).toBe(`+*******${phone.slice(-4)}`);
  const verificationId = await new PhoneAuthProvider(auth).verifyPhoneNumber({ multiFactorHint: hint, session: resolver.session }, verifier);
  return resolver.resolveSignIn(PhoneMultiFactorGenerator.assertion(PhoneAuthProvider.credential(verificationId, codeFor(phone))));
}

function freshAuth(href = "http://app.test/login") {
  const w = ((globalThis as any).window = fakeWindow(href));
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
  return { w, auth: getAuth() };
}

beforeAll(async () => {
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === "github.com" && u.pathname === "/login/oauth/access_token") {
      const code = new URLSearchParams(await req.text()).get("code")!;
      if (!githubUsers.has(code)) return Response.json({ error: "bad_verification_code" });
      githubTokens.set("gho_" + code, code);
      return Response.json({ access_token: "gho_" + code, token_type: "bearer", scope: "read:user,user:email" });
    }
    if (u.host === "api.github.com") {
      const code = githubTokens.get(String(req.headers.get("authorization")).replace(/^(Bearer|token) /, ""));
      const user = code ? githubUsers.get(code) : undefined;
      if (!user) return new Response("{}", { status: 401 });
      if (u.pathname === "/user") return Response.json({ id: user.id, login: user.login, name: user.name, email: user.email });
      if (u.pathname === "/user/emails") return Response.json([{ email: user.email, primary: true, verified: true }]);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  oidc = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const base = `http://127.0.0.1:${oidc.port}`;
      if (u.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          userinfo_endpoint: `${base}/userinfo`,
          jwks_uri: `${base}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      if (u.pathname === "/token") {
        const code = new URLSearchParams(await req.text()).get("code")!;
        if (!oidcUsers.has(code)) return Response.json({ error: "invalid_grant" }, { status: 400 });
        oidcTokens.set("oidc-at-" + code, code);
        return Response.json({ access_token: "oidc-at-" + code, token_type: "Bearer", expires_in: 3600 });
      }
      if (u.pathname === "/userinfo") {
        const code = oidcTokens.get(String(req.headers.get("authorization")).replace(/^Bearer /, ""));
        const user = code ? oidcUsers.get(code) : undefined;
        return user ? Response.json({ ...user, email_verified: true }) : new Response("{}", { status: 401 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  h = await startHarness({
    anonymous: true,
    phone: { sendSms: (m) => void sms.push(m), appVerification: false, perNumber: null },
    google: {
      clientId: "test-client-id.apps.googleusercontent.com",
      clientSecret: "test-client-secret",
      verifyIdToken: async (token: string) => !!verifyGoogle(token),
      getUserInfo: async (t: any) => {
        const c = verifyGoogle(t.idToken);
        return c ? { user: { id: c.sub, email: c.email, name: c.name ?? "", emailVerified: true }, data: c } : null;
      },
    } as any,
    oauth: { github: { clientId: "gh-client", clientSecret: "gh-secret" } },
    oidc: { acme: { clientId: "acme-client", clientSecret: "acme-secret", issuer: `http://127.0.0.1:${oidc.port}`, pkce: true } },
  });
  await h.pool.query(`create table test_session_log (user_id text not null)`);
  await h.pool.query(`create function test_log_session() returns trigger language plpgsql as $$ begin insert into test_session_log values (new."userId"); return new; end $$`);
  await h.pool.query(`create trigger test_log_session after insert on session for each row execute function test_log_session()`);
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).window;
  _resetAuthInstances();
  oidc?.stop(true);
  await h?.close();
});

describe("every first factor waits for the second factor", () => {
  test("password: the answer is a challenge, no session, token or session cookie", async () => {
    const u = await mfaUser("gatePass01");
    const before = await sessionsMade(u.uid);
    const r = await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } });
    expect(r.res.status).toBe(200);
    expect(r.json).toMatchObject({ twoFactorRedirect: true, user: { uid: u.uid }, signInProvider: "password" });
    expect(r.json.mfaPendingCredential).toMatch(/^2fa-[A-Za-z0-9]{32}$/);
    expect(r.json.token).toBeUndefined();
    expect(r.token).toBeNull();
    expect(r.res.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
    // Better Auth's own challenge created the session and deleted it again; none is made now.
    expect(await sessionsMade(u.uid)).toBe(before);
  });

  test("password: the SMS code finishes it (web resolver)", async () => {
    const u = await mfaUser("gatePass02");
    const { auth } = freshAuth();
    const err = await caught(signInWithEmailAndPassword(auth, u.email, u.password));
    expect(auth.currentUser).toBeNull();
    const cred = await resolveSms(auth, err, u.phone);
    expect(cred.user.uid).toBe(u.uid);
    const r = await cred.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["password", "phone"]);
    await signOut(auth);
  });

  test("email link: the link alone signs nobody in", async () => {
    const u = await mfaUser("gateLink01");
    const { auth } = freshAuth();
    await sendSignInLinkToEmail(auth, u.email, { url: "http://app.test/finish", handleCodeInApp: true });
    const link = h.mail.links.filter((l) => l.email === u.email).at(-1)!.url;
    const before = await sessionsMade(u.uid);
    const err = await caught(signInWithEmailLink(auth, u.email, link));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser).toBeNull();
    expect(await sessionsMade(u.uid)).toBe(before);
  });

  test("email link: with the second factor it signs in, as password like Firebase", async () => {
    const u = await mfaUser("gateLink02");
    const { auth } = freshAuth();
    await sendSignInLinkToEmail(auth, u.email, { url: "http://app.test/finish", handleCodeInApp: true });
    const link = h.mail.links.filter((l) => l.email === u.email).at(-1)!.url;
    const cred = await resolveSms(auth, await caught(signInWithEmailLink(auth, u.email, link)), u.phone);
    expect(cred.user.uid).toBe(u.uid);
    const r = await cred.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["password", "phone"]);
    // The link was for this address: another address with the same link was refused before (one use anyway).
    await signOut(auth);
  });

  test("email link to another address than the one given: refused after the second factor too", async () => {
    const u = await mfaUser("gateLink03");
    const { auth } = freshAuth();
    await sendSignInLinkToEmail(auth, u.email, { url: "http://app.test/finish", handleCodeInApp: true });
    const link = h.mail.links.filter((l) => l.email === u.email).at(-1)!.url;
    const err = await caught(signInWithEmailLink(auth, "someone-else@example.test", link));
    expect((await caught(resolveSms(auth, err, u.phone))).code).toBe("auth/invalid-email");
    expect(auth.currentUser).toBeNull();
  });

  test("provider ID token credential (Google): no session from the credential alone", async () => {
    const { auth } = freshAuth();
    const tok = googleToken({ sub: "g-gate-1", email: "gate-google1@example.test", name: "G One" });
    const first = await signInWithCredential(auth, GoogleAuthProvider.credential(tok));
    const uid = first.user.uid;
    await enrolSms((auth as any)._token, nextPhone());
    await signOut(auth);
    const before = await sessionsMade(uid);
    const err = await caught(signInWithCredential(auth, GoogleAuthProvider.credential(tok)));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser).toBeNull();
    expect(await sessionsMade(uid)).toBe(before);
  });

  test("provider ID token credential (Google): the second factor signs in as google.com", async () => {
    const { auth } = freshAuth();
    const tok = googleToken({ sub: "g-gate-2", email: "gate-google2@example.test", name: "G Two" });
    const first = await signInWithCredential(auth, GoogleAuthProvider.credential(tok));
    const phone = nextPhone();
    await enrolSms((auth as any)._token, phone);
    await signOut(auth);
    const cred = await resolveSms(auth, await caught(signInWithCredential(auth, GoogleAuthProvider.credential(tok))), phone);
    expect(cred.user.uid).toBe(first.user.uid);
    const r = await cred.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["google.com", "phone"]);
    await signOut(auth);
  });

  test("reauthenticate with a provider credential asks for the second factor too", async () => {
    const { auth } = freshAuth();
    const tok = googleToken({ sub: "g-gate-3", email: "gate-google3@example.test" });
    await signInWithCredential(auth, GoogleAuthProvider.credential(tok));
    const phone = nextPhone();
    await enrolSms((auth as any)._token, phone);
    const user = auth.currentUser!;
    const err = await caught(reauthenticateWithCredential(user, GoogleAuthProvider.credential(tok)));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(err.customData.operationType).toBe("reauthenticate");
    const cred = await resolveSms(auth, err, phone);
    expect(cred.operationType).toBe("reauthenticate");
    expect(cred.user.uid).toBe(user.uid);
    await signOut(auth);
  });

  /** A GitHub user signed in once with a redirect (no second factor yet), then given one. */
  async function githubMfaUser(code: string, id: number) {
    githubUsers.set(code, { id, login: `gh${id}`, name: `GH ${id}`, email: `gh${id}@example.test` });
    const { w, auth } = freshAuth();
    void signInWithRedirect(auth, new GithubAuthProvider());
    await until(() => w.assigned);
    const back = await consent(new CookieJar(), w.assigned, code);
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    const first = (await getRedirectResult(getAuth()))!;
    const phone = nextPhone();
    await enrolSms((getAuth() as any)._token, phone);
    await signOut(getAuth());
    return { uid: first.user.uid, phone };
  }

  test("OAuth redirect (GitHub): the callback hands out a challenge, not a session", async () => {
    const g = await githubMfaUser("gh-gate-1", 7001);
    const { w, auth } = freshAuth();
    void signInWithRedirect(auth, new GithubAuthProvider());
    await until(() => w.assigned);
    const before = await sessionsMade(g.uid);
    const back = await consent(new CookieJar(), w.assigned, "gh-gate-1");
    expect(back.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    const err = await caught(getRedirectResult(getAuth()));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(getAuth().currentUser).toBeNull();
    expect(await sessionsMade(g.uid)).toBe(before);
  });

  test("OAuth redirect (GitHub): getRedirectResult's resolver finishes it", async () => {
    const g = await githubMfaUser("gh-gate-2", 7002);
    const { w, auth } = freshAuth();
    void signInWithRedirect(auth, new GithubAuthProvider());
    await until(() => w.assigned);
    const back = await consent(new CookieJar(), w.assigned, "gh-gate-2");
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    const cred = await resolveSms(getAuth(), await caught(getRedirectResult(getAuth())), g.phone);
    expect(cred.user.uid).toBe(g.uid);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("github.com");
    expect((await cred.user.getIdTokenResult()).signInSecondFactor).toBe("phone");
    await signOut(getAuth());
  });

  /** signInWithPopup through Better Auth's popup: the completion page's message, as the opener gets it. */
  async function popupMessage(w: any, code: string) {
    await until(() => w.opened[0]);
    const popupUrl = w.opened[0].location.href as string;
    const nonce = new URL(popupUrl).searchParams.get("popupNonce")!;
    const done = await consent(new CookieJar(), popupUrl, code);
    expect(done.status).toBe(200);
    const page = await done.text();
    const data = JSON.parse(page.match(/<script type="application\/json" id="better-auth-oauth-popup">([^<]+)<\/script>/)![1]!);
    expect(data.nonce).toBe(nonce);
    return { data, origin: new URL(popupUrl).origin, done };
  }

  test("OAuth popup (GitHub): the popup posts a challenge, not a session token", async () => {
    const g = await githubMfaUser("gh-gate-3", 7003);
    const { w, auth } = freshAuth();
    const pending = signInWithPopup(auth, new GithubAuthProvider());
    const before = await sessionsMade(g.uid);
    const { data, origin, done } = await popupMessage(w, "gh-gate-3");
    expect(data.token).toBeUndefined();
    expect(done.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
    w.post(origin, { type: data.type, nonce: data.nonce, token: data.token, error: data.error });
    const err = await caught(pending);
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser).toBeNull();
    expect(await sessionsMade(g.uid)).toBe(before);
  });

  test("OAuth popup (GitHub): the resolver finishes it", async () => {
    const g = await githubMfaUser("gh-gate-4", 7004);
    const { w, auth } = freshAuth();
    const pending = signInWithPopup(auth, new GithubAuthProvider());
    const { data, origin } = await popupMessage(w, "gh-gate-4");
    w.post(origin, { type: data.type, nonce: data.nonce, error: data.error });
    const cred = await resolveSms(auth, await caught(pending), g.phone);
    expect(cred.user.uid).toBe(g.uid);
    expect((await cred.user.getIdTokenResult()).signInSecondFactor).toBe("phone");
    await signOut(auth);
  });

  /** An OIDC user signed in once (redirect), then given a second factor. */
  async function oidcMfaUser(code: string, sub: string) {
    oidcUsers.set(code, { sub, email: `${sub}@acme.test`, name: sub });
    const { w, auth } = freshAuth("http://app.test/sso");
    void signInWithRedirect(auth, new OAuthProvider("oidc.acme"));
    await until(() => w.assigned);
    const back = await consent(new CookieJar(), w.assigned, code);
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    const first = (await getRedirectResult(getAuth()))!;
    const phone = nextPhone();
    await enrolSms((getAuth() as any)._token, phone);
    await signOut(getAuth());
    return { uid: first.user.uid, phone };
  }

  test("OIDC redirect: the /oauth2 callback hands out a challenge, not a session", async () => {
    const o = await oidcMfaUser("acme-gate-1", "acme-gate-1");
    const { w, auth } = freshAuth("http://app.test/sso");
    void signInWithRedirect(auth, new OAuthProvider("oidc.acme"));
    await until(() => w.assigned);
    const before = await sessionsMade(o.uid);
    const back = await consent(new CookieJar(), w.assigned, "acme-gate-1");
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    expect((await caught(getRedirectResult(getAuth()))).code).toBe("auth/multi-factor-auth-required");
    expect(await sessionsMade(o.uid)).toBe(before);
  });

  test("OIDC redirect: the resolver finishes it as oidc.acme", async () => {
    const o = await oidcMfaUser("acme-gate-2", "acme-gate-2");
    const { w, auth } = freshAuth("http://app.test/sso");
    void signInWithRedirect(auth, new OAuthProvider("oidc.acme"));
    await until(() => w.assigned);
    const back = await consent(new CookieJar(), w.assigned, "acme-gate-2");
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    const cred = await resolveSms(getAuth(), await caught(getRedirectResult(getAuth())), o.phone);
    expect(cred.user.uid).toBe(o.uid);
    const r = await cred.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["oidc.acme", "phone"]);
    await signOut(getAuth());
  });

  test("email OTP: the code alone gets a challenge", async () => {
    const u = await mfaUser("gateOtp001");
    await api(h, "/email-otp/send-verification-otp", { body: { email: u.email, type: "sign-in" } });
    const otp = h.mail.otps.filter((o) => o.email === u.email).at(-1)!.otp;
    const before = await sessionsMade(u.uid);
    const r = await api(h, "/sign-in/email-otp", { body: { email: u.email, otp } });
    expect(r.json).toMatchObject({ twoFactorRedirect: true, signInProvider: "emailOtp" });
    expect(r.token).toBeNull();
    expect(await sessionsMade(u.uid)).toBe(before);
  });

  test("email OTP: the challenge finishes with the SMS code", async () => {
    const u = await mfaUser("gateOtp002");
    await api(h, "/email-otp/send-verification-otp", { body: { email: u.email, type: "sign-in" } });
    const otp = h.mail.otps.filter((o) => o.email === u.email).at(-1)!.otp;
    const r = await api(h, "/sign-in/email-otp", { body: { email: u.email, otp } });
    const pending = r.json.mfaPendingCredential;
    const send = await api(h, "/mfa/sign-in/send-sms", { body: { factorUid: u.factor, mfaPendingCredential: pending } });
    const done = await api(h, "/mfa/sign-in/finalize", { body: { factorUid: u.factor, code: codeFor(u.phone), sessionInfo: send.json.sessionInfo, mfaPendingCredential: pending } });
    expect(done.res.status).toBe(200);
    const claims = claimsOf(await idTokenFor(h, done.json.token));
    expect([claims.sub, claims.firebase.sign_in_provider, claims.firebase.sign_in_second_factor]).toEqual([u.uid, "emailOtp", "phone"]);
  });
});

describe("first factors Firebase never pairs with a second factor", () => {
  test("custom token: signs in without one, as Firebase (no second factor in the token)", async () => {
    const u = await mfaUser("gateCustom1");
    const { auth } = freshAuth();
    const cred = await signInWithCustomToken(auth, await h.admin.createCustomToken(u.uid));
    expect(cred.user.uid).toBe(u.uid);
    const r = await cred.user.getIdTokenResult();
    expect([r.signInProvider, r.signInSecondFactor]).toEqual(["custom", null]);
    await signOut(auth);
  });

  test("custom token: such a session cannot enrol a second factor (UNSUPPORTED_FIRST_FACTOR)", async () => {
    await h.admin.createUser({ uid: "gateCustom2", email: "gatecustom2@example.test", emailVerified: true });
    const r = await api(h, "/custom-token/sign-in", { body: { token: await h.admin.createCustomToken("gateCustom2") } });
    const start = await api(h, "/mfa/phone/start-enrollment", { body: { phoneNumber: nextPhone() }, token: r.json.token });
    expect(start.json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
    expect((await api(h, "/mfa/totp/secret", { body: {}, token: r.json.token })).json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
  });

  test("phone: a number of a user with second factors is no first factor", async () => {
    const u = await mfaUser("gatePhone01");
    const number = nextPhone();
    // A code sent while the number had no such user, used after the second factor was enrolled.
    await h.admin.updateUser(u.uid, { phoneNumber: number });
    await h.pool.query(`update "user" set "twoFactorEnabled" = false where id = $1`, [u.uid]);
    const sent = await api(h, "/phone/send-code", { body: { phoneNumber: number } });
    expect(sent.res.status).toBe(200);
    await h.pool.query(`update "user" set "twoFactorEnabled" = true where id = $1`, [u.uid]);
    const before = await sessionsMade(u.uid);
    const r = await api(h, "/phone/verify", { body: { verificationId: sent.json.verificationId, code: codeFor(number), operation: "signIn" } });
    expect(r.json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
    expect(r.token).toBeNull();
    expect(await sessionsMade(u.uid)).toBe(before);
    // And no new code goes out for it (Firebase's sendVerificationCode).
    expect((await api(h, "/phone/send-code", { body: { phoneNumber: number } })).json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
  });

  test("phone: a user without second factors signs in with a code", async () => {
    const number = nextPhone();
    const sent = await api(h, "/phone/send-code", { body: { phoneNumber: number } });
    const r = await api(h, "/phone/verify", { body: { verificationId: sent.json.verificationId, code: codeFor(number), operation: "signIn" } });
    expect(r.res.status).toBe(200);
    expect(claimsOf(await idTokenFor(h, r.json.token)).firebase.sign_in_provider).toBe("phone");
  });

  test("phone: a user with second factors cannot take a phone number as a sign-in method", async () => {
    const u = await mfaUser("gatePhone02");
    const number = nextPhone();
    const sent = await api(h, "/phone/send-code", { body: { phoneNumber: number, purpose: "link" }, token: u.session });
    const r = await api(h, "/phone/verify", { body: { verificationId: sent.json.verificationId, code: codeFor(number), operation: "link" }, token: u.session });
    expect(r.json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
    expect((await h.admin.getUser(u.uid)).phoneNumber).toBeUndefined();
  });

  test("anonymous: an anonymous session cannot enrol (UNSUPPORTED_FIRST_FACTOR)", async () => {
    const { auth } = freshAuth();
    await signInAnonymously(auth);
    const r = await api(h, "/mfa/totp/secret", { body: {}, token: (auth as any)._token });
    expect(r.json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
    await signOut(auth);
  });

  test("anonymous: anonymous sign-in itself still works", async () => {
    const { auth } = freshAuth();
    const cred = await signInAnonymously(auth);
    expect(cred.user.isAnonymous).toBe(true);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("anonymous");
    await signOut(auth);
  });
});

describe("side doors", () => {
  test("a provider sign-in that joins an account by its verified email gets a challenge, not a session", async () => {
    const u = await mfaUser("gateJoin001");
    const { auth } = freshAuth();
    const before = await sessionsMade(u.uid);
    const err = await caught(signInWithCredential(auth, GoogleAuthProvider.credential(googleToken({ sub: "g-join-1", email: u.email }))));
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(await sessionsMade(u.uid)).toBe(before);
  });

  test("a provider sign-in that joins an account: the second factor finishes it", async () => {
    const u = await mfaUser("gateJoin002");
    const { auth } = freshAuth();
    const err = await caught(signInWithCredential(auth, GoogleAuthProvider.credential(googleToken({ sub: "g-join-2", email: u.email }))));
    const cred = await resolveSms(auth, err, u.phone);
    expect(cred.user.uid).toBe(u.uid);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("google.com");
    await signOut(auth);
  });

  test("linking: a link keeps the caller's session and starts no other", async () => {
    const u = await mfaUser("gateLinkP01");
    const { auth } = freshAuth();
    const cred = await resolveSms(auth, await caught(signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    const before = await sessionsMade(u.uid);
    await linkWithCredential(cred.user, GoogleAuthProvider.credential(googleToken({ sub: "g-linkp-1", email: u.email })));
    expect(await sessionsMade(u.uid)).toBe(before);
    expect((await cred.user.getIdTokenResult(true)).signInSecondFactor).toBe("phone");
    await signOut(auth);
  });

  test("linking: a pending credential is no session to link with", async () => {
    const u = await mfaUser("gateLinkP02");
    const r = await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } });
    const link = await api(h, "/link-social", { body: { provider: "google", idToken: { token: googleToken({ sub: "g-linkp-2", email: u.email }) } }, token: r.json.mfaPendingCredential });
    expect(link.res.status).toBe(401);
    expect((await h.admin.getUser(u.uid)).providerData.map((p) => p.providerId)).toEqual(["password"]);
  });

  test("password reset: setting a new password signs nobody in", async () => {
    const u = await mfaUser("gateReset01");
    const link = await h.admin.generatePasswordResetLink(u.email);
    const oobCode = new URL(link).searchParams.get("oobCode")!;
    const before = await sessionsMade(u.uid);
    const r = await api(h, "/reset-password", { body: { token: oobCode, newPassword: "reset-pass-new-1" } });
    expect(r.res.status).toBe(200);
    expect(r.token).toBeNull();
    expect(r.json?.token).toBeUndefined();
    expect(await sessionsMade(u.uid)).toBe(before);
    expect((await api(h, "/sign-in/email", { body: { email: u.email, password: "reset-pass-new-1" } })).json).toMatchObject({ twoFactorRedirect: true });
  });

  test("password reset: the new password and the second factor sign in", async () => {
    const u = await mfaUser("gateReset02");
    const oobCode = new URL(await h.admin.generatePasswordResetLink(u.email)).searchParams.get("oobCode")!;
    await api(h, "/reset-password", { body: { token: oobCode, newPassword: "reset-pass-new-2" } });
    const { auth } = freshAuth();
    const cred = await resolveSms(auth, await caught(signInWithEmailAndPassword(auth, u.email, "reset-pass-new-2")), u.phone);
    expect(cred.user.uid).toBe(u.uid);
    await signOut(auth);
  });

  test("email verification link: verifying signs nobody in", async () => {
    const u = await mfaUser("gateVerify1");
    const link = await h.admin.generateEmailVerificationLink(u.email);
    const before = await sessionsMade(u.uid);
    const r = await api(h, `/verify-email?token=${encodeURIComponent(new URL(link).searchParams.get("oobCode")!)}`);
    expect(r.res.status).toBe(200);
    expect(r.token).toBeNull();
    expect(r.res.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
    expect(await sessionsMade(u.uid)).toBe(before);
  });

  /** A temporary proof for `owner`'s number, made by `other` trying to link it (before `owner` had second factors). */
  async function proofFor(ownerUid: string, number: string) {
    await h.admin.createUser({ uid: ownerUid, email: `${ownerUid.toLowerCase()}@example.test`, password: `pw-${ownerUid}-0`, emailVerified: true, phoneNumber: number });
    const { auth } = freshAuth();
    await signInAnonymously(auth);
    const token = (auth as any)._token as string;
    const sent = await api(h, "/phone/send-code", { body: { phoneNumber: number, purpose: "link" }, token });
    const r = await api(h, "/phone/verify", { body: { verificationId: sent.json.verificationId, code: codeFor(number), operation: "link" }, token });
    expect(r.json?.code).toBe("CREDENTIAL_ALREADY_IN_USE");
    await signOut(auth);
    return r.json.temporaryProof as string;
  }

  test("temporary proof: no session for a user who has second factors by now", async () => {
    const number = nextPhone();
    const proof = await proofFor("gateProof01", number);
    const r0 = await api(h, "/sign-in/email", { body: { email: "gateproof01@example.test", password: "pw-gateProof01-0" } });
    await enrolSms(r0.json.token, nextPhone());
    const before = await sessionsMade("gateProof01");
    const r = await api(h, "/phone/sign-in-with-proof", { body: { phoneNumber: number, temporaryProof: proof } });
    expect(r.json?.code).toBe("UNSUPPORTED_FIRST_FACTOR");
    expect(r.token).toBeNull();
    expect(await sessionsMade("gateProof01")).toBe(before);
  });

  test("temporary proof: signs in a user without second factors, once", async () => {
    const number = nextPhone();
    const proof = await proofFor("gateProof02", number);
    const r = await api(h, "/phone/sign-in-with-proof", { body: { phoneNumber: number, temporaryProof: proof } });
    expect(r.res.status).toBe(200);
    expect(claimsOf(await idTokenFor(h, r.json.token)).sub).toBe("gateProof02");
    expect((await api(h, "/phone/sign-in-with-proof", { body: { phoneNumber: number, temporaryProof: proof } })).json?.code).toBe("INVALID_TEMPORARY_PROOF");
  });

  /** A session of `uid` without a second factor that started after the first enrolment (as if a path had skipped the gate). */
  async function sessionPastTheGate(u: { uid: string; email: string; password: string }) {
    // A session from before the enrolment, then dated after it.
    const { rows } = await h.pool.query(`select min(enrolled_at) as at from cinder_mfa_factor where user_id = $1`, [u.uid]);
    await h.pool.query(`update "user" set "twoFactorEnabled" = false where id = $1`, [u.uid]);
    const s = await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } });
    const idToken = await idTokenFor(h, s.json.token);
    await h.pool.query(`update "user" set "twoFactorEnabled" = true where id = $1`, [u.uid]);
    await h.pool.query(`update session set "createdAt" = $2::timestamptz + interval '1 second' where token = $1`, [s.json.token, rows[0].at]);
    return { token: s.json.token as string, idToken };
  }

  test("token refresh: a session that skipped the second factor gets no ID token", async () => {
    const u = await mfaUser("gateRefresh1");
    const s = await sessionPastTheGate(u);
    const r = await api(h, "/token", { token: s.token });
    expect(r.res.status).toBe(401);
    expect(r.json?.code).toBe("SECOND_FACTOR_REQUIRED");
  });

  test("token refresh: sessions that passed the second factor, or predate the enrolment, refresh", async () => {
    const u = await mfaUser("gateRefresh2");
    // u.session signed in before the enrolment (Firebase keeps such refresh tokens working).
    expect(claimsOf(await idTokenFor(h, u.session)).sub).toBe(u.uid);
    const { auth } = freshAuth();
    const cred = await resolveSms(auth, await caught(signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    const t = await cred.user.getIdTokenResult(true);
    expect(t.signInSecondFactor).toBe("phone");
    await signOut(auth);
  });

  test("session cookie: refused for an ID token whose session skipped the second factor", async () => {
    const u = await mfaUser("gateCookie01");
    const s = await sessionPastTheGate(u);
    expect(s.idToken).toBeTruthy();
    const e = await caught(h.admin.createSessionCookie(s.idToken!, { expiresIn: 5 * 60 * 1000 }));
    expect(e.code).toBe("auth/invalid-id-token");
  });

  test("session cookie: made from the ID token of a session that passed the second factor", async () => {
    const u = await mfaUser("gateCookie02");
    const { auth } = freshAuth();
    const cred = await resolveSms(auth, await caught(signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    const cookie = await h.admin.createSessionCookie(await cred.user.getIdToken(), { expiresIn: 5 * 60 * 1000 });
    expect((await h.admin.verifySessionCookie(cookie)).firebase.sign_in_second_factor).toBe("phone");
    await signOut(auth);
  });

  test("password change: a session that skipped the second factor cannot rotate into one that has it", async () => {
    const u = await mfaUser("gateChange01");
    const s = await sessionPastTheGate(u);
    const r = await api(h, "/change-password", { body: { currentPassword: u.password, newPassword: "changed-pass-1", revokeOtherSessions: true }, token: s.token });
    expect(r.token).toBeNull();
    expect(r.json?.token ?? null).toBeNull();
    // Nothing changed: the old password still signs in (to the challenge).
    expect((await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } })).json).toMatchObject({ twoFactorRedirect: true });
  });

  test("password change: the rotated session keeps the second factor it passed", async () => {
    const u = await mfaUser("gateChange02");
    const { auth } = freshAuth();
    const cred = await resolveSms(auth, await caught(signInWithEmailAndPassword(auth, u.email, u.password)), u.phone);
    const r = await api(h, "/change-password", { body: { currentPassword: u.password, newPassword: "changed-pass-2", revokeOtherSessions: true }, token: (auth as any)._token });
    expect(r.res.status).toBe(200);
    const claims = claimsOf(await idTokenFor(h, r.json.token));
    expect([claims.sub, claims.firebase.sign_in_second_factor]).toEqual([u.uid, "phone"]);
    void cred;
  });
});

describe("pending sign-ins: single use, short lived, bound to the user", () => {
  const pendingOf = async (u: { email: string; password: string }) => (await api(h, "/sign-in/email", { body: { email: u.email, password: u.password } })).json.mfaPendingCredential as string;
  async function finish(u: { factor: string; phone: string }, pending: string) {
    const send = await api(h, "/mfa/sign-in/send-sms", { body: { factorUid: u.factor, mfaPendingCredential: pending } });
    if (send.res.status !== 200) return send;
    return api(h, "/mfa/sign-in/finalize", { body: { factorUid: u.factor, code: codeFor(u.phone), sessionInfo: send.json.sessionInfo, mfaPendingCredential: pending } });
  }

  test("used once", async () => {
    const u = await mfaUser("gatePend001");
    const pending = await pendingOf(u);
    expect((await finish(u, pending)).res.status).toBe(200);
    expect((await finish(u, pending)).json?.code).toBe("INVALID_TWO_FACTOR_COOKIE");
  });

  test("expired after five minutes", async () => {
    const u = await mfaUser("gatePend002");
    const pending = await pendingOf(u);
    const { rows } = await h.pool.query(`select extract(epoch from "expiresAt" - "createdAt")::int as ttl from verification where identifier = $1`, [pending]);
    expect(rows[0].ttl).toBe(300);
    await h.pool.query(`update verification set "expiresAt" = now() - interval '1 second' where identifier = $1`, [pending]);
    expect((await finish(u, pending)).json?.code).toBe("INVALID_TWO_FACTOR_COOKIE");
  });

  test("bound to its user: another user's factor or SMS code does not finish it", async () => {
    const a = await mfaUser("gatePend003");
    const b = await mfaUser("gatePend004");
    const pa = await pendingOf(a);
    // a's challenge with b's factor.
    expect((await api(h, "/mfa/sign-in/send-sms", { body: { factorUid: b.factor, mfaPendingCredential: pa } })).json?.code).toBe("MFA_ENROLLMENT_NOT_FOUND");
    // a's challenge with an SMS code b's challenge sent.
    const pb = await pendingOf(b);
    const sendB = await api(h, "/mfa/sign-in/send-sms", { body: { factorUid: b.factor, mfaPendingCredential: pb } });
    const r = await api(h, "/mfa/sign-in/finalize", { body: { factorUid: a.factor, code: codeFor(b.phone), sessionInfo: sendB.json.sessionInfo, mfaPendingCredential: pa } });
    expect(r.res.status).not.toBe(200);
    expect(r.token).toBeNull();
  });

  test("not a session, and no other kind of record passes for one", async () => {
    const u = await mfaUser("gatePend005");
    const pending = await pendingOf(u);
    expect((await api(h, "/token", { token: pending })).res.status).toBe(401);
    expect((await api(h, "/get-session", { token: pending })).json).toBeNull();
    // A verification record whose value is the user id, but no pending sign-in.
    await h.pool.query(`insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ('t1', 'trust-device-forged', $1, now() + interval '1 hour', now(), now())`, [u.uid]);
    expect((await api(h, "/mfa/sign-in/hints", { body: { mfaPendingCredential: "trust-device-forged" } })).json?.code).toBe("INVALID_MFA_PENDING_CREDENTIAL");
  });

  test("a new challenge for a signed-in user names only a sign-in method the account has", async () => {
    const u = await mfaUser("gatePend006");
    expect((await api(h, "/mfa/sign-in/pending", { body: { signInProvider: "custom" }, token: u.session })).json?.code).toBe("INVALID_PROVIDER_ID");
    expect((await api(h, "/mfa/sign-in/pending", { body: { signInProvider: "password" } })).res.status).toBe(401);
    const r = await api(h, "/mfa/sign-in/pending", { body: { signInProvider: "password" }, token: u.session });
    expect(r.json.mfaPendingCredential).toMatch(/^2fa-/);
    expect((await finish(u, r.json.mfaPendingCredential)).res.status).toBe(200);
  });
});
