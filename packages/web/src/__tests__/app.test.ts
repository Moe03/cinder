// initializeApp / getApp / getApps / deleteApp, per-app gateway URLs, and the token source getAuth(app) registers.

import { afterEach, describe, expect, test } from "bun:test";
import { _resetApps, deleteApp, FirebaseError, getApp, getApps, initializeApp, type AppTokenSource, type CinderAppHooks } from "../app";
import { doc, getDoc, getFirestore, onSnapshot, setDoc } from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb, getAuthTokenProvider, setDocstoreAuthTokenProvider } from "../config";
import { MockGateway } from "./mockGateway";
import { waitFor } from "./harness";

let gw: MockGateway;

function setup() {
  _resetDocstoreWebConfig();
  _resetApps();
  gw = new MockGateway();
  configureDocstoreWeb({
    url: "ws://configured/docstore/ws",
    WebSocket: gw.WebSocket as any,
    reconnectInitialMs: 5,
    reconnectMaxMs: 30,
    unsubscribeDelayMs: 0,
    requestTimeoutMs: 1500,
    heartbeatMs: 0,
  });
}

afterEach(async () => {
  await Promise.allSettled(getApps().map((a) => deleteApp(a)));
  gw?.close();
  _resetApps();
  _resetDocstoreWebConfig();
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

/** A token source like the one @cinderdb/auth registers, driven by the test. */
function fakeSource() {
  let user: { uid: string; token: string } | null = null;
  const listeners = new Set<() => void>();
  const src: AppTokenSource = {
    getToken: async () => user?.token ?? null,
    uid: () => user?.uid ?? null,
    onUserChanged(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return {
    src,
    signIn(uid: string) {
      user = { uid, token: `tok-${uid}` };
      for (const l of listeners) l();
    },
  };
}

const hooks = (app: unknown) => (app as { _cinder: CinderAppHooks })._cinder;

describe("app registry", () => {
  test("options.cinder.functionsUrl is passed through untouched (read by @cinderdb/functions httpsCallable)", () => {
    const app = initializeApp({ projectId: "p", cinder: { functionsUrl: "https://api.example.com/functions" } }, "fn-url");
    expect(app.options.cinder?.functionsUrl).toBe("https://api.example.com/functions");
    expect(() => initializeApp({ projectId: "p", cinder: { functionsUrl: "" } }, "fn-url-bad")).toThrow();
  });

  test("initializeApp, getApp and getApps, with firebase-shaped errors", () => {
    setup();
    expect(codeOf(() => getApp())).toBe("app/no-app");
    const app = initializeApp({ projectId: "demo-project", storageBucket: "demo-project.appspot.com" });
    expect(app.name).toBe("[DEFAULT]");
    expect(app.options.projectId).toBe("demo-project");
    expect(app.automaticDataCollectionEnabled).toBe(true);
    expect(getApp()).toBe(app);
    const second = initializeApp({ projectId: "demo-second" }, { name: "second", automaticDataCollectionEnabled: false });
    expect(second.automaticDataCollectionEnabled).toBe(false);
    expect(getApp("second")).toBe(second);
    expect(getApps()).toEqual([app, second]);
    // Same options: the same app; different options: app/duplicate-app.
    expect(initializeApp({ projectId: "demo-project", storageBucket: "demo-project.appspot.com" })).toBe(app);
    expect(codeOf(() => initializeApp({ projectId: "demo-other" }))).toBe("app/duplicate-app");
    expect(codeOf(() => initializeApp({}, ""))).toBe("app/bad-app-name");
    expect(codeOf(() => initializeApp(undefined as any))).toBe("app/no-options");
    expect(codeOf(() => initializeApp({ cinder: { firestoreUrl: 42 as any } }, "bad-url"))).toBe("app/invalid-app-argument");
    const err = (() => {
      try {
        getApp("missing");
      } catch (e) {
        return e as FirebaseError;
      }
    })()!;
    expect(err).toBeInstanceOf(FirebaseError);
    expect(err.name).toBe("FirebaseError");
    expect(err.message).toBe("Firebase: No Firebase App 'missing' has been created (app/no-app).");
    // Options are a frozen copy.
    expect(Object.isFrozen(app.options)).toBe(true);
  });

  test("deleteApp removes the app, its properties throw app/app-deleted, and the name can be used again", async () => {
    setup();
    const app = initializeApp({ projectId: "demo-project" }, "gone");
    let shutDown = 0;
    hooks(app).onDelete(() => void shutDown++);
    await deleteApp(app);
    expect(shutDown).toBe(1);
    expect(hooks(app).deleted).toBe(true);
    expect(codeOf(() => app.name)).toBe("app/app-deleted");
    expect(codeOf(() => getApp("gone"))).toBe("app/no-app");
    await deleteApp(app); // twice is fine
    expect(initializeApp({ projectId: "demo-second" }, "gone").options.projectId).toBe("demo-second");
  });
});

describe("app and Firestore", () => {
  test("getFirestore(app) connects to the app's firestoreUrl; other apps keep the configured URL", async () => {
    setup();
    const a = initializeApp({ projectId: "a", cinder: { firestoreUrl: "ws://app-a/docstore/ws" } }, "a");
    const b = initializeApp({ projectId: "b" }, "b");
    gw.serverSet("x/1", { v: 1 });
    const [sa, sb] = await Promise.all([getDoc(doc(getFirestore(a), "x/1")), getDoc(doc(getFirestore(b), "x/1"))]);
    expect(sa.data()).toEqual({ v: 1 });
    expect(sb.data()).toEqual({ v: 1 });
    const urls = [...gw.sockets].map((s) => s.url).sort();
    expect(urls).toEqual(["ws://app-a/docstore/ws", "ws://configured/docstore/ws"]);
  });

  test("the app's token source signs the gateway in, and a change of user reconnects with the new token", async () => {
    setup();
    const app = initializeApp({ projectId: "t" }, "tokens");
    const { src, signIn } = fakeSource();
    hooks(app).setTokenSource(src);
    const db = getFirestore(app);
    const seen: unknown[] = [];
    onSnapshot(doc(db, "t/1"), (s) => seen.push(s.data()));
    await waitFor(() => gw.messages("hello").length === 1, 1000, "first hello");
    expect(gw.messages("hello")[0].token).toBe("");
    signIn("alice");
    await waitFor(() => gw.messages("hello").some((h) => h.token === "tok-alice"), 1000, "hello with alice's token");
    expect(await hooks(app).getToken()).toBe("tok-alice");
  });

  test("a token provider set by the app keeps priority over the app's own", async () => {
    setup();
    setDocstoreAuthTokenProvider(() => "custom-token");
    const app = initializeApp({ projectId: "t" }, "custom");
    const { src, signIn } = fakeSource();
    hooks(app).setTokenSource(src);
    signIn("bob");
    await setDoc(doc(getFirestore(app), "t/2"), { ok: true });
    expect(gw.messages("hello").map((h) => h.token)).toEqual(["custom-token"]);
    expect(getAuthTokenProvider()).not.toBeNull();
  });

  test("deleteApp terminates the app's Firestore instances", async () => {
    setup();
    const app = initializeApp({ projectId: "d" }, "deleted");
    const db = getFirestore(app);
    await setDoc(doc(db, "d/1"), { v: 1 });
    await deleteApp(app);
    let code = "no-error";
    try {
      await getDoc(doc(db, "d/1"));
    } catch (e: any) {
      code = e.code;
    }
    expect(code).toBe("failed-precondition");
  });
});
