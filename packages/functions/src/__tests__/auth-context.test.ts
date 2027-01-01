// Callable auth context end to end: a user signs up and in on a real @cinderdb/auth server, the app built with
// @cinderdb/web/app hands its ID token to httpsCallable, and the function sees `request.auth.uid` (v2) and
// `context.auth.uid` (v1). The host verifies tokens with its default verifier (@cinderdb/auth/admin getAuth()).
// Throwaway local Postgres, synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { createTestDb, type TestDb } from "./pg";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const SECRET = "test-secret-" + "q7Lm2Zr9Kw4Xv8Np3Tb6Hc1Jd5Fs0Gy".repeat(2);
const AUDIENCE = "demo-cinder-fx";

let db: TestDb;
let authServer: ReturnType<typeof Bun.serve>;
let authBase = "";
let host: import("../host").FunctionsHost;

beforeAll(async () => {
  db = await createTestDb();
  const { createAuthServer } = await import("@cinderdb/auth/server");
  let handler: (r: Request) => Promise<Response> | Response = () => new Response("starting", { status: 503 });
  authServer = Bun.serve({ port: 0, fetch: (r) => handler(r) });
  authBase = `http://localhost:${authServer.port}`;
  const store = createAuthServer({
    pool: db.pool,
    baseURL: authBase,
    secret: SECRET,
    audience: AUDIENCE,
    trustedOrigins: [authBase],
    rateLimit: false,
    passwordSignUp: true,
    firebaseBridge: null,
  } as any);
  await store.migrate();
  handler = store.handler;

  const { configureAuth } = await import("@cinderdb/auth/admin");
  configureAuth({ pool: db.pool, secret: SECRET, issuer: authBase, audience: AUDIENCE });

  const v1 = await import("../v1/index");
  const v2 = await import("../v2/index");
  const { FunctionsHost } = await import("../host");
  host = new FunctionsHost({
    module: {
      whoami: v2.https.onCall((req) => ({ uid: req.auth?.uid ?? null, email: req.auth?.token.email ?? null })),
      whoamiV1: v1.https.onCall((_data, context) => context.auth?.uid ?? null),
      adminOnly: v2.https.onCall((req) => {
        if (!req.auth) throw new v2.https.HttpsError("unauthenticated", "sign in first");
        if (req.auth.token.admin !== true) throw new v2.https.HttpsError("permission-denied", "admins only");
        return "secret";
      }),
    },
    port: 0,
    hostname: "127.0.0.1",
    projectId: AUDIENCE,
    log: () => {},
  });
  await host.start();
}, 30_000);

afterAll(async () => {
  await host?.stop();
  authServer?.stop(true);
  await db?.drop();
});

describe("callable auth context", () => {
  test("request.auth.uid / context.auth.uid is the signed-in user; HttpsError reaches the client as functions/<code>", async () => {
    const { initializeApp } = await import("@cinderdb/web/app");
    const AW = await import("@cinderdb/auth/web");
    const W = await import("../web");
    const app = initializeApp({ projectId: AUDIENCE, cinder: { authUrl: authBase, functionsUrl: host.url! } } as any, "auth-context-test");
    AW.configureWebAuth({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, autoRefresh: false } as any);
    const auth = AW.getAuth(app);
    const functions = W.getFunctions(app);

    // signed out: no auth
    expect((await W.httpsCallable(functions, "whoami")()).data).toEqual({ uid: null, email: null });
    const denied: any = await W.httpsCallable(functions, "adminOnly")().catch((e) => e);
    expect(denied.code).toBe("functions/unauthenticated");

    const cred = await AW.createUserWithEmailAndPassword(auth, "callable-user@example.test", "correct horse battery staple");
    const uid = cred.user.uid;
    expect(uid).toBeTruthy();
    expect((await W.httpsCallable(functions, "whoami")()).data).toEqual({ uid, email: "callable-user@example.test" });
    expect((await W.httpsCallable(functions, "whoamiV1")()).data).toBe(uid);
    const forbidden: any = await W.httpsCallable(functions, "adminOnly")().catch((e) => e);
    expect(forbidden).toBeInstanceOf(W.FunctionsError);
    expect(forbidden.code).toBe("functions/permission-denied");
    expect(forbidden.message).toBe("admins only");
    await AW.signOut(auth);
    expect(((await W.httpsCallable(functions, "whoami")()).data as any).uid).toBeNull();
  });
});
