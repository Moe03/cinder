/**
 * The second-factor gate: no session (so no ID token, refresh token or cookie) for a user with second factors until
 * one of them passes, whatever the first factor.
 *
 * Every session is created through Better Auth's internal adapter, so the gate sits in the session create hook
 * (server.ts) and covers each sign-in route, including the ones that are not ours (callbacks, magic link, email OTP,
 * ID token sign-in). For a user with second factors (user.twoFactorEnabled) a session without a second factor is
 * refused, except:
 *   - a custom token sign-in, which Firebase never asks for a second factor (firebase-tools 15.11.0,
 *     emulator/auth/operations.js: signInWithCustomToken issues tokens without checking mfaInfo, and "custom" is in
 *     MFA_INELIGIBLE_PROVIDER);
 *   - a session replacing the caller's own session that already passed a second factor (a password change that
 *     rotates the session).
 * Phone sign-in of such a user is refused outright with UNSUPPORTED_FIRST_FACTOR, as Firebase does
 * (operations.js sendVerificationCode and signInWithPhoneNumber). Every other first factor (password, email link,
 * OAuth and OIDC providers, email OTP) gets a pending sign-in instead: a single-use challenge bound to the user,
 * valid MFA_PENDING_TTL_SECONDS, that /mfa/sign-in/finalize (or Better Auth's /two-factor/verify-*) turns into a
 * session once a second factor passes. The response of such a request becomes
 *   200 { twoFactorRedirect: true, twoFactorMethods, mfaPendingCredential, signInProvider, user: { uid } }
 * with the challenge also in the signed two_factor cookie, the shape Better Auth's own password challenge has.
 *
 * A backstop (sessionMeetsSecondFactor) refuses ID tokens and session cookies for a session of such a user that
 * has no second factor and started after the first enrolment, in case a session ever got past the gate.
 */
import { APIError, createAuthMiddleware } from "better-auth/api";
import { POPUP_MARKER_COOKIE } from "better-auth/plugins";
import type { Pool } from "pg";
import { randomToken } from "./action-codes.ts";
import { MFA_FACTOR_TABLE } from "./user-record.ts";

/** Prefix of Better Auth's two-factor challenge identifiers; its /two-factor/verify-* routes read the same records. */
export const MFA_PENDING_PREFIX = "2fa-";
/** The first factor of a pending sign-in, next to the challenge record. */
export const MFA_PENDING_META_PREFIX = "cinder-mfa-pending:";
export const MFA_PENDING_TTL_SECONDS = 5 * 60;
/** First factors that never take a second factor (Firebase's MFA_INELIGIBLE_PROVIDER, less the refused phone). */
export const SECOND_FACTOR_EXEMPT_PROVIDERS = new Set(["custom"]);
/** First factors a user with second factors cannot use at all (Firebase: UNSUPPORTED_FIRST_FACTOR). */
export const UNSUPPORTED_FIRST_FACTORS = new Set(["phone", "anonymous"]);
/** First factors that cannot enrol a second factor (Firebase's MFA_INELIGIBLE_PROVIDER). */
export const MFA_INELIGIBLE_PROVIDERS = new Set(["anonymous", "phone", "custom", "gc.apple.com"]);

const PENDING = Symbol.for("cinder.auth.mfaPending");

export interface PendingSignIn {
  credential: string;
  userId: string;
  signInProvider: string;
}

export const unsupportedFirstFactor = () =>
  new APIError("BAD_REQUEST", {
    code: "UNSUPPORTED_FIRST_FACTOR",
    message: "A phone number cannot be set as a first factor on an SMS based MFA user.",
  });

/** The pending sign-in this request started, if any. */
export function pendingSignInOf(ctx: any): PendingSignIn | undefined {
  return ctx?.context?.[PENDING];
}

/**
 * Starts a pending sign-in for `userId` and remembers it on the request. Written with the pool, outside any
 * transaction of the route, so it survives the refused session.
 */
export async function startPendingSignIn(pool: Pool, ctx: any, userId: string, signInProvider: string): Promise<PendingSignIn> {
  const credential = MFA_PENDING_PREFIX + randomToken(32);
  const rows: [string, string][] = [
    [credential, userId],
    // Better Auth's /two-factor/verify-* count attempts in this record and refuse a challenge without it.
    [`2fa-attempts-${credential}`, "0"],
    [MFA_PENDING_META_PREFIX + credential, JSON.stringify({ userId, signInProvider })],
  ];
  await pool.query(
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     select gen_random_uuid()::text, x.identifier, x.value, now() + make_interval(secs => $3), now(), now()
     from unnest($1::text[], $2::text[]) as x(identifier, value)`,
    [rows.map((r) => r[0]), rows.map((r) => r[1]), MFA_PENDING_TTL_SECONDS]
  );
  const pending = { credential, userId, signInProvider };
  if (ctx?.context) ctx.context[PENDING] = pending;
  return pending;
}

/** The first factor recorded for a pending sign-in ("password" when unknown). */
export async function pendingSignInProvider(pool: Pool, credential: string): Promise<string> {
  const { rows } = await pool.query(`select value from verification where identifier = $1 and "expiresAt" > now()`, [MFA_PENDING_META_PREFIX + credential]);
  try {
    return String(JSON.parse(rows[0]?.value ?? "{}").signInProvider ?? "password");
  } catch {
    return "password";
  }
}

export async function endPendingSignIn(pool: Pool, credential: string): Promise<void> {
  await pool.query(`delete from verification where identifier = any($1)`, [[credential, `2fa-attempts-${credential}`, MFA_PENDING_META_PREFIX + credential]]);
}

/** When the user's second factors started to count: the first enrolment (null for none, or a Better Auth TOTP only). */
export async function secondFactorsSince(pool: Pool, userId: string): Promise<Date | null> {
  const { rows } = await pool.query(`select min(enrolled_at) as since from ${MFA_FACTOR_TABLE} where user_id = $1`, [userId]);
  return rows[0]?.since ? new Date(rows[0].since) : null;
}

/**
 * Whether `session` may have tokens for `user`: no second factors, a second factor passed, a custom token sign-in,
 * or a session older than the first enrolment (Firebase keeps those, its refresh tokens carry no second factor).
 */
export async function sessionMeetsSecondFactor(pool: Pool, user: { id: string; twoFactorEnabled?: boolean | null }, session: any): Promise<boolean> {
  if (!user?.twoFactorEnabled) return true;
  if (session?.signInSecondFactor) return true;
  if (SECOND_FACTOR_EXEMPT_PROVIDERS.has(String(session?.signInProvider ?? ""))) return true;
  const since = await secondFactorsSince(pool, user.id);
  if (!since) return true;
  return new Date(session?.createdAt ?? 0).getTime() < since.getTime();
}

export const secondFactorRequired = () =>
  new APIError("UNAUTHORIZED", { code: "SECOND_FACTOR_REQUIRED", message: "This session has not passed the user's second factor." });

/**
 * Answers a request whose session the gate refused with the pending sign-in: JSON routes get the challenge as a
 * 200, redirects keep their location (the challenge cookie is set either way).
 */
export function mfaGatePlugin(d: { pool: Pool }) {
  return {
    id: "cinder-mfa-gate",
    hooks: {
      after: [
        {
          matcher: (ctx: any) => !!pendingSignInOf(ctx),
          handler: createAuthMiddleware(async (ctx) => {
            const p = pendingSignInOf(ctx)!;
            const cookie = ctx.context.createAuthCookie("two_factor", { maxAge: MFA_PENDING_TTL_SECONDS });
            await ctx.setSignedCookie(cookie.name, p.credential, ctx.context.secret, cookie.attributes);
            const returned: any = ctx.context.returned;
            const status = Number(returned?.statusCode ?? returned?.status ?? 0);
            const isRedirect = (status >= 300 && status < 400) || returned instanceof Response;
            if (isRedirect) {
              // Better Auth's sign-in popup (oauthPopup) posts the callback's error to its opener, a trusted origin it
              // checked at the start; the challenge rides along there. Never in a redirect a browser would follow.
              const location = ctx.context.responseHeaders?.get("location");
              const marker = await ctx.getSignedCookie(ctx.context.createAuthCookie(POPUP_MARKER_COOKIE).name, ctx.context.secret).catch(() => null);
              if (location && marker && /^\/(oauth2\/)?callback\//.test(String(ctx.path ?? ""))) {
                const u = new URL(location, ctx.context.baseURL);
                u.searchParams.set("error", "MFA_REQUIRED");
                u.searchParams.set("error_description", p.credential);
                ctx.context.responseHeaders!.set("location", u.toString());
              }
              return;
            }
            const { rows } = await d.pool.query(`select exists(select 1 from "twoFactor" where "userId" = $1) as totp`, [p.userId]).catch(() => ({ rows: [{ totp: false }] }));
            const body = {
              twoFactorRedirect: true,
              twoFactorMethods: rows[0]?.totp ? ["totp"] : [],
              mfaPendingCredential: p.credential,
              signInProvider: p.signInProvider,
              user: { uid: p.userId },
            };
            const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
            ctx.context.returned = new Response(JSON.stringify(body), { status: 200, headers }) as any;
          }),
        },
      ],
    },
  } as const;
}
