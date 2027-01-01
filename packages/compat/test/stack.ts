// A local cinder stack for the compat tests: one throwaway Postgres database (docstore_test_<random>, dropped in
// close()), the @cinderdb/auth server, the cinder server (WebSocket gateway, ID tokens verified against the auth
// server's JWKS) and the @cinderdb/storage handler on an in-memory backend. Everything listens on 127.0.0.1 on
// random ports. Synthetic data only.
//
// The browser side needs nothing but the app config this returns: `firebase.initializeApp(stack.config)`.
import { createAuthServer } from "@cinderdb/auth/server";
import { Auth as AdminAuth } from "@cinderdb/auth/admin";
import { createTestDb, pgReady, type TestDb, requireService } from "@cinderdb/core/testing";
import { createCinderServer, jwtAuthenticator, migrate, type CinderServer } from "@cinderdb/server";
import { createStorage } from "@cinderdb/storage/admin";
import { memoryAdapter } from "@cinderdb/storage/adapters/memory";
import { createStorageHandler, downloadUrlSigner } from "@cinderdb/storage/server";

export const PROJECT_ID = "demo-cinder-wp2";
export const BUCKET = `${PROJECT_ID}.appspot.com`;

const AUTH_SECRET = "synthetic-compat-auth-secret-" + "q7Lm2Xc9Vb4Nz8Rt5Wy1Kd6Hf3Js0Gp".repeat(2);
const UPLOAD_SECRET = "synthetic-compat-upload-secret-0123456789abcdef";
const DOWNLOAD_SECRET = "synthetic-compat-download-secret-0123456789abcd";

export interface Stack {
  /** This stack's own servers in the shape of the v8 useEmulator() arguments (Firestore, Auth, Storage). */
  emulators: { firestore: [string, number]; auth: string; storage: [string, number] };
  /** Firebase-shaped app config pointing at this stack. */
  config: {
    apiKey: string;
    authDomain: string;
    projectId: string;
    storageBucket: string;
    appId: string;
    cinder: { firestoreUrl: string; authUrl: string; storageUrl: string };
  };
  /** Mail the auth server would have sent (sign-in links, OTPs). */
  mail: {
    links: { email: string; url: string }[];
    otps: { email: string; otp: string; type: string }[];
    /** Password reset and email verification links, by kind. */
    actions: { kind: "resetPassword" | "verifyEmail"; email: string; url: string; token: string }[];
    /** Text messages from phone sign-in. */
    sms: { phoneNumber: string; code: string; purpose: string }[];
  };
  admin: AdminAuth;
  db: TestDb;
  close(): Promise<void>;
}

/** Whether the stack can run here (a local Postgres is reachable). */
export async function stackAvailable(): Promise<boolean> {
  return requireService(await pgReady(), "a local Postgres", "start Postgres or set CINDER_TEST_PG");
}

export async function startStack(): Promise<Stack> {
  const db = await createTestDb();
  const closers: Array<() => Promise<void> | void> = [() => db.drop()];
  try {
    // Auth server: bind first to learn the port, then build it with that base URL.
    const mail: Stack["mail"] = { links: [], otps: [], actions: [], sms: [] };
    let authHandler: (r: Request, info?: { ip?: string | null }) => Promise<Response> | Response = () => new Response("starting", { status: 503 });
    const authHttp = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, srv) => authHandler(r, { ip: srv.requestIP(r)?.address ?? null }) });
    closers.unshift(() => authHttp.stop(true));
    const authUrl = `http://127.0.0.1:${authHttp.port}`;
    const auth = createAuthServer({
      pool: db.pool,
      baseURL: authUrl,
      secret: AUTH_SECRET,
      audience: PROJECT_ID,
      trustedOrigins: [authUrl],
      emailLinkOrigins: [authUrl, "https://app.example.com"],
      rateLimit: false,
      trustProxy: true,
      passwordSignUp: true,
      email: {
        sendSignInLink: ({ email, url }) => void mail.links.push({ email, url }),
        sendOtp: ({ email, otp, type }) => void mail.otps.push({ email, otp, type }),
        sendResetPassword: ({ email, url, token }) => void mail.actions.push({ kind: "resetPassword", email, url, token }),
        sendVerificationEmail: ({ email, url, token }) => void mail.actions.push({ kind: "verifyEmail", email, url, token }),
      },
      firebaseBridge: null,
      anonymous: true,
      // Test only: no app verification token, no per-number limit; codes are captured in mail.sms.
      phone: { sendSms: ({ phoneNumber, code, purpose }) => void mail.sms.push({ phoneNumber, code, purpose }), appVerification: false, perNumber: null },
    });
    await auth.migrate();
    authHandler = auth.handler;
    const admin = new AdminAuth({ pool: db.pool, secret: AUTH_SECRET, issuer: authUrl, audience: PROJECT_ID });
    const verify = jwtAuthenticator({ jwksUrl: `${authUrl}/api/auth/jwks`, issuer: authUrl, audience: PROJECT_ID });

    // cinder server: the browser gateway. Signed-in users may use everything but `secret/...`.
    await migrate(db.pool, { log: () => {} });
    const cinder: CinderServer = await createCinderServer({
      pool: db.pool,
      listen: db.url,
      authenticate: (token) => verify(token),
      policy: {
        check: async (ctx, _access, target) => {
          const path = typeof target === "string" ? target : (target as { parent?: string }).parent ?? "";
          return !!ctx.uid && !path.startsWith("secret");
        },
        // Judges a whole batch at once, so a batch may touch one document several times (as in Firebase).
        checkWrites: async (ctx, ops) => !!ctx.uid && ops.every((op) => !String(op.path).startsWith("secret")),
      },
      // The quickstart and the parity scenarios run collection-group queries from the browser, as Firebase allows.
      gateway: { allowCollectionGroupList: true },
      log: () => {},
    });
    closers.unshift(() => cinder.close());
    const { port } = await cinder.listen(0, "127.0.0.1");

    // Storage handler on an in-memory backend; downloads go through signed handler URLs.
    let storageApi: ReturnType<typeof Bun.serve> | null = null;
    const handlerBox: { fn: (r: Request) => Promise<Response> } = { fn: async () => new Response("starting", { status: 503 }) };
    storageApi = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => handlerBox.fn(r) });
    closers.unshift(() => storageApi!.stop(true));
    const storageUrl = `http://127.0.0.1:${storageApi.port}/storage`;
    const storage = createStorage({
      adapter: memoryAdapter(),
      defaultBucket: BUCKET,
      urlSigner: downloadUrlSigner({ baseUrl: storageUrl, secret: DOWNLOAD_SECRET }),
    });
    handlerBox.fn = createStorageHandler({
      secret: UPLOAD_SECRET,
      downloadSecret: DOWNLOAD_SECRET,
      storage,
      maxBytes: 5 * 1024 * 1024,
      authorize: async ({ request }) => {
        const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        return !!(await verify(bearer))?.uid;
      },
    });

    return {
      config: {
        apiKey: "synthetic-api-key",
        authDomain: `${PROJECT_ID}.firebaseapp.com`,
        projectId: PROJECT_ID,
        storageBucket: BUCKET,
        appId: "1:000000000000:web:000000000000",
        cinder: { firestoreUrl: `ws://127.0.0.1:${port}/docstore/ws`, authUrl, storageUrl },
      },
      emulators: {
        firestore: ["127.0.0.1", port],
        auth: authUrl,
        storage: ["127.0.0.1", Number(storageApi!.port)],
      },
      mail,
      admin,
      db,
      async close() {
        for (const fn of closers) {
          try {
            await fn();
          } catch {
            // keep closing
          }
        }
      },
    };
  } catch (e) {
    for (const fn of closers) await Promise.resolve(fn()).catch(() => {});
    throw e;
  }
}
