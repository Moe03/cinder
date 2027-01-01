// Which client opened a WebSocket, for the per-client socket cap.
//
// Same rules as @cinderdb/auth's client-ip.ts (kept dependency-free here):
// - no trusted proxies (the default): the socket address. X-Forwarded-For is ignored, so it cannot be spoofed.
// - trusted proxies (option `trustedProxies`, env CINDER_TRUSTED_PROXIES; loopback is then always included):
//   X-Forwarded-For with the socket address appended, walked from the right, skipping your own proxies. The first
//   address that is not one of your proxies is the client. A client can prepend whatever it likes; it never gets
//   past its own hop.
// IPv6 clients share one bucket per /64, so one host cannot rotate through its own prefix.

import { BlockList, isIP } from "node:net";
import type { IncomingMessage } from "node:http";

export const LOOPBACK_PROXIES = ["127.0.0.1/32", "::1/128"];

function withPrefix(ip: string): string {
  if (ip.includes("/")) return ip;
  return ip.includes(":") ? `${ip}/128` : `${ip}/32`;
}

/** Parses a comma or space separated list of IPs / CIDRs (a bare IP becomes a /32 or /128). */
export function parseProxyList(text: string | undefined | null): string[] {
  return (text || "").split(/[\s,]+/).filter(Boolean).map(withPrefix);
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
    try {
      list.addSubnet(a, Number(bits), isIP(a) === 6 ? "ipv6" : "ipv4");
    } catch {}
  }
  return (ip) => {
    const a = normalizeIp(ip);
    return !!a && list.check(a, isIP(a) === 6 ? "ipv6" : "ipv4");
  };
}

/** Bucket of an address: IPv4 as it is, IPv6 by /64. */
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

/**
 * The client address of one request, or null when there is none (a malformed X-Forwarded-For hop below the
 * first untrusted one). `isTrustedProxy` null = do not trust X-Forwarded-For at all.
 */
export function resolveClientIp(xff: string | string[] | undefined, socketIp: string | null | undefined, isTrustedProxy: ((ip: string) => boolean) | null): string | null {
  const sock = normalizeIp(socketIp);
  if (!isTrustedProxy) return sock;
  const hops = (Array.isArray(xff) ? xff.join(",") : xff ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (sock) hops.push(sock);
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIp(hops[i]);
    // Not an address where only your proxies have written so far: nothing to the left of it can be trusted.
    if (!ip) return null;
    if (!isTrustedProxy(ip)) return ip;
  }
  // Every hop is one of your proxies (a health check from the proxy itself): the left-most one.
  return normalizeIp(hops[0]);
}

/**
 * The gateway's default client key: the client's address bucket, through your trusted proxies when configured
 * (explicit list, else CINDER_TRUSTED_PROXIES). Null when no address can be found (the upgrade is refused).
 */
export function clientKeyFor(trustedProxies?: string[] | null, env: Record<string, string | undefined> = process.env): {
  key: (req: IncomingMessage) => string | null;
  trusting: boolean;
} {
  const list = trustedProxies?.length ? trustedProxies.map(withPrefix) : parseProxyList(env.CINDER_TRUSTED_PROXIES || env.DOCSTORE_TRUSTED_PROXIES);
  const trusting = list.length > 0;
  const isTrusted = trusting ? cidrMatcher([...new Set([...list, ...LOOPBACK_PROXIES])]) : null;
  return {
    trusting,
    key: (req) => {
      const ip = resolveClientIp(req.headers?.["x-forwarded-for"], req.socket?.remoteAddress, isTrusted);
      return ip ? ipBucket(ip) : null;
    },
  };
}

export function isLoopback(ip: string | null | undefined): boolean {
  const a = normalizeIp(ip);
  return a === "::1" || (!!a && a.startsWith("127."));
}
