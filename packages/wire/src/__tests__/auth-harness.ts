// Cinder auth (Better Auth on the test database) plus a wire server that serves Firestore and the Identity Toolkit
// on one port, with the Firestore side authenticating end users by cinder ID tokens.
import { createAuthServer, type AuthServerConfig } from "@cinderdb/auth";
import { Auth as AdminAuth } from "@cinderdb/auth/admin";
import { createIdentityToolkitHandler, type IdentityToolkitOptions } from "../identity";
import { startCinder, type Cinder } from "./harness";
import type { WireServerOptions } from "../index";

export const AUTH_SECRET = "wire-test-secret-" + "Zr7Lw4Xv8Np3Tb6Hc1Jd5Fs0GyK9Qm2".repeat(2);

export interface AuthCinder extends Cinder {
  admin: AdminAuth;
  mail: { kind: string; email: string; url: string; token: string }[];
}

export async function startAuthCinder(
  over: Partial<WireServerOptions> = {},
  authOver: Partial<AuthServerConfig> = {},
  idtkOver: Partial<IdentityToolkitOptions> = {}
): Promise<AuthCinder> {
  let idtk: ReturnType<typeof createIdentityToolkitHandler> | null = null;
  let admin: AdminAuth | null = null;
  const cinder = await startCinder({
    authenticate: async (token) => {
      try {
        const d = await admin!.verifyIdToken(token, true);
        return { uid: d.uid, claims: d as any, expiresAt: (d as any).exp * 1000 };
      } catch {
        return null;
      }
    },
    ...over,
    http: [(req, res) => idtk!(req, res), ...(over.http ?? [])],
  });
  const baseURL = `http://127.0.0.1:${cinder.port}`;
  const mail: AuthCinder["mail"] = [];
  const server = createAuthServer({
    pool: cinder.db.pool,
    baseURL,
    secret: AUTH_SECRET,
    audience: "demo-wire",
    trustedOrigins: [baseURL],
    rateLimit: false,
    passwordSignUp: true,
    email: {
      sendSignInLink: ({ email, url, token }) => void mail.push({ kind: "signIn", email, url, token }),
      sendResetPassword: ({ email, url, token }) => void mail.push({ kind: "reset", email, url, token }),
      sendVerificationEmail: ({ email, url, token }) => void mail.push({ kind: "verify", email, url, token }),
    },
    firebaseBridge: null,
    ...authOver,
  } as AuthServerConfig);
  await server.migrate();
  // The Auth emulator mode needs the admin side to accept its unsigned tokens.
  admin = new AdminAuth({ pool: cinder.db.pool, secret: AUTH_SECRET, issuer: authOver.issuer ?? baseURL, audience: "demo-wire", audit: null, emulator: !!idtkOver.emulator });
  idtk = createIdentityToolkitHandler({ server, admin, onError: (e) => console.error("[idtk test]", e), ...idtkOver });
  return Object.assign(cinder, { admin, mail });
}
