/**
 * The Firebase Auth emulator's fake identity providers, for test suites written against the emulator
 * (createAuthServer({ emulator: true }) only; never where real users sign in).
 *
 * POST {basePath}/emulator/idp-sign-in { providerId, claims } signs in with a provider identity nobody verified: the
 * claims (sub, email, email_verified, name or screen_name, picture) are taken as they are, as the emulator takes a JSON
 * or unsigned id_token for any provider. With a session (Bearer) the identity is linked to that user instead.
 *
 * The account rules are Firebase's (one account per email address):
 * - an identity already linked signs its user in;
 * - a new identity with a verified address of an existing account joins that account; if that account's address was
 *   not verified, the identity takes it over (the password and email link sign-in are removed, the address becomes
 *   verified);
 * - a new identity with an unverified address of an existing account is refused (NEED_CONFIRMATION);
 * - else a new account is created.
 */
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Pool } from "pg";
import * as z from "zod";
import { setSessionProvider } from "./identity.ts";
import { fromFirebaseProviderId, generateFirebaseUid, placeholderEmail, realEmail } from "./shared.ts";
import { saveProviderProfile } from "./user-record.ts";

const badRequest = (code: string, message: string) => new APIError("BAD_REQUEST", { code, message });

export interface EmulatorIdpDeps {
  pool: Pool;
  publicUser(user: any): Record<string, unknown>;
}

const claimsSchema = z
  .object({
    sub: z.string().min(1).max(256),
    email: z.string().max(320).optional(),
    email_verified: z.boolean().optional(),
    name: z.string().max(256).optional(),
    screen_name: z.string().max(256).optional(),
    picture: z.string().max(2048).optional(),
  })
  .passthrough();

export function emulatorIdpPlugin(d: EmulatorIdpDeps) {
  return {
    id: "cinder-emulator-idp",
    endpoints: {
      emulatorIdpSignIn: createAuthEndpoint(
        "/emulator/idp-sign-in",
        { method: "POST", body: z.object({ providerId: z.string().min(1).max(128), claims: claimsSchema }) },
        async (ctx) => {
          const fbProvider = ctx.body.providerId;
          if (fbProvider === "password" || fbProvider === "phone" || fbProvider === "emailLink") {
            throw badRequest("INVALID_PROVIDER_ID", `${fbProvider} is not an identity provider`);
          }
          const provider = fromFirebaseProviderId(fbProvider);
          const c = ctx.body.claims;
          const email = c.email ? c.email.trim().toLowerCase() : null;
          const verified = !!email && c.email_verified === true;
          const profile = { displayName: c.name ?? c.screen_name ?? "", email: email ?? "", photoURL: c.picture ?? "", phoneNumber: "" };
          const adapter = ctx.context.internalAdapter;
          const linkedTo = async (): Promise<string | null> => {
            const { rows } = await d.pool.query(`select "userId" from account where "providerId" = $1 and "accountId" = $2 limit 1`, [provider, c.sub]);
            return rows[0]?.userId ?? null;
          };
          const addIdentity = async (uid: string) => {
            const id = crypto.randomUUID();
            await d.pool.query(
              `insert into account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, $3, $4, now(), now())`,
              [id, c.sub, provider, uid]
            );
            await saveProviderProfile(d.pool, id, profile);
          };

          const current = (await getSessionFromCtx(ctx).catch(() => null)) as any;
          if (current?.user) {
            // linkWithCredential: the identity goes to the signed-in user.
            const uid: string = current.user.id;
            const owner = await linkedTo();
            if (owner && owner !== uid) throw badRequest("SOCIAL_ACCOUNT_ALREADY_LINKED", "This credential is already associated with a different user account.");
            if (owner) throw badRequest("ALREADY_LINKED_TO_USER", "The user has this identity already.");
            if (email) {
              // One account per email address: the identity's address may not be another account's.
              const taken = await d.pool.query(`select 1 from "user" where email = $1 and id <> $2`, [email, uid]);
              if (taken.rowCount) throw badRequest("EMAIL_EXISTS", "The email address is already in use by another account.");
            }
            const { rowCount } = await d.pool.query(`select 1 from account where "userId" = $1 and "providerId" = $2`, [uid, provider]);
            if (rowCount) throw badRequest("PROVIDER_ALREADY_LINKED", "User can only be linked to one identity for the given provider.");
            await addIdentity(uid);
            if (email && !realEmail(current.user.email)) {
              await d.pool.query(
                `update "user" set email = $2, "emailVerified" = $3, "updatedAt" = now() where id = $1 and not exists (select 1 from "user" where email = $2)`,
                [uid, email, verified]
              );
            }
            if (email && verified) await d.pool.query(`update "user" set "emailVerified" = true, "updatedAt" = now() where id = $1 and email = $2`, [uid, email]);
            await d.pool.query(`update "user" set "isAnonymous" = false, "updatedAt" = now() where id = $1 and "isAnonymous"`, [uid]);
            await setSessionProvider(d.pool, current, fbProvider);
            const user = await adapter.findUserById(uid);
            return ctx.json({ token: current.session.token, user: d.publicUser(user), isNewUser: false });
          }

          let uid = await linkedTo();
          let isNewUser = false;
          if (uid) {
            // The identity keeps the profile it was last seen with; the account's own stays as it is.
            const { rows } = await d.pool.query(`select id from account where "providerId" = $1 and "accountId" = $2 limit 1`, [provider, c.sub]);
            if (rows[0]) await saveProviderProfile(d.pool, rows[0].id, profile);
          }
          if (!uid && email) {
            const existing: any = await adapter.findUserByEmail(email);
            if (existing?.user) {
              if (!verified) throw badRequest("NEED_CONFIRMATION", "An account already exists with the same email address but different sign-in credentials.");
              uid = existing.user.id as string;
              if (!existing.user.emailVerified) {
                // The provider proved the address the account never did: whoever set its password may not own it.
                await d.pool.query(`delete from account where "userId" = $1 and "providerId" in ('credential', 'emailLink')`, [uid]);
                await d.pool.query(`delete from session where "userId" = $1`, [uid]);
                await d.pool.query(`update "user" set "emailVerified" = true, "updatedAt" = now() where id = $1`, [uid]);
              }
              // The provider's profile replaces the account's, or clears what the provider does not give.
              await d.pool.query(`update "user" set name = $2, image = $3, "updatedAt" = now() where id = $1`, [uid, profile.displayName, profile.photoURL || null]);
              await addIdentity(uid);
            }
          }
          if (!uid) {
            const now = new Date();
            const id = generateFirebaseUid();
            const user: any = await adapter.createUser(
              {
                id,
                email: email ?? placeholderEmail(id),
                emailVerified: verified,
                name: profile.displayName,
                image: profile.photoURL || null,
                createdAt: now,
                updatedAt: now,
              } as any,
              { method: "emulator-idp" } as any
            );
            if (!user) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create the user" });
            uid = user.id as string;
            isNewUser = true;
            await addIdentity(uid);
          }
          const user: any = await adapter.findUserById(uid);
          if (user?.disabled) throw new APIError("FORBIDDEN", { code: "USER_DISABLED", message: "The user account has been disabled." });
          const session = await adapter.createSession(uid, false, { signInProvider: fbProvider } as any);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "failed to create session" });
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ token: session.token, user: d.publicUser(user), isNewUser });
        }
      ),
    },
  } as const;
}
