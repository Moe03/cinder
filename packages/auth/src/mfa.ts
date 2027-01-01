/**
 * Firebase multi-factor auth: TOTP and SMS second factors, several per user, enrolled and used the way
 * `multiFactor(user)` and `getMultiFactorResolver` expect.
 *
 * Enrolment (signed in, recent sign-in, verified email, as Firebase requires):
 *   POST /mfa/totp/secret                         -> { sessionInfo, secretKey, ... }   TotpMultiFactorGenerator.generateSecret
 *   POST /mfa/phone/start-enrollment { phoneNumber, appToken? } -> { sessionInfo }   PhoneAuthProvider.verifyPhoneNumber
 *   POST /mfa/enroll { factorId, sessionInfo, code, displayName? }                  multiFactor(user).enroll
 *   POST /mfa/unenroll { factorUid }                                                multiFactor(user).unenroll
 *
 * Sign-in: any first factor of a user with second factors (password, email link, OAuth/OIDC, email OTP) gets a pending
 * sign-in instead of a session (mfa-gate.ts): `mfaPendingCredential` in the answer and the signed two_factor cookie.
 * With either one (body field mfaPendingCredential, or the cookie) the client asks
 *   POST /mfa/sign-in/hints                       -> { hints }                     resolver.hints
 *   POST /mfa/sign-in/send-sms { factorUid, appToken? } -> { sessionInfo }         verifyPhoneNumber({ multiFactorHint })
 *   POST /mfa/sign-in/finalize { factorUid, code, sessionInfo? } -> { token, user } resolver.resolveSignIn
 *   POST /mfa/sign-in/pending (signed in)         -> { mfaPendingCredential }      a second factor again (an email
 *                                                                                  link or provider linked, as Firebase)
 * The pending sign-in is single use, bound to its user and valid five minutes.
 *
 * TOTP secrets are stored encrypted with the auth secret. A TOTP set up earlier with Better Auth's
 * /two-factor/enable keeps working through /two-factor/verify-totp (factor uid "totp").
 */
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { Pool } from "pg";
import * as z from "zod";
import { randomToken } from "./action-codes.ts";
import type { PhoneCodes } from "./phone.ts";
import { validatePhoneNumber } from "./phone.ts";
import { realEmail, toFirebaseProviderId } from "./shared.ts";
import { newTotpSecret, TOTP_DIGITS, TOTP_PERIOD_SECONDS, verifyTotp } from "./totp.ts";
import { factorInfo, loadFactors, MFA_FACTOR_TABLE, maskPhoneNumber, type FactorRow } from "./user-record.ts";
import { endPendingSignIn, MFA_INELIGIBLE_PROVIDERS, MFA_PENDING_PREFIX, pendingSignInProvider, startPendingSignIn } from "./mfa-gate.ts";

export const MFA_TOTP_PENDING_PREFIX = "cinder-mfa-totp:";
export const MFA_ATTEMPTS_PREFIX = "cinder-mfa-attempts:";
export const MAX_SECOND_FACTORS = 5;
const ENROLLMENT_WINDOW_SECONDS = 10 * 60;
const MAX_SIGN_IN_ATTEMPTS = 5;
const PENDING_RE = new RegExp(`^${MFA_PENDING_PREFIX}[A-Za-z0-9]{32}$`);
const pendingField = { mfaPendingCredential: z.string().max(128).optional() };

export interface MfaDeps {
  pool: Pool;
  issuer: string;
  phone: PhoneCodes | null;
  assertRecentLogin(session: any): void;
  claimTotpCode(userId: string, code: string): Promise<boolean>;
  clientIp(headers: Headers | undefined): string | null;
  publicUser(user: any): Record<string, unknown>;
}

const fail = (status: "BAD_REQUEST" | "UNAUTHORIZED", code: string, message: string) => new APIError(status, { code, message });

/** Whether the user still has any second factor (own enrolments or a Better Auth TOTP). */
async function hasAnyFactor(pool: Pool, userId: string): Promise<boolean> {
  return !!(await loadFactors(pool, [userId])).get(userId)?.length;
}

export async function setTwoFactorFlag(pool: Pool, userId: string): Promise<void> {
  await pool.query(`update "user" set "twoFactorEnabled" = $2, "updatedAt" = now() where id = $1`, [userId, await hasAnyFactor(pool, userId)]);
}

export function mfaPlugin(d: MfaDeps) {
  function assertCanEnroll(session: any) {
    d.assertRecentLogin(session);
    // Firebase: no second factor for an anonymous, phone or custom token sign-in (MFA_INELIGIBLE_PROVIDER).
    if (MFA_INELIGIBLE_PROVIDERS.has(String(session.session?.signInProvider ?? ""))) {
      throw fail("BAD_REQUEST", "UNSUPPORTED_FIRST_FACTOR", "MFA is not available for the given first factor.");
    }
    if (!realEmail(session.user.email) || !session.user.emailVerified) {
      throw fail("BAD_REQUEST", "UNVERIFIED_EMAIL", "This operation requires a verified email.");
    }
  }

  async function assertRoom(userId: string, factorId: string, phone?: string) {
    const list = (await loadFactors(d.pool, [userId])).get(userId) ?? [];
    if (list.length >= MAX_SECOND_FACTORS) throw fail("BAD_REQUEST", "MAXIMUM_SECOND_FACTOR_COUNT_EXCEEDED", "The maximum allowed number of second factors on a user has been exceeded.");
    if (factorId === "totp" && list.some((f) => f.factor_id === "totp")) throw fail("BAD_REQUEST", "SECOND_FACTOR_EXISTS", "The second factor is already enrolled on this account.");
    if (phone && list.some((f) => f.factor_id === "phone" && f.phone_number === phone)) throw fail("BAD_REQUEST", "SECOND_FACTOR_EXISTS", "Phone number already enrolled as second factor for this account.");
  }

  /** The pending sign-in of this request: the mfaPendingCredential body field, or the signed two-factor cookie. */
  async function challenge(ctx: any): Promise<{ identifier: string; userId: string; cookie: { name: string; attributes: any } }> {
    const cookie = ctx.context.createAuthCookie("two_factor");
    const fromBody = typeof ctx.body?.mfaPendingCredential === "string" ? ctx.body.mfaPendingCredential : null;
    // Only a pending sign-in identifier: other verification records must not pass for one.
    if (fromBody !== null && !PENDING_RE.test(fromBody)) throw fail("UNAUTHORIZED", "INVALID_MFA_PENDING_CREDENTIAL", "The multi-factor pending credential is invalid or has expired.");
    const identifier: string | null = fromBody ?? (await ctx.getSignedCookie(cookie.name, ctx.context.secret));
    if (!identifier) throw fail("UNAUTHORIZED", "INVALID_TWO_FACTOR_COOKIE", "The multi-factor session is missing or has expired.");
    const v: any = await ctx.context.internalAdapter.findVerificationValue(identifier);
    if (!v || new Date(v.expiresAt) < new Date()) throw fail("UNAUTHORIZED", "INVALID_TWO_FACTOR_COOKIE", "The multi-factor session is missing or has expired.");
    return { identifier, userId: String(v.value), cookie };
  }

  async function factorOf(userId: string, factorUid: string): Promise<(FactorRow & { totp_secret: string | null }) | null> {
    const { rows } = await d.pool.query(
      `select id, user_id, factor_id, display_name, phone_number, enrolled_at, totp_secret from ${MFA_FACTOR_TABLE} where user_id = $1 and id = $2`,
      [userId, factorUid]
    );
    return rows[0] ?? null;
  }

  /** Counts a wrong second-factor code; the fifth ends the pending sign-in. */
  async function recordFailure(identifier: string) {
    const key = MFA_ATTEMPTS_PREFIX + identifier;
    const { rows } = await d.pool.query(
      `update verification set value = (value::int + 1)::text, "updatedAt" = now() where identifier = $1 returning value`,
      [key]
    );
    let count = Number(rows[0]?.value ?? 0);
    if (!rows[0]) {
      await d.pool.query(
        `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ($1, $2, '1', now() + interval '15 minutes', now(), now())`,
        [crypto.randomUUID(), key]
      );
      count = 1;
    }
    if (count >= MAX_SIGN_IN_ATTEMPTS) await d.pool.query(`delete from verification where identifier = any($1)`, [[identifier, key]]);
  }

  return {
    id: "cinder-mfa",
    endpoints: {
      mfaTotpSecret: createAuthEndpoint("/mfa/totp/secret", { method: "POST", use: [sessionMiddleware] }, async (ctx) => {
        const session = ctx.context.session as any;
        assertCanEnroll(session);
        await assertRoom(session.user.id, "totp");
        const secretKey = newTotpSecret();
        const sessionInfo = randomToken(32);
        await ctx.context.internalAdapter.createVerificationValue({
          identifier: MFA_TOTP_PENDING_PREFIX + sessionInfo,
          value: JSON.stringify({ userId: session.user.id, secret: await symmetricEncrypt({ key: ctx.context.secretConfig as any, data: secretKey }) }),
          expiresAt: new Date(Date.now() + ENROLLMENT_WINDOW_SECONDS * 1000),
        });
        return ctx.json({
          sessionInfo,
          secretKey,
          hashingAlgorithm: "SHA1",
          codeLength: TOTP_DIGITS,
          codeIntervalSeconds: TOTP_PERIOD_SECONDS,
          enrollmentCompletionDeadline: new Date(Date.now() + ENROLLMENT_WINDOW_SECONDS * 1000).toISOString(),
          accountName: realEmail(session.user.email) ?? session.user.id,
          issuer: d.issuer,
        });
      }),

      mfaPhoneStartEnrollment: createAuthEndpoint(
        "/mfa/phone/start-enrollment",
        { method: "POST", use: [sessionMiddleware], body: z.object({ phoneNumber: z.string().max(32), appToken: z.string().max(8192).optional() }) },
        async (ctx) => {
          if (!d.phone) throw fail("BAD_REQUEST", "OPERATION_NOT_ALLOWED", "SMS second factors need phone auth configured on the server (phone.sendSms).");
          const session = ctx.context.session as any;
          assertCanEnroll(session);
          const phone = validatePhoneNumber(ctx.body.phoneNumber);
          await assertRoom(session.user.id, "phone", phone);
          const sessionInfo = await d.phone.send({ phone, purpose: "mfaEnroll", userId: session.user.id, appToken: ctx.body.appToken, ip: d.clientIp(ctx.headers as Headers | undefined) });
          return ctx.json({ sessionInfo });
        }
      ),

      mfaEnroll: createAuthEndpoint(
        "/mfa/enroll",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({ factorId: z.enum(["totp", "phone"]), sessionInfo: z.string().max(256), code: z.string().max(16), displayName: z.string().max(256).nullish() }),
        },
        async (ctx) => {
          const session = ctx.context.session as any;
          assertCanEnroll(session);
          const userId: string = session.user.id;
          const id = randomToken(28);
          const displayName = ctx.body.displayName?.trim() || null;
          if (ctx.body.factorId === "totp") {
            const pending: any = await ctx.context.internalAdapter.findVerificationValue(MFA_TOTP_PENDING_PREFIX + ctx.body.sessionInfo);
            if (!pending || new Date(pending.expiresAt) < new Date()) throw fail("BAD_REQUEST", "INVALID_MFA_PENDING_CREDENTIAL", "The TOTP enrollment session has expired. Generate a new secret.");
            const data = JSON.parse(pending.value);
            if (data.userId !== userId) throw fail("BAD_REQUEST", "INVALID_MFA_PENDING_CREDENTIAL", "The TOTP enrollment session belongs to another user.");
            const secret = await symmetricDecrypt({ key: ctx.context.secretConfig as any, data: data.secret });
            if (!verifyTotp(secret, ctx.body.code)) throw fail("BAD_REQUEST", "INVALID_CODE", "The verification code is invalid.");
            await assertRoom(userId, "totp");
            await ctx.context.internalAdapter.deleteVerificationByIdentifier(MFA_TOTP_PENDING_PREFIX + ctx.body.sessionInfo).catch(() => {});
            // The enrolment code counts as used, so it cannot also pass the next sign-in.
            await d.claimTotpCode(userId, ctx.body.code).catch(() => {});
            await d.pool.query(
              `insert into ${MFA_FACTOR_TABLE} (id, user_id, factor_id, display_name, totp_secret, enrolled_at) values ($1, $2, 'totp', $3, $4, now())`,
              [id, userId, displayName, data.secret]
            );
          } else {
            if (!d.phone) throw fail("BAD_REQUEST", "OPERATION_NOT_ALLOWED", "SMS second factors need phone auth configured on the server.");
            const stored = await d.phone.consume(ctx.body.sessionInfo, ctx.body.code, ["mfaEnroll"]);
            if (stored.userId !== userId) throw fail("BAD_REQUEST", "SESSION_EXPIRED", "The sms code was sent for another session.");
            await assertRoom(userId, "phone", stored.phone);
            await d.pool.query(
              `insert into ${MFA_FACTOR_TABLE} (id, user_id, factor_id, display_name, phone_number, enrolled_at) values ($1, $2, 'phone', $3, $4, now())`,
              [id, userId, displayName, stored.phone]
            );
          }
          await setTwoFactorFlag(d.pool, userId);
          // The enrolling session just passed this factor: its next ID token says so (Firebase's enrolment tokens do).
          await d.pool.query(`update session set "signInSecondFactor" = $2, "signInSecondFactorId" = $3, "updatedAt" = now() where id = $1 and "signInSecondFactor" is null`, [session.session.id, ctx.body.factorId, id]);
          const f = await factorOf(userId, id);
          return ctx.json({ factor: factorInfo(f!).toJSON() });
        }
      ),

      mfaUnenroll: createAuthEndpoint(
        "/mfa/unenroll",
        { method: "POST", use: [sessionMiddleware], body: z.object({ factorUid: z.string().min(1).max(128) }) },
        async (ctx) => {
          const session = ctx.context.session as any;
          d.assertRecentLogin(session);
          const userId: string = session.user.id;
          const r =
            ctx.body.factorUid === "totp"
              ? await d.pool.query(`delete from "twoFactor" where "userId" = $1`, [userId])
              : await d.pool.query(`delete from ${MFA_FACTOR_TABLE} where user_id = $1 and id = $2`, [userId, ctx.body.factorUid]);
          if (!r.rowCount) throw fail("BAD_REQUEST", "MFA_ENROLLMENT_NOT_FOUND", "The user does not have a second factor matching the identifier provided.");
          await setTwoFactorFlag(d.pool, userId);
          // Without second factors left, the session's ID tokens no longer name one (Firebase's mfaEnrollment:withdraw).
          await d.pool.query(
            `update session set "signInSecondFactor" = null, "signInSecondFactorId" = null where id = $1 and exists (select 1 from "user" where id = $2 and not "twoFactorEnabled")`,
            [session.session.id, userId]
          );
          return ctx.json({ status: true });
        }
      ),

      mfaSignInPending: createAuthEndpoint(
        "/mfa/sign-in/pending",
        { method: "POST", use: [sessionMiddleware], body: z.object({ signInProvider: z.string().min(1).max(128) }) },
        async (ctx) => {
          // Firebase asks for a second factor again when an email link or a provider is linked to a user with one
          // (operations.js signInWithEmailLink / signInWithIdp with an idToken). The caller is already signed in, so
          // this hands out nothing it does not have: the finished challenge is a session like its own.
          const session = ctx.context.session as any;
          if (!session.user.twoFactorEnabled) throw fail("BAD_REQUEST", "MFA_ENROLLMENT_NOT_FOUND", "The user has no second factor.");
          // Only a first factor the account has (it becomes the session's sign_in_provider).
          const { rows } = await d.pool.query(`select "providerId" from account where "userId" = $1`, [session.user.id]);
          const methods = new Set(rows.map((r: any) => toFirebaseProviderId(String(r.providerId))));
          if (!methods.has(ctx.body.signInProvider)) throw fail("BAD_REQUEST", "INVALID_PROVIDER_ID", "The user has no such sign-in method.");
          const p = await startPendingSignIn(d.pool, null, session.user.id, ctx.body.signInProvider);
          return ctx.json({ mfaPendingCredential: p.credential });
        }
      ),

      mfaSignInHints: createAuthEndpoint("/mfa/sign-in/hints", { method: "POST", body: z.object(pendingField).optional() }, async (ctx) => {
        const { userId } = await challenge(ctx);
        const list = (await loadFactors(d.pool, [userId])).get(userId) ?? [];
        return ctx.json({ hints: list.map((f) => factorInfo(f, { maskPhone: true }).toJSON()) });
      }),

      mfaSignInSendSms: createAuthEndpoint(
        "/mfa/sign-in/send-sms",
        { method: "POST", body: z.object({ factorUid: z.string().min(1).max(128), appToken: z.string().max(8192).optional(), ...pendingField }) },
        async (ctx) => {
          if (!d.phone) throw fail("BAD_REQUEST", "OPERATION_NOT_ALLOWED", "SMS second factors need phone auth configured on the server.");
          const { userId } = await challenge(ctx);
          const f = await factorOf(userId, ctx.body.factorUid);
          if (!f || f.factor_id !== "phone" || !f.phone_number) throw fail("BAD_REQUEST", "MFA_ENROLLMENT_NOT_FOUND", "The user does not have a second factor matching the identifier provided.");
          const sessionInfo = await d.phone.send({
            phone: f.phone_number,
            purpose: "mfaSignIn",
            userId,
            factorUid: f.id,
            appToken: ctx.body.appToken,
            ip: d.clientIp(ctx.headers as Headers | undefined),
          });
          return ctx.json({ sessionInfo, phoneNumber: maskPhoneNumber(f.phone_number) });
        }
      ),

      mfaSignInFinalize: createAuthEndpoint(
        "/mfa/sign-in/finalize",
        { method: "POST", body: z.object({ factorUid: z.string().min(1).max(128), code: z.string().max(16), sessionInfo: z.string().max(256).optional(), ...pendingField }) },
        async (ctx) => {
          const { identifier, userId, cookie } = await challenge(ctx);
          const f = await factorOf(userId, ctx.body.factorUid);
          if (!f) throw fail("BAD_REQUEST", "MFA_ENROLLMENT_NOT_FOUND", "The user does not have a second factor matching the identifier provided.");
          let secondFactor: "totp" | "phone";
          if (f.factor_id === "totp") {
            if (!f.totp_secret) {
              throw fail("BAD_REQUEST", "MFA_TOTP_SECRET_MISSING", "This authenticator was imported without its secret. Ask an administrator to remove it, then enrol again.");
            }
            const secret = await symmetricDecrypt({ key: ctx.context.secretConfig as any, data: f.totp_secret ?? "" }).catch(() => null);
            const ok = !!secret && verifyTotp(secret, ctx.body.code) && (await d.claimTotpCode(userId, ctx.body.code).catch(() => false));
            if (!ok) {
              await recordFailure(identifier);
              throw fail("UNAUTHORIZED", "INVALID_CODE", "The verification code is invalid.");
            }
            secondFactor = "totp";
          } else {
            if (!d.phone || !ctx.body.sessionInfo) throw fail("BAD_REQUEST", "MISSING_SESSION_INFO", "Send the SMS code first (verifyPhoneNumber with the multi-factor hint).");
            let stored;
            try {
              stored = await d.phone.consume(ctx.body.sessionInfo, ctx.body.code, ["mfaSignIn"]);
            } catch (e) {
              await recordFailure(identifier);
              throw e;
            }
            if (stored.userId !== userId || stored.factorUid !== f.id) throw fail("BAD_REQUEST", "SESSION_EXPIRED", "The sms code was sent for another sign-in.");
            secondFactor = "phone";
          }
          const consumed: any = await ctx.context.internalAdapter.consumeVerificationValue(identifier);
          if (!consumed || String(consumed.value) !== userId) throw fail("UNAUTHORIZED", "INVALID_TWO_FACTOR_COOKIE", "The multi-factor session is missing or has expired.");
          await d.pool.query(`delete from verification where identifier = $1`, [MFA_ATTEMPTS_PREFIX + identifier]).catch(() => {});
          const signInProvider = await pendingSignInProvider(d.pool, identifier);
          await endPendingSignIn(d.pool, identifier).catch(() => {});
          const user: any = await ctx.context.internalAdapter.findUserById(userId);
          const session = await ctx.context.internalAdapter.createSession(userId, false, { signInProvider, signInSecondFactor: secondFactor, signInSecondFactorId: f.id } as any);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
          await setSessionCookie(ctx, { session, user });
          ctx.setCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 });
          return ctx.json({ token: session.token, user: d.publicUser(user) });
        }
      ),
    },
  } as const;
}
