// Security defaults: the rate limiter is on without any configuration (not only under NODE_ENV=production), audit
// rows carry the address the server resolved (never a raw client header), and /healthz never shows database errors.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import type { AuditEvent } from "../src/audit";
import { createAuthHttpHandler } from "../src/http";
import { createAuthServer } from "../src/server";
import { api, SECRET, startHarness, type Harness } from "./helpers";

let h: Harness;
const events: AuditEvent[] = [];

beforeAll(async () => {
  // rateLimit left unset: the default path.
  h = await startHarness({ rateLimit: undefined, audit: (e) => void events.push(e) });
  await h.admin.createUser({ uid: "secDefault01", email: "sec-default@example.com", password: "right-password-1" });
});
afterAll(async () => {
  await h?.close();
});

describe("rate limiting by default", () => {
  test("NODE_ENV is not production here, and repeated wrong passwords still end in 429", async () => {
    expect(process.env.NODE_ENV).not.toBe("production");
    expect(h.store.rateLimitEnabled).toBe(true);
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) {
      const r = await api(h, "/sign-in/email", {
        body: { email: "sec-default@example.com", password: `wrong-${i}` },
        headers: { "x-forwarded-for": "198.51.100.77" },
      });
      statuses.push(r.res.status);
      if (r.res.status === 429) break;
    }
    expect(statuses).toContain(429);
    expect(statuses[0]).toBe(401);
    // Another client address is not affected.
    const other = await api(h, "/sign-in/email", { body: { email: "sec-default@example.com", password: "right-password-1" }, headers: { "x-forwarded-for": "198.51.100.78" } });
    expect(other.res.status).toBe(200);
  });

  test("only an explicit false or CINDER_AUTH_RATE_LIMIT=off turns it off", () => {
    const pool = new Pool({ connectionString: "postgres://127.0.0.1:1/none" });
    const prev = process.env.CINDER_AUTH_RATE_LIMIT;
    try {
      expect(createAuthServer({ pool, secret: SECRET }).rateLimitEnabled).toBe(true);
      expect(createAuthServer({ pool, secret: SECRET, rateLimit: {} }).rateLimitEnabled).toBe(true);
      expect(createAuthServer({ pool, secret: SECRET, rateLimit: false }).rateLimitEnabled).toBe(false);
      process.env.CINDER_AUTH_RATE_LIMIT = "off";
      expect(createAuthServer({ pool, secret: SECRET }).rateLimitEnabled).toBe(false);
      expect(createAuthServer({ pool, secret: SECRET, rateLimit: true }).rateLimitEnabled).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CINDER_AUTH_RATE_LIMIT;
      else process.env.CINDER_AUTH_RATE_LIMIT = prev;
      void pool.end();
    }
  });
});

describe("audit addresses", () => {
  test("rate-limited and denied admin calls record the resolved address, not the header the client wrote", async () => {
    const http = createAuthHttpHandler({ server: h.store, serverKey: "k".repeat(40), audit: (e) => void events.push(e) });
    // trustProxy is on in the harness; the socket is a direct client (not a trusted proxy), so its own address counts.
    const spoofed = { "x-forwarded-for": "192.0.2.66", "x-real-ip": "192.0.2.66", "x-cinder-client-ip": "192.0.2.66" };
    events.length = 0;
    for (let i = 0; i < 30; i++) {
      const r = await http(
        new Request(`${h.baseURL}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: h.baseURL, ...spoofed },
          body: JSON.stringify({ email: "sec-default@example.com", password: `nope-${i}` }),
        }),
        { ip: "203.0.113.40" }
      );
      if (r.status === 429) break;
    }
    const denied = await http(new Request(`${h.baseURL}/admin/v1/rpc`, { method: "POST", headers: { ...spoofed, "content-type": "application/json" }, body: "{}" }), {
      ip: "203.0.113.41",
    });
    expect(denied.status).toBe(401);
    const limited = events.find((e) => e.action === "auth.rate_limited");
    const adminDenied = events.find((e) => e.action === "auth.admin_rpc_denied");
    expect(limited?.ip).toBe("203.0.113.40");
    expect(adminDenied?.ip).toBe("203.0.113.41");
    // Sign-in failures recorded inside the server use the same resolved address.
    const failed = events.filter((e) => e.action === "auth.sign_in_failed");
    expect(failed.length).toBeGreaterThan(0);
    for (const e of failed) expect(e.ip).toBe("203.0.113.40");
    expect(events.some((e) => e.ip === "192.0.2.66")).toBe(false);
  });
});

describe("health check", () => {
  test("/healthz answers ok and ms only, never the database error text", async () => {
    const pool = new Pool({ connectionString: "postgres://cinder_role_x:pw@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
    const store = createAuthServer({ pool, secret: SECRET, baseURL: "http://localhost:1" });
    const http = createAuthHttpHandler({ server: store });
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    try {
      const r = await http(new Request("http://localhost:1/healthz"));
      expect(r.status).toBe(503);
      const body = await r.json();
      expect(body).toEqual({ ok: false, pg: { ok: false, ms: expect.any(Number) }, adminRpc: false });
      expect(JSON.stringify(body)).not.toContain("127.0.0.1");
      expect(logged.join("\n")).toContain("database unavailable");
    } finally {
      console.warn = warn;
      await pool.end().catch(() => {});
    }
    const ok = await createAuthHttpHandler({ server: h.store })(new Request(`${h.baseURL}/healthz`));
    expect(await ok.json()).toEqual({ ok: true, pg: { ok: true, ms: expect.any(Number) }, adminRpc: false });
  });
});
