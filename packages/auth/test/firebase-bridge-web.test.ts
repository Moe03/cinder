// Firebase session bridge, browser side, end to end in Bun: the real web.ts Auth, the real auth server (throwaway
// Postgres), and a local stand-in for Google (keys + securetoken refresh). The persisted Firebase user is read from a
// localStorage-shaped store here; the IndexedDB path is covered by parsePersistedUser tests only.
// Run: cd packages/auth && bun test test/firebase-bridge-web.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { _resetAuthInstances, configureWebAuth, getAuth, onAuthStateChanged, signOut, type StorageLike } from "../src/web";
import { bridgeMarkerKey, MAX_ATTEMPTS, parsePersistedUser, readMarker, runFirebaseBridge, storageLeaseLocks, type FirebaseBridgeWebConfig } from "../src/firebase-bridge-web";
import { api, startHarness, type Harness } from "./helpers";
import { API_KEY, PROJECT_ID, startFakeGoogle, type FakeGoogle } from "./fake-google";

let g: FakeGoogle;
let h: Harness;

/** Web Storage with length/key(), like window.localStorage. */
function webStorage() {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}

let authStorage: ReturnType<typeof webStorage>; // auth sessions + bridge markers
let firebaseLs: ReturnType<typeof webStorage>; // what the old Firebase build left behind
let bridgeCalls: number;
let fetchImpl: typeof fetch;
let locks: FirebaseBridgeWebConfig["locks"];

function bridgeCfg(): FirebaseBridgeWebConfig {
  return { projectId: PROJECT_ID, securetokenUrl: g.securetokenUrl, indexedDB: null, localStorage: firebaseLs, sessionStorage: null, locks, fetch: fetchImpl, timeoutMs: 5000 };
}

function setup() {
  _resetAuthInstances();
  configureWebAuth({
    baseURL: h.baseURL,
    storage: authStorage,
    autoRefresh: false,
    fetch: ((input: any, init?: any) => {
      if (String(input?.url ?? input).includes("/firebase-bridge/sign-in")) bridgeCalls++;
      return fetch(input, init);
    }) as typeof fetch,
    legacySession: (ctx) => runFirebaseBridge(bridgeCfg(), ctx),
  });
}

/** Writes a Firebase persisted user exactly as firebase/auth v10 `UserImpl.toJSON()` does. */
async function persistFirebaseUser(appName: string, o: { uid: string; refreshToken?: string; accessToken?: string | null; expired?: boolean; email?: string }) {
  const accessToken = o.accessToken === undefined ? await g.mint({ uid: o.uid, ...(o.expired ? { iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 } : {}) }) : o.accessToken;
  firebaseLs.setItem(
    `firebase:authUser:${API_KEY}:${appName}`,
    JSON.stringify({
      uid: o.uid,
      email: o.email,
      emailVerified: true,
      isAnonymous: false,
      providerData: [],
      stsTokenManager: { refreshToken: o.refreshToken ?? "rt-" + o.uid, accessToken, expirationTime: o.expired ? Date.now() - 3600_000 : Date.now() + 3600_000 },
      createdAt: "1700000000000",
      lastLoginAt: "1733000000000",
      apiKey: API_KEY,
      appName,
    })
  );
}

async function firstState(name: string) {
  const auth = getAuth({ name });
  return new Promise<string | null>((resolve) => {
    const un = onAuthStateChanged(auth, (u) => {
      un();
      resolve(u?.uid ?? null);
    });
  });
}

beforeAll(async () => {
  g = await startFakeGoogle();
  h = await startHarness({ firebaseBridge: { projectId: PROJECT_ID, jwksUrl: g.jwksUrl, log: () => {} } });
  await h.admin.createUser({ uid: "ownerUser000000000000000001", email: "owner@example.test", password: "Passw0rd!x" });
  await h.admin.createUser({ uid: "guest-web-1", email: "guest-web@example.test" });
  await h.admin.createUser({ uid: "googleUser00000000000000009", email: "gg@example.test" });
});
afterAll(async () => {
  await h?.close();
  g?.close();
});
beforeEach(() => {
  authStorage = webStorage();
  firebaseLs = webStorage();
  bridgeCalls = 0;
  fetchImpl = fetch;
  locks = null;
  g.refresh.clear();
  g.refreshCalls.length = 0;
  setup();
});

describe("first load after the switch", () => {
  test("main user ([DEFAULT]) and guest user (secondary) are both signed in, separately", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001", email: "owner@example.test" });
    const clientToken = await g.mint({ uid: "guest-web-1", provider: "custom", claims: { isGuest: true, teamId: "guest-web-1" } });
    await persistFirebaseUser("secondary", { uid: "guest-web-1", accessToken: clientToken });

    const [owner, client] = await Promise.all([firstState("[DEFAULT]"), firstState("secondary")]);
    expect(owner).toBe("ownerUser000000000000000001");
    expect(client).toBe("guest-web-1");
    const res = await getAuth({ name: "secondary" }).currentUser!.getIdTokenResult();
    expect(res.claims.isGuest).toBe(true);
    expect(res.claims.teamId).toBe("guest-web-1");
    expect(res.signInProvider).toBe("custom");
    expect(authStorage.getItem("cinder:session:[DEFAULT]")).toContain("ownerUser000000000000000001");
    expect(readMarker(authStorage, "[DEFAULT]")?.state).toBe("done");
    // Nothing Firebase-side was touched.
    expect(firebaseLs.getItem(`firebase:authUser:${API_KEY}:[DEFAULT]`)).toContain("ownerUser000000000000000001");
    expect(g.refreshCalls.length).toBe(0);
  });

  test("expired ID token with a valid refresh token: refreshed at securetoken, then bridged", async () => {
    g.refresh.set("rt-google", { uid: "googleUser00000000000000009", provider: "google.com", email: "gg@example.test" });
    await persistFirebaseUser("[DEFAULT]", { uid: "googleUser00000000000000009", refreshToken: "rt-google", expired: true });
    expect(await firstState("[DEFAULT]")).toBe("googleUser00000000000000009");
    expect(g.refreshCalls).toEqual([{ key: API_KEY, refreshToken: "rt-google" }]);
    expect((await getAuth().currentUser!.getIdTokenResult()).signInProvider).toBe("google.com");
  });

  test("refresh token refused by Google (revoked / disabled): signed out, never retried", async () => {
    g.refresh.set("rt-dead", { uid: "ownerUser000000000000000001", provider: "password", error: "TOKEN_EXPIRED" });
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001", refreshToken: "rt-dead", expired: true });
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(readMarker(authStorage, "[DEFAULT]")).toMatchObject({ state: "failed", reason: "refresh:TOKEN_EXPIRED" });
    setup(); // reload
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(g.refreshCalls.length).toBe(1);
  });

  test("no Firebase session: signed out, nothing sent", async () => {
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(0);
  });

  test("record of another Firebase project is ignored", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001", accessToken: await g.mint({ uid: "ownerUser000000000000000001", aud: "other-project" }) });
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(0);
  });
});

describe("no loops", () => {
  test("second load uses the new session; the bridge is not called again", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001" });
    expect(await firstState("[DEFAULT]")).toBe("ownerUser000000000000000001");
    expect(bridgeCalls).toBe(1);
    setup();
    expect(await firstState("[DEFAULT]")).toBe("ownerUser000000000000000001");
    expect(bridgeCalls).toBe(1);
  });

  test("sign-out is final: the old Firebase session is not bridged again", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001" });
    expect(await firstState("[DEFAULT]")).toBe("ownerUser000000000000000001");
    await signOut(getAuth());
    setup();
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(1);
  });

  test("forged token in storage: server refuses, login page, marker stops further attempts", async () => {
    const { generateKeyPair } = await import("jose");
    const { privateKey } = await generateKeyPair("RS256");
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001", accessToken: await g.mint({ uid: "ownerUser000000000000000001", key: privateKey }) });
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(readMarker(authStorage, "[DEFAULT]")).toMatchObject({ state: "failed", reason: "exchange:401" });
    setup();
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(1);
  });

  test("auth server unreachable: signed out at once, retried on later loads, at most MAX_ATTEMPTS", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001" });
    configureWebAuth({ baseURL: "http://127.0.0.1:9" });
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      _resetAuthInstances();
      expect(await firstState("[DEFAULT]")).toBeNull();
    }
    expect(readMarker(authStorage, "[DEFAULT]")).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS });
  });

  test("hanging auth server: the bridge gives up after timeoutMs", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001" });
    const hang = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      configureWebAuth({ baseURL: `http://localhost:${hang.port}`, legacySession: (ctx) => runFirebaseBridge({ ...bridgeCfg(), timeoutMs: 300 }, ctx) });
      _resetAuthInstances();
      const t0 = Date.now();
      expect(await firstState("[DEFAULT]")).toBeNull();
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(readMarker(authStorage, "[DEFAULT]")).toMatchObject({ state: "retry", reason: "timeout" });
    } finally {
      hang.stop(true);
    }
  });
});

describe("tabs", () => {
  test("two tabs at once: one bridge request, the second tab adopts the session", async () => {
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001" });
    // A Web Locks stand-in shared by both "tabs".
    let chain = Promise.resolve() as Promise<unknown>;
    locks = { request: <T>(_n: string, cb: () => Promise<T>) => (chain = chain.then(cb, cb)) as Promise<T> };
    const tab = () => {
      _resetAuthInstances();
      return firstState("[DEFAULT]");
    };
    const [a, b] = await Promise.all([tab(), tab()]);
    expect([a, b]).toEqual(["ownerUser000000000000000001", "ownerUser000000000000000001"]);
    expect(bridgeCalls).toBe(1);
  });
});

describe("localStorage lease (browsers without Web Locks)", () => {
  test("runs callbacks one at a time across 'tabs' sharing the storage", async () => {
    const shared = webStorage();
    let inside = 0;
    let maxInside = 0;
    const order: number[] = [];
    const work = (i: number) =>
      storageLeaseLocks(shared, { settleMs: 20, pollMs: 10 }).request("x", async () => {
        maxInside = Math.max(maxInside, ++inside);
        await new Promise((r) => setTimeout(r, 30));
        order.push(i);
        inside--;
      });
    await Promise.all([0, 1, 2, 3].map(work));
    expect(maxInside).toBe(1);
    expect(order.sort()).toEqual([0, 1, 2, 3]);
    expect(shared.map.size).toBe(0); // lease released
  });

  test("an expired lease of a dead tab does not block", async () => {
    const shared = webStorage();
    shared.setItem("cinder:lock:x", JSON.stringify({ id: "dead", exp: Date.now() - 1 }));
    const t0 = Date.now();
    expect(await storageLeaseLocks(shared, { settleMs: 10 }).request("x", async () => 7)).toBe(7);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe("reading the persisted Firebase user", () => {
  test("parsePersistedUser validates the record", () => {
    const key = `firebase:authUser:${API_KEY}:[DEFAULT]`;
    const ok = { uid: "u", stsTokenManager: { refreshToken: "r", accessToken: "a", expirationTime: 1 }, apiKey: API_KEY, appName: "[DEFAULT]" };
    expect(parsePersistedUser(key, ok, "[DEFAULT]", "indexedDB")?.uid).toBe("u");
    expect(parsePersistedUser(key, JSON.stringify(ok), "[DEFAULT]", "localStorage")?.refreshToken).toBe("r");
    expect(parsePersistedUser(key, ok, "secondary", "indexedDB")).toBeNull();
    expect(parsePersistedUser(key, { ...ok, isAnonymous: true }, "[DEFAULT]", "indexedDB")).toBeNull();
    expect(parsePersistedUser(key, { ...ok, apiKey: "bad key/../" }, "[DEFAULT]", "indexedDB")).toBeNull();
    expect(parsePersistedUser(key, { uid: "u" }, "[DEFAULT]", "indexedDB")).toBeNull();
    expect(parsePersistedUser("firebase:redirectUser:x:[DEFAULT]", ok, "[DEFAULT]", "indexedDB")).toBeNull();
  });

  test("the marker key is per app name", () => {
    expect(bridgeMarkerKey("secondary")).toBe("cinder:bridge:secondary");
  });
});

test("server and client agree: bridged session works for /get-session", async () => {
  await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001" });
  expect(await firstState("[DEFAULT]")).toBe("ownerUser000000000000000001");
  const token = getAuth().sessionToken!;
  expect((await api(h, "/get-session", { token })).json.user.id).toBe("ownerUser000000000000000001");
});

// The Firebase project is shut down: securetoken.googleapis.com no longer refreshes with the project's API key, so the newest
// ID token in the browser is expired. The server.s stale grace (CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS) carries
// those sessions over once; a refusal that is about the user never falls back.
describe("after the Firebase project is gone (stale grace)", () => {
  let hg: Harness;
  const DEAD_KEY = "API key not valid. Please pass a valid API key.";

  function setupGrace() {
    _resetAuthInstances();
    configureWebAuth({
      baseURL: hg.baseURL,
      storage: authStorage,
      autoRefresh: false,
      fetch: ((input: any, init?: any) => {
        if (String(input?.url ?? input).includes("/firebase-bridge/sign-in")) bridgeCalls++;
        return fetch(input, init);
      }) as typeof fetch,
      legacySession: (ctx) => runFirebaseBridge(bridgeCfg(), ctx),
    });
  }

  beforeAll(async () => {
    hg = await startHarness({ firebaseBridge: { projectId: PROJECT_ID, jwksUrl: g.jwksUrl, staleGraceSec: 30 * 86_400, log: () => {} } });
    await hg.admin.createUser({ uid: "staleOwner00000000000000001", email: "stale@example.test", password: "Passw0rd!x" });
    await hg.admin.createUser({ uid: "staleGoogle0000000000000001", email: "staleg@example.test" });
    await hg.admin.createUser({ uid: "staleRevoked000000000000001", email: "stalerv@example.test" });
  });
  afterAll(async () => {
    await hg?.close();
  });

  test("project API key dead: the expired ID token is bridged once, same uid, nothing refreshed", async () => {
    setupGrace();
    g.refresh.set("rt-stale", { uid: "staleOwner00000000000000001", provider: "password", error: DEAD_KEY });
    await persistFirebaseUser("[DEFAULT]", { uid: "staleOwner00000000000000001", refreshToken: "rt-stale", expired: true });
    expect(await firstState("[DEFAULT]")).toBe("staleOwner00000000000000001");
    expect(bridgeCalls).toBe(1);
    expect(g.refreshCalls.length).toBe(1);
    expect(readMarker(authStorage, "[DEFAULT]")?.state).toBe("done");
    // Reload: the new session is used, the bridge does not run again.
    setupGrace();
    expect(await firstState("[DEFAULT]")).toBe("staleOwner00000000000000001");
    expect(bridgeCalls).toBe(1);
  });

  test("securetoken unreachable (DNS / network): the expired token is bridged", async () => {
    setupGrace();
    fetchImpl = ((input: any, init?: any) =>
      String(input?.url ?? input).startsWith(g.securetokenUrl) ? Promise.reject(new TypeError("fetch failed")) : fetch(input, init)) as typeof fetch;
    await persistFirebaseUser("[DEFAULT]", { uid: "staleGoogle0000000000000001", refreshToken: "rt-any", expired: true });
    expect(await firstState("[DEFAULT]")).toBe("staleGoogle0000000000000001");
    expect((await getAuth().currentUser!.getIdTokenResult()).signInProvider).toBe("password");
  });

  test("refresh refused because of the user (revoked): no stale fallback, signed out", async () => {
    setupGrace();
    g.refresh.set("rt-rv", { uid: "staleRevoked000000000000001", provider: "password", error: "TOKEN_EXPIRED" });
    await persistFirebaseUser("[DEFAULT]", { uid: "staleRevoked000000000000001", refreshToken: "rt-rv", expired: true });
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(0);
    expect(readMarker(authStorage, "[DEFAULT]")).toMatchObject({ state: "failed", reason: "refresh:TOKEN_EXPIRED" });
  });

  test("grace off on the server: login page, the attempt is final", async () => {
    setup(); // the default harness (no stale grace)
    g.refresh.set("rt-off", { uid: "ownerUser000000000000000001", provider: "password", error: DEAD_KEY });
    await persistFirebaseUser("[DEFAULT]", { uid: "ownerUser000000000000000001", refreshToken: "rt-off", expired: true });
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(1);
    expect(readMarker(authStorage, "[DEFAULT]")).toMatchObject({ state: "failed", reason: "refresh:API+stale:401" });
  });

  test("stored token belongs to another uid: never sent", async () => {
    setupGrace();
    g.refresh.set("rt-x", { uid: "staleOwner00000000000000001", provider: "password", error: DEAD_KEY });
    const other = await g.mint({ uid: "someoneElse0000000000000001", iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 });
    await persistFirebaseUser("[DEFAULT]", { uid: "staleOwner00000000000000001", refreshToken: "rt-x", accessToken: other, expired: true });
    expect(await firstState("[DEFAULT]")).toBeNull();
    expect(bridgeCalls).toBe(0);
  });
});
