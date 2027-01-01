/**
 * One-time codes for Firebase-style email action links, written in the exact form the auth server's routes redeem:
 * password reset (Better Auth `reset-password:<token>` rows), email verification and email change (Better Auth's
 * signed verification JWTs), and email sign-in (magic-link rows). Shared by the server and the admin SDK's
 * generate*Link calls. Server only.
 */
import { createHash, randomInt } from "node:crypto";
import { createEmailVerificationToken } from "better-auth/api";
import type { Queryable } from "./user-record.ts";

export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;
export const EMAIL_VERIFICATION_TTL_SECONDS = 60 * 60;
export const EMAIL_SIGN_IN_TTL_SECONDS = 15 * 60;

/** Marks an email sign-in code that may create the account on first use (admin generateSignInWithEmailLink). */
export const EMAIL_SIGN_IN_SIGNUP_PREFIX = "cinder-link-signup:";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export function randomToken(length: number, alphabet = ALNUM): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

async function insertVerification(db: Queryable, identifier: string, value: string, ttlSeconds: number): Promise<void> {
  await db.query(
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $2, $3, now() + make_interval(secs => $4), now(), now())`,
    [crypto.randomUUID(), identifier, value, ttlSeconds]
  );
}

/** A password reset code for the user (what POST /reset-password and verifyPasswordResetCode accept). */
export async function createPasswordResetCode(db: Queryable, userId: string, ttlSeconds = PASSWORD_RESET_TTL_SECONDS): Promise<string> {
  const token = randomToken(24);
  await insertVerification(db, `reset-password:${token}`, userId, ttlSeconds);
  return token;
}

/** An email verification code (GET /verify-email, applyActionCode). */
export function createEmailVerificationCode(secret: string, email: string, ttlSeconds = EMAIL_VERIFICATION_TTL_SECONDS): Promise<string> {
  return createEmailVerificationToken(secret, email.toLowerCase(), undefined, ttlSeconds);
}

/** An email change code: applying it moves the account from `currentEmail` to `newEmail` and marks it verified. */
export function createEmailChangeCode(secret: string, userId: string, currentEmail: string, newEmail: string, ttlSeconds = EMAIL_VERIFICATION_TTL_SECONDS): Promise<string> {
  return createEmailVerificationToken(secret, currentEmail.toLowerCase(), newEmail.toLowerCase(), ttlSeconds, {
    requestType: "change-email-verification",
    userId,
  });
}

/**
 * An email sign-in code (GET /magic-link/verify, signInWithEmailLink). With `allowSignUp` the first use creates the
 * account when the address has none (clicking the link proves the address), as Firebase does.
 */
export async function createEmailSignInCode(db: Queryable, email: string, opts: { ttlSeconds?: number; allowSignUp?: boolean } = {}): Promise<string> {
  const token = randomToken(32, LETTERS);
  const ttl = opts.ttlSeconds ?? EMAIL_SIGN_IN_TTL_SECONDS;
  await insertVerification(db, `magic-link:${token}`, JSON.stringify({ type: "magic-link", email: email.toLowerCase(), name: "" }), ttl);
  if (opts.allowSignUp) await insertVerification(db, EMAIL_SIGN_IN_SIGNUP_PREFIX + sha256Hex(token), email.toLowerCase(), ttl);
  return token;
}

export interface ActionLinkOptions {
  /** The page that handles action links (Firebase's custom action URL); default the continue URL, else `fallbackOrigin`. */
  actionUrl?: string | null;
  fallbackOrigin: string;
}

/** `<page>?apiKey=cinder&mode=<mode>&oobCode=<code>&continueUrl=<url>`, the shape Firebase action links have. */
export function buildActionLink(mode: string, code: string, continueUrl: string | null | undefined, opts: ActionLinkOptions, lang?: string | null): string {
  const cont = continueUrl && continueUrl !== "/" ? continueUrl : null;
  const page = new URL(opts.actionUrl ?? cont ?? opts.fallbackOrigin.replace(/\/+$/, "") + "/");
  page.searchParams.set("apiKey", "cinder");
  page.searchParams.set("mode", mode);
  page.searchParams.set("oobCode", code);
  if (cont) page.searchParams.set("continueUrl", cont);
  if (lang) page.searchParams.set("lang", lang);
  return page.toString();
}

/**
 * Email sign-in links carry the code on the app page itself (`actionCodeSettings.url`), and that page as
 * `continueUrl`, as Firebase's links do once its action handler redirects.
 */
export function buildEmailSignInLink(pageUrl: string, code: string): string {
  const target = new URL(pageUrl);
  target.searchParams.set("apiKey", "cinder");
  target.searchParams.set("mode", "signIn");
  target.searchParams.set("oobCode", code);
  target.searchParams.set("continueUrl", pageUrl);
  return target.toString();
}
