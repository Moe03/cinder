// Test harness: a throwaway Postgres database per test file plus the auth server on a random port.
// Synthetic data only; the database is dropped in teardown.
import { Pool } from "pg";
import { createAuthServer, type AuthServer, type AuthServerConfig } from "../src/server";
import { Auth as AdminAuth } from "../src/admin";
import type { FirebaseScryptParams } from "../src/firebase-scrypt";

// A server URL without a database name; each test file creates and drops its own database there.
// From CINDER_TEST_PG or CINDER_TEST_DATABASE_URL (the repo-wide setting); a database name in either is ignored.
export const PG_ROOT = (process.env.CINDER_TEST_PG ?? process.env.CINDER_TEST_DATABASE_URL ?? "postgres://localhost:5432").replace(/^(\w+:\/\/[^/]*)\/[^/?]*/, "$1");
export const SECRET = "test-secret-" + "k9Qm2Zr7Lw4Xv8Np3Tb6Hc1Jd5Fs0Gy".repeat(2);
export const AUDIENCE = "cinder-test";

// Firebase's published test parameters (github.com/firebase/scrypt README).
export const FB_PARAMS: FirebaseScryptParams = {
  signerKey: "jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==",
  saltSeparator: "Bw==",
  rounds: 8,
  memCost: 14,
};

export interface Harness {
  pool: Pool;
  /** Connection URL of this harness's database. */
  url: string;
  store: AuthServer;
  admin: AdminAuth;
  baseURL: string;
  mail: { links: { email: string; url: string }[]; otps: { email: string; otp: string; type: string }[] };
  close(): Promise<void>;
}

export async function startHarness(overrides: Partial<AuthServerConfig> = {}): Promise<Harness> {
  const dbName = `cinder_auth_test_${Math.random().toString(36).slice(2, 10)}`;
  const root = new Pool({ connectionString: `${PG_ROOT}/postgres`, max: 1 });
  await root.query(`create database ${dbName}`);
  const pool = new Pool({ connectionString: `${PG_ROOT}/${dbName}`, max: 10 });
  const mail: Harness["mail"] = { links: [], otps: [] };

  // Bind first to learn the port, then build the auth server with that base URL.
  let handler: (r: Request, info?: { ip?: string | null }) => Promise<Response> | Response = () =>
    new Response("starting", { status: 503 });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r, srv) => handler(r, { ip: srv.requestIP(r)?.address ?? null }) });
  const baseURL = `http://localhost:${server.port}`;
  const store = createAuthServer({
    pool,
    baseURL,
    secret: SECRET,
    audience: AUDIENCE,
    trustedOrigins: [baseURL, "http://app.test"],
    google: { clientId: "test-client-id.apps.googleusercontent.com", clientSecret: "test-client-secret" },
    firebaseScrypt: FB_PARAMS,
    rateLimit: false,
    // The tests play a reverse proxy on loopback: X-Forwarded-For names the client.
    trustProxy: true,
    passwordSignUp: true,
    email: {
      sendSignInLink: ({ email, url }) => void mail.links.push({ email, url }),
      sendOtp: ({ email, otp, type }) => void mail.otps.push({ email, otp, type }),
    },
    // Off unless a test configures it, so no test reaches Google's key endpoint by accident.
    firebaseBridge: null,
    ...overrides,
  });
  await store.migrate();
  handler = store.handler;
  const admin = new AdminAuth({
    pool,
    secret: SECRET,
    issuer: baseURL,
    audience: AUDIENCE,
    audit: overrides.audit,
    ...(overrides.onEvent !== undefined ? { onEvent: overrides.onEvent } : {}),
  });

  return {
    pool,
    url: `${PG_ROOT}/${dbName}`,
    store,
    admin,
    baseURL,
    mail,
    async close() {
      server.stop(true);
      await pool.end();
      // pool.end() resolves once its clients are told to end, not once their backends are gone. Dropping with
      // force while one is still closing terminates it and the dying client emits an unhandled error, which fails
      // the run between tests. Wait (briefly) for the backends to leave first.
      for (let i = 0; i < 50; i++) {
        const { rows } = await root.query(`select count(*)::int as n from pg_stat_activity where datname = $1`, [dbName]);
        if (rows[0].n === 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await root.query(`drop database if exists ${dbName} with (force)`);
      await root.end();
    },
  };
}

/** Calls the auth API directly. */
export async function api(h: Harness, path: string, init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${h.baseURL}/api/auth${path}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    redirect: "manual",
    headers: {
      origin: h.baseURL,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.headers ?? {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, json, text, token: res.headers.get("set-auth-token") };
}

export async function idTokenFor(h: Harness, sessionToken: string): Promise<string> {
  const r = await api(h, "/token", { token: sessionToken });
  if (!r.json?.token) throw new Error("no id token: " + r.text);
  return r.json.token;
}

/** A minimal cookie jar for driving browser redirects with fetch. */
export class CookieJar {
  readonly cookies = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("cookie", this.header());
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    this.take(res);
    return res;
  }
}

/** A stand-in browser window for the web SDK: location, sessionStorage, history and message events. */
export function fakeWindow(href: string) {
  const listeners = new Set<(e: any) => void>();
  const session = new Map<string, string>();
  const w: any = {
    location: {
      href,
      get origin() {
        return new URL(w.location.href).origin;
      },
      assign(url: string) {
        w.assigned = url;
      },
    },
    assigned: null as string | null,
    opened: [] as any[],
    screenX: 0,
    screenY: 0,
    outerWidth: 1200,
    outerHeight: 900,
    sessionStorage: {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, v),
      removeItem: (k: string) => void session.delete(k),
    },
    history: {
      state: null,
      replaceState(_s: unknown, _t: string, url: string) {
        w.location.href = new URL(url, w.location.href).toString();
      },
    },
    open(url: string) {
      const popup = { closed: false, location: { href: url }, close() { this.closed = true; } };
      w.opened.push(popup);
      return popup;
    },
    addEventListener: (t: string, l: any) => t === "message" && listeners.add(l),
    removeEventListener: (t: string, l: any) => t === "message" && listeners.delete(l),
    post(origin: string, data: unknown) {
      listeners.forEach((l) => l({ origin, data }));
    },
  };
  return w;
}
