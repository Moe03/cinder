/**
 * A ready-made HTTP front for the auth server: one fetch-style handler that serves
 *
 *   {basePath}/*            Better Auth (sign-in, sessions, ID tokens, JWKS), with CORS for the trusted origins
 *   {adminBasePath}/rpc     the firebase-admin/auth RPC (admin-rpc.ts), server to server only, when a server key is set
 *   /healthz                database check, for load balancers
 *
 * Use it with `toNodeListener` for node:http, Bun.serve({ fetch: (req, srv) => handler(req, { ip: srv.requestIP(req)?.address }) }),
 * Deno.serve((req, info) => handler(req, { ip: info.remoteAddr.hostname })), or any fetch-based framework. Pass the
 * socket address as `ip`: it is the rate-limit key unless createAuthServer's `trustProxy` is on (client-ip.ts). The `cinder-auth serve` command (cli.ts) wires all of this from env.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Auth } from "./admin.ts";
import { adminRpcLogFields, createAuthAdminRpcHandler, DEFAULT_ADMIN_BASE_PATH } from "./admin-rpc.ts";
import { emitAudit, type AuditLogger } from "./audit.ts";
import type { AuthServer } from "./server.ts";

export interface AuthHttpOptions {
  /** The auth server from createAuthServer(). */
  server: AuthServer;
  /**
   * Server key for the admin RPC (at least 32 characters). Without it the RPC is not served. Pass the same key to
   * createAuthServer's `rateLimitExempt` (client-ip.ts isServerCaller) if server callers also use the auth API.
   */
  serverKey?: string | null;
  /** The admin instance behind the RPC. Default: an admin.ts Auth on the server's pool, issuer and project id. */
  admin?: Auth;
  /** Default /admin/v1. */
  adminBasePath?: string;
  /**
   * Browser origins that get CORS headers. Default: the server's trusted origins. Entries may use one `*` wildcard
   * label (https://*.example.com). A function decides per origin.
   */
  corsOrigins?: string[] | ((origin: string) => boolean);
  /** Default /healthz. null turns it off. */
  healthPath?: string | null;
  /** Audit events for refused admin RPC calls and rate-limited requests. Default: the process-wide logger. */
  audit?: AuditLogger | null;
  /** Called with one line per failed or slow request (default: nothing). Never receives bodies or tokens. */
  log?: (fields: Record<string, unknown>) => void;
  /** Requests slower than this are passed to `log` even when they succeed (default 2000 ms). */
  slowMs?: number;
}

/** Compiles an origin allowlist (exact origins and `https://*.example.com` patterns) into a predicate. */
export function originMatcher(list: string[]): (origin: string) => boolean {
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const raw of list) {
    const o = raw.trim().replace(/\/+$/, "");
    if (!o) continue;
    if (o.includes("*")) {
      const re = o.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[a-z0-9-]+(?:\\.[a-z0-9-]+)*");
      patterns.push(new RegExp(`^${re}$`, "i"));
    } else exact.add(o.toLowerCase());
  }
  return (origin) => {
    const o = origin.toLowerCase();
    return exact.has(o) || patterns.some((re) => re.test(o));
  };
}

export function corsHeaders(origin: string | null, allowed: (origin: string) => boolean): Record<string, string> {
  if (!origin || !allowed(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-expose-headers": "set-auth-token",
    "access-control-max-age": "7200",
    vary: "Origin",
  };
}

function withHeaders(res: Response, extra: Record<string, string>): Response {
  if (!Object.keys(extra).length) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export type AuthHttpHandler = (req: Request, info?: { ip?: string | null }) => Promise<Response>;

export function createAuthHttpHandler(opts: AuthHttpOptions): AuthHttpHandler {
  const { server } = opts;
  const basePath = server.basePath.replace(/\/+$/, "");
  const adminBase = (opts.adminBasePath ?? DEFAULT_ADMIN_BASE_PATH).replace(/\/+$/, "");
  const healthPath = opts.healthPath === undefined ? "/healthz" : opts.healthPath;
  const allowed =
    typeof opts.corsOrigins === "function" ? opts.corsOrigins : originMatcher(opts.corsOrigins ?? (server.options.trustedOrigins as string[]) ?? []);
  const log = opts.log;
  const slowMs = opts.slowMs ?? 2000;

  let adminRpc: ((req: Request) => Promise<Response>) | null = null;
  if (opts.serverKey) {
    const admin =
      opts.admin ?? new Auth({ pool: server.pool, secret: server.options.secret, issuer: server.issuer, audience: server.audience, audit: opts.audit });
    adminRpc = createAuthAdminRpcHandler({ auth: admin as any, serverKey: opts.serverKey, basePath: adminBase });
  }

  let lastPg = { ok: false, ms: 0, error: undefined as string | undefined, at: 0 };
  async function pgHealth() {
    if (Date.now() - lastPg.at < 2000) return lastPg;
    const t0 = performance.now();
    try {
      await Promise.race([
        server.pool.query("select 1"),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000)),
      ]);
      lastPg = { ok: true, ms: Math.round(performance.now() - t0), error: undefined, at: Date.now() };
    } catch (e) {
      const error = (e as Error)?.message ?? String(e);
      // The driver's message can name the role, host or port: it goes to the server log, never to the caller.
      if (!lastPg.error || lastPg.ok) console.warn("[cinder/auth] health check: database unavailable:", error);
      lastPg = { ok: false, ms: Math.round(performance.now() - t0), error, at: Date.now() };
    }
    return lastPg;
  }

  return async function handle(req, info) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (healthPath && path === healthPath) {
      const pg = await pgHealth();
      return Response.json(
        { ok: pg.ok, pg: { ok: pg.ok, ms: pg.ms }, adminRpc: !!adminRpc },
        { status: pg.ok ? 200 : 503, headers: { "cache-control": "no-store" } }
      );
    }
    const t0 = performance.now();
    let status = 500;
    let rpc: string | undefined;
    try {
      if (path === adminBase || path.startsWith(adminBase + "/")) {
        // Server to server only: no CORS.
        if (!adminRpc) {
          status = 404;
          return Response.json({ ok: false, code: "auth/not-found", message: "admin rpc is not enabled" }, { status });
        }
        if (log) rpc = (await adminRpcLogFields(req)).rpc;
        const r = await adminRpc(req);
        status = r.status;
        return r;
      }
      if (path === basePath || path.startsWith(basePath + "/")) {
        const cors = corsHeaders(req.headers.get("origin"), allowed);
        if (req.method === "OPTIONS") {
          status = Object.keys(cors).length ? 204 : 403;
          return new Response(null, { status, headers: cors });
        }
        const r = withHeaders(await server.handler(req, info), cors);
        status = r.status;
        return r;
      }
      status = 404;
      return Response.json({ ok: false, code: "not-found" }, { status });
    } catch (e) {
      log?.({ level: "error", event: "http.internal", path, error: (e as Error)?.message ?? String(e) });
      status = 500;
      return Response.json({ ok: false, code: "internal" }, { status });
    } finally {
      const ms = Math.round(performance.now() - t0);
      const isAdmin = path.startsWith(adminBase + "/");
      // 429 never reaches a Better Auth hook (the rate limiter answers first); admin RPC 401 is a bad server key.
      if (status === 429 || (status === 401 && isAdmin)) {
        emitAudit(opts.audit, {
          action: status === 429 ? "auth.rate_limited" : "auth.admin_rpc_denied",
          outcome: "denied",
          actorType: "anonymous",
          // The address the server resolves for rate limits (socket, or the trusted-proxy walk), never a raw header.
          ip: server.clientIp(req.headers, info?.ip ?? null),
          userAgent: req.headers.get("user-agent"),
          targetType: "route",
          targetId: path,
          reason: `http_${status}`,
          meta: { method: req.method },
        });
      }
      if (log && (status >= 400 || ms >= slowMs)) {
        log({ level: status >= 500 ? "error" : "warn", event: "http", method: req.method, path, ...(rpc ? { rpc } : {}), status, ms });
      }
    }
  };
}

/** Adapts a fetch-style handler to node:http (`http.createServer(toNodeListener(handler))`). */
export function toNodeListener(handler: AuthHttpHandler, opts: { maxBodyBytes?: number } = {}) {
  const maxBody = opts.maxBodyBytes ?? 1024 * 1024;
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      if (req.method !== "GET" && req.method !== "HEAD") {
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > maxBody) {
            res.writeHead(413, { "content-type": "application/json" }).end('{"ok":false,"code":"payload-too-large"}');
            return;
          }
          chunks.push(chunk as Buffer);
        }
      }
      const host = req.headers.host ?? "localhost";
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v !== undefined) headers.set(k, v);
      }
      const request = new Request(`http://${host}${req.url ?? "/"}`, {
        method: req.method,
        headers,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const response = await handler(request, { ip: req.socket.remoteAddress ?? null });
      const out: Record<string, string | string[]> = {};
      response.headers.forEach((v, k) => {
        if (k === "set-cookie") return;
        out[k] = v;
      });
      const cookies = response.headers.getSetCookie?.() ?? [];
      if (cookies.length) out["set-cookie"] = cookies;
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"ok":false,"code":"internal"}');
    }
  };
}
