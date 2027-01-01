// Rate limiting keys on the real client behind trusted proxies, never on a spoofable or shared address, and
// server-to-server callers holding the server key are exempt (client-ip.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cidrMatcher, CLIENT_IP_HEADER, ipBucket, isServerCaller, parseProxyList, resolveClientIp, resolveTrustedProxies, SERVER_KEY_HEADER } from "../src/client-ip";
import { startHarness, type Harness } from "./helpers";

const SERVER_KEY = "srv-key-" + "Zq8Lm3Nx7Rb2Tw5Vy9Kc4Hd6Jf1Gp0Sa".repeat(2);

describe("client-ip helpers", () => {
  test("parses proxy lists; bare addresses get a full prefix", () => {
    expect(parseProxyList("10.0.0.1, 2001:db8::1 192.0.2.0/24")).toEqual(["10.0.0.1/32", "2001:db8::1/128", "192.0.2.0/24"]);
    expect(parseProxyList("")).toEqual([]);
  });

  test("explicit list wins over env, loopback is always trusted", () => {
    expect(resolveTrustedProxies(null, {})).toEqual(["127.0.0.1/32", "::1/128"]);
    expect(resolveTrustedProxies(null, { CINDER_AUTH_TRUSTED_PROXIES: "10.0.0.1, 2001:db8::1" })).toEqual(["10.0.0.1/32", "2001:db8::1/128", "127.0.0.1/32", "::1/128"]);
    expect(resolveTrustedProxies(["192.0.2.9"], { CINDER_AUTH_TRUSTED_PROXIES: "10.0.0.1" })).toEqual(["192.0.2.9/32", "127.0.0.1/32", "::1/128"]);
  });

  test("resolveClientIp: off uses the socket, on walks from the right past trusted proxies", () => {
    const isTrustedProxy = cidrMatcher(["127.0.0.1/32", "::1/128", "10.0.0.0/8"]);
    const h = (xff?: string) => new Headers(xff ? { "x-forwarded-for": xff } : {});
    const off = { trustProxy: false, isTrustedProxy };
    const on = { trustProxy: true, isTrustedProxy };
    // Off: the header never counts.
    expect(resolveClientIp(h("9.9.9.9"), "203.0.113.5", off)).toBe("203.0.113.5");
    expect(resolveClientIp(h(), "::ffff:203.0.113.5", off)).toBe("203.0.113.5");
    expect(resolveClientIp(h("9.9.9.9"), undefined, off)).toBeNull();
    // On, direct client: its own socket address, whatever it wrote.
    expect(resolveClientIp(h("9.9.9.9"), "203.0.113.5", on)).toBe("203.0.113.5");
    // On, behind proxies: the right-most hop that is not ours.
    expect(resolveClientIp(h("9.9.9.9, 203.0.113.6, 10.1.2.3"), "127.0.0.1", on)).toBe("203.0.113.6");
    expect(resolveClientIp(h("203.0.113.6"), undefined, on)).toBe("203.0.113.6");
    // Garbage where only proxies have written yet: no address rather than a guess.
    expect(resolveClientIp(h("203.0.113.6, not-an-ip"), "127.0.0.1", on)).toBeNull();
    expect(resolveClientIp(h(), undefined, on)).toBeNull();
    // Only proxies (a health check from the proxy itself).
    expect(resolveClientIp(h(), "127.0.0.1", on)).toBe("127.0.0.1");
    // The resolved header is never read from the request.
    expect(resolveClientIp(new Headers({ [CLIENT_IP_HEADER]: "9.9.9.9" }), "203.0.113.5", on)).toBe("203.0.113.5");
  });

  test("ipBucket: IPv4 as is, IPv6 per /64", () => {
    expect(ipBucket("203.0.113.5")).toBe("203.0.113.5");
    expect(ipBucket("2001:db8:1:2:3:4:5:6")).toBe("2001:0db8:0001:0002::/64");
    expect(ipBucket("2001:db8:1:2::9")).toBe(ipBucket("2001:db8:1:2:ffff::1"));
    expect(ipBucket("::ffff:203.0.113.5")).toBe("203.0.113.5");
  });

  test("server caller needs the exact key", () => {
    const req = (k?: string) => new Request("http://x/api/auth/token", { headers: k ? { [SERVER_KEY_HEADER]: k } : {} });
    expect(isServerCaller(req(SERVER_KEY), SERVER_KEY)).toBe(true);
    expect(isServerCaller(req(SERVER_KEY.slice(0, -1) + "x"), SERVER_KEY)).toBe(false);
    expect(isServerCaller(req(), SERVER_KEY)).toBe(false);
    expect(isServerCaller(req("short"), "short")).toBe(false); // keys under 32 chars never exempt
    expect(isServerCaller(req(""), "")).toBe(false);
  });
});

describe("Better Auth rate limiting behind a reverse proxy", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      rateLimit: true,
      trustedProxies: ["127.0.0.1/32", "::1/128", "198.51.100.7/32"],
      rateLimitExempt: (req) => isServerCaller(req, SERVER_KEY),
    });
  });
  afterAll(async () => {
    await h.close();
  });

  const signIn = (xff: string, extra: Record<string, string> = {}) =>
    fetch(`${h.baseURL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: h.baseURL, "x-forwarded-for": xff, ...extra },
      body: JSON.stringify({ email: `nobody-${Math.random().toString(36).slice(2)}@example.test`, password: "wrong-password-123" }),
    }).then((r) => r.status);

  test("clients relayed by a trusted forwarder get their own buckets", async () => {
    // Sign-in allows 3 per 10 s per client. Two clients through the same forwarder (198.51.100.7) and the local proxy (loopback).
    const a = [];
    for (let i = 0; i < 4; i++) a.push(await signIn("203.0.113.10, 198.51.100.7"));
    expect(a.slice(0, 3).every((s) => s !== 429)).toBe(true);
    expect(a[3]).toBe(429);
    // Before the fix both shared the single "no trusted IP" bucket, so this client was refused too.
    expect(await signIn("203.0.113.11, 198.51.100.7")).not.toBe(429);
  });

  test("a client cannot dodge its bucket by prepending addresses", async () => {
    const s = [];
    for (let i = 0; i < 4; i++) s.push(await signIn(`9.9.9.${i}, 203.0.113.20, 198.51.100.7`));
    expect(s[3]).toBe(429);
  });

  test("server-to-server callers with the key are not limited", async () => {
    const s = [];
    for (let i = 0; i < 6; i++) s.push(await signIn("203.0.113.30", { [SERVER_KEY_HEADER]: SERVER_KEY }));
    expect(s.includes(429)).toBe(false);
    // A wrong key is an ordinary client.
    const w = [];
    for (let i = 0; i < 4; i++) w.push(await signIn("203.0.113.31", { [SERVER_KEY_HEADER]: SERVER_KEY.replace(/.$/, "x") }));
    expect(w[3]).toBe(429);
  });

  test("the public signing keys are never rate limited", async () => {
    const st = await Promise.all(Array.from({ length: 130 }, () => fetch(`${h.baseURL}/api/auth/jwks`, { headers: { "x-forwarded-for": "203.0.113.40" } }).then((r) => r.status)));
    expect(st.filter((s) => s === 429).length).toBe(0);
  });

  test("ordinary endpoints keep the default limit per client", async () => {
    const st = await Promise.all(Array.from({ length: 130 }, () => fetch(`${h.baseURL}/api/auth/token`, { headers: { "x-forwarded-for": "203.0.113.50", origin: h.baseURL } }).then((r) => r.status)));
    expect(st.filter((s) => s === 429).length).toBeGreaterThan(0);
    // ...and another client is unaffected.
    const other = await fetch(`${h.baseURL}/api/auth/token`, { headers: { "x-forwarded-for": "203.0.113.51", origin: h.baseURL } });
    expect(other.status).not.toBe(429);
  });
});

describe("rate limiting without a proxy (trustProxy off, the default)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ rateLimit: true, trustProxy: false });
  });
  afterAll(async () => {
    await h.close();
  });

  test("a client cannot get fresh buckets by inventing X-Forwarded-For", async () => {
    const s = [];
    for (let i = 0; i < 4; i++) {
      s.push(
        await fetch(`${h.baseURL}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: h.baseURL, "x-forwarded-for": `9.9.9.${i}`, [CLIENT_IP_HEADER]: `9.9.8.${i}` },
          body: JSON.stringify({ email: "nobody@example.test", password: "wrong-password-123" }),
        }).then((r) => r.status)
      );
    }
    expect(s[3]).toBe(429);
  });

  test("no socket address: refused, never one shared bucket", async () => {
    const r = await h.store.handler(new Request(`${h.baseURL}/api/auth/ok`, { headers: { "x-forwarded-for": "9.9.9.9" } }));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("CLIENT_ADDRESS_UNKNOWN");
    const ok = await h.store.handler(new Request(`${h.baseURL}/api/auth/ok`), { ip: "203.0.113.77" });
    expect(ok.status).toBe(200);
  });
});
