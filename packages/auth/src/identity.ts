/**
 * Firebase account features Better Auth has no endpoint for in this shape:
 *
 * - anonymous sign-in (POST {basePath}/anonymous/sign-in), with the uid kept when the account is upgraded;
 * - linking an email + password credential (POST /account/link-credential), unlinking a provider (/account/unlink);
 * - linking an email sign-in link (POST /account/link-email-link), and the `emailLink` identity an email link sign-in
 *   leaves on the account, so fetchSignInMethodsForEmail and providerData know about it;
 * - changing the email address directly (POST /account/update-email), only with email enumeration protection off;
 * - fetchSignInMethodsForEmail (POST /account/sign-in-methods), checkActionCode (POST /account/check-action-code);
 * - providerData, isAnonymous and enrolled second factors on GET /get-session, so the browser user has them;
 * - email sign-in links issued by the admin SDK that create the account on first use.
 *
 * Server only; mounted by server.ts.
 */
import { jwtVerify, errors as joseErrors } from "jose";
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Pool } from "pg";
import * as z from "zod";
import { EMAIL_SIGN_IN_SIGNUP_PREFIX, sha256Hex } from "./action-codes.ts";
import { fromFirebaseProviderId, generateFirebaseUid, PLACEHOLDER_EMAIL_DOMAIN, placeholderEmail, realEmail, toFirebaseProviderId } from "./shared.ts";
import { factorInfo, loadAccounts, loadFactors, PROVIDER_PROFILE_TABLE, providerDataOf } from "./user-record.ts";

export interface IdentityDeps {
  pool: Pool;
  secret: string;
  /** Anonymous sign-in allowed (Firebase's "Anonymous" provider switch). */
  anonymous: boolean;
  /** Linking an email + password credential follows the same rule as open password sign-up. */
  passwordSignUp: boolean;
  /** fetchSignInMethodsForEmail answers [] (Firebase's email enumeration protection, on by default since 2023). */
  emailEnumerationProtection: boolean;
  assertRecentLogin(session: any): void;
  publicUser(user: any): Record<string, unknown>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const badRequest = (code: string, message: string) => new APIError("BAD_REQUEST", { code, message });

/** The Firebase view of the signed-in user's linked identities and second factors, for /get-session. */
export async function accountView(pool: Pool, user: any): Promise<{ providerData: unknown[]; multiFactor: { enrolledFactors: unknown[] } }> {
  const [{ rows: accounts }, factors] = await Promise.all([
    loadAccounts(pool, [user.id]).then((rows) => ({ rows })),
    loadFactors(pool, [user.id]),
  ]);
  return {
    providerData: providerDataOf(user, accounts).map((p) => p.toJSON()),
    multiFactor: { enrolledFactors: (factors.get(user.id) ?? []).map((f) => factorInfo(f).toJSON()) },
  };
}

/** The account row an email link sign-in leaves (accountId: the uid, no password). */
export const EMAIL_LINK_PROVIDER = "emailLink";

async function addEmailLinkIdentity(db: { query: Pool["query"] } | Pool, uid: string): Promise<void> {
  await (db as Pool).query(
    `insert into account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
     select $1, $2, '${EMAIL_LINK_PROVIDER}', $2, now(), now()
     where not exists (select 1 from account where "userId" = $2 and "providerId" = '${EMAIL_LINK_PROVIDER}')`,
    [crypto.randomUUID(), uid]
  );
}

/**
 * The session's ID tokens name the credential just linked as their sign_in_provider, as Firebase's do. Not for a user
 * with second factors: what such a session may do depends on how it signed in (mfa-gate.ts).
 */
export async function setSessionProvider(db: Pick<Pool, "query">, session: any, provider: string): Promise<void> {
  if (session?.user?.twoFactorEnabled) return;
  await db.query(`update session set "signInProvider" = $2 where id = $1`, [session.session.id, provider]);
}

export function identityPlugin(d: IdentityDeps) {
  return {
    id: "cinder-identity",
    endpoints: {
      signInAnonymously: createAuthEndpoint("/anonymous/sign-in", { method: "POST" }, async (ctx) => {
        if (!d.anonymous) throw badRequest("OPERATION_NOT_ALLOWED", "Anonymous sign-in is turned off on this server (anonymous: true).");
        const now = new Date();
        const user: any = await ctx.context.internalAdapter.createUser({
          email: placeholderEmail(generateFirebaseUid()),
          emailVerified: false,
          name: "",
          isAnonymous: true,
          createdAt: now,
          updatedAt: now,
        } as any, { method: "anonymous" } as any);
        if (!user) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create the anonymous user" });
        const session = await ctx.context.internalAdapter.createSession(user.id, false, { signInProvider: "anonymous" } as any);
        if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ token: session.token, user: d.publicUser(user) });
      }),

      linkCredential: createAuthEndpoint(
        "/account/link-credential",
        { method: "POST", use: [sessionMiddleware], body: z.object({ email: z.string().max(320), password: z.string() }) },
        async (ctx) => {
          const session = ctx.context.session as any;
          const uid: string = session.user.id;
          const anonymous = !!session.user.isAnonymous;
          // Upgrading an anonymous account is what this is for and works whenever; anyone else needs a recent sign-in.
          if (!anonymous) d.assertRecentLogin(session);
          if (!d.passwordSignUp) {
            throw badRequest("OPERATION_NOT_ALLOWED", "Email and password accounts are turned off on this server (passwordSignUp).");
          }
          const email = ctx.body.email.trim().toLowerCase();
          if (!EMAIL_RE.test(email) || email.endsWith("@" + PLACEHOLDER_EMAIL_DOMAIN)) throw badRequest("INVALID_EMAIL", "The email address is badly formatted.");
          const pw = ctx.body.password;
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (pw.length < minPasswordLength) throw badRequest("PASSWORD_TOO_SHORT", "Password should be at least 6 characters");
          if (pw.length > maxPasswordLength) throw badRequest("PASSWORD_TOO_LONG", "Password too long");
          const current = realEmail(session.user.email);
          if (current && current.toLowerCase() !== email) {
            throw badRequest("EMAIL_MISMATCH", "The account already has another email address; change it with verifyBeforeUpdateEmail first.");
          }
          const hash = await ctx.context.password.hash(pw);
          const db = await d.pool.connect();
          try {
            await db.query("begin");
            await db.query(`select 1 from "user" where id = $1 for update`, [uid]);
            const linked = await db.query(`select 1 from account where "userId" = $1 and "providerId" = 'credential'`, [uid]);
            if (linked.rowCount) throw badRequest("PROVIDER_ALREADY_LINKED", "User can only be linked to one identity for the given provider.");
            const taken = await db.query(`select 1 from "user" where email = $1 and id <> $2`, [email, uid]);
            if (taken.rowCount) throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
            await db.query(
              `update "user" set email = $2, "emailVerified" = case when email = $2 then "emailVerified" else false end,
                 "isAnonymous" = false, "updatedAt" = now() where id = $1`,
              [uid, email]
            );
            await db.query(
              `insert into account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
               values ($1, $2, 'credential', $2, $3, now(), now())`,
              [crypto.randomUUID(), uid, hash]
            );
            await setSessionProvider(db, session, "password");
            await db.query("commit");
          } catch (e) {
            await db.query("rollback").catch(() => {});
            if (isAPIError(e)) throw e;
            if ((e as any)?.code === "23505") throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
            throw e;
          } finally {
            db.release();
          }
          const user = await ctx.context.internalAdapter.findUserById(uid);
          return ctx.json({ user: d.publicUser(user) });
        }
      ),

      // Firebase's updateEmail: only without email enumeration protection, as in Firebase (with it on, the address
      // changes through verifyBeforeUpdateEmail). The new address is unverified.
      updateEmail: createAuthEndpoint(
        "/account/update-email",
        { method: "POST", use: [sessionMiddleware], body: z.object({ email: z.string().max(320) }) },
        async (ctx) => {
          if (d.emailEnumerationProtection) {
            throw badRequest("OPERATION_NOT_ALLOWED", "verify the new email before changing email (verifyBeforeUpdateEmail)");
          }
          const session = ctx.context.session as any;
          const uid: string = session.user.id;
          if (!session.user.isAnonymous) d.assertRecentLogin(session);
          const email = ctx.body.email.trim().toLowerCase();
          if (!EMAIL_RE.test(email) || email.endsWith("@" + PLACEHOLDER_EMAIL_DOMAIN)) throw badRequest("INVALID_EMAIL", "The email address is badly formatted.");
          if ((realEmail(session.user.email) ?? "").toLowerCase() !== email) {
            try {
              const r = await d.pool.query(
                `update "user" set email = $2, "emailVerified" = false, "isAnonymous" = false, "updatedAt" = now()
                 where id = $1 and not exists (select 1 from "user" where email = $2 and id <> $1)`,
                [uid, email]
              );
              if (!r.rowCount) throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
            } catch (e) {
              if ((e as any)?.code === "23505") throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
              throw e;
            }
            // Like Firebase: a new address ends the user's other sessions; this one stays signed in.
            await d.pool.query(`delete from session where "userId" = $1 and id <> $2`, [uid, session.session.id]);
          }
          const user = await ctx.context.internalAdapter.findUserById(uid);
          return ctx.json({ user: d.publicUser(user) });
        }
      ),

      // linkWithCredential(user, EmailAuthProvider.credentialWithLink(email, link)): the link's code proves the address,
      // which becomes the signed-in user's (verified) email, with the emailLink identity.
      linkEmailLink: createAuthEndpoint(
        "/account/link-email-link",
        { method: "POST", use: [sessionMiddleware], body: z.object({ token: z.string().min(1).max(256) }) },
        async (ctx) => {
          const session = ctx.context.session as any;
          const uid: string = session.user.id;
          const anonymous = !!session.user.isAnonymous;
          const adapter = ctx.context.internalAdapter;
          const found: any = await adapter.findVerificationValue(`magic-link:${ctx.body.token}`);
          if (!found) throw badRequest("INVALID_TOKEN", "The action code is invalid. This can happen if the code is malformed, expired, or has already been used.");
          await adapter.deleteVerificationByIdentifier(`magic-link:${ctx.body.token}`);
          if (new Date(found.expiresAt) < new Date()) throw badRequest("TOKEN_EXPIRED", "The action code has expired.");
          let email = "";
          try {
            email = String(JSON.parse(found.value)?.email ?? "").trim().toLowerCase();
          } catch {}
          if (!EMAIL_RE.test(email)) throw badRequest("INVALID_TOKEN", "The action code is invalid.");
          const current = realEmail(session.user.email);
          if (current && current.toLowerCase() !== email) {
            throw badRequest("EMAIL_MISMATCH", "The account already has another email address; change it with verifyBeforeUpdateEmail first.");
          }
          const db = await d.pool.connect();
          try {
            await db.query("begin");
            await db.query(`select 1 from "user" where id = $1 for update`, [uid]);
            const taken = await db.query(`select 1 from "user" where email = $1 and id <> $2`, [email, uid]);
            if (taken.rowCount) throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
            await db.query(`update "user" set email = $2, "emailVerified" = true, "isAnonymous" = false, "updatedAt" = now() where id = $1`, [uid, email]);
            await addEmailLinkIdentity(db, uid);
            await setSessionProvider(db, session, "emailLink");
            await db.query("commit");
          } catch (e) {
            await db.query("rollback").catch(() => {});
            if (isAPIError(e)) throw e;
            if ((e as any)?.code === "23505") throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
            throw e;
          } finally {
            db.release();
          }
          const user = await adapter.findUserById(uid);
          return ctx.json({ user: d.publicUser(user) });
        }
      ),

      unlink: createAuthEndpoint(
        "/account/unlink",
        { method: "POST", use: [sessionMiddleware], body: z.object({ providerId: z.string().min(1).max(128) }) },
        async (ctx) => {
          const session = ctx.context.session as any;
          const uid: string = session.user.id;
          const fbId = ctx.body.providerId;
          let removed = 0;
          if (fbId === "phone") {
            const r = await d.pool.query(`update "user" set "phoneNumber" = null, "updatedAt" = now() where id = $1 and "phoneNumber" is not null`, [uid]);
            removed = r.rowCount ?? 0;
          } else {
            // "password" is the password and the email link identity both, as in Firebase.
            const ids = fbId === "password" ? ["credential", EMAIL_LINK_PROVIDER] : [fromFirebaseProviderId(fbId)];
            const r = await d.pool.query(`delete from account where "userId" = $1 and "providerId" = any($2)`, [uid, ids]);
            removed = r.rowCount ?? 0;
          }
          if (!removed) throw badRequest("NO_SUCH_PROVIDER", "User was not linked to an account with the given provider.");
          const user = await ctx.context.internalAdapter.findUserById(uid);
          return ctx.json({ user: d.publicUser(user) });
        }
      ),

      signInMethods: createAuthEndpoint(
        "/account/sign-in-methods",
        { method: "POST", body: z.object({ email: z.string().max(320) }) },
        async (ctx) => {
          const email = ctx.body.email.trim().toLowerCase();
          if (!EMAIL_RE.test(email)) throw badRequest("INVALID_EMAIL", "The email address is badly formatted.");
          if (d.emailEnumerationProtection) return ctx.json({ methods: [] });
          // By the account's address, else by the address one of its identity providers gave (Firebase finds both).
          const { rows } = await d.pool.query(
            `with owner as (
               select u.id, 0 as rank, u."createdAt" from "user" u where u.email = $1
               union all
               select a."userId", 1, a."createdAt" from ${PROVIDER_PROFILE_TABLE} p join account a on a.id = p.account_id where lower(p.email) = $1
               order by 2, 3 limit 1)
             select a."providerId" from owner join account a on a."userId" = owner.id order by a."createdAt"`,
            [email]
          );
          const methods: string[] = [];
          for (const r of rows) {
            const m = r.providerId === "credential" ? "password" : r.providerId === EMAIL_LINK_PROVIDER ? "emailLink" : toFirebaseProviderId(r.providerId);
            if (!methods.includes(m)) methods.push(m);
          }
          return ctx.json({ methods });
        }
      ),

      checkActionCode: createAuthEndpoint(
        "/account/check-action-code",
        { method: "POST", body: z.object({ code: z.string().min(1).max(4096) }) },
        async (ctx) => {
          const code = ctx.body.code;
          const adapter = ctx.context.internalAdapter;
          const reset: any = code.length <= 256 ? await adapter.findVerificationValue(`reset-password:${code}`) : null;
          if (reset) {
            if (new Date(reset.expiresAt) < new Date()) throw badRequest("TOKEN_EXPIRED", "The action code has expired.");
            const user: any = await adapter.findUserById(reset.value);
            if (!user) throw badRequest("INVALID_TOKEN", "The action code is invalid.");
            return ctx.json({ operation: "PASSWORD_RESET", data: { email: realEmail(user.email) ?? null, previousEmail: null } });
          }
          const link: any = code.length <= 256 ? await adapter.findVerificationValue(`magic-link:${code}`) : null;
          if (link) {
            if (new Date(link.expiresAt) < new Date()) throw badRequest("TOKEN_EXPIRED", "The action code has expired.");
            let email: string | null = null;
            try {
              email = JSON.parse(link.value)?.email ?? null;
            } catch {}
            return ctx.json({ operation: "EMAIL_SIGNIN", data: { email, previousEmail: null } });
          }
          try {
            const { payload } = await jwtVerify(code, new TextEncoder().encode(d.secret), { algorithms: ["HS256"] });
            if (typeof payload.email !== "string") throw new Error("not an email code");
            if (payload.requestType === "change-email-verification" && typeof payload.updateTo === "string") {
              return ctx.json({ operation: "VERIFY_AND_CHANGE_EMAIL", data: { email: payload.updateTo, previousEmail: realEmail(payload.email) ?? null } });
            }
            return ctx.json({ operation: "VERIFY_EMAIL", data: { email: payload.email, previousEmail: null } });
          } catch (e) {
            if (e instanceof joseErrors.JWTExpired) throw badRequest("TOKEN_EXPIRED", "The action code has expired.");
            throw badRequest("INVALID_TOKEN", "The action code is invalid. This can happen if the code is malformed, expired, or has already been used.");
          }
        }
      ),
    },
    hooks: {
      before: [
        {
          // An admin-issued email sign-in link may create the account (the click proves the address).
          matcher: (ctx: any) => ctx.path === "/magic-link/verify",
          handler: createAuthMiddleware(async (ctx) => {
            const token = String((ctx.query as any)?.token ?? "");
            if (!token || token.length > 256) return;
            const marker = EMAIL_SIGN_IN_SIGNUP_PREFIX + sha256Hex(token);
            const found: any = await ctx.context.internalAdapter.findVerificationValue(marker);
            if (!found || new Date(found.expiresAt) < new Date()) return;
            const pending: any = await ctx.context.internalAdapter.findVerificationValue(`magic-link:${token}`);
            if (!pending) return;
            await ctx.context.internalAdapter.deleteVerificationByIdentifier(marker).catch(() => {});
            const email = String(found.value).toLowerCase();
            if (await ctx.context.internalAdapter.findUserByEmail(email)) return;
            const now = new Date();
            await ctx.context.internalAdapter.createUser({ email, emailVerified: true, name: "", createdAt: now, updatedAt: now } as any, { method: "magic-link" } as any);
          }),
        },
      ],
      after: [
        {
          // An email link sign-in leaves the emailLink identity (Firebase's "emailLink" sign-in method).
          matcher: (ctx: any) => ctx.path === "/magic-link/verify",
          handler: createAuthMiddleware(async (ctx) => {
            const uid = (ctx.context as any).newSession?.user?.id;
            if (typeof uid === "string" && uid) await addEmailLinkIdentity(d.pool, uid);
          }),
        },
        {
          // providerData and second factors for the browser user (Firebase's user.providerData, multiFactor(user)).
          matcher: (ctx: any) => ctx.path === "/get-session",
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned as any;
            if (!returned || returned instanceof Response || isAPIError(returned) || !returned.user?.id) return;
            const view = await accountView(d.pool, returned.user);
            return ctx.json({ ...returned, user: { ...returned.user, isAnonymous: !!returned.user.isAnonymous, ...view } });
          }),
        },
      ],
    },
  } as const;
}

