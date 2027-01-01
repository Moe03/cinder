// OAuth providers end to end: GitHub against a fake GitHub (token and user API answered in process), a generic
// OIDC provider against a fake OIDC server, the redirect round trip (signInWithRedirect / getRedirectResult), and
// linkWithPopup / unlink keeping the uid of an anonymous account. The browser is a cookie jar plus a stand-in
// window. Synthetic users only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  configureWebAuth,
  getAdditionalUserInfo,
  getAuth,
  getRedirectResult,
  GithubAuthProvider,
  linkWithPopup,
  linkWithRedirect,
  OAuthProvider,
  signInAnonymously,
  signInWithEmailAndPassword,
  signInWithRedirect,
  signOut,
  unlink,
} from "../src/web";
import { CookieJar, fakeWindow, startHarness, type Harness } from "./helpers";

let h: Harness;
let oidc: ReturnType<typeof Bun.serve>;
const realFetch = globalThis.fetch;

// The fake GitHub: one user per authorization code.
const githubUsers = new Map<string, { id: number; login: string; name: string; email: string | null; emails?: { email: string; primary: boolean; verified: boolean }[] }>();
const githubTokens = new Map<string, string>();
const githubCalls: string[] = [];

// The fake OIDC provider.
const oidcUsers = new Map<string, { sub: string; email: string; name: string }>();
const oidcTokens = new Map<string, string>();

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
const until = async (fn: () => unknown, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** What the provider's consent page does: back to the callback with a code for `user`. */
async function consent(jar: CookieJar, startUrl: string, code: string): Promise<Response> {
  const start = await jar.fetch(startUrl);
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("location")!);
  const back = new URL(authorize.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", code);
  back.searchParams.set("state", authorize.searchParams.get("state")!);
  return jar.fetch(back.toString());
}

beforeAll(async () => {
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === "github.com" && u.pathname === "/login/oauth/access_token") {
      const body = new URLSearchParams(await req.text());
      githubCalls.push("token");
      const code = body.get("code")!;
      if (!githubUsers.has(code) || body.get("client_secret") !== "gh-secret") return Response.json({ error: "bad_verification_code" });
      const token = "gho_" + code;
      githubTokens.set(token, code);
      return Response.json({ access_token: token, token_type: "bearer", scope: "read:user,user:email" });
    }
    if (u.host === "api.github.com") {
      const code = githubTokens.get(String(req.headers.get("authorization")).replace(/^(Bearer|token) /, ""));
      const user = code ? githubUsers.get(code) : undefined;
      if (!user) return new Response("{}", { status: 401 });
      githubCalls.push(u.pathname);
      if (u.pathname === "/user") return Response.json({ id: user.id, login: user.login, name: user.name, email: user.email, avatar_url: `https://avatars.example.test/${user.id}` });
      if (u.pathname === "/user/emails") return Response.json(user.emails ?? (user.email ? [{ email: user.email, primary: true, verified: true }] : []));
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
    oauth: { github: { clientId: "gh-client", clientSecret: "gh-secret" } },
    oidc: { acme: { clientId: "acme-client", clientSecret: "acme-secret", issuer: `http://127.0.0.1:${oidc.port}`, pkce: true } },
  });
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).window;
  _resetAuthInstances();
  oidc?.stop(true);
  await h?.close();
});

describe("GitHub", () => {
  test("signInWithRedirect: to GitHub and back; getRedirectResult has the credential, once", async () => {
    githubUsers.set("gh-code-1", { id: 4242, login: "octo", name: "Octo Cat", email: "octo@example.test" });
    const w = ((globalThis as any).window = fakeWindow("http://app.test/login?tab=1"));
    const storage = mem();
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage, autoRefresh: false });
    const provider = new GithubAuthProvider();
    provider.addScope("read:org");
    void signInWithRedirect(getAuth(), provider);
    await until(() => w.assigned);
    const startUrl = new URL(w.assigned);
    expect(startUrl.origin + startUrl.pathname).toBe(`${h.baseURL}/api/auth/cinder-oauth/start`);

    const jar = new CookieJar();
    const startRes = await jar.fetch(startUrl.toString());
    const authorize = new URL(startRes.headers.get("location")!);
    expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe("gh-client");
    expect(authorize.searchParams.get("scope")).toContain("read:org");

    const back = new URL(authorize.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "gh-code-1");
    back.searchParams.set("state", authorize.searchParams.get("state")!);
    const done = await jar.fetch(back.toString());
    expect(done.status).toBe(302);
    const landing = new URL(done.headers.get("location")!);
    expect(landing.origin + landing.pathname).toBe("http://app.test/login");
    expect(landing.searchParams.get("tab")).toBe("1");
    const resultCode = landing.searchParams.get("cinder_oauth_result")!;
    expect(resultCode).toBeTruthy();
    // No session token in the address bar, only a one-time code.
    expect(landing.toString()).not.toContain("token");

    // The page loads again.
    w.location.href = landing.toString();
    _resetAuthInstances();
    const auth = getAuth();
    const cred = (await getRedirectResult(auth))!;
    expect(cred.operationType).toBe("signIn");
    expect(cred.providerId).toBe("github.com");
    expect(cred.user.email).toBe("octo@example.test");
    expect(cred.user.displayName).toBe("Octo Cat");
    expect(cred.user.providerData).toMatchObject([{ providerId: "github.com", uid: "4242", email: "octo@example.test" }]);
    expect(auth.currentUser?.uid).toBe(cred.user.uid);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("github.com");
    const oauthCred = GithubAuthProvider.credentialFromResult(cred);
    expect(oauthCred?.accessToken).toBe("gho_gh-code-1");
    const info = getAdditionalUserInfo(cred)!;
    expect(info.isNewUser).toBe(true);
    expect(info.providerId).toBe("github.com");
    expect(info.username).toBe("octo");
    expect(info.profile).toMatchObject({ id: 4242, login: "octo", name: "Octo Cat" });
    expect(w.location.href).toBe("http://app.test/login?tab=1");
    expect(await getRedirectResult(auth)).toBeNull();

    const record = await h.admin.getUserByProviderUid("github.com", "4242");
    expect(record.uid).toBe(cred.user.uid);
    expect(record.providerData.map((p) => p.providerId)).toEqual(["github.com"]);

    // The same code redeemed again, or with another page's nonce, gives nothing.
    const replay = await realFetch(`${h.baseURL}/api/auth/cinder-oauth/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.baseURL },
      body: JSON.stringify({ code: resultCode, nonce: "x".repeat(64) }),
    });
    expect(replay.status).toBe(400);
    await signOut(auth);
  });

  test("a redirect page on an origin outside emailLinkOrigins is refused", async () => {
    (globalThis as any).window = fakeWindow("http://evil.test/login");
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
    expect(await codeOf(signInWithRedirect(getAuth(), new GithubAuthProvider()))).toBe("auth/unauthorized-continue-uri");
  });

  test("linkWithPopup: an anonymous user links GitHub and keeps its uid; unlink removes it", async () => {
    githubUsers.set("gh-code-2", { id: 5151, login: "anon-up", name: "Upgraded", email: null, emails: [{ email: "upgraded@example.test", primary: true, verified: true }] });
    const w = ((globalThis as any).window = fakeWindow("http://app.test/account"));
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
    const auth = getAuth();
    const { user } = await signInAnonymously(auth);
    const uid = user.uid;

    const pending = linkWithPopup(user, new GithubAuthProvider());
    await until(() => w.opened[0]?.location.href.startsWith("http"));
    const popup = w.opened[0];
    const done = await consent(new CookieJar(), popup.location.href, "gh-code-2");
    expect(done.status).toBe(200);
    const page = await done.text();
    // The completion page posts { type: "cinder:oauth", nonce, ... } to the opener; deliver what it carries.
    const delivered = JSON.parse(page.match(/<script type="application\/json" id="cinder-oauth-result">([^<]+)<\/script>/)![1]!);
    expect(delivered.targetOrigin).toBe("http://app.test");
    expect(delivered.message.type).toBe("cinder:oauth");
    // A message from another origin is ignored.
    w.post("http://evil.test", { ...delivered.message, linked: true });
    w.post(new URL(popup.location.href).origin, delivered.message);
    const cred = await pending;
    expect(cred.operationType).toBe("link");
    expect(cred.user.uid).toBe(uid);
    expect(cred.user.isAnonymous).toBe(false);
    expect(cred.user.email).toBe("upgraded@example.test");
    expect(cred.user.providerData.map((p) => p.providerId)).toEqual(["github.com"]);
    expect(popup.closed).toBe(true);

    // Linking the same GitHub account to a second user is refused.
    await signOut(auth);
    const other = await signInAnonymously(auth);
    const second = linkWithRedirect(other.user, new GithubAuthProvider());
    await until(() => w.assigned);
    const back = await consent(new CookieJar(), w.assigned, "gh-code-2");
    w.location.href = back.headers.get("location")!;
    _resetAuthInstances();
    void second;
    expect(await codeOf(getRedirectResult(getAuth()))).toBe("auth/credential-already-in-use");
    await signOut(getAuth());

    // Back on the first account (signed in with GitHub), unlink fails for the last method... then works with a password.
    w.assigned = null;
    w.location.href = "http://app.test/account";
    _resetAuthInstances();
    void signInWithRedirect(getAuth(), new GithubAuthProvider());
    await until(() => w.assigned);
    const again = await consent(new CookieJar(), w.assigned, "gh-code-2");
    w.location.href = again.headers.get("location")!;
    _resetAuthInstances();
    const signedIn = (await getRedirectResult(getAuth()))!;
    expect(signedIn.user.uid).toBe(uid);
    expect(getAdditionalUserInfo(signedIn)?.isNewUser).toBe(false);
    // A password set by an admin ends the user's sessions, so the user signs in with it.
    await h.admin.updateUser(uid, { password: "now-has-password-1" });
    const { user: owner } = await signInWithEmailAndPassword(getAuth(), signedIn.user.email!, "now-has-password-1");
    await unlink(owner, "github.com");
    expect(owner.providerData.map((p) => p.providerId)).toEqual(["password"]);
    expect(await codeOf(h.admin.getUserByProviderUid("github.com", "5151"))).toBe("auth/user-not-found");
    await signOut(getAuth());
  });
});

describe("generic OIDC", () => {
  test("OAuthProvider('oidc.acme') signs in through discovery, and the ID token says oidc.acme", async () => {
    oidcUsers.set("acme-code-1", { sub: "acme-77", email: "worker@acme.test", name: "Acme Worker" });
    const w = ((globalThis as any).window = fakeWindow("http://app.test/sso"));
    _resetAuthInstances();
    configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
    void signInWithRedirect(getAuth(), new OAuthProvider("oidc.acme"));
    await until(() => w.assigned);
    const jar = new CookieJar();
    const start = await jar.fetch(w.assigned);
    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.origin).toBe(`http://127.0.0.1:${oidc.port}`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    const back = new URL(authorize.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "acme-code-1");
    back.searchParams.set("state", authorize.searchParams.get("state")!);
    const done = await jar.fetch(back.toString());
    w.location.href = done.headers.get("location")!;
    _resetAuthInstances();
    const cred = (await getRedirectResult(getAuth()))!;
    expect(cred.providerId).toBe("oidc.acme");
    expect(cred.user.email).toBe("worker@acme.test");
    expect(cred.user.providerData).toMatchObject([{ providerId: "oidc.acme", uid: "acme-77" }]);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("oidc.acme");
    expect((await h.admin.getUserByProviderUid("oidc.acme", "acme-77")).email).toBe("worker@acme.test");
    await signOut(getAuth());
  });
});
