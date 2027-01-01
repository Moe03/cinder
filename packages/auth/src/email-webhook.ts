/**
 * Email delivery over a webhook: the auth server POSTs each email (a JSON body with `kind`, `email` and `url` or
 * `otp`) to your own mailer, signed so the mailer can tell it came from this server.
 *
 * The request carries no credential. It is signed with a secret only for this webhook (never the admin server key,
 * which would give the receiver, its logs and anyone on the path full admin over every account):
 *
 *   x-cinder-timestamp: <unix seconds>
 *   x-cinder-signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
 *
 * Receivers check it with `verifyEmailWebhook` (or the same three lines in any language) and refuse old timestamps,
 * so a captured request cannot be replayed later. Only https URLs are accepted, plus plain http to localhost.
 * Redirects are not followed. Web Crypto only, so it runs on Node, Bun, Deno and edge runtimes.
 */

export const SIGNATURE_HEADER = "x-cinder-signature";
export const TIMESTAMP_HEADER = "x-cinder-timestamp";
/** Default age limit for a signed request, in seconds (either direction, for clock skew). */
export const DEFAULT_TOLERANCE_SEC = 300;
const MIN_SECRET_LENGTH = 32;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Throws unless the URL is https, or http to a loopback host (a mailer on the same machine). */
export function assertWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("email webhook: not a valid URL");
  }
  if (url.username || url.password) throw new Error("email webhook: put no credentials in the URL; the request is signed");
  if (url.protocol === "https:") return url;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "http:" && (LOCAL_HOSTS.has(host) || host.endsWith(".localhost"))) return url;
  throw new Error("email webhook: the URL must be https (plain http only to localhost)");
}

function assertSecret(secret: string | null | undefined): asserts secret is string {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`email webhook: the signing secret must be at least ${MIN_SECRET_LENGTH} characters`);
  }
}

const enc = new TextEncoder();

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  let out = "";
  for (const b of sig) out += b.toString(16).padStart(2, "0");
  return out;
}

/** The signature header value for a body sent at `timestamp` (unix seconds). */
export async function signEmailWebhook(secret: string, timestamp: number, body: string): Promise<string> {
  assertSecret(secret);
  return `v1=${await hmacHex(secret, `${timestamp}.${body}`)}`;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface VerifyEmailWebhookInput {
  secret: string;
  /** The raw request body, exactly as received (verify before parsing). */
  body: string;
  /** The request headers (a Headers object or a plain lower-case record). */
  headers: Headers | Record<string, string | string[] | undefined>;
  /** Maximum age in seconds. Default 300. */
  toleranceSec?: number;
  /** Current time in ms (tests). */
  now?: number;
}

/** For receivers: true when the request was signed with `secret` within the tolerance. */
export async function verifyEmailWebhook(input: VerifyEmailWebhookInput): Promise<boolean> {
  const get = (name: string): string | undefined => {
    const h = input.headers;
    if (typeof (h as Headers).get === "function") return (h as Headers).get(name) ?? undefined;
    const v = (h as Record<string, string | string[] | undefined>)[name];
    return Array.isArray(v) ? v[0] : v;
  };
  if (!input.secret || input.secret.length < MIN_SECRET_LENGTH) return false;
  const ts = get(TIMESTAMP_HEADER);
  const sig = get(SIGNATURE_HEADER);
  if (!ts || !sig || !/^\d{1,12}$/.test(ts)) return false;
  const age = Math.abs((input.now ?? Date.now()) / 1000 - Number(ts));
  if (age > (input.toleranceSec ?? DEFAULT_TOLERANCE_SEC)) return false;
  const expected = await signEmailWebhook(input.secret, Number(ts), input.body);
  return timingSafeEqualStr(sig, expected);
}

export interface EmailWebhookConfig {
  url: string;
  /** Signing secret, 32+ characters, used for nothing else (env CINDER_AUTH_EMAIL_WEBHOOK_SECRET). */
  secret: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** A sender that POSTs signed JSON to the webhook. Checks the URL and secret up front, so a bad config fails at boot. */
export function createEmailWebhookSender(cfg: EmailWebhookConfig): (payload: Record<string, string>) => Promise<void> {
  const url = assertWebhookUrl(cfg.url);
  assertSecret(cfg.secret);
  const doFetch = cfg.fetch ?? fetch;
  return async (payload) => {
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await doFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TIMESTAMP_HEADER]: String(timestamp),
        [SIGNATURE_HEADER]: await signEmailWebhook(cfg.secret, timestamp, body),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`email webhook answered ${res.status}`);
  };
}
