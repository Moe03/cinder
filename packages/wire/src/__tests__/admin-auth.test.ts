// firebase-admin's auth (getAuth(), unmodified) against the Auth emulator (WIRE_AUTH_EMULATOR_HOST) and against
// cinder's Identity Toolkit admin API, each reached the only way firebase-admin allows: FIREBASE_AUTH_EMULATOR_HOST.
// Every call records what firebase-admin returned and the records must be identical. Then the client side of what
// admin produces (custom tokens, action links, session cookies) with firebase/auth, and the security of the admin
// gate. Skips without Postgres; the parity part skips without the emulator.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { createCipheriv, generateKeyPairSync, scryptSync } from "node:crypto";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp as adminApp, deleteApp as deleteAdminApp, type App } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import * as fa from "firebase/auth";
import { startAuthCinder, type AuthCinder } from "./auth-harness";

const AUTH_EMU = process.env.WIRE_AUTH_EMULATOR_HOST || "127.0.0.1:19999";
const emuUp = await fetch(`http://${AUTH_EMU}/`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
if (!emuUp) console.warn(`[wire tests] Auth emulator not reachable at ${AUTH_EMU}: firebase-admin auth parity skipped`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const parityTest = emuUp ? test : (T.skip as typeof T);
const PROJECT = "demo-wire";
const ADMIN_TOKEN = "identity-admin-token-0123456789abcdefghijklmnop";

/** A firebase-admin Auth bound to `host` (its URL builder is created on the first request, from the env var). */
async function adminAuth(host: string, apps: App[]): Promise<Auth> {
  process.env.FIREBASE_AUTH_EMULATOR_HOST = host;
  const app = adminApp({ projectId: PROJECT }, `admin-auth-${Math.random()}`);
  apps.push(app);
  const auth = getAuth(app);
  await auth.getUser("warm-up").catch(() => {});
  return auth;
}

/** The comparable part of a firebase-admin UserRecord. */
function view(u: any) {
  return {
    uid: u.uid,
    email: u.email ?? null,
    emailVerified: u.emailVerified,
    displayName: u.displayName ?? null,
    photoURL: u.photoURL ?? null,
    phoneNumber: u.phoneNumber ?? null,
    disabled: u.disabled,
    // No claims: cinder reports none where the emulator keeps {} after setCustomUserClaims(null).
    customClaims: u.customClaims && Object.keys(u.customClaims).length ? u.customClaims : null,
    providers: (u.providerData ?? []).map((p: any) => [p.providerId, p.uid, p.email ?? null, p.phoneNumber ?? null]).sort(),
    hasCreationTime: !!u.metadata?.creationTime,
    tokensValidAfter: !!u.tokensValidAfterTime,
    factors: (u.multiFactor?.enrolledFactors ?? []).map((f: any) => [f.factorId, f.phoneNumber ?? null, f.displayName ?? null]),
  };
}

async function attempt(fn: () => Promise<unknown>) {
  try {
    return { ok: await fn() };
  } catch (e: any) {
    return { error: e?.code ?? String(e) };
  }
}

const oob = (link: string) => new URL(link).searchParams.get("oobCode");

async function scenario(auth: Auth, client: fa.Auth, rec: (l: string, v: unknown) => void, p: string) {
  const email = `${p}@example.com`;
  const uid = `${p}_u1`;
  const phone = (n: number) => `+1555${String(parseInt(p.slice(3), 36) % 1e6).padStart(6, "0")}${n}`;
  rec("createUser", view(await auth.createUser({ uid, email, password: "correct-horse-1", displayName: "Pat", photoURL: "https://example.com/p.png", phoneNumber: phone(1), emailVerified: false })));
  rec("createUser auto uid", (await auth.createUser({ email: `${p}.b@example.com` })).uid.length > 0);
  rec("duplicate email", await attempt(() => auth.createUser({ email })));
  rec("duplicate uid", await attempt(() => auth.createUser({ uid, email: `${p}.c@example.com` })));
  rec("getUser", view(await auth.getUser(uid)));
  rec("getUserByEmail", view(await auth.getUserByEmail(email)));
  rec("getUserByPhoneNumber", view(await auth.getUserByPhoneNumber(phone(1))));
  rec("getUser missing", await attempt(() => auth.getUser(`${p}_nobody`)));
  rec("getUserByEmail missing", await attempt(() => auth.getUserByEmail(`${p}.nobody@example.com`)));
  const many = await auth.getUsers([{ uid }, { email: `${p}.b@example.com` }, { uid: `${p}_x` }, { phoneNumber: phone(9) }]);
  rec("getUsers", { found: many.users.map((u) => u.email).sort(), notFound: many.notFound });
  rec("updateUser", view(await auth.updateUser(uid, { displayName: "Pat B", emailVerified: true, disabled: true })));
  rec("updateUser delete attrs", view(await auth.updateUser(uid, { displayName: null, photoURL: null, phoneNumber: null, disabled: false })));
  rec("updateUser missing", await attempt(() => auth.updateUser(`${p}_nobody`, { displayName: "x" })));
  await auth.setCustomUserClaims(uid, { role: "admin", level: 3 });
  rec("claims", (await auth.getUser(uid)).customClaims);
  await auth.setCustomUserClaims(uid, null);
  rec("claims cleared", Object.keys((await auth.getUser(uid)).customClaims ?? {}).length);
  rec("forbidden claim", await attempt(() => auth.setCustomUserClaims(uid, { aud: "x" })));
  // Sign in on the client, then admin-side session cookie and revocation.
  const cred = await fa.signInWithEmailAndPassword(client, email, "correct-horse-1");
  const idToken = await cred.user.getIdToken();
  rec("session cookie", typeof (await auth.createSessionCookie(idToken, { expiresIn: 3600_000 })));
  rec("session cookie bad duration", await attempt(() => auth.createSessionCookie(idToken, { expiresIn: 1000 })));
  rec("session cookie bad token", await attempt(() => auth.createSessionCookie("not-a-token", { expiresIn: 3600_000 })));
  await auth.revokeRefreshTokens(uid);
  rec("revoked: tokensValidAfterTime set", !!(await auth.getUser(uid)).tokensValidAfterTime);
  await fa.signOut(client);
  // Action links: the client applies the code from the link.
  const reset = await auth.generatePasswordResetLink(email);
  rec("reset link has a code", !!oob(reset));
  await fa.confirmPasswordReset(client, oob(reset)!, "new-password-22");
  rec("sign in with the new password", (await fa.signInWithEmailAndPassword(client, email, "new-password-22")).user.uid);
  await fa.signOut(client);
  rec("reset link unknown email", await attempt(() => auth.generatePasswordResetLink(`${p}.nobody@example.com`)));
  const verify = await auth.generateEmailVerificationLink(`${p}.b@example.com`);
  await fa.applyActionCode(client, oob(verify)!);
  rec("verified by link", (await auth.getUserByEmail(`${p}.b@example.com`)).emailVerified);
  const signInLink = await auth.generateSignInWithEmailLink(`${p}.link@example.com`, { url: "http://localhost/finish", handleCodeInApp: true });
  rec("is sign-in link", fa.isSignInWithEmailLink(client, signInLink));
  const linkCred = await fa.signInWithEmailLink(client, `${p}.link@example.com`, signInLink);
  rec("email link created the account", (await auth.getUser(linkCred.user.uid)).email);
  await fa.signOut(client);
  // Custom tokens minted by firebase-admin in emulator mode (unsigned).
  const ct = await auth.createCustomToken(`${p}_ct`, { tier: "gold" });
  const ctUser = (await fa.signInWithCustomToken(client, ct)).user;
  rec("custom token sign-in", [ctUser.uid, (await ctUser.getIdTokenResult()).claims.tier]);
  await fa.signOut(client);
  // listUsers pages without duplicates.
  for (let i = 0; i < 5; i++) await auth.createUser({ uid: `${p}_l${i}`, email: `${p}.l${i}@example.com` });
  const seen: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const r = await auth.listUsers(3, pageToken);
    seen.push(...r.users.map((u) => u.uid).filter((x) => x.startsWith(`${p}_l`)));
    pageToken = r.pageToken;
    pages++;
  } while (pageToken && pages < 100);
  rec("listUsers paged", seen.sort());
  // Bulk delete and import.
  const del = await auth.deleteUsers([`${p}_l0`, `${p}_l1`, `${p}_nobody`]);
  rec("deleteUsers", [del.successCount, del.failureCount]);
  rec("deleted", await attempt(() => auth.getUser(`${p}_l0`)));
  const imp = await auth.importUsers([
    { uid: `${p}_i1`, email: `${p}.i1@example.com`, displayName: "Imported", emailVerified: true, customClaims: { plan: "pro" }, providerData: [{ uid: "g-123", providerId: "google.com", email: `${p}.i1@example.com` }] },
    { uid: `${p}_i2`, phoneNumber: phone(4), disabled: true },
  ]);
  rec("importUsers", [imp.successCount, imp.failureCount]);
  rec("imported 1", view(await auth.getUser(`${p}_i1`)));
  rec("imported 2", view(await auth.getUser(`${p}_i2`)));
  rec("getUserByProviderUid", (await auth.getUserByProviderUid("google.com", "g-123")).uid);
  await auth.deleteUser(uid);
  rec("deleteUser", await attempt(() => auth.getUser(uid)));
  rec("deleteUser missing", await attempt(() => auth.deleteUser(uid)));
}

describe("firebase-admin auth: Auth emulator vs cinder", () => {
  let c: AuthCinder;
  const apps: App[] = [];
  const clients: FirebaseApp[] = [];
  beforeAll(async () => {
    c = await startAuthCinder({}, {}, { adminAccess: { emulatorMode: true } });
  });
  afterAll(async () => {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    for (const a of apps) await deleteAdminApp(a).catch(() => {});
    for (const a of clients) await deleteApp(a).catch(() => {});
    await c?.close();
  });
  const client = (url: string) => {
    const app = initializeApp({ apiKey: "fake-api-key", projectId: PROJECT, authDomain: "localhost" }, `cl-${Math.random()}`);
    clients.push(app);
    const auth = fa.getAuth(app);
    fa.connectAuthEmulator(auth, url, { disableWarnings: true });
    return auth;
  };

  parityTest("users, claims, links, custom tokens, session cookies, list, import, delete", async () => {
    const p = `adm${Date.now().toString(36)}`;
    await fetch(`http://${AUTH_EMU}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });
    const emu = await adminAuth(AUTH_EMU, apps);
    const cin = await adminAuth(`127.0.0.1:${c.port}`, apps);
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await Promise.all([
      scenario(emu, client(`http://${AUTH_EMU}`), (l, v) => out.emulator.push([l, v]), p),
      scenario(cin, client(`http://127.0.0.1:${c.port}`), (l, v) => out.cinder.push([l, v]), p),
    ]);
    expect(out.cinder).toEqual(out.emulator);
  }, 90_000);
});

describe("identity admin API: access control and foreign custom tokens", () => {
  let c: AuthCinder;
  const sa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const SA_EMAIL = "minter@demo-wire.example.com";
  const clients: FirebaseApp[] = [];
  beforeAll(async () => {
    c = await startAuthCinder({}, {}, {
      adminAccess: { tokens: [ADMIN_TOKEN], ownerFrom: ["10.0.0.0/8"] },
      customTokenSigners: [{ clientEmail: SA_EMAIL, publicKey: sa.publicKey.export({ type: "spki", format: "pem" }) as string }],
    });
  });
  afterAll(async () => {
    for (const a of clients) await deleteApp(a).catch(() => {});
    await c?.close();
  });
  const base = () => `http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v1`;
  const post = async (path: string, body: unknown, auth?: string) => {
    const r = await fetch(`${base()}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };

  test("no credentials, a wrong token, or `owner` from an address outside ownerFrom are refused", async () => {
    const create = { localId: "gate-1", email: "gate1@example.com" };
    expect((await post(`/projects/${PROJECT}/accounts`, create)).status).toBe(401);
    const wrong = await post(`/projects/${PROJECT}/accounts`, create, "Bearer not-the-admin-token-000000000000000000");
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.message).toBe("INSUFFICIENT_PERMISSION");
    // 127.0.0.1 is not in 10.0.0.0/8.
    const owner = await post(`/projects/${PROJECT}/accounts`, create, "Bearer owner");
    expect(owner.status).toBe(403);
    expect((await c.admin.getUser("gate-1").then(() => true, () => false))).toBe(false);
    // The admin token works; another project id does not.
    expect((await post(`/projects/${PROJECT}/accounts`, create, `Bearer ${ADMIN_TOKEN}`)).json.localId).toBe("gate-1");
    expect((await post(`/projects/other-project/accounts:lookup`, { localId: ["gate-1"] }, `Bearer ${ADMIN_TOKEN}`)).json.error.message).toBe("INVALID_PROJECT_ID");
    const looked = await post(`/projects/${PROJECT}/accounts:lookup`, { localId: ["gate-1"] }, `Bearer ${ADMIN_TOKEN}`);
    expect(looked.json.users[0].email).toBe("gate1@example.com");
    // An end user's ID token is not an admin credential.
    const su = await post(`/accounts:signUp?key=k`, { email: `gate.${Date.now()}@example.com`, password: "correct-horse-1", returnSecureToken: true });
    expect((await post(`/projects/${PROJECT}/accounts:lookup`, { localId: ["gate-1"] }, `Bearer ${su.json.idToken}`)).status).toBe(403);
    expect(() => startAuthCinderSync({ tokens: ["owner"] })).toThrow();
  });

  test("custom tokens: cinder's and a configured service account's sign in; unsigned and unknown signers do not", async () => {
    const app = initializeApp({ apiKey: "fake-api-key", projectId: PROJECT, authDomain: "localhost" }, `ct-${Math.random()}`);
    clients.push(app);
    const auth = fa.getAuth(app);
    fa.connectAuthEmulator(auth, `http://127.0.0.1:${c.port}`, { disableWarnings: true });
    const own = await c.admin.createCustomToken("ct-own", { a: 1 });
    expect((await fa.signInWithCustomToken(auth, own)).user.uid).toBe("ct-own");
    await fa.signOut(auth);
    const now = Math.floor(Date.now() / 1000);
    const mint = (key: any, alg: string, payload: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg, typ: "JWT" })).toString("base64url");
      const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
      if (alg === "none") return `${h}.${b}.`;
      const { sign } = require("node:crypto");
      return `${h}.${b}.${sign("RSA-SHA256", Buffer.from(`${h}.${b}`), key).toString("base64url")}`;
    };
    const claims = { iss: SA_EMAIL, sub: SA_EMAIL, aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit", iat: now, exp: now + 3600, uid: "ct-google", claims: { tier: "gold" } };
    const user = (await fa.signInWithCustomToken(auth, mint(sa.privateKey, "RS256", claims))).user;
    expect(user.uid).toBe("ct-google");
    expect((await user.getIdTokenResult()).claims.tier).toBe("gold");
    await fa.signOut(auth);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const code = (t: string) => fa.signInWithCustomToken(auth, t).then(() => "ok", (e) => e.code);
    expect(await code(mint(other.privateKey, "RS256", claims))).toBe("auth/invalid-custom-token");
    expect(await code(mint(sa.privateKey, "RS256", { ...claims, exp: now - 10 }))).toBe("auth/invalid-custom-token");
    expect(await code(mint(sa.privateKey, "RS256", { ...claims, aud: "nope" }))).toBe("auth/invalid-custom-token");
    expect(await code(mint(null, "none", claims))).toBe("auth/invalid-custom-token");
  });
});

describe("firebase-admin auth from a trusted address (ownerFrom)", () => {
  let c: AuthCinder;
  const apps: App[] = [];
  const clients: FirebaseApp[] = [];
  beforeAll(async () => {
    c = await startAuthCinder({}, {}, { adminAccess: { ownerFrom: ["127.0.0.0/8", "::1"] } });
  });
  afterAll(async () => {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    for (const a of apps) await deleteAdminApp(a).catch(() => {});
    for (const a of clients) await deleteApp(a).catch(() => {});
    await c?.close();
  });

  test("importUsers with Firebase SCRYPT hashes: the user signs in with the original password", async () => {
    const auth = await adminAuth(`127.0.0.1:${c.port}`, apps);
    // Firebase's published scrypt test parameters (github.com/firebase/scrypt).
    const key = Buffer.from("jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==", "base64");
    const sep = Buffer.from("Bw==", "base64");
    const salt = Buffer.from("42xEC+ixf3L2lw==", "base64");
    const derived = scryptSync("original-password-1", Buffer.concat([salt, sep]), 32, { N: 2 ** 14, r: 8, p: 1, maxmem: 64 << 20 });
    const hash = createCipheriv("aes-256-ctr", derived, Buffer.alloc(16)).update(key);
    const email = `scrypt.${Date.now().toString(36)}@example.com`;
    const r = await auth.importUsers([{ uid: `scrypt${Date.now().toString(36)}`, email, passwordHash: hash, passwordSalt: salt }], { hash: { algorithm: "SCRYPT", key, saltSeparator: sep, rounds: 8, memoryCost: 14 } });
    expect([r.successCount, r.failureCount]).toEqual([1, 0]);
    const app = initializeApp({ apiKey: "fake-api-key", projectId: PROJECT, authDomain: "localhost" }, `imp-${Math.random()}`);
    clients.push(app);
    const client = fa.getAuth(app);
    fa.connectAuthEmulator(client, `http://127.0.0.1:${c.port}`, { disableWarnings: true });
    expect(await fa.signInWithEmailAndPassword(client, email, "wrong-password-1").then(() => "ok", (e) => e.code)).toBe("auth/invalid-credential");
    expect((await fa.signInWithEmailAndPassword(client, email, "original-password-1")).user.email).toBe(email);
  });
});

/** Constructing the handler with "owner" as an admin token must fail at startup. */
function startAuthCinderSync(access: any) {
  const { adminGate } = require("../identity-admin");
  return adminGate(access);
}
