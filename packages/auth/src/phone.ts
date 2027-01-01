/**
 * Phone number sign-in the Firebase way: an app check token (reCAPTCHA, or your own verifier), a six-digit code by
 * SMS through a sender you plug in, then a verification id + code exchange.
 *
 *   POST {basePath}/phone/send-code  { phoneNumber, appToken?, purpose }  -> { verificationId }
 *   POST {basePath}/phone/verify     { verificationId, code }             -> { token, user, isNewUser } (sign-in)
 *   GET  {basePath}/phone/recaptcha-params                                 -> { recaptchaSiteKey, appVerification }
 *
 * `purpose` is signIn, link (linkWithPhoneNumber), update (updatePhoneNumber) or reauthenticate; the last three need
 * the user's session, and the code only works for the purpose and the user it was sent for. Second-factor codes
 * (mfa.ts) use the same storage with their own purposes.
 *
 * Abuse limits: an app token on every send unless `appVerification: false`, at most 3 codes per number per
 * 15 minutes and 10 per day (`perNumber`), five wrong codes end a verification id, codes expire after 5 minutes and
 * work once. `testNumbers` get a fixed code and no SMS (Firebase's test phone numbers).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Pool } from "pg";
import * as z from "zod";
import { generateFirebaseUid, placeholderEmail } from "./shared.ts";
import { unsupportedFirstFactor } from "./mfa-gate.ts";

export type PhoneCodePurpose = "signIn" | "link" | "update" | "reauthenticate" | "mfaEnroll" | "mfaSignIn";

export interface PhoneAuthConfig {
  /** Sends the SMS. Throwing fails the request with auth/internal-error. */
  /** `verificationId` is the id the client got back for this code (Firebase's sessionInfo / verificationId). */
  sendSms: (input: { phoneNumber: string; code: string; purpose: PhoneCodePurpose; verificationId: string }) => void | Promise<void>;
  /**
   * Checks the app verification token the browser sends (Firebase's RecaptchaVerifier). Use `recaptchaVerifier()`
   * for Google reCAPTCHA, or your own (Turnstile, hCaptcha, an app attestation). Required unless `appVerification`
   * is false.
   */
  verifyAppToken?: (input: { token: string; phoneNumber: string; ip: string | null }) => boolean | Promise<boolean>;
  /** false: no app token is asked (only for trusted clients or tests; SMS pumping costs real money). Default true. */
  appVerification?: boolean;
  /** reCAPTCHA site key the browser's RecaptchaVerifier renders with (GET /phone/recaptcha-params). */
  recaptchaSiteKey?: string | null;
  /** Firebase-style test numbers: number -> fixed six-digit code; no SMS, no app token, no per-number limit. */
  testNumbers?: Record<string, string>;
  /** Code lifetime in seconds. Default 300. */
  codeTtlSeconds?: number;
  /** Wrong codes allowed per verification id. Default 5. */
  maxAttempts?: number;
  /** Codes per number. null: no per-number limit (the per-IP rate limit still applies). */
  perNumber?: { shortWindowMs: number; shortMax: number; dayMax: number } | null;
  /** A code for a number no account has creates the account (Firebase does). Default true. */
  signUp?: boolean;
}

export const PHONE_PER_NUMBER = { shortWindowMs: 15 * 60_000, shortMax: 3, dayMax: 10 };
export const PHONE_CODE_PREFIX = "cinder-phone:";
/** Verification rows of temporary proofs (sha256 of the proof); they live five minutes and work once. */
const PHONE_PROOF_PREFIX = "cinder-phone-proof:";
const PHONE_PROOF_TTL_MS = 5 * 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const E164 = /^\+[1-9]\d{1,14}$/;
/** A verification id as `send` makes them; anything else never was one. */
const VERIFICATION_ID_RE = /^[0-9a-f]{64}$/;

/** `verifyAppToken` for Google reCAPTCHA (v2 or v3) through its siteverify API. */
export function recaptchaVerifier(opts: { secretKey: string; minScore?: number; hostnames?: string[]; fetch?: typeof fetch }) {
  if (!opts.secretKey) throw new Error("cinder auth: recaptchaVerifier needs secretKey");
  return async ({ token, ip }: { token: string; phoneNumber: string; ip: string | null }): Promise<boolean> => {
    const body = new URLSearchParams({ secret: opts.secretKey, response: token, ...(ip ? { remoteip: ip } : {}) });
    try {
      const res = await (opts.fetch ?? fetch)("https://www.google.com/recaptcha/api/siteverify", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      const r: any = await res.json();
      if (!r?.success) return false;
      if (opts.minScore !== undefined && typeof r.score === "number" && r.score < opts.minScore) return false;
      if (opts.hostnames && !opts.hostnames.includes(String(r.hostname ?? ""))) return false;
      return true;
    } catch {
      return false;
    }
  };
}

const err = (status: "BAD_REQUEST" | "UNAUTHORIZED" | "FORBIDDEN" | "TOO_MANY_REQUESTS", code: string, message: string) =>
  new APIError(status, { code, message });

export function validatePhoneNumber(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw err("BAD_REQUEST", "MISSING_PHONE_NUMBER", "To send verification codes, provide a phone number for the recipient.");
  const p = raw.replace(/[\s().-]/g, "");
  if (!E164.test(p)) throw err("BAD_REQUEST", "INVALID_PHONE_NUMBER", "The format of the phone number provided is incorrect. Use E.164 (+15555550100).");
  return p;
}

interface StoredCode {
  phone: string;
  codeHash: string;
  purpose: PhoneCodePurpose;
  userId: string | null;
  factorUid: string | null;
  attempts: number;
}

const codeHash = (verificationId: string, code: string) => createHash("sha256").update(`${verificationId}\u0000${code}`).digest("base64url");

export interface PhoneCodes {
  config: Required<Pick<PhoneAuthConfig, "codeTtlSeconds" | "maxAttempts">> & PhoneAuthConfig;
  /** Sends a code (after the app check and the per-number limit) and returns the verification id. */
  send(input: { phone: string; purpose: PhoneCodePurpose; userId?: string | null; factorUid?: string | null; appToken?: string | null; ip: string | null }): Promise<string>;
  /** Spends a code: the stored phone, user and factor, or an APIError (wrong, expired or used code). */
  consume(verificationId: string, code: string, purposes: PhoneCodePurpose[]): Promise<StoredCode>;
}

export function createPhoneCodes(pool: Pool, cfg: PhoneAuthConfig, sendTable: string): PhoneCodes {
  const config = { codeTtlSeconds: 300, maxAttempts: 5, ...cfg };
  const appVerification = cfg.appVerification ?? true;
  if (appVerification && !cfg.verifyAppToken) {
    throw new Error("cinder auth: phone sign-in needs verifyAppToken (e.g. recaptchaVerifier({ secretKey })), or appVerification: false");
  }
  const perNumber = cfg.perNumber === undefined ? PHONE_PER_NUMBER : cfg.perNumber;

  async function underLimit(phone: string): Promise<boolean> {
    if (!perNumber) return true;
    const keyHash = createHash("sha256").update("phone:" + phone).digest("hex");
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query("select pg_advisory_xact_lock(hashtextextended($1, 7202))", [keyHash]);
      await db.query(`delete from ${sendTable} where key_hash = $1 and sent_at < now() - interval '24 hours'`, [keyHash]);
      const { rows } = await db.query(
        `select count(*)::int as day, count(*) filter (where sent_at > now() - make_interval(secs => $2::double precision / 1000))::int as short
           from ${sendTable} where key_hash = $1`,
        [keyHash, perNumber.shortWindowMs]
      );
      if (rows[0].day >= perNumber.dayMax || rows[0].short >= perNumber.shortMax) {
        await db.query("rollback");
        return false;
      }
      await db.query(`insert into ${sendTable} (key_hash, sent_at) values ($1, now())`, [keyHash]);
      await db.query("commit");
      return true;
    } catch (e) {
      await db.query("rollback").catch(() => {});
      throw e;
    } finally {
      db.release();
    }
  }

  return {
    config,
    async send({ phone, purpose, userId = null, factorUid = null, appToken, ip }) {
      const testCode = cfg.testNumbers?.[phone];
      if (!testCode) {
        if (appVerification) {
          if (!appToken) throw err("BAD_REQUEST", "MISSING_APP_CREDENTIAL", "The phone verification request is missing an application verifier assertion.");
          let ok = false;
          try {
            ok = !!(await cfg.verifyAppToken!({ token: appToken, phoneNumber: phone, ip }));
          } catch {
            ok = false;
          }
          if (!ok) throw err("BAD_REQUEST", "INVALID_APP_CREDENTIAL", "The phone verification request contains an invalid application verifier.");
        }
        if (!(await underLimit(phone))) throw err("TOO_MANY_REQUESTS", "TOO_MANY_ATTEMPTS_TRY_LATER", "We have blocked all requests from this device due to unusual activity. Try again later.");
      }
      const code = testCode ?? String(randomInt(0, 1_000_000)).padStart(6, "0");
      const verificationId = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      const value: StoredCode = { phone, codeHash: codeHash(verificationId, code), purpose, userId, factorUid, attempts: 0 };
      await pool.query(
        `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
         values ($1, $2, $3, now() + make_interval(secs => $4), now(), now())`,
        [crypto.randomUUID(), PHONE_CODE_PREFIX + verificationId, JSON.stringify(value), config.codeTtlSeconds]
      );
      if (!testCode) {
        try {
          await cfg.sendSms({ phoneNumber: phone, code, purpose, verificationId });
        } catch (e) {
          await pool.query(`delete from verification where identifier = $1`, [PHONE_CODE_PREFIX + verificationId]).catch(() => {});
          console.warn("[cinder/auth] SMS not sent:", (e as Error)?.message ?? e);
          throw new APIError("INTERNAL_SERVER_ERROR", { code: "SMS_SEND_FAILED", message: "The SMS could not be sent." });
        }
      }
      return verificationId;
    },

    async consume(verificationId, code, purposes) {
      if (!VERIFICATION_ID_RE.test(String(verificationId ?? ""))) throw err("BAD_REQUEST", "INVALID_VERIFICATION_ID", "The verification ID used to create the phone auth credential is invalid.");
      if (!code) throw err("BAD_REQUEST", "MISSING_CODE", "The phone auth credential was created with an empty SMS verification code.");
      const db = await pool.connect();
      try {
        await db.query("begin");
        const { rows } = await db.query(`select value, "expiresAt" from verification where identifier = $1 for update`, [PHONE_CODE_PREFIX + verificationId]);
        if (!rows[0]) {
          await db.query("rollback");
          throw err("BAD_REQUEST", "SESSION_EXPIRED", "The sms code has expired or was already used. Please re-send the verification code to try again.");
        }
        const stored = JSON.parse(rows[0].value) as StoredCode;
        if (new Date(rows[0].expiresAt) < new Date() || !purposes.includes(stored.purpose)) {
          await db.query(`delete from verification where identifier = $1`, [PHONE_CODE_PREFIX + verificationId]);
          await db.query("commit");
          throw err("BAD_REQUEST", "SESSION_EXPIRED", "The sms code has expired or was already used. Please re-send the verification code to try again.");
        }
        const expected = Buffer.from(stored.codeHash);
        const actual = Buffer.from(codeHash(verificationId, String(code)));
        const match = expected.length === actual.length && timingSafeEqual(expected, actual);
        if (!match) {
          stored.attempts++;
          if (stored.attempts >= config.maxAttempts) await db.query(`delete from verification where identifier = $1`, [PHONE_CODE_PREFIX + verificationId]);
          else await db.query(`update verification set value = $2, "updatedAt" = now() where identifier = $1`, [PHONE_CODE_PREFIX + verificationId, JSON.stringify(stored)]);
          await db.query("commit");
          throw err("BAD_REQUEST", "INVALID_CODE", "The SMS verification code used to create the phone auth credential is invalid.");
        }
        await db.query(`delete from verification where identifier = $1`, [PHONE_CODE_PREFIX + verificationId]);
        await db.query("commit");
        return stored;
      } catch (e) {
        await db.query("rollback").catch(() => {});
        throw e;
      } finally {
        db.release();
      }
    },
  };
}

export interface PhonePluginDeps {
  pool: Pool;
  codes: PhoneCodes;
  clientIp(headers: Headers | undefined): string | null;
  assertRecentLogin(session: any): void;
  publicUser(user: any): Record<string, unknown>;
}

export function phonePlugin(d: PhonePluginDeps) {
  const signUp = d.codes.config.signUp ?? true;
  return {
    id: "cinder-phone",
    endpoints: {
      phoneRecaptchaParams: createAuthEndpoint("/phone/recaptcha-params", { method: "GET" }, async (ctx) =>
        ctx.json({ recaptchaSiteKey: d.codes.config.recaptchaSiteKey ?? null, appVerification: d.codes.config.appVerification ?? true })
      ),

      phoneSendCode: createAuthEndpoint(
        "/phone/send-code",
        {
          method: "POST",
          body: z.object({
            phoneNumber: z.string().max(32),
            appToken: z.string().max(8192).optional(),
            purpose: z.enum(["signIn", "link", "update", "reauthenticate"]).optional(),
          }),
        },
        async (ctx) => {
          const phone = validatePhoneNumber(ctx.body.phoneNumber);
          const purpose = ctx.body.purpose ?? "signIn";
          let userId: string | null = null;
          // Firebase: a number of a user with second factors is no first factor (operations.js sendVerificationCode).
          const owner = (await d.pool.query(`select "twoFactorEnabled" from "user" where "phoneNumber" = $1 order by "createdAt" limit 1`, [phone])).rows[0];
          if (owner?.twoFactorEnabled) throw unsupportedFirstFactor();
          if (purpose !== "signIn") {
            const session: any = await getSessionFromCtx(ctx).catch(() => null);
            if (!session) throw err("UNAUTHORIZED", "UNAUTHORIZED", "Sign in first.");
            userId = session.user.id;
          }
          const verificationId = await d.codes.send({ phone, purpose, userId, appToken: ctx.body.appToken, ip: d.clientIp(ctx.headers as Headers | undefined) });
          return ctx.json({ verificationId });
        }
      ),

      // signInWithCredential(PhoneAuthProvider.credentialFromError(e)): the temporary proof a refused link left.
      phoneSignInWithProof: createAuthEndpoint(
        "/phone/sign-in-with-proof",
        { method: "POST", body: z.object({ phoneNumber: z.string().max(32), temporaryProof: z.string().min(1).max(256) }) },
        async (ctx) => {
          const phone = validatePhoneNumber(ctx.body.phoneNumber);
          const adapter = ctx.context.internalAdapter;
          const identifier = PHONE_PROOF_PREFIX + sha256(ctx.body.temporaryProof);
          const found: any = await adapter.findVerificationValue(identifier);
          if (found) await adapter.deleteVerificationByIdentifier(identifier);
          if (!found || found.value !== phone || new Date(found.expiresAt) < new Date()) {
            throw err("BAD_REQUEST", "INVALID_TEMPORARY_PROOF", "The temporary proof is invalid or has expired.");
          }
          const uid = (await d.pool.query(`select id from "user" where "phoneNumber" = $1 order by "createdAt" limit 1`, [phone])).rows[0]?.id as string | undefined;
          if (!uid) throw err("BAD_REQUEST", "USER_NOT_FOUND", "There is no user record corresponding to this phone number.");
          const user: any = await adapter.findUserById(uid);
          const session = await adapter.createSession(uid, false, { signInProvider: "phone" } as any);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ token: session.token, user: d.publicUser(user), isNewUser: false });
        }
      ),

      phoneVerify: createAuthEndpoint(
        "/phone/verify",
        {
          method: "POST",
          body: z.object({
            verificationId: z.string().max(256),
            code: z.string().max(16),
            // What the credential is used for (signInWithCredential, linkWithCredential, updatePhoneNumber,
            // reauthenticateWithCredential). Default: what the code was sent for.
            operation: z.enum(["signIn", "link", "update", "reauthenticate"]).optional(),
          }),
        },
        async (ctx) => {
          const stored = await d.codes.consume(ctx.body.verificationId, ctx.body.code, ["signIn", "link", "update", "reauthenticate"]);
          // As in Firebase, a verification id + code is a credential for any of these operations; a code sent for a
          // signed-in user stays bound to that user.
          const operation = ctx.body.operation ?? stored.purpose;
          const adapter = ctx.context.internalAdapter;
          const byPhone = async () => (await d.pool.query(`select id from "user" where "phoneNumber" = $1 order by "createdAt" limit 1`, [stored.phone])).rows[0]?.id as string | undefined;

          if (operation === "signIn") {
            if (stored.userId) throw err("BAD_REQUEST", "SESSION_EXPIRED", "The sms code was sent for a signed-in user.");
            let uid = await byPhone();
            let isNewUser = false;
            if (!uid) {
              if (!signUp) throw err("BAD_REQUEST", "USER_NOT_FOUND", "There is no user record corresponding to this phone number.");
              const now = new Date();
              const created: any = await adapter.createUser({
                email: placeholderEmail(generateFirebaseUid()),
                emailVerified: false,
                name: "",
                phoneNumber: stored.phone,
                createdAt: now,
                updatedAt: now,
              } as any, { method: "phone-number" } as any);
              if (!created) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create the user" });
              uid = created.id;
              isNewUser = true;
            }
            const user: any = await adapter.findUserById(uid!);
            const session = await adapter.createSession(uid!, false, { signInProvider: "phone" } as any);
            if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
            await setSessionCookie(ctx, { session, user });
            return ctx.json({ token: session.token, user: d.publicUser(user), isNewUser });
          }

          const session: any = await getSessionFromCtx(ctx).catch(() => null);
          if (!session) throw err("UNAUTHORIZED", "UNAUTHORIZED", "Sign in first.");
          if (stored.userId && session.user.id !== stored.userId) throw err("BAD_REQUEST", "SESSION_EXPIRED", "The sms code was sent for another session.");
          const uid: string = session.user.id;

          if (operation === "reauthenticate") {
            if (session.user.phoneNumber !== stored.phone) throw err("BAD_REQUEST", "USER_MISMATCH", "The supplied credentials do not correspond to the previously signed in user.");
            const fresh = await adapter.createSession(uid, false, { signInProvider: "phone" } as any);
            if (!fresh) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
            return ctx.json({ token: fresh.token, user: d.publicUser(session.user) });
          }

          // link / update. Firebase refuses a phone number as a first factor of a user with second factors
          // (operations.js signInWithPhoneNumber with an idToken).
          if (session.user.twoFactorEnabled) throw unsupportedFirstFactor();
          const owner = await byPhone();
          if (owner && owner !== uid) {
            // The code proved the number, so the caller may sign in as its account instead: Firebase's temporaryProof
            // (auth/account-exists-with-different-credential, then PhoneAuthProvider.credentialFromError). Single use.
            const temporaryProof = randomBytes(32).toString("base64url");
            await adapter.createVerificationValue({
              identifier: PHONE_PROOF_PREFIX + sha256(temporaryProof),
              value: stored.phone,
              expiresAt: new Date(Date.now() + PHONE_PROOF_TTL_MS),
            });
            throw new APIError("BAD_REQUEST", {
              code: "CREDENTIAL_ALREADY_IN_USE",
              message: "This credential is already associated with a different user account.",
              phoneNumber: stored.phone,
              temporaryProof,
            });
          }
          if (operation === "link" && session.user.phoneNumber && session.user.phoneNumber !== stored.phone) {
            throw err("BAD_REQUEST", "PROVIDER_ALREADY_LINKED", "User can only be linked to one identity for the given provider.");
          }
          await d.pool.query(`update "user" set "phoneNumber" = $2, "isAnonymous" = false, "updatedAt" = now() where id = $1`, [uid, stored.phone]);
          if (session.user.isAnonymous) await d.pool.query(`update session set "signInProvider" = 'phone' where id = $1`, [session.session.id]);
          const user = await adapter.findUserById(uid);
          return ctx.json({ user: d.publicUser(user) });
        }
      ),
    },
  } as const;
}
