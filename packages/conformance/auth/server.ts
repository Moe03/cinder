// The Cinder server the Auth conformance suites talk to: @cinderdb/auth on its own Postgres database, served by a
// @cinderdb/wire server that speaks the Identity Toolkit and Secure Token REST APIs (and Firestore, which the
// suites do not use) on one port, with the Auth emulator's development endpoints turned on (`emulator`), the way
// `firebase emulators:start --only auth` serves the suites.
//
// Run it alone to poke at it: bun packages/conformance/auth/server.ts [--port 23099]

import { join, resolve } from "node:path";
import { createRequire } from "node:module";

// CINDER_REPO: run another Cinder checkout (for example main, for the before numbers) behind the same runner.
const REPO = process.env.CINDER_REPO ? resolve(process.env.CINDER_REPO) : resolve(import.meta.dir, "..", "..", "..");
// No package.json of its own (packages/conformance is shared by several runners): resolve Cinder and pg through
// @cinderdb/wire, which depends on all of them.
const fromWire = createRequire(join(REPO, "packages", "wire", "package.json"));
const pg = fromWire("pg") as typeof import("pg");
const { ensureSchema } = (await import(fromWire.resolve("@cinderdb/core"))) as typeof import("@cinderdb/core");
const { createAuthServer } = (await import(fromWire.resolve("@cinderdb/auth"))) as typeof import("@cinderdb/auth");
const { Auth: AdminAuth } = (await import(fromWire.resolve("@cinderdb/auth/admin"))) as typeof import("@cinderdb/auth/admin");
const wire = (await import(join(REPO, "packages", "wire", "src", "index.ts"))) as typeof import("@cinderdb/wire");

export const PG_ADMIN = process.env.CINDER_TEST_PG ?? "postgres://localhost:5432/postgres";
export const DB_NAME = "cinder_conf3";
export const PROJECT = "demo-cinder-auth";
// A throwaway development secret: the database is recreated on every run and nothing outside it trusts the keys.
const SECRET = "dev-only-cinder-conformance-auth-" + "not-a-secret-0123456789".repeat(2);

export interface ConformanceServer {
  port: number;
  host: string;
  close(): Promise<void>;
}

/** Drops and recreates the run's own database (only cinder_conf3, which this runner owns). */
async function freshDatabase(): Promise<string> {
  const adm = new pg.Client({ connectionString: PG_ADMIN });
  await adm.connect();
  try {
    await adm.query(`drop database if exists ${DB_NAME} with (force)`);
    await adm.query(`create database ${DB_NAME}`);
  } finally {
    await adm.end();
  }
  const u = new URL(PG_ADMIN);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
}

export async function startConformanceServer(port: number, host = "127.0.0.1"): Promise<ConformanceServer> {
  const url = await freshDatabase();
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  await ensureSchema(pool);
  const baseURL = `http://${host}:${port}`;
  // Firebase's issuer and audience, so the tokens are the ones the Auth emulator hands out.
  const issuer = `https://securetoken.google.com/${PROJECT}`;
  // A Cinder from before the emulator mode (CINDER_REPO pointing at an older checkout) runs without it.
  const legacy = typeof (wire as any).createAuthEmulatorStore !== "function";
  const noop = () => {};
  const emu = legacy
    ? ({ email: { sendSignInLink: noop, sendResetPassword: noop, sendVerificationEmail: noop, sendVerifyAndChangeEmail: noop }, sendSms: noop } as any)
    : wire.createAuthEmulatorStore();
  const server = createAuthServer({
    pool,
    baseURL,
    secret: SECRET,
    projectId: PROJECT,
    issuer,
    // The suites' continue URLs (actionCodeSettings.url) are on http://localhost, an authorized domain of every
    // Firebase project by default, and the browser suite's page is on http://localhost:<vitest port>.
    trustedOrigins: [baseURL, "http://localhost", "http://localhost:*"],
    emailLinkOrigins: [baseURL, "http://localhost"],
    rateLimit: false,
    passwordSignUp: true,
    anonymous: true,
    emailLinkSignUp: true,
    magicLinkPerEmail: null,
    emailEnumerationProtection: false,
    emulator: true,
    email: emu.email,
    phone: { sendSms: emu.sendSms, appVerification: false, perNumber: null },
    firebaseBridge: null,
    audit: null,
    onEvent: null,
    blockingHooks: null,
  } as any);
  await server.migrate();
  const admin = new AdminAuth({ pool, secret: SECRET, issuer, audience: PROJECT, audit: null, onEvent: null, emulator: true });
  const idtk = wire.createIdentityToolkitHandler({
    server,
    admin,
    projectId: PROJECT,
    ...(legacy ? { adminAccess: { emulatorMode: true } } : { emulator: emu }),
    onError: (e) => console.error("[cinder auth conformance]", e),
  });
  const ws = wire.createWireServer({
    pool,
    policy: { check: async () => true },
    authenticate: async () => null,
    webchannel: false,
    http: [(req, res) => idtk(req, res)],
    onError: (e) => console.error("[cinder wire conformance]", e),
  });
  const addr = await ws.listen(port, host);
  return {
    ...addr,
    async close() {
      await ws.close();
      await pool.end();
    },
  };
}

if (import.meta.main) {
  const i = process.argv.indexOf("--port");
  const s = await startConformanceServer(i > 0 ? Number(process.argv[i + 1]) : 23099);
  console.log(`cinder auth conformance server on http://${s.host}:${s.port}`);
}
