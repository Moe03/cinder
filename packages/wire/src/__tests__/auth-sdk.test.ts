// The official firebase/auth web SDK against the Auth emulator (WIRE_AUTH_EMULATOR_HOST, default 127.0.0.1:19999)
// and against cinder's Identity Toolkit endpoints, both connected with connectAuthEmulator. Records must be
// identical. Then the same SDK signs in to cinder and uses the ID token with firebase/firestore against a
// per-user policy. Skips without Postgres; the parity part skips without the emulator.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import * as fa from "firebase/auth";
import { getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, terminate } from "firebase/firestore";
import { startAuthCinder, type AuthCinder } from "./auth-harness";
import type { PolicyLike } from "../index";

const AUTH_EMU = process.env.WIRE_AUTH_EMULATOR_HOST || "127.0.0.1:19999";
const authUp = await fetch(`http://${AUTH_EMU}/`, { signal: AbortSignal.timeout(1500) }).then((r) => r.status < 500, () => false);
if (!authUp) console.warn(`[wire tests] Auth emulator not reachable at ${AUTH_EMU}: auth parity skipped`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const parityTest = authUp ? test : (T.skip as typeof T);

/**
 * The Auth emulator reports unknown emails and wrong passwords separately (auth/user-not-found,
 * auth/wrong-password). cinder never tells them apart, like production Firebase with email enumeration
 * protection (the default since September 2023): both are auth/invalid-credential.
 */
const ENUMERATION = new Set(["auth/user-not-found", "auth/wrong-password", "auth/invalid-credential", "auth/invalid-login-credentials"]);

async function attempt(fn: () => Promise<unknown>) {
  try {
    return { ok: await fn() };
  } catch (e: any) {
    return { error: ENUMERATION.has(e?.code) ? "<invalid-credential>" : (e?.code ?? String(e)) };
  }
}

const userView = (u: fa.User | null) =>
  u && {
    email: u.email,
    emailVerified: u.emailVerified,
    displayName: u.displayName,
    photoURL: u.photoURL,
    isAnonymous: u.isAnonymous,
    providers: u.providerData.map((p) => [p.providerId, p.email, p.displayName, p.photoURL]),
    uidLength: u.uid.length > 0,
    created: !!u.metadata.creationTime,
  };

async function claimsView(u: fa.User, force = false) {
  const r = await u.getIdTokenResult(force);
  return { provider: r.signInProvider, email: r.claims.email, verified: r.claims.email_verified, sub: r.claims.sub === u.uid, name: r.claims.name ?? null };
}

async function scenario(auth: fa.Auth, rec: (l: string, v: unknown) => void, email: string) {
  const pw = "correct-horse-1";
  rec("weak password", await attempt(() => fa.createUserWithEmailAndPassword(auth, `weak.${email}`, "abc")));
  rec("bad email", await attempt(() => fa.createUserWithEmailAndPassword(auth, "not-an-email", pw)));
  const cred = await fa.createUserWithEmailAndPassword(auth, email, pw);
  rec("sign-up user", userView(cred.user));
  rec("sign-up claims", await claimsView(cred.user));
  rec("duplicate", await attempt(() => fa.createUserWithEmailAndPassword(auth, email, pw)));
  await fa.updateProfile(cred.user, { displayName: "Pat Doe", photoURL: "https://example.com/p.png" });
  await cred.user.reload();
  rec("after profile", userView(auth.currentUser));
  const before = await cred.user.getIdToken();
  await new Promise((r) => setTimeout(r, 1100));
  const refreshed = await cred.user.getIdToken(true);
  rec("refresh gives a new token", refreshed !== before);
  rec("refreshed claims", await claimsView(cred.user));
  await fa.signOut(auth);
  rec("signed out", auth.currentUser);
  rec("wrong password", await attempt(() => fa.signInWithEmailAndPassword(auth, email, "nope-nope-1")));
  rec("unknown email", await attempt(() => fa.signInWithEmailAndPassword(auth, `nobody.${email}`, pw)));
  const s = await fa.signInWithEmailAndPassword(auth, email, pw);
  rec("sign-in user", userView(s.user));
  rec("password reset mail", await attempt(() => fa.sendPasswordResetEmail(auth, email)));
  rec("verification mail", await attempt(() => fa.sendEmailVerification(s.user)));
  await fa.updatePassword(s.user, "new-password-22");
  await fa.signOut(auth);
  rec("old password", await attempt(() => fa.signInWithEmailAndPassword(auth, email, pw)));
  const s2 = await fa.signInWithEmailAndPassword(auth, email, "new-password-22");
  rec("new password works", userView(s2.user)?.email);
  await fa.updateProfile(s2.user, { displayName: "", photoURL: "" });
  await s2.user.reload();
  rec("profile cleared", [auth.currentUser?.displayName, auth.currentUser?.photoURL]);
  await s2.user.delete();
  rec("deleted", auth.currentUser);
  rec("deleted sign-in", await attempt(() => fa.signInWithEmailAndPassword(auth, email, "new-password-22")));
}

describe("firebase/auth: Auth emulator vs cinder Identity Toolkit", () => {
  let c: AuthCinder;
  const apps: FirebaseApp[] = [];
  beforeAll(async () => {
    const policy: PolicyLike = {
      async check(ctx, access, target) {
        const p = String(typeof target === "string" ? target : (target as any).parent).split("/");
        return p[0] === "users" && ctx.uid != null && p[1] === ctx.uid;
      },
    };
    c = await startAuthCinder({ policy });
  });
  afterAll(async () => {
    for (const a of apps) await deleteApp(a).catch(() => {});
    await c?.close();
  });
  const authFor = (url: string) => {
    const app = initializeApp({ apiKey: "fake-api-key", projectId: "demo-wire", authDomain: "localhost" }, `auth-${Math.random()}`);
    apps.push(app);
    const auth = fa.getAuth(app);
    fa.connectAuthEmulator(auth, url, { disableWarnings: true });
    return { app, auth };
  };

  parityTest("sign-up, profile, refresh, sign-in, mails, password change, delete", async () => {
    const email = `wire.${Date.now().toString(36)}@example.com`;
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await Promise.all([
      scenario(authFor(`http://${AUTH_EMU}`).auth, (l, v) => out.emulator.push([l, v]), email),
      scenario(authFor(`http://127.0.0.1:${c.port}`).auth, (l, v) => out.cinder.push([l, v]), email),
    ]);
    expect(out.cinder).toEqual(out.emulator);
    expect(c.mail.map((m) => m.kind).sort()).toEqual(["reset", "verify"]);
  }, 60_000);

  test("a cinder ID token from firebase/auth authenticates firebase/firestore against the policy", async () => {
    const { app, auth } = authFor(`http://127.0.0.1:${c.port}`);
    const db = getFirestore(app);
    connectFirestoreEmulator(db, "127.0.0.1", c.port);
    try {
      const u = (await fa.createUserWithEmailAndPassword(auth, `fs.${Date.now().toString(36)}@example.com`, "correct-horse-1")).user;
      await setDoc(doc(db, `users/${u.uid}`), { hello: "world" });
      expect((await getDoc(doc(db, `users/${u.uid}`))).data()).toEqual({ hello: "world" });
      const denied = await setDoc(doc(db, "users/someone-else"), { x: 1 }).then(() => null, (e) => e.code);
      expect(denied).toBe("permission-denied");
      await fa.signOut(auth);
      const anon = await getDoc(doc(db, `users/${u.uid}`)).then(() => null, (e) => e.code);
      expect(anon).toBe("permission-denied");
    } finally {
      await terminate(db);
    }
  }, 60_000);

  test("Identity Toolkit errors use Google's shape; revoked and forged tokens are refused", async () => {
    const base = `http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v1`;
    const post = async (m: string, body: unknown) => {
      const r = await fetch(`${base}/accounts:${m}?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const forged = await post("lookup", { idToken: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0." });
    expect(forged.status).toBe(400);
    expect(forged.json.error.message).toBe("INVALID_ID_TOKEN");
    const su = await post("signUp", { email: `rev.${Date.now().toString(36)}@example.com`, password: "correct-horse-1", returnSecureToken: true });
    expect(su.json.kind).toBe("identitytoolkit#SignupNewUserResponse");
    expect((await post("lookup", { idToken: su.json.idToken })).json.users[0].localId).toBe(su.json.localId);
    await c.admin.revokeRefreshTokens(su.json.localId);
    // As the Auth emulator answers for an ID token from before validSince (firebase/auth: auth/user-token-expired).
    expect((await post("lookup", { idToken: su.json.idToken })).json.error.message).toBe("TOKEN_EXPIRED");
    const r = await fetch(`http://127.0.0.1:${c.port}/securetoken.googleapis.com/v1/token?key=k`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(su.json.refreshToken)}`,
    });
    expect(r.status).toBe(400);
    // So does its refresh token (INVALID_REFRESH_TOKEN would not sign the user out in firebase/auth).
    expect(((await r.json()) as any).error.message).toBe("TOKEN_EXPIRED");
    expect((await post("signUp", {})).json.error.message).toBe("ADMIN_ONLY_OPERATION");
  }, 30_000);
});
