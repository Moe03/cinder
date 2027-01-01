// Security defaults: sign-in link sends, one-time-token routes and /update-user input.
// Synthetic users in a throwaway local Postgres database (helpers.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isServerCaller, SERVER_KEY_HEADER } from "../src/client-ip";
import { createAuthServer, MAGIC_LINK_PER_EMAIL, TOKEN_ENDPOINT_RATE_LIMITS } from "../src/server";
import { IMAGE_URL_MAX_LENGTH, NAME_MAX_LENGTH, validateDisplayName, validateImageUrl } from "../src/update-user-validation";
import { api, AUDIENCE, SECRET, startHarness, type Harness } from "./helpers";

const SERVER_KEY = "srv-key-" + "Hq2Lm8Nx4Rb7Tw1Vy6Kc3Hd9Jf5Gp0Sb".repeat(2);

describe("rate limits on the one-time-token routes and sign-in link sends", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      rateLimit: true,
      trustedProxies: ["127.0.0.1/32", "::1/128"],
      rateLimitExempt: (req) => isServerCaller(req, SERVER_KEY),
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  const call = (path: string, ip: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    fetch(`${h.baseURL}/api/auth${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      redirect: "manual",
      headers: {
        origin: h.baseURL,
        "x-forwarded-for": ip,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    }).then((r) => r.status);

  const cases: { path: string; ip: string; req: () => { method?: string; body?: unknown } }[] = [
    { path: "/verify-email", ip: "203.0.113.61", req: () => ({}) },
    { path: "/reset-password", ip: "203.0.113.62", req: () => ({ body: { newPassword: "new-password-123", token: "not-a-real-token" } }) },
    { path: "/custom-token/sign-in", ip: "203.0.113.63", req: () => ({ body: { token: "a.b.c" } }) },
    { path: "/sign-in/magic-link", ip: "203.0.113.64", req: () => ({ body: { email: `nobody-${Math.random().toString(36).slice(2)}@example.test` } }) },
  ];

  for (const c of cases) {
    const { max } = TOKEN_ENDPOINT_RATE_LIMITS[c.path];
    test(`${c.path}: ${max} per client, then 429; other clients unaffected`, async () => {
      const q = c.path === "/verify-email" ? "?token=guess" : "";
      const statuses: number[] = [];
      for (let i = 0; i < max + 2; i++) statuses.push(await call(c.path + q, c.ip, c.req()));
      expect(statuses.slice(0, max).includes(429)).toBe(false);
      expect(statuses.slice(max)).toEqual([429, 429]);
      expect(await call(c.path + q, c.ip.replace(/\d+$/, (d) => String(Number(d) + 100)), c.req())).not.toBe(429);
    });
  }

  // Better Auth keys buckets by address + exact path, so this caps repeats of one link; the reset itself
  // (POST /reset-password, any token) is the route that is limited per address.
  test("/reset-password/<token> (the emailed link) is limited too", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push(await call(`/reset-password/guess-token?callbackURL=/`, "203.0.113.65"));
    expect(statuses.slice(0, 10).includes(429)).toBe(false);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  test("server-to-server callers with the server key are not limited", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      statuses.push(await call("/custom-token/sign-in", "203.0.113.66", { body: { token: "a.b.c" }, headers: { [SERVER_KEY_HEADER]: SERVER_KEY } }));
    }
    expect(statuses.includes(429)).toBe(false);
  });
});

describe("sign-in links with emailLinkSignUp off: only to existing accounts, capped per address", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ emailLinkSignUp: false });
    await h.admin.createUser({ uid: "linkUser0001", email: "link-user@example.test", emailVerified: true });
    await h.admin.createUser({ uid: "linkUser0002", email: "link-cap@example.test", emailVerified: true });
  });
  afterAll(async () => {
    await h?.close();
  });

  const send = (email: string) => api(h, "/sign-in/magic-link", { body: { email, callbackURL: "/" } });

  test("an unknown address gets the same answer and no email", async () => {
    const before = h.mail.links.length;
    const r = await send("stranger-not-a-user@example.test");
    expect(r.res.status).toBe(200);
    expect(r.json).toEqual({ status: true });
    expect(h.mail.links.length).toBe(before);
  });

  test("an existing account gets its link", async () => {
    const before = h.mail.links.length;
    const r = await send("Link-User@Example.test");
    expect(r.res.status).toBe(200);
    expect(h.mail.links.length).toBe(before + 1);
    expect(h.mail.links.at(-1)!.email.toLowerCase()).toBe("link-user@example.test");
  });

  test(`at most ${MAGIC_LINK_PER_EMAIL.shortMax} links per address per 15 minutes, answer unchanged`, async () => {
    const before = h.mail.links.filter((l) => l.email === "link-cap@example.test").length;
    for (let i = 0; i < MAGIC_LINK_PER_EMAIL.shortMax + 3; i++) {
      const r = await send("link-cap@example.test");
      expect(r.res.status).toBe(200);
      expect(r.json).toEqual({ status: true });
    }
    const after = h.mail.links.filter((l) => l.email === "link-cap@example.test").length;
    expect(after - before).toBe(MAGIC_LINK_PER_EMAIL.shortMax);
  });

  test("the per-address cap holds across processes sharing the database, and under concurrent sends", async () => {
    await h.admin.createUser({ uid: "linkUser0004", email: "link-multi@example.test", emailVerified: true });
    // A second server process on the same database (its own memory, same tables).
    const other = createAuthServer({ pool: h.pool, baseURL: h.baseURL, secret: SECRET, audience: AUDIENCE, rateLimit: false, firebaseBridge: null, trustedOrigins: [h.baseURL], email: { sendSignInLink: ({ email, url }) => void h.mail.links.push({ email, url }) } });
    const sendOther = () =>
      other.handler(
        new Request(`${h.baseURL}/api/auth/sign-in/magic-link`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: h.baseURL },
          body: JSON.stringify({ email: "link-multi@example.test", callbackURL: "/" }),
        }),
        { ip: "203.0.113.90" }
      );
    const statuses = await Promise.all([
      ...Array.from({ length: 4 }, () => send("link-multi@example.test").then((r) => r.res.status)),
      ...Array.from({ length: 4 }, () => sendOther().then((r) => r.status)),
    ]);
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(h.mail.links.filter((l) => l.email === "link-multi@example.test").length).toBe(MAGIC_LINK_PER_EMAIL.shortMax);
  });

  test("a link for an existing account still signs in (sign-up off does not affect existing users)", async () => {
    await h.admin.createUser({ uid: "linkUser0003", email: "link-signin@example.test", emailVerified: true });
    await send("link-signin@example.test");
    const link = h.mail.links.filter((l) => l.email === "link-signin@example.test").at(-1)!;
    const token = new URL(link.url).searchParams.get("oobCode")!;
    const verify = await fetch(`${h.baseURL}/api/auth/magic-link/verify?token=${encodeURIComponent(token)}`, { headers: { origin: h.baseURL }, redirect: "manual" });
    expect(verify.status).toBe(200);
    const body: any = await verify.json();
    expect(body.user.id).toBe("linkUser0003");
  });
});

describe("/update-user input", () => {
  let h: Harness;
  let session: string;
  beforeAll(async () => {
    h = await startHarness();
    await h.admin.createUser({ uid: "updUser00001", email: "upd@example.test", password: "upd-pass-123", emailVerified: true });
    const r = await api(h, "/sign-in/email", { body: { email: "upd@example.test", password: "upd-pass-123" } });
    session = r.token!;
  });
  afterAll(async () => {
    await h?.close();
  });

  const update = (body: unknown) => api(h, "/update-user", { body, token: session });

  test("a normal name and https picture are stored (name trimmed)", async () => {
    expect((await update({ name: "  Dana Example-O'Neil  ", image: "https://lh3.googleusercontent.com/a/abc=s96-c" })).res.status).toBe(200);
    const u = await h.admin.getUser("updUser00001");
    expect(u.displayName).toBe("Dana Example-O'Neil");
    expect(u.photoURL).toBe("https://lh3.googleusercontent.com/a/abc=s96-c");
  });

  test("unicode names pass", async () => {
    expect((await update({ name: "محمد أيمن" })).res.status).toBe(200);
    expect((await update({ name: "José Müller 李" })).res.status).toBe(200);
    expect((await h.admin.getUser("updUser00001")).displayName).toBe("José Müller 李");
  });

  test("an over-long name, markup and control characters are refused", async () => {
    for (const name of ["A".repeat(100000), "A".repeat(NAME_MAX_LENGTH + 1), "<script>alert(1)</script>", "a\u0000b", "line\nbreak", 42]) {
      const r = await update({ name });
      expect(r.res.status).toBe(400);
      expect(r.json?.code).toBe("INVALID_NAME");
    }
    expect((await h.admin.getUser("updUser00001")).displayName).toBe("José Müller 李");
  });

  test("picture URLs must be https on a public host name", async () => {
    for (const image of [
      "http://example.test/a.png",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/a.png",
      "https://[::1]/a.png",
      "https://0x7f000001/a.png",
      "https://localhost/a.png",
      "https://metadata.google.internal/a.png",
      "https://intranet/a.png",
      "https://user:pw@example.test/a.png",
      "https://example.test/" + "a".repeat(IMAGE_URL_MAX_LENGTH),
      "not a url",
      123,
    ]) {
      const r = await update({ image });
      expect(r.res.status).toBe(400);
      expect(r.json?.code).toBe("INVALID_IMAGE_URL");
    }
    expect((await h.admin.getUser("updUser00001")).photoURL).toBe("https://lh3.googleusercontent.com/a/abc=s96-c");
  });

  test("the picture can be cleared", async () => {
    expect((await update({ image: null })).res.status).toBe(200);
    expect((await h.admin.getUser("updUser00001")).photoURL).toBeUndefined();
  });

  test("privileged fields stay refused", async () => {
    expect((await update({ email: "other@example.test" })).res.status).toBe(400);
    expect((await update({ disabled: true })).res.status).toBe(400);
  });

  test("validators", () => {
    expect(validateDisplayName("  x ")).toEqual({ ok: true, value: "x" });
    expect(validateDisplayName("")).toEqual({ ok: true, value: "" });
    expect(validateImageUrl("")).toEqual({ ok: true, value: null });
    expect(validateImageUrl("https://cdn.example.test/p.png?x=1")).toEqual({ ok: true, value: "https://cdn.example.test/p.png?x=1" });
    expect(validateImageUrl("https://1.2.3.4/").ok).toBe(false);
  });
});
