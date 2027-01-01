// Firebase session bridge, server side: POST /api/auth/firebase-bridge/sign-in against a throwaway Postgres and a
// local stand-in for Google's keys. Covers every sign-in kind the live app has, and every way a token can be forged.
// Run: cd packages/auth && bun test test/firebase-bridge.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportSPKI, generateKeyPair, SignJWT, base64url } from "jose";
import { createFirebaseIdTokenVerifier, FirebaseBridgeTokenError, sessionClaimsFromFirebase } from "../src/firebase-bridge";
import { api, idTokenFor, startHarness, type Harness } from "./helpers";
import { ISSUER, PROJECT_ID, startFakeGoogle, type FakeGoogle } from "./fake-google";

let g: FakeGoogle;
let h: Harness;
let ipSeq = 0;
/** A fresh client IP per call, so the per-IP limiter only matters in the tests about it. */
const freshIp = () => `10.1.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

async function bridge(idToken: unknown, ip = freshIp()) {
  return api(h, "/firebase-bridge/sign-in", { body: { idToken }, headers: { "x-forwarded-for": `198.51.100.200, ${ip}` } });
}

async function claimsOf(sessionToken: string) {
  const idt = await idTokenFor(h, sessionToken);
  return JSON.parse(new TextDecoder().decode(base64url.decode(idt.split(".")[1]!)));
}

beforeAll(async () => {
  g = await startFakeGoogle();
  h = await startHarness({ firebaseBridge: { projectId: PROJECT_ID, jwksUrl: g.jwksUrl, log: () => {}, limits: { uidPerHour: 5 } } });
  await h.admin.createUser({ uid: "pwUser000000000000000000001", email: "pw@example.test", password: "Passw0rd!x" });
  await h.admin.createUser({ uid: "googleUser00000000000000001", email: "g@example.test" });
  await h.admin.createUser({ uid: "guest-abc-1", email: "guest@example.test" });
  await h.admin.setCustomUserClaims("guest-abc-1", { plan: "pro" });
  await h.admin.createUser({ uid: "disabledUser000000000000001", email: "off@example.test", disabled: true });
  await h.admin.createUser({ uid: "revokedUser0000000000000001", email: "rv@example.test" });
});
afterAll(async () => {
  await h?.close();
  g?.close();
});

describe("bridges every live sign-in kind, same uid", () => {
  test("email + password user", async () => {
    const r = await bridge(await g.mint({ uid: "pwUser000000000000000000001", provider: "password", email: "pw@example.test" }));
    expect(r.res.status).toBe(200);
    expect(r.json.user.uid).toBe("pwUser000000000000000000001");
    expect(r.json.signInProvider).toBe("password");
    const session = await api(h, "/get-session", { token: r.json.token });
    expect(session.json.user.id).toBe("pwUser000000000000000000001");
    const claims = await claimsOf(r.json.token);
    expect(claims.sub).toBe("pwUser000000000000000000001");
    expect(claims.firebase.sign_in_provider).toBe("password");
    expect(claims.isGuest).toBeUndefined();
  });

  test("Google sign-in user keeps google.com as provider", async () => {
    const r = await bridge(await g.mint({ uid: "googleUser00000000000000001", provider: "google.com", email: "g@example.test" }));
    expect(r.res.status).toBe(200);
    expect((await claimsOf(r.json.token)).firebase.sign_in_provider).toBe("google.com");
  });

  test("guest custom-token user: developer claims carry over to the new ID tokens", async () => {
    const custom = { isGuest: true, teamId: "guest-abc-1", email: "guest@example.test", groupId: "group-1", orgId: "org-9", ownerId: "owner-1" };
    const r = await bridge(await g.mint({ uid: "guest-abc-1", provider: "custom", claims: { ...custom, plan: "pro" } }));
    expect(r.res.status).toBe(200);
    const claims = await claimsOf(r.json.token);
    expect(claims).toMatchObject({ isGuest: true, teamId: "guest-abc-1", groupId: "group-1", orgId: "org-9", ownerId: "owner-1", plan: "pro" });
    expect(claims.firebase.sign_in_provider).toBe("custom");
    // The user-level claim stays on the user (not copied into the session).
    const row = await h.pool.query(`select claims from session where token = $1`, [r.json.token]);
    expect(JSON.parse(row.rows[0].claims).plan).toBeUndefined();
  });

  test("custom-token uid missing from the new store is created on first use (as /custom-token/sign-in does)", async () => {
    const r = await bridge(await g.mint({ uid: "guest-new-77", provider: "custom", claims: { isGuest: true, teamId: "guest-new-77" } }));
    expect(r.res.status).toBe(200);
    expect((await h.admin.getUser("guest-new-77")).uid).toBe("guest-new-77");
    expect((await claimsOf(r.json.token)).isGuest).toBe(true);
  });

  test("a non-custom uid missing from the new store is refused (no account is invented)", async () => {
    const r = await bridge(await g.mint({ uid: "ghostUser000000000000000001", provider: "password", email: "ghost@example.test" }));
    expect(r.res.status).toBe(404);
    expect(r.json.code).toBe("USER_NOT_FOUND");
    expect(await h.pool.query(`select 1 from "user" where id = 'ghostUser000000000000000001'`).then((x) => x.rowCount)).toBe(0);
  });

  test("disabled user is refused", async () => {
    const r = await bridge(await g.mint({ uid: "disabledUser000000000000001" }));
    expect(r.res.status).toBe(403);
    expect(r.json.code).toBe("USER_DISABLED");
  });

  test("token issued before revokeRefreshTokens is refused", async () => {
    const authTime = Math.floor(Date.now() / 1000) - 120;
    const token = await g.mint({ uid: "revokedUser0000000000000001", authTime, iat: authTime });
    await h.admin.revokeRefreshTokens("revokedUser0000000000000001");
    const r = await bridge(token);
    expect(r.res.status).toBe(401);
    expect(r.json.code).toBe("TOKEN_REVOKED");
  });
});

describe("never accepts a token Google did not sign for this project", () => {
  const refusedWith401 = async (token: string) => {
    const r = await bridge(token);
    expect(r.res.status).toBe(401);
    expect(r.json.code).toBe("INVALID_FIREBASE_TOKEN");
    expect(r.json.token).toBeUndefined();
    expect(r.text).not.toContain(token.slice(-20));
  };

  test("signed by another key under Google's kid", async () => {
    const { privateKey } = await generateKeyPair("RS256");
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", key: privateKey }));
  });

  test("unsigned (alg none)", async () => {
    const enc = (o: object) => base64url.encode(JSON.stringify(o));
    const now = Math.floor(Date.now() / 1000);
    const body = { iss: ISSUER, aud: PROJECT_ID, sub: "pwUser000000000000000000001", iat: now, exp: now + 3600, auth_time: now, firebase: { sign_in_provider: "password" } };
    await refusedWith401(`${enc({ alg: "none", typ: "JWT", kid: g.kid })}.${enc(body)}.`);
  });

  test("HS256 with Google's public key as the HMAC secret (alg confusion)", async () => {
    const { importJWK } = await import("jose");
    const pub = await importJWK(g.publicJwk, "RS256");
    const pem = await exportSPKI(pub as any);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ auth_time: now, firebase: { sign_in_provider: "password" } })
      .setProtectedHeader({ alg: "HS256", kid: g.kid })
      .setIssuer(ISSUER)
      .setAudience(PROJECT_ID)
      .setSubject("pwUser000000000000000000001")
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(new TextEncoder().encode(pem));
    await refusedWith401(token);
  });

  test("wrong audience (another Firebase project)", async () => {
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", aud: "some-other-project" }));
  });

  test("wrong issuer", async () => {
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", iss: "https://securetoken.google.com/some-other-project" }));
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", iss: "https://evil.example/" + PROJECT_ID }));
  });

  test("expired", async () => {
    const iat = Math.floor(Date.now() / 1000) - 7200;
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", iat, exp: iat + 3600 }));
  });

  test("issued in the future / auth_time in the future", async () => {
    const future = Math.floor(Date.now() / 1000) + 600;
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", iat: future, exp: future + 3600 }));
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", authTime: future }));
  });

  test("no sub, oversized sub, no kid, unknown kid", async () => {
    await refusedWith401(await g.mint({ omitSub: true }));
    await refusedWith401(await g.mint({ uid: "x".repeat(129) }));
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", kid: null }));
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", kid: "not-a-google-kid" }));
  });

  test("no sign-in provider, anonymous provider", async () => {
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", omitProvider: true }));
    await refusedWith401(await g.mint({ uid: "pwUser000000000000000000001", provider: "anonymous" }));
  });

  test("our own ID token is not a Firebase token", async () => {
    const r = await bridge(await g.mint({ uid: "pwUser000000000000000000001" }));
    await refusedWith401(await idTokenFor(h, r.json.token));
  });

  test("garbage and oversized bodies", async () => {
    await refusedWith401("not.a.jwt");
    await refusedWith401("x");
    expect((await bridge("a".repeat(5000))).res.status).toBe(400);
    expect((await bridge(12345)).res.status).toBe(400);
    expect((await api(h, "/firebase-bridge/sign-in", { body: {} })).res.status).toBe(400);
  });
});

describe("rate limit and abuse protection", () => {
  test("per IP: requests per minute", async () => {
    const ip = "203.0.113.10";
    const token = await g.mint({ uid: "googleUser00000000000000001", provider: "google.com" });
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await bridge("garbage." + i, ip)).res.status);
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    // Even a valid token is refused from that IP now; another IP is unaffected.
    expect((await bridge(token, ip)).res.status).toBe(429);
    expect((await bridge(token, "203.0.113.11")).res.status).toBe(200);
  });

  test("per IP: rotating the left-most X-Forwarded-For entry does not give fresh buckets", async () => {
    const ip = "203.0.113.30";
    const send = (i: number) =>
      api(h, "/firebase-bridge/sign-in", { body: { idToken: "rot." + i }, headers: { "x-forwarded-for": `9.9.${i >> 8}.${i & 255}, ${ip}` } });
    for (let i = 0; i < 20; i++) expect((await send(i)).res.status).toBe(401);
    expect((await send(99)).res.status).toBe(429);
  });

  test("per IP: 20 failures lock the IP out for the window", async () => {
    const ip = "203.0.113.20";
    for (let i = 0; i < 20; i++) expect((await bridge("bad." + i, ip)).res.status).toBe(401);
    expect((await bridge(await g.mint({ uid: "googleUser00000000000000001", provider: "google.com" }), ip)).res.status).toBe(429);
  });

  test("per uid: sessions per hour", async () => {
    await h.admin.createUser({ uid: "busyUser00000000000000000001", email: "busy@example.test" });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await bridge(await g.mint({ uid: "busyUser00000000000000000001" }))).res.status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  test("Google's keys unreachable: 503, not a refusal (the client retries on a later load)", async () => {
    const h2 = await startHarness({ firebaseBridge: { projectId: PROJECT_ID, jwksUrl: "http://127.0.0.1:9/jwks", log: () => {} } });
    try {
      const r = await api(h2, "/firebase-bridge/sign-in", { body: { idToken: await g.mint({ uid: "u1" }) }, headers: { "x-forwarded-for": "198.51.100.1" } });
      expect(r.res.status).toBe(503);
    } finally {
      await h2.close();
    }
  });

  test("bridge off (firebaseBridge: null): the endpoint does not exist", async () => {
    const h3 = await startHarness();
    try {
      const r = await api(h3, "/firebase-bridge/sign-in", { body: { idToken: await g.mint({ uid: "u1" }) } });
      expect(r.res.status).toBe(404);
    } finally {
      await h3.close();
    }
  });
});

describe("verifier and claim helpers", () => {
  test("production key source (Google's live JWKS) refuses a self-signed token", async () => {
    const verify = createFirebaseIdTokenVerifier({ projectId: PROJECT_ID });
    const token = await g.mint({ uid: "u1" });
    const err = await verify(token).then(
      () => null,
      (e) => e
    );
    // Offline runs cannot reach Google; then the verifier must not accept either.
    expect(err).not.toBeNull();
    if (err instanceof FirebaseBridgeTokenError) expect(err.reason).toBe("ERR_JWKS_NO_MATCHING_KEY");
  });

  test("session claims: only custom-token sessions, reserved and identity claims dropped", () => {
    const base = { uid: "u", authTime: 1, claims: { iss: "x", aud: "y", sub: "u", firebase: {}, user_id: "u", name: "N", email_verified: true, email: "e@x", isGuest: true, plan: "pro" } };
    expect(sessionClaimsFromFirebase({ ...base, signInProvider: "password" }, null)).toEqual({});
    expect(sessionClaimsFromFirebase({ ...base, signInProvider: "custom" }, JSON.stringify({ plan: "pro" }))).toEqual({ isGuest: true });
    expect(sessionClaimsFromFirebase({ ...base, signInProvider: "custom" }, JSON.stringify({ plan: "free" }))).toEqual({ isGuest: true, plan: "pro" });
  });
});

describe("stale grace (the Firebase project is gone, browsers hold only expired ID tokens)", () => {
  let hs: Harness;
  const DAY = 86_400;
  beforeAll(async () => {
    hs = await startHarness({ firebaseBridge: { projectId: PROJECT_ID, jwksUrl: g.jwksUrl, staleGraceSec: 30 * DAY, log: () => {} } });
    await hs.admin.createUser({ uid: "staleUser0000000000000000001", email: "s1@example.test" });
    await hs.admin.createUser({ uid: "staleUser0000000000000000002", email: "s2@example.test" });
    await hs.admin.createUser({ uid: "staleOff00000000000000000001", email: "s3@example.test", disabled: true });
  });
  afterAll(async () => {
    await hs?.close();
  });
  const call = (idToken: string) => api(hs, "/firebase-bridge/sign-in", { body: { idToken }, headers: { "x-forwarded-for": freshIp() } });
  const expiredBy = (sec: number) => {
    const exp = Math.floor(Date.now() / 1000) - sec;
    return { iat: exp - 3600, exp };
  };

  test("expired 10 days ago: accepted once, the replay is refused", async () => {
    const t = await g.mint({ uid: "staleUser0000000000000000001", provider: "google.com", ...expiredBy(10 * DAY) });
    const r = await call(t);
    expect(r.res.status).toBe(200);
    expect(r.json.user.uid).toBe("staleUser0000000000000000001");
    expect(r.json.signInProvider).toBe("google.com");
    expect((await call(t)).res.status).toBe(401);
  });

  test("expired longer than the grace: refused", async () => {
    expect((await call(await g.mint({ uid: "staleUser0000000000000000002", ...expiredBy(31 * DAY) }))).res.status).toBe(401);
  });

  test("every other check still applies to a stale token: signature, audience, disabled user", async () => {
    const other = await generateKeyPair("RS256");
    const forged = await new SignJWT({ firebase: { sign_in_provider: "password" }, auth_time: Math.floor(Date.now() / 1000) - 5 * DAY })
      .setProtectedHeader({ alg: "RS256", kid: g.kid })
      .setIssuer(ISSUER)
      .setAudience(PROJECT_ID)
      .setSubject("staleUser0000000000000000002")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 5 * DAY)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 5 * DAY + 3600)
      .sign(other.privateKey);
    expect((await call(forged)).res.status).toBe(401);
    expect((await call(await g.mint({ uid: "staleUser0000000000000000002", aud: "another-project", ...expiredBy(DAY) }))).res.status).toBe(401);
    expect((await call(await g.mint({ uid: "staleOff00000000000000000001", ...expiredBy(DAY) }))).res.status).toBe(403);
  });

  test("a fresh token is not marked used (it can bridge another app name / browser)", async () => {
    const t = await g.mint({ uid: "staleUser0000000000000000002" });
    expect((await call(t)).res.status).toBe(200);
    expect((await call(t)).res.status).toBe(200);
  });

  test("env: CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS, off by default, capped at 90 days", async () => {
    const { firebaseBridgeConfigFromEnv, MAX_STALE_GRACE_SEC } = await import("../src/firebase-bridge");
    const P = { CINDER_AUTH_FIREBASE_PROJECT_ID: "demo-project" };
    expect(firebaseBridgeConfigFromEnv({})).toBeNull(); // off unless a project is named
    expect(firebaseBridgeConfigFromEnv({ CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS: "30" })).toBeNull();
    expect(firebaseBridgeConfigFromEnv(P)).toEqual({ projectId: "demo-project" });
    expect(firebaseBridgeConfigFromEnv({ ...P, CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS: "30" })).toEqual({ projectId: "demo-project", staleGraceSec: 30 * DAY });
    expect(firebaseBridgeConfigFromEnv({ ...P, CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS: "9999" })?.staleGraceSec).toBe(MAX_STALE_GRACE_SEC);
    expect(firebaseBridgeConfigFromEnv({ ...P, CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS: "abc" })).toEqual({ projectId: "demo-project" });
    expect(firebaseBridgeConfigFromEnv({ CINDER_AUTH_FIREBASE_PROJECT_ID: "off", CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS: "30" })).toBeNull();
  });
});

describe("key archive (a kid Google no longer publishes)", () => {
  test("primary set without the kid falls back to the archive; unknown everywhere is refused", async () => {
    const { createLocalJWKSet } = await import("jose");
    const g2 = await startFakeGoogle(); // publishes a different key: plays Google after a rotation
    try {
      const archive = createLocalJWKSet({ keys: [g.publicJwk] });
      const verify = createFirebaseIdTokenVerifier({ projectId: PROJECT_ID, jwksUrl: g2.jwksUrl, archiveKeys: archive });
      expect((await verify(await g.mint({ uid: "u1" }))).uid).toBe("u1");
      expect((await verify(await g2.mint({ uid: "u2" }))).uid).toBe("u2");
      const noArchive = createFirebaseIdTokenVerifier({ projectId: PROJECT_ID, jwksUrl: g2.jwksUrl });
      const err = await noArchive(await g.mint({ uid: "u1" })).catch((e) => e);
      expect(err).toBeInstanceOf(FirebaseBridgeTokenError);
      // Primary unreachable: the archive still verifies a kid it has.
      const down = createFirebaseIdTokenVerifier({ projectId: PROJECT_ID, jwksUrl: "http://127.0.0.1:9/jwks", archiveKeys: archive });
      expect((await down(await g.mint({ uid: "u3" }))).uid).toBe("u3");
    } finally {
      g2.close();
    }
  });

  test("the archive can be a plain JWK set saved earlier", async () => {
    const g2 = await startFakeGoogle();
    try {
      const verify = createFirebaseIdTokenVerifier({ projectId: PROJECT_ID, jwksUrl: g2.jwksUrl, archiveKeys: { keys: [g.publicJwk] } });
      expect((await verify(await g.mint({ uid: "u4" }))).uid).toBe("u4");
    } finally {
      g2.close();
    }
  });
});
