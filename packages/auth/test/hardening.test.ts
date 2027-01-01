// Security defaults and the standalone pieces added for the open-source package: one use per TOTP code at sign-in,
// the custom-claims hook, the HTTP front (CORS, health, admin RPC gate) and taking email-link codes out of the URL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RemoteAuth } from "../src/admin-rpc";
import { createAuthHttpHandler, originMatcher } from "../src/http";
import { EMAIL_LINK_PARAMS, stripEmailLinkParams } from "../src/web";
import { api, idTokenFor, startHarness, type Harness } from "./helpers";
import { secretFromUri, totp } from "./totp";

const SERVER_KEY = "srv-key-" + "Pq7Wn2Lx9Rc4Tv6Yb1Kd3Hf8Jm5Gs0Za".repeat(2);

let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    customClaims: ({ user }) => ({ tier: user.email?.endsWith("@vip.example.com") ? "vip" : "standard", sub: "forged", firebase: {} }),
  });
});
afterAll(async () => {
  await h?.close();
});

const cookieOf = (res: Response) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

describe("TOTP: one use per code at sign-in", () => {
  test("the same code cannot finish two sign-ins", async () => {
    await h.admin.createUser({ uid: "replayUser001", email: "replay@example.com", password: "replay-pass-1" });
    const login = await api(h, "/sign-in/email", { body: { email: "replay@example.com", password: "replay-pass-1" } });
    const enable = await api(h, "/two-factor/enable", { body: { password: "replay-pass-1" }, token: login.token! });
    const secret = secretFromUri(enable.json.totpURI);
    expect((await api(h, "/two-factor/verify-totp", { body: { code: totp(secret) }, token: login.token! })).res.status).toBe(200);

    // Two password sign-ins, two challenges, one code (seen over a shoulder, or sent twice).
    const a = await api(h, "/sign-in/email", { body: { email: "replay@example.com", password: "replay-pass-1" } });
    const b = await api(h, "/sign-in/email", { body: { email: "replay@example.com", password: "replay-pass-1" } });
    const code = totp(secret);
    const [ra, rb] = await Promise.all([
      api(h, "/two-factor/verify-totp", { body: { code }, headers: { cookie: cookieOf(a.res) } }),
      api(h, "/two-factor/verify-totp", { body: { code }, headers: { cookie: cookieOf(b.res) } }),
    ]);
    const statuses = [ra.res.status, rb.res.status].sort();
    expect(statuses).toEqual([200, 401]);
    const loser = ra.res.status === 401 ? ra : rb;
    if (loser.token) expect((await api(h, "/get-session", { token: loser.token })).json).toBeNull();
  });
});

describe("custom claims hook", () => {
  test("adds claims to ID tokens, never reserved ones", async () => {
    await h.admin.createUser({ uid: "claimsUser01", email: "c@vip.example.com", password: "claims-pass-1" });
    const s = await api(h, "/sign-in/email", { body: { email: "c@vip.example.com", password: "claims-pass-1" } });
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, s.token!));
    expect(decoded.tier).toBe("vip");
    expect(decoded.uid).toBe("claimsUser01");
    expect(decoded.sub).toBe("claimsUser01");
    expect(decoded.firebase.sign_in_provider).toBe("password");
  });
});

describe("identity claims come only from the user record", () => {
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);

  test("custom claims and custom tokens refuse email, email_verified, phone_number, name, picture", async () => {
    await h.admin.createUser({ uid: "identityUser01" });
    for (const k of ["email", "email_verified", "phone_number", "name", "picture"]) {
      expect(await code(h.admin.setCustomUserClaims("identityUser01", { [k]: k === "email_verified" ? true : "x" }))).toBe("auth/argument-error");
      expect(await code(h.admin.createCustomToken("identityUser01", { [k]: "x" }))).toBe("auth/argument-error");
    }
  });

  test("a user without an email never carries one in ID tokens, even from claims stored earlier", async () => {
    await h.admin.createUser({ uid: "identityUser02" });
    // As if imported, or saved before the rule existed.
    await h.pool.query(`update "user" set "customClaims" = $2 where id = $1`, [
      "identityUser02",
      JSON.stringify({ email: "victim@example.com", email_verified: true, name: "Victim", role: "member" }),
    ]);
    const r = await api(h, "/custom-token/sign-in", { body: { token: await h.admin.createCustomToken("identityUser02", { team: "t1" }) } });
    expect(r.res.status).toBe(200);
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, r.token!));
    expect(decoded.email).toBeUndefined();
    expect(decoded.email_verified).toBeUndefined();
    expect(decoded.name).toBeUndefined();
    expect(decoded.role).toBe("member");
    expect(decoded.team).toBe("t1");
  });
});

describe("http front", () => {
  test("origin matcher: exact and one wildcard label", () => {
    const m = originMatcher(["https://app.example.com", "https://*.example.org"]);
    expect(m("https://app.example.com")).toBe(true);
    expect(m("https://a.example.org")).toBe(true);
    expect(m("https://a.b.example.org")).toBe(true);
    expect(m("https://example.org")).toBe(false);
    expect(m("https://evil-example.org")).toBe(false);
    expect(m("http://a.example.org")).toBe(false);
  });

  test("CORS only for trusted origins; health; admin RPC only with a server key", async () => {
    const handler = createAuthHttpHandler({ server: h.store, serverKey: SERVER_KEY, corsOrigins: ["http://app.test"] });
    const pre = await handler(new Request(`${h.baseURL}/api/auth/get-session`, { method: "OPTIONS", headers: { origin: "http://app.test" } }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("http://app.test");
    const bad = await handler(new Request(`${h.baseURL}/api/auth/get-session`, { method: "OPTIONS", headers: { origin: "http://evil.test" } }));
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();

    const health = await handler(new Request(`${h.baseURL}/healthz`));
    expect(health.status).toBe(200);
    expect((await health.json()).ok).toBe(true);

    expect((await handler(new Request(`${h.baseURL}/nope`))).status).toBe(404);

    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => handler(r) });
    try {
      const remote = new RemoteAuth({ url: `http://127.0.0.1:${srv.port}`, serverKey: SERVER_KEY });
      const u = await remote.createUser({ email: "remote@example.com" });
      expect((await remote.getUser(u.uid)).email).toBe("remote@example.com");
      const wrong = new RemoteAuth({ url: `http://127.0.0.1:${srv.port}`, serverKey: SERVER_KEY.replace(/.$/, "x") });
      expect(await wrong.getUser(u.uid).catch((e) => e.code)).toBe("auth/unauthenticated");
    } finally {
      srv.stop(true);
    }

    const noRpc = createAuthHttpHandler({ server: h.store });
    const r = await noRpc(new Request(`${h.baseURL}/admin/v1/rpc`, { method: "POST", body: "{}" }));
    expect(r.status).toBe(404);
  });
});

describe("email link codes leave the address bar", () => {
  test("stripEmailLinkParams keeps the rest of the URL", () => {
    const g = globalThis as any;
    const saved = g.window;
    let replaced = "";
    const href = "https://app.example.com/finish?x=1&mode=signIn&oobCode=SECRET&apiKey=cinder#top";
    g.window = { location: { href }, history: { state: null, replaceState: (_s: unknown, _t: string, url: string) => void (replaced = url) } };
    try {
      expect(stripEmailLinkParams()).toBe(href);
      expect(replaced).toBe("/finish?x=1#top");
      for (const p of EMAIL_LINK_PARAMS) expect(replaced).not.toContain(`${p}=`);
    } finally {
      g.window = saved;
    }
  });
});

describe("email links go only to exact origins and expire in 15 minutes", () => {
  let hw: Harness;
  beforeAll(async () => {
    hw = await startHarness({ trustedOrigins: ["http://app.test", "http://*.wild.test"] });
    await hw.admin.createUser({ uid: "wildLink0001", email: "wild@example.com" });
  });
  afterAll(async () => {
    await hw?.close();
  });

  test("a callback that is trusted only through a wildcard gets no link", async () => {
    const r = await api(hw, "/sign-in/magic-link", { body: { email: "wild@example.com", callbackURL: "http://taken.wild.test/finish" } });
    expect(r.res.status).toBe(400);
    expect(r.json.code).toBe("EMAIL_LINK_ORIGIN_NOT_ALLOWED");
    expect(hw.mail.links.length).toBe(0);
  });

  test("an exact trusted origin gets a link that expires in 15 minutes", async () => {
    const t0 = Date.now();
    const r = await api(hw, "/sign-in/magic-link", { body: { email: "wild@example.com", callbackURL: "http://app.test/finish" } });
    expect(r.res.status).toBe(200);
    expect(new URL(hw.mail.links.at(-1)!.url).origin).toBe("http://app.test");
    const row = await hw.pool.query(`select "expiresAt" from verification order by "createdAt" desc limit 1`);
    const ttl = new Date(row.rows[0].expiresAt).getTime() - t0;
    expect(ttl).toBeGreaterThan(14 * 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000 + 5_000);
  });
});
