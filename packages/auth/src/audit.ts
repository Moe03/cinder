// Audit events for the auth server: sign-in success and failure, sign-up, sign-out, session revocation, password and
// 2FA changes, account changes, and the admin surface (admin.ts).
//
// Pluggable: pass `audit` to createAuthServer() / new Auth(), or call setAuditLogger() once. The default logger drops
// every event. One after-hook plugin sees every endpoint's outcome (Better Auth runs after-hooks for errors too, with
// the APIError in ctx.context.returned) and a databaseHooks user.create.after sees every new account, whatever the
// method. Nothing here awaits the logger or throws into the request.
//
// Events never carry a password, session token, ID token, custom token or cookie.

import { isIP } from "node:net";
import { createAuthMiddleware, isAPIError } from "better-auth/api";

export type AuditOutcome = "success" | "denied" | "error";
export type AuditActorType = "user" | "anonymous" | "system" | "server_key";

export interface AuditEvent {
  /** Dotted name: auth.sign_in, auth.sign_in_failed, auth.admin_user_create, ... */
  action: string;
  outcome: AuditOutcome;
  actorType: AuditActorType;
  actorId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  reason?: string | null;
  /** Small context (path, status, method, provider, field names). Never bodies, tokens or secrets. */
  meta?: Record<string, unknown> | null;
  /** When it happened. */
  ts: Date;
}

/** Receives audit events. Must not throw; it is called synchronously on the request path, so queue slow work. */
export type AuditLogger = (event: AuditEvent) => void;

let globalLogger: AuditLogger | null = null;

/** Process-wide default logger, used when no `audit` option is passed. null turns it off. */
export function setAuditLogger(logger: AuditLogger | null): void {
  globalLogger = logger;
}

/** Writes one JSON line per event to stdout (or `write`). A simple logger for getting started. */
export function jsonLineAuditLogger(write: (line: string) => void = (l) => console.log(l)): AuditLogger {
  return (ev) => write(JSON.stringify({ audit: true, ...ev, ts: ev.ts.toISOString() }));
}

/** Calls `logger` (or the process-wide one), never throwing. */
export function emitAudit(logger: AuditLogger | null | undefined, ev: Omit<AuditEvent, "ts"> & { ts?: Date }): void {
  const sink = logger === undefined ? globalLogger : logger;
  if (!sink) return;
  try {
    sink({ ...ev, ts: ev.ts ?? new Date() });
  } catch {}
}

/**
 * Client address for audit rows: the address the auth server resolved (client-ip.ts), else the first X-Forwarded-For
 * hop, then X-Real-IP, then the socket address. Logs only: rate limiting uses resolveClientIp.
 */
export function clientIpFromHeaders(get: (name: string) => string | null | undefined, socketIp?: string | null): string | null {
  // The address the auth server resolved for this request (client-ip.ts), when it went through server.handler.
  const resolved = (get("x-cinder-client-ip") ?? "").trim();
  if (resolved && isIP(resolved)) return resolved;
  const first = (get("x-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
  if (first && isIP(first)) return first;
  const real = (get("x-real-ip") ?? "").trim();
  if (real && isIP(real)) return real;
  const sock = (socketIp ?? "").replace(/^::ffff:/, "");
  return sock && isIP(sock) ? sock : null;
}

/**
 * Client address for audit rows written inside the auth server: only the address server.handler resolved and set
 * (client-ip.ts), which replaces whatever the client sent under that name. Null when the request did not pass
 * through server.handler. Never X-Forwarded-For or X-Real-IP, which the client writes.
 */
export function resolvedClientIp(get: (name: string) => string | null | undefined): string | null {
  const resolved = (get("x-cinder-client-ip") ?? "").trim();
  return resolved && isIP(resolved) ? resolved : null;
}

/** Audit action of a Better Auth endpoint path, or null when the path is not security-relevant. */
export function authAuditAction(path: string): string | null {
  if (
    path === "/sign-in/email" ||
    path === "/sign-in/email-otp" ||
    path === "/sign-in/social" ||
    path === "/sign-in/oauth2" ||
    path === "/callback/:id" ||
    path === "/oauth2/callback/:providerId" ||
    path === "/magic-link/verify" ||
    path === "/custom-token/sign-in" ||
    path === "/firebase-bridge/sign-in" ||
    path.startsWith("/two-factor/verify")
  )
    return "auth.sign_in";
  if (path === "/sign-up/email") return "auth.sign_up";
  if (path === "/sign-out") return "auth.sign_out";
  if (path === "/revoke-session" || path === "/revoke-sessions" || path === "/revoke-other-sessions") return "auth.session_revoke";
  if (path === "/change-password" || path === "/set-password" || path === "/account/update-password") return "auth.password_change";
  if (path === "/reset-password" || path.startsWith("/reset-password/") || path === "/email-otp/reset-password") return "auth.password_reset";
  if (path === "/request-password-reset" || path === "/forget-password" || path === "/email-otp/request-password-reset") return "auth.password_reset_requested";
  if (path === "/email-otp/send-verification-otp" || path === "/sign-in/magic-link" || path === "/send-verification-email") return "auth.code_requested";
  if (path === "/account/verify-before-update-email") return "auth.email_change_requested";
  if (path === "/verify-email") return "auth.email_verify";
  if (path === "/two-factor/enable") return "auth.mfa_enable";
  if (path === "/two-factor/disable") return "auth.mfa_disable";
  if (path === "/change-email" || path === "/account/update-email") return "auth.email_change";
  if (path === "/delete-user" || path === "/account/delete") return "auth.user_delete";
  if (path === "/link-social" || path === "/unlink-account") return "auth.account_link";
  return null;
}

const SIGN_IN_METHOD: Record<string, string> = {
  "/sign-in/email": "password",
  "/sign-in/email-otp": "emailOtp",
  "/sign-in/social": "social",
  "/sign-in/oauth2": "oauth",
  "/callback/:id": "oauth_callback",
  "/oauth2/callback/:providerId": "oauth_callback",
  "/magic-link/verify": "emailLink",
  "/custom-token/sign-in": "custom",
  "/firebase-bridge/sign-in": "firebase_bridge",
};

/** Status, error code and redirect target of what the endpoint returned. */
function outcomeOf(returned: unknown): { status: number; code: string | null; location: string | null; body: any } {
  if (isAPIError(returned)) {
    const e = returned as any;
    const headers: Headers | undefined = e.headers instanceof Headers ? e.headers : undefined;
    return {
      status: Number(e.statusCode) || 500,
      code: (e.body?.code as string) || (typeof e.status === "string" ? e.status : null),
      location: headers?.get("location") ?? null,
      body: null,
    };
  }
  if (returned instanceof Response) return { status: returned.status, code: null, location: returned.headers.get("location"), body: null };
  return { status: 200, code: null, location: null, body: returned };
}

function errorFromLocation(location: string | null): string | null {
  if (!location) return null;
  try {
    return new URL(location, "http://x").searchParams.get("error");
  } catch {
    return null;
  }
}

/** The event for one finished endpoint, or null. Exported for tests. */
export function authEndpointAuditEvent(ctx: any): Omit<AuditEvent, "ts"> | null {
  const path: string = ctx?.path ?? "";
  const base = authAuditAction(path);
  if (!base) return null;
  const { status, code, location, body } = outcomeOf(ctx?.context?.returned);
  const headers: Headers | undefined = ctx?.headers ?? ctx?.request?.headers;
  const get = (n: string) => headers?.get?.(n) ?? null;
  const newSession = ctx?.context?.newSession;
  const session = ctx?.context?.session;
  const userId: string | null = newSession?.user?.id ?? session?.user?.id ?? null;
  const email = typeof ctx?.body?.email === "string" ? ctx.body.email.trim().toLowerCase().slice(0, 200) : null;
  const failed = status >= 400 || !!errorFromLocation(location);

  let action = base;
  let outcome: AuditOutcome = failed ? (status >= 500 ? "error" : "denied") : "success";
  let reason: string | null = failed ? code ?? errorFromLocation(location) ?? `http_${status}` : null;
  if (base === "auth.sign_in") {
    if (body && typeof body === "object" && body.twoFactorRedirect) {
      action = "auth.sign_in_2fa_challenge";
      outcome = "success";
      reason = null;
    } else if (failed) action = "auth.sign_in_failed";
    else if (!newSession) {
      // /sign-in/social and the OAuth start only redirect to the provider: the session comes on the callback.
      if (path === "/sign-in/social" || path === "/sign-in/oauth2") action = "auth.sign_in_started";
      else return null;
    }
  }
  if (outcome === "success" && base === "auth.sign_in" && action === "auth.sign_in" && !userId) return null;
  // A successful sign-up is recorded once, by the user.create database hook (auditUserCreated), for every method.
  if (outcome === "success" && base === "auth.sign_up") return null;
  // A successful sign-out is recorded by the session.delete database hook (auditSessionDeleted), which has the user.
  if (outcome === "success" && base === "auth.sign_out") return null;

  const provider = ctx?.body?.provider ?? ctx?.params?.id ?? ctx?.params?.providerId;
  return {
    action,
    outcome,
    actorType: userId ? "user" : "anonymous",
    actorId: userId ?? email,
    ip: resolvedClientIp(get),
    userAgent: get("user-agent"),
    targetType: "user",
    targetId: userId ?? null,
    reason,
    meta: {
      path,
      status,
      ...(SIGN_IN_METHOD[path] ? { method: SIGN_IN_METHOD[path] } : {}),
      ...(typeof provider === "string" ? { provider: provider.slice(0, 40) } : {}),
      ...(email && userId ? { email } : {}),
    },
  };
}

/** Better Auth plugin: one after-hook over every endpoint. */
export function auditPlugin(logger?: AuditLogger | null) {
  return {
    id: "cinder-audit",
    hooks: {
      after: [
        {
          matcher: (ctx: any) => authAuditAction(ctx?.path ?? "") !== null,
          handler: createAuthMiddleware(async (ctx) => {
            try {
              const ev = authEndpointAuditEvent(ctx);
              if (ev) emitAudit(logger, ev);
            } catch {}
          }),
        },
      ],
    },
  } as const;
}

/** databaseHooks.user.create.after: every new account (password, OTP, OAuth, custom token, bridge). */
export function auditUserCreated(logger: AuditLogger | null | undefined, user: any, ctx: any): void {
  const headers: Headers | undefined = ctx?.headers ?? ctx?.request?.headers;
  const get = (n: string) => headers?.get?.(n) ?? null;
  emitAudit(logger, {
    action: "auth.sign_up",
    outcome: "success",
    actorType: user?.id ? "user" : "system",
    actorId: user?.id ?? null,
    ip: resolvedClientIp(get),
    userAgent: get("user-agent"),
    targetType: "user",
    targetId: user?.id ?? null,
    meta: { path: ctx?.path ?? null, ...(typeof user?.email === "string" ? { email: user.email.toLowerCase().slice(0, 200) } : {}) },
  });
}

/** Admin surface (admin.ts, the firebase-admin/auth replacement): server-side changes to users and tokens. */
export function auditAdminAuth(
  logger: AuditLogger | null | undefined,
  action: string,
  uid: string | null | undefined,
  meta: Record<string, unknown> = {},
  outcome: AuditOutcome = "success",
  reason?: string
): void {
  emitAudit(logger, { action, outcome, actorType: "system", targetType: "user", targetId: uid ?? null, reason: reason ?? null, meta });
}

/** databaseHooks.session.delete.after: the sign-out row (the endpoint's after-hook no longer sees the session). */
export function auditSessionDeleted(logger: AuditLogger | null | undefined, session: any, ctx: any): void {
  if (ctx?.path !== "/sign-out") return; // revocations are recorded by their endpoints and the admin surface
  const headers: Headers | undefined = ctx?.headers ?? ctx?.request?.headers;
  const get = (n: string) => headers?.get?.(n) ?? null;
  emitAudit(logger, {
    action: "auth.sign_out",
    outcome: "success",
    actorType: "user",
    actorId: session?.userId ?? null,
    ip: resolvedClientIp(get),
    userAgent: get("user-agent"),
    targetType: "user",
    targetId: session?.userId ?? null,
    meta: { path: "/sign-out" },
  });
}
