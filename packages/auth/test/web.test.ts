import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  _resetAuthInstances,
  AuthErrorCodes,
  bindDocstoreAuth,
  configureWebAuth,
  createUserWithEmailAndPassword,
  docstoreAuthTokenProvider,
  getAuth,
  getIdToken,
  getIdTokenResult,
  getMultiFactorResolver,
  GoogleAuthProvider,
  isSignInWithEmailLink,
  onAuthStateChanged,
  onIdTokenChanged,
  sendSignInLinkToEmail,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signInWithEmailLink,
  signInWithPopup,
  signOut,
  type StorageLike,
  type User,
} from "../src/web";
import { api, startHarness, type Harness } from "./helpers";
import { secretFromUri, totp } from "./totp";

let h: Harness;
let storage: StorageLike & { map: Map<string, string> };

function memStorage() {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
}

beforeAll(async () => {
  h = await startHarness();
  storage = memStorage();
  configureWebAuth({ baseURL: h.baseURL, storage, autoRefresh: false });
});
afterAll(async () => {
  for (const name of ["[DEFAULT]", "secondary"]) await getAuth({ name }).signOut().catch(() => {});
  await h?.close();
});

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("web auth: custom tokens and state", () => {
  test("onAuthStateChanged fires null first, then the user after signInWithCustomToken", async () => {
    const auth = getAuth();
    const seen: (string | null)[] = [];
    const unsub = onAuthStateChanged(auth, (u) => seen.push(u?.uid ?? null));
    await auth.authStateReady();
    await tick();
    expect(seen).toEqual([null]);
    expect(auth.currentUser).toBeNull();

    const ct = await h.admin.createCustomToken("webUser00001", { isGuest: true });
    const cred = await signInWithCustomToken(auth, ct);
    expect(cred.user.uid).toBe("webUser00001");
    expect(cred.operationType).toBe("signIn");
    expect(auth.currentUser?.uid).toBe("webUser00001");
    expect(seen).toEqual([null, "webUser00001"]);
    unsub();
  });

  test("getIdToken returns a token the admin SDK verifies; cached unless forced", async () => {
    const user = getAuth().currentUser!;
    const t1 = await user.getIdToken();
    const t2 = await user.getIdToken();
    expect(t2).toBe(t1);
    const decoded = await h.admin.verifyIdToken(t1, true);
    expect(decoded.uid).toBe("webUser00001");
    expect(decoded.isGuest).toBe(true);
    await new Promise((r) => setTimeout(r, 1100));
    const t3 = await user.getIdToken(true);
    expect(t3).not.toBe(t1);
    expect(await getIdToken(user)).toBe(t3);
    expect(await getIdToken()).toBe(t3); // default app, no user argument
  });

  test("getIdTokenResult exposes claims and times", async () => {
    const r = await getIdTokenResult(getAuth().currentUser!);
    expect(r.claims.isGuest).toBe(true);
    expect(r.claims.sub).toBe("webUser00001");
    expect(r.signInProvider).toBe("custom");
    expect(new Date(r.expirationTime).getTime() - new Date(r.issuedAtTime).getTime()).toBe(3600_000);
    expect(r.authTime).toBeTruthy();
  });

  test("onIdTokenChanged fires on refresh", async () => {
    const auth = getAuth();
    const seen: (string | null)[] = [];
    const unsub = onIdTokenChanged(auth, (u) => seen.push(u?.uid ?? null));
    await tick();
    expect(seen).toEqual(["webUser00001"]);
    await new Promise((r) => setTimeout(r, 1100));
    await auth.currentUser!.getIdToken(true);
    expect(seen).toEqual(["webUser00001", "webUser00001"]);
    unsub();
  });

  test("named apps keep separate sessions", async () => {
    const secondary = getAuth({ name: "secondary" });
    await secondary.authStateReady();
    expect(secondary.currentUser).toBeNull();
    await signInWithCustomToken(secondary, await h.admin.createCustomToken("webClient0001", { isGuest: true }));
    expect(secondary.currentUser?.uid).toBe("webClient0001");
    expect(getAuth().currentUser?.uid).toBe("webUser00001");
    expect(await docstoreAuthTokenProvider({ appName: "secondary", forceRefresh: false })).toBe(await secondary.currentUser!.getIdToken());
    expect(await docstoreAuthTokenProvider({ appName: "nobody", forceRefresh: false })).toBeNull();
  });

  test("session is restored from storage on reload, and dropped if revoked server-side", async () => {
    _resetAuthInstances();
    const restored = getAuth();
    expect(restored.currentUser?.uid).toBe("webUser00001"); // synchronous from cache
    await restored.authStateReady();
    expect(restored.currentUser?.uid).toBe("webUser00001");
    expect((await h.admin.verifyIdToken(await restored.currentUser!.getIdToken(true), true)).uid).toBe("webUser00001");

    await h.admin.revokeRefreshTokens("webClient0001");
    _resetAuthInstances();
    const client = getAuth({ name: "secondary" });
    await client.authStateReady();
    expect(client.currentUser).toBeNull();
    expect(storage.getItem("cinder:session:secondary")).toBeNull();
  });

  test("signOut clears the user, notifies, and revokes the session", async () => {
    const auth = getAuth();
    const token = await auth.currentUser!.getIdToken();
    const seen: (string | null)[] = [];
    const unsub = onAuthStateChanged(auth, (u) => seen.push(u?.uid ?? null));
    await tick();
    await signOut(auth);
    expect(auth.currentUser).toBeNull();
    expect(seen).toEqual(["webUser00001", null]);
    expect(await codeOf(h.admin.verifyIdToken(token, true))).toBe("auth/id-token-revoked");
    expect(await getIdToken()).toBeNull();
    unsub();
  });

  test("a stale user object cannot mint tokens after sign-out", async () => {
    const auth = getAuth();
    const cred = await signInWithCustomToken(auth, await h.admin.createCustomToken("webUser00001"));
    const stale: User = cred.user;
    await signOut(auth);
    expect(await codeOf(stale.getIdToken())).toBe(AuthErrorCodes.TOKEN_EXPIRED);
  });

  test("invalid custom token maps to auth/invalid-custom-token", async () => {
    expect(await codeOf(signInWithCustomToken(getAuth(), "garbage"))).toBe("auth/invalid-custom-token");
  });

  test("bindDocstoreAuth sets the provider and forwards token changes", async () => {
    let provider: unknown = null;
    let notified = 0;
    const unbind = bindDocstoreAuth((fn) => (provider = fn), () => notified++);
    expect(provider).toBe(docstoreAuthTokenProvider);
    await tick();
    const before = notified;
    await signInWithCustomToken(getAuth(), await h.admin.createCustomToken("webUser00002"));
    expect(notified).toBeGreaterThan(before);
    // A refreshed token for the same user must not restart the sockets.
    const afterSignIn = notified;
    await getAuth().currentUser!.getIdToken(true);
    await tick();
    expect(notified).toBe(afterSignIn);
    await signOut(getAuth());
    await tick();
    expect(notified).toBe(afterSignIn + 1);
    unbind();
  });
});

describe("web auth: email and password, email link, MFA, popup", () => {
  test("createUserWithEmailAndPassword and signInWithEmailAndPassword", async () => {
    const auth = getAuth();
    const created = await createUserWithEmailAndPassword(auth, "web-pw@example.com", "web-password-1");
    expect(created.user.email).toBe("web-pw@example.com");
    expect(created.user.uid).toMatch(/^[A-Za-z0-9]{28}$/);
    await signOut(auth);
    expect(await codeOf(createUserWithEmailAndPassword(auth, "web-pw@example.com", "web-password-1"))).toBe("auth/email-already-in-use");
    expect(await codeOf(signInWithEmailAndPassword(auth, "web-pw@example.com", "wrong-password"))).toBe("auth/invalid-credential");
    expect(await codeOf(createUserWithEmailAndPassword(auth, "short@example.com", "123"))).toBe("auth/weak-password");
    const cred = await signInWithEmailAndPassword(auth, "web-pw@example.com", "web-password-1");
    expect(cred.user.uid).toBe(created.user.uid);
    expect((await cred.user.getIdTokenResult()).signInProvider).toBe("password");
    await signOut(auth);
  });

  test("disabled users get auth/user-disabled", async () => {
    await h.admin.createUser({ uid: "webDisabled01", email: "web-dis@example.com", password: "dis-password", disabled: true });
    expect(await codeOf(signInWithEmailAndPassword(getAuth(), "web-dis@example.com", "dis-password"))).toBe("auth/user-disabled");
  });

  test("email link: send, detect, sign in, and email mismatch", async () => {
    // Links go to existing accounts only (sign-up through links is off).
    await h.admin.createUser({ uid: "webLink00001", email: "web-link@example.com", emailVerified: true });
    const auth = getAuth();
    await sendSignInLinkToEmail(auth, "web-link@example.com", { url: "http://app.test/login/finish", handleCodeInApp: true });
    const link = h.mail.links.filter((m) => m.email === "web-link@example.com").at(-1)!.url;
    expect(isSignInWithEmailLink(auth, link)).toBe(true);
    expect(isSignInWithEmailLink(auth, "http://app.test/login/finish")).toBe(false);
    expect(await codeOf(signInWithEmailLink(auth, "someone-else@example.com", link))).toBe("auth/invalid-email");
    expect(auth.currentUser).toBeNull();

    await sendSignInLinkToEmail(auth, "web-link@example.com", { url: "http://app.test/login/finish", handleCodeInApp: true });
    const link2 = h.mail.links.filter((m) => m.email === "web-link@example.com").at(-1)!.url;
    const cred = await signInWithEmailLink(auth, "WEB-LINK@example.com", link2);
    expect(cred.user.email).toBe("web-link@example.com");
    await signOut(auth);
    expect(await codeOf(signInWithEmailLink(auth, "web-link@example.com", link2))).toBe("auth/invalid-action-code");
  });

  test("TOTP second factor: multi-factor error and resolver", async () => {
    await h.admin.createUser({ uid: "webMfa000001", email: "web-mfa@example.com", password: "mfa-password" });
    const login = await api(h, "/sign-in/email", { body: { email: "web-mfa@example.com", password: "mfa-password" } });
    const enable = await api(h, "/two-factor/enable", { body: { password: "mfa-password" }, token: login.token! });
    const secret = secretFromUri(enable.json.totpURI);
    await api(h, "/two-factor/verify-totp", { body: { code: totp(secret) }, token: login.token! });

    const auth = getAuth();
    const err: any = await signInWithEmailAndPassword(auth, "web-mfa@example.com", "mfa-password").catch((e) => e);
    expect(err.code).toBe("auth/multi-factor-auth-required");
    expect(auth.currentUser).toBeNull();
    const resolver = getMultiFactorResolver(auth, err);
    expect(resolver.hints[0]!.factorId).toBe("totp");
    expect(await codeOf(resolver.resolveSignIn("000000"))).toBe("auth/invalid-verification-code");
    const cred = await resolver.resolveSignIn(totp(secret));
    expect(cred.user.uid).toBe("webMfa000001");
    expect((await h.admin.verifyIdToken(await cred.user.getIdToken())).uid).toBe("webMfa000001");
    await signOut(auth);
  });

  test("signInWithPopup opens the Google popup and completes from the posted session token", async () => {
    // Simulated browser: the popup's completion page posts the session token back (as Better Auth does).
    const listeners = new Set<(e: any) => void>();
    let openedUrl = "";
    const popup = { closed: false, close() { this.closed = true; } };
    (globalThis as any).window = {
      location: { origin: "http://app.test", href: "http://app.test/login" },
      screenX: 0, screenY: 0, outerWidth: 1200, outerHeight: 900,
      open: (url: string) => ((openedUrl = url), popup),
      addEventListener: (t: string, l: any) => t === "message" && listeners.add(l),
      removeEventListener: (t: string, l: any) => t === "message" && listeners.delete(l),
    };
    try {
      _resetAuthInstances();
      const auth = getAuth();
      const provider = new GoogleAuthProvider();
      provider.addScope("email");
      provider.setCustomParameters({ prompt: "select_account" });
      const pending = signInWithPopup(auth, provider);
      await tick();
      const start = new URL(openedUrl);
      expect(start.pathname).toBe("/api/auth/oauth-popup/start");
      expect(start.searchParams.get("provider")).toBe("google");
      expect(start.searchParams.get("popupOrigin")).toBe("http://app.test");
      const nonce = start.searchParams.get("popupNonce")!;

      // Stand-in for the Google callback: a session for a Google-linked user.
      await h.admin.createUser({ uid: "googleUser01", email: "g@example.com", password: "google-standin" });
      const session = (await api(h, "/sign-in/email", { body: { email: "g@example.com", password: "google-standin" } })).token!;
      const send = (origin: string, data: unknown) => listeners.forEach((l) => l({ origin, data }));
      send("http://evil.test", { type: "better-auth:oauth-popup", nonce, token: "forged" }); // ignored: wrong origin
      send(h.baseURL, { type: "better-auth:oauth-popup", nonce: "other", token: "forged" }); // ignored: wrong nonce
      send(h.baseURL, { type: "better-auth:oauth-popup", nonce, token: session });
      const cred = await pending;
      expect(cred.user.uid).toBe("googleUser01");
      expect(cred.providerId).toBe("google.com");
      expect(popup.closed).toBe(true);
      expect(GoogleAuthProvider.credentialFromResult(cred)).toBeNull();
      await signOut(auth);

      // Closing the popup rejects like Firebase.
      popup.closed = false;
      const closed = signInWithPopup(auth, new GoogleAuthProvider());
      await tick();
      popup.closed = true;
      expect(await codeOf(closed)).toBe("auth/popup-closed-by-user");

      (globalThis as any).window.open = () => null;
      expect(await codeOf(signInWithPopup(auth, new GoogleAuthProvider()))).toBe("auth/popup-blocked");
    } finally {
      delete (globalThis as any).window;
      _resetAuthInstances();
    }
  });

  test("signInWithPopup starts on popupBaseURL and trusts only its origin", async () => {
    // The API calls go to one name of the auth server, the popup to the name its OAuth callback lands on.
    const listeners = new Set<(e: any) => void>();
    let openedUrl = "";
    const popup = { closed: false, close() { this.closed = true; } };
    (globalThis as any).window = {
      location: { origin: "http://app.test", href: "http://app.test/login" },
      screenX: 0, screenY: 0, outerWidth: 1200, outerHeight: 900,
      open: (url: string) => ((openedUrl = url), popup),
      addEventListener: (t: string, l: any) => t === "message" && listeners.add(l),
      removeEventListener: (t: string, l: any) => t === "message" && listeners.delete(l),
    };
    const popupOrigin = "http://auth-callback.test";
    configureWebAuth({ popupBaseURL: popupOrigin });
    try {
      _resetAuthInstances();
      const auth = getAuth();
      const pending = signInWithPopup(auth, new GoogleAuthProvider());
      await tick();
      const start = new URL(openedUrl);
      expect(start.origin).toBe(popupOrigin);
      expect(start.pathname).toBe("/api/auth/oauth-popup/start");
      await h.admin.createUser({ uid: "googleUser02", email: "g2@example.com", password: "google-standin" });
      const session = (await api(h, "/sign-in/email", { body: { email: "g2@example.com", password: "google-standin" } })).token!;
      const nonce = start.searchParams.get("popupNonce")!;
      const send = (origin: string, data: unknown) => listeners.forEach((l) => l({ origin, data }));
      send(h.baseURL, { type: "better-auth:oauth-popup", nonce, token: "forged" }); // ignored: not the popup's origin
      send(popupOrigin, { type: "better-auth:oauth-popup", nonce, token: session });
      const cred = await pending;
      expect(cred.user.uid).toBe("googleUser02");
      await signOut(auth);
    } finally {
      configureWebAuth({ popupBaseURL: undefined });
      delete (globalThis as any).window;
      _resetAuthInstances();
    }
  });
});

describe("web auth: sign-in request shape", () => {
  afterAll(() => {
    configureWebAuth({ fetch: undefined });
    _resetAuthInstances();
  });

  // Every auth request, with when it started and ended, in order of starting.
  function recordingFetch(log: { path: string; start: number; end: number }[]): typeof fetch {
    return (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      const entry = { path: new URL(url).pathname.replace(/^.*\/api\/auth/, ""), start: performance.now(), end: 0 };
      log.push(entry);
      try {
        return await fetch(input, init);
      } finally {
        entry.end = performance.now();
      }
    }) as typeof fetch;
  }

  test("signInWithCustomToken asks get-session and /token at once, and getIdToken after it reuses that token", async () => {
    const log: { path: string; start: number; end: number }[] = [];
    configureWebAuth({ fetch: recordingFetch(log) });
    _resetAuthInstances();
    const auth = getAuth({ name: "signInShape" });
    await auth.authStateReady();
    log.length = 0;

    const cred = await signInWithCustomToken(auth, await h.admin.createCustomToken("webShape0001"));
    const first = await cred.user.getIdToken();
    expect(first).toBeTruthy();
    expect((await h.admin.verifyIdToken(first)).uid).toBe("webShape0001");

    expect(log.map((e) => e.path)).toEqual(["/custom-token/sign-in", "/get-session", "/token"]);
    const [, session, token] = log;
    // The two started before either finished: one round trip, not two.
    expect(token.start).toBeLessThan(session.end);
    expect(session.start).toBeLessThan(token.end);

    // A forced refresh still mints a new one.
    await cred.user.getIdToken(true);
    expect(log.filter((e) => e.path === "/token")).toHaveLength(2);
    await signOut(auth);
  });

  test("a failed early /token falls back to asking for one, and sign-in still succeeds", async () => {
    let failedOnce = false;
    configureWebAuth({
      fetch: (async (input: any, init?: any) => {
        const url = typeof input === "string" ? input : input?.url ?? String(input);
        if (!failedOnce && url.includes("/api/auth/token")) {
          failedOnce = true;
          throw new TypeError("Failed to fetch");
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    _resetAuthInstances();
    const auth = getAuth({ name: "signInShapeFallback" });
    await auth.authStateReady();
    const cred = await signInWithCustomToken(auth, await h.admin.createCustomToken("webShape0002"));
    expect(failedOnce).toBe(true);
    expect((await h.admin.verifyIdToken(await cred.user.getIdToken())).uid).toBe("webShape0002");
    await signOut(auth);
  });
});

describe("web auth: startup session check retries", () => {
  // get-session fails `failures` times (network error, or the given status), then passes through.
  function flakyFetch(state: { failures: number; status?: number; calls: number }): typeof fetch {
    return (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      if (url.includes("/get-session")) {
        state.calls++;
        if (state.failures > 0) {
          state.failures--;
          if (state.status) {
            return new Response(JSON.stringify({ message: "unavailable" }), {
              status: state.status,
              headers: { "content-type": "application/json" },
            });
          }
          throw new TypeError("Failed to fetch");
        }
      }
      return fetch(input, init);
    }) as typeof fetch;
  }

  afterAll(() => {
    configureWebAuth({ fetch: undefined, sessionCheck: undefined });
    _resetAuthInstances();
  });

  test("a failed get-session is retried with backoff and the session is restored", async () => {
    configureWebAuth({ fetch: undefined, sessionCheck: undefined });
    _resetAuthInstances();
    await signInWithCustomToken(getAuth(), await h.admin.createCustomToken("webRetry0001"));

    for (const status of [undefined, 503]) {
      const state = { failures: 2, status, calls: 0 };
      configureWebAuth({ fetch: flakyFetch(state), sessionCheck: { attempts: 3, backoffMs: [5, 5], timeoutMs: 2_000 } });
      _resetAuthInstances();
      const auth = getAuth();
      await auth.authStateReady();
      expect(state.calls).toBe(3);
      expect(auth.currentUser?.uid).toBe("webRetry0001");
      expect(auth.sessionCheckError).toBeNull();
    }
  });

  test("when every attempt fails, authStateReady resolves, observers fire with the cached user, and the error is exposed", async () => {
    const state = { failures: 99, calls: 0 };
    configureWebAuth({ fetch: flakyFetch(state), sessionCheck: { attempts: 3, backoffMs: [5, 5], timeoutMs: 2_000 } });
    _resetAuthInstances();
    const auth = getAuth();
    const seen: (string | null)[] = [];
    const unsub = onAuthStateChanged(auth, (u) => seen.push(u?.uid ?? null));
    await auth.authStateReady();
    await tick();
    expect(state.calls).toBe(3);
    expect(seen).toEqual(["webRetry0001"]);
    expect(auth.sessionCheckError?.code).toBe(AuthErrorCodes.NETWORK_REQUEST_FAILED);
    unsub();
  });

  test("a request that never answers times out instead of hanging", async () => {
    const hanging = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      if (url.includes("/get-session")) {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
        );
      }
      return fetch(input, init);
    }) as typeof fetch;
    configureWebAuth({ fetch: hanging, sessionCheck: { attempts: 2, backoffMs: [5], timeoutMs: 50 } });
    _resetAuthInstances();
    const auth = getAuth();
    await auth.authStateReady();
    expect(auth.currentUser?.uid).toBe("webRetry0001");
    expect(auth.sessionCheckError?.code).toBe(AuthErrorCodes.NETWORK_REQUEST_FAILED);
  });
});
