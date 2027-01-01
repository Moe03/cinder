// Admin login for the console: one admin token (a long random password set by the operator), exchanged for an
// HttpOnly, SameSite=Strict session cookie signed with a key derived from that token. Rotating the token signs every
// session out. Failed logins are rate limited per client address.
//
// CSRF: the cookie is SameSite=Strict, and every state-changing API call must also carry the header
// `x-cinder-console: 1` (a custom header no cross-site form can send without a CORS preflight, which is refused).

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const COOKIE = "cinder_console";
const SESSION_TTL_MS = 12 * 3600_000;
const FAIL_WINDOW_MS = 10 * 60_000;
const MAX_FAILS = 10;

const sha = (s: string) => createHash("sha256").update(s).digest();

export class Sessions {
  private readonly tokens: Buffer[];
  private readonly key: Buffer;
  private readonly fails = new Map<string, { n: number; first: number }>();

  constructor(
    tokens: string[],
    private readonly secure: boolean
  ) {
    if (!tokens.length || tokens.some((t) => typeof t !== "string" || t.length < 32)) {
      throw new Error("cinder console: the admin token must be at least 32 characters");
    }
    this.tokens = tokens.map(sha);
    this.key = createHmac("sha256", tokens[0]).update("cinder-console-session-v1").digest();
  }

  /** True when `ip` may try another login. */
  allowed(ip: string): boolean {
    const f = this.fails.get(ip);
    if (!f) return true;
    if (Date.now() - f.first > FAIL_WINDOW_MS) {
      this.fails.delete(ip);
      return true;
    }
    return f.n < MAX_FAILS;
  }

  /** Checks a login attempt; counts failures per address. */
  check(token: unknown, ip: string): boolean {
    return this.match(token, ip) !== null;
  }

  /** Like check(), but returns which admin token matched (its position in the list), or null. */
  match(token: unknown, ip: string): number | null {
    const got = sha(typeof token === "string" ? token : "");
    let hit: number | null = null;
    this.tokens.forEach((t, i) => {
      if (timingSafeEqual(got, t) && hit === null) hit = i;
    });
    const ok = hit !== null;
    if (ok) this.fails.delete(ip);
    else {
      const f = this.fails.get(ip);
      if (!f || Date.now() - f.first > FAIL_WINDOW_MS) this.fails.set(ip, { n: 1, first: Date.now() });
      else f.n++;
      if (this.fails.size > 10_000) this.fails.clear();
    }
    return hit;
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }

  /** A Set-Cookie value for a new session; `token` is the index of the admin token that signed in (for the audit log). */
  issue(basePath: string, token = 0): string {
    const exp = Date.now() + SESSION_TTL_MS;
    const body = `${exp}.${randomBytes(12).toString("base64url")}.${token}`;
    return this.cookie(`${body}.${this.sign(body)}`, basePath, Math.floor(SESSION_TTL_MS / 1000));
  }

  clear(basePath: string): string {
    return this.cookie("", basePath, 0);
  }

  private cookie(value: string, path: string, maxAge: number): string {
    return `${COOKIE}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${this.secure ? "; Secure" : ""}`;
  }

  /** True when the request carries a valid, unexpired session cookie. */
  valid(cookieHeader: string | null): boolean {
    return this.session(cookieHeader) !== null;
  }

  /**
   * The session of a valid, unexpired cookie: its id (random, not secret-derived) and the admin token it signed in
   * with (1-based, as listed in the config; 1 for sessions from before tokens were recorded). Null otherwise.
   */
  session(cookieHeader: string | null): { id: string; token: number } | null {
    if (!cookieHeader) return null;
    const raw = cookieHeader
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(COOKIE + "="));
    if (!raw) return null;
    const v = raw.slice(COOKIE.length + 1);
    const i = v.lastIndexOf(".");
    if (i < 0) return null;
    const body = v.slice(0, i);
    const mac = Buffer.from(v.slice(i + 1));
    const want = Buffer.from(this.sign(body));
    if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
    const [expText, id = "", tokenText = "0"] = body.split(".");
    const exp = Number(expText);
    if (!Number.isFinite(exp) || exp <= Date.now()) return null;
    const token = Number(tokenText);
    return { id, token: Number.isSafeInteger(token) && token >= 0 ? token + 1 : 1 };
  }
}
