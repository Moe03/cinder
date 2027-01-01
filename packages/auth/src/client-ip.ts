// Who is the client, for the per-IP rate limiters (Better Auth's and the session bridge's) and audit events.
//
// The auth server resolves one address per request (resolveClientIp) and hands it to Better Auth in its own header
// (CLIENT_IP_HEADER, overwritten on every request, so a client can never set it):
//
// - trustProxy off (the default): the socket address. X-Forwarded-For is ignored, so it cannot be spoofed.
// - trustProxy on: X-Forwarded-For with the socket address appended, walked from the right, skipping your own
//   proxies (`trustedProxies`, env CINDER_AUTH_TRUSTED_PROXIES; loopback always included). The first address that is
//   not one of your proxies is the client. A client can prepend whatever it likes; it never gets past its own hop.
//
// When no address can be found the request is refused rather than put in one bucket shared by everyone.
//
// Server-to-server callers that present the server key (header x-cinder-server-key) are not rate limited: they act
// for many users from one address.

import { BlockList, isIP } from "node:net";

export const LOOPBACK_PROXIES = ["127.0.0.1/32", "::1/128"];
/** Header the auth server sets to the resolved client address before Better Auth sees the request. */
export const CLIENT_IP_HEADER = "x-cinder-client-ip";
export const SERVER_KEY_HEADER = "x-cinder-server-key";

function withPrefix(ip: string): string {
  if (ip.includes("/")) return ip;
  return ip.includes(":") ? `${ip}/128` : `${ip}/32`;
}

/** Parses a comma or space separated list of IPs / CIDRs (a bare IP becomes a /32 or /128). */
export function parseProxyList(text: string | undefined | null): string[] {
  return (text || "").split(/[\s,]+/).filter(Boolean).map(withPrefix);
}

/** The trusted proxy list: explicit list, else env CINDER_AUTH_TRUSTED_PROXIES, always including loopback. */
export function resolveTrustedProxies(
  explicit?: string[] | null,
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}
): string[] {
  const list = explicit?.length ? explicit.map(withPrefix) : parseProxyList(env.CINDER_AUTH_TRUSTED_PROXIES);
  return [...new Set([...list, ...LOOPBACK_PROXIES])];
}

/** Constant-time string comparison (length is not secret: keys are fixed-length tokens). */
export function safeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || !a.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** True when the request carries the server key (server-to-server caller). Keys under 32 characters never match. */
export function isServerCaller(req: Request, serverKey: string | undefined | null): boolean {
  if (!serverKey || serverKey.length < 32) return false;
  return safeEqual(req.headers.get(SERVER_KEY_HEADER) ?? "", serverKey);
}

/** Plain IPv4 for IPv4-mapped IPv6 (::ffff:192.0.2.1), the address otherwise; null when it is not an IP. */
export function normalizeIp(raw: string | null | undefined): string | null {
  let ip = (raw ?? "").trim();
  if (ip.startsWith("[") && ip.includes("]")) ip = ip.slice(1, ip.indexOf("]"));
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  return isIP(ip) ? ip.toLowerCase() : null;
}

/** Compiles a CIDR list into a membership test. Entries that do not parse are ignored. */
export function cidrMatcher(cidrs: string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const c of cidrs) {
    const [addr, bits] = withPrefix(c).split("/");
    const a = normalizeIp(addr);
    if (!a) continue;
    const family = isIP(a) === 6 ? "ipv6" : "ipv4";
    try {
      list.addSubnet(a, Number(bits), family);
    } catch {}
  }
  return (ip) => {
    const a = normalizeIp(ip);
    return !!a && list.check(a, isIP(a) === 6 ? "ipv6" : "ipv4");
  };
}

export interface ClientIpOptions {
  /** Walk X-Forwarded-For (on) or use the socket address only (off). */
  trustProxy: boolean;
  /** CIDRs of your own proxies (used when trustProxy is on). */
  isTrustedProxy: (ip: string) => boolean;
}

/**
 * The client address of one request (see the file comment), or null when there is none. `socketIp` is the address
 * of the peer that opened the connection (Bun: server.requestIP(req), node:http: req.socket.remoteAddress).
 */
export function resolveClientIp(headers: Headers, socketIp: string | null | undefined, opts: ClientIpOptions): string | null {
  const sock = normalizeIp(socketIp);
  if (!opts.trustProxy) return sock;
  const hops = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (sock) hops.push(sock);
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIp(hops[i]);
    // Not an address where only your proxies have written so far: nothing to the left of it can be trusted.
    if (!ip) return null;
    if (!opts.isTrustedProxy(ip)) return ip;
  }
  // Every hop is one of your proxies (a health check from the proxy itself): the left-most one.
  return normalizeIp(hops[0]);
}

/** Rate-limit bucket of an address: IPv4 as it is, IPv6 by /64 (one host cannot rotate through its own prefix). */
export function ipBucket(ip: string): string {
  const a = normalizeIp(ip);
  if (!a) return "invalid";
  if (isIP(a) === 4) return a;
  const [left = "", right = ""] = a.split("::");
  const l = left ? left.split(":") : [];
  const r = a.includes("::") ? (right ? right.split(":") : []) : [];
  const groups = a.includes("::") ? [...l, ...Array(8 - l.length - r.length).fill("0"), ...r] : a.split(":");
  return groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":") + "::/64";
}
