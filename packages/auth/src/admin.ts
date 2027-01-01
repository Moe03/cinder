/**
 * Covers the `firebase-admin/auth` user management API:
 *   getAuth() / auth() -> { createUser, getUser, getUserByEmail, getUserByPhoneNumber, getUserByProviderUid,
 *                           getUsers, listUsers, updateUser, deleteUser, deleteUsers, importUsers,
 *                           setCustomUserClaims, revokeRefreshTokens, createCustomToken, verifyIdToken,
 *                           createSessionCookie, verifySessionCookie, generatePasswordResetLink,
 *                           generateEmailVerificationLink, generateSignInWithEmailLink,
 *                           generateVerifyAndChangeEmailLink }
 * Talks to the Better Auth tables in Postgres directly (no HTTP hop), so a backend needs only the database URL and
 * the shared secret. Errors carry Firebase codes (`auth/user-not-found`, ...).
 *
 * One deliberate difference: `verifyIdToken(token)` also checks revocation and disabled users by default (one
 * indexed query), unlike firebase-admin. Pass `checkRevoked: false` in the config, or as the second argument, to
 * get firebase-admin's behaviour.
 */
import { createHash } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { createLocalJWKSet, jwtVerify, SignJWT, errors as joseErrors, type JSONWebKeySet, type JWK } from "jose";
import { createJwksVerifier, ID_TOKEN_ALGORITHMS, IdTokenError, JwksUnavailableError, type IdTokenVerifier } from "./jwks-verify.ts";
import { Pool, type PoolClient } from "pg";
import {
  AdminAuthError,
  assertValidClaims,
  customTokenKey,
  fromFirebaseProviderId,
  generateFirebaseUid,
  isPlaceholderEmail,
  parseClaims,
  placeholderEmail,
  signCustomToken,
} from "./shared.ts";
import { DEFAULT_PROJECT_ID } from "./shared-constants.ts";

export { AdminAuthError } from "./shared.ts";
import { remoteAuthFromEnv } from "./admin-rpc.ts";
import { auditAdminAuth, type AuditLogger } from "./audit.ts";
import {
  buildActionLink,
  buildEmailSignInLink,
  createEmailChangeCode,
  createEmailSignInCode,
  createEmailVerificationCode,
  createPasswordResetCode,
} from "./action-codes.ts";
import { outboxEventSink, type AuthEventSink } from "./events.ts";
import { sessionMeetsSecondFactor } from "./mfa-gate.ts";
import { packFirebaseHashWithParams, packStandardScrypt } from "./firebase-scrypt.ts";
import { MFA_FACTOR_TABLE, saveProviderProfile, toUserRecords, type UserRecord } from "./user-record.ts";

export type { MultiFactorInfo, UserInfo, UserMetadata, UserRecord } from "./user-record.ts";

export interface AdminAuthConfig {
  /** Env CINDER_AUTH_DATABASE_URL, then DATABASE_URL. */
  pool?: Pool;
  databaseUrl?: string;
  /** Env BETTER_AUTH_SECRET (used to derive the custom token key when CINDER_AUTH_CUSTOM_TOKEN_SECRET is unset). */
  secret?: string;
  customTokenSecret?: string;
  /** Must match the server: env CINDER_AUTH_ISSUER (default BETTER_AUTH_URL) and CINDER_AUTH_PROJECT_ID. */
  issuer?: string;
  audience?: string;
  /**
   * Verify ID tokens with the auth server's public keys over HTTP (https://<auth>/api/auth/jwks) instead of the
   * `jwks` table in `pool`. Env CINDER_AUTH_JWKS_URL. Default unset.
   */
  jwksUrl?: string;
  /**
   * What `verifyIdToken(token)` does when the second argument is left out. Default true: revoked sessions, tokens
   * issued before revokeRefreshTokens(), disabled and deleted users are refused. false: firebase-admin's behaviour.
   */
  checkRevoked?: boolean;
  /** Audit events for admin changes (see audit.ts). Default: the process-wide logger from setAuditLogger(). */
  audit?: AuditLogger | null;
  /**
   * Auth events (auth.user.created, auth.user.deleted), delivered inside the change's transaction (events.ts).
   * Default: the `cinder_events` outbox of this database. null: no events.
   */
  onEvent?: AuthEventSink | null;
  /**
   * Page that handles action links (generatePasswordResetLink etc.): env CINDER_AUTH_EMAIL_ACTION_URL, else the
   * continue URL, else the BETTER_AUTH_URL origin. Same setting as the server's `emailActionUrl`.
   */
  emailActionUrl?: string;
  /**
   * Development only, for the Firebase Auth emulator's clients and test suites: unsigned ID tokens (`alg: none`, what
   * the Auth emulator issues and firebase-admin accepts with FIREBASE_AUTH_EMULATOR_HOST) pass verifyIdToken when
   * their issuer, audience and expiry are right, and session cookies are minted and verified unsigned, like the
   * emulator's. Anyone can forge such tokens: never turn this on where real users sign in.
   * Refused when NODE_ENV is production. Default false.
   */
  emulator?: boolean;
}

/** A second factor in createUser / updateUser / importUsers (firebase-admin accepts phone factors there). */
export interface CreateMultiFactorInfoRequest {
  uid?: string;
  /** "phone"; or "totp" with the uid of an enrolled TOTP factor, to keep it. */
  factorId: "phone" | "totp";
  phoneNumber: string;
  displayName?: string;
  enrollmentTime?: string;
}

export interface CreateRequest {
  uid?: string;
  email?: string | null;
  emailVerified?: boolean;
  password?: string;
  displayName?: string | null;
  photoURL?: string | null;
  phoneNumber?: string | null;
  disabled?: boolean;
  multiFactor?: { enrolledFactors: CreateMultiFactorInfoRequest[] | null };
}
export type UpdateRequest = Omit<CreateRequest, "uid"> & {
  providersToUnlink?: string[];
  providerToLink?: { providerId: string; uid: string; displayName?: string; email?: string; photoURL?: string; phoneNumber?: string };
};

export type UserIdentifier = { uid: string } | { email: string } | { phoneNumber: string } | { providerId: string; providerUid: string };

export interface GetUsersResult {
  users: UserRecord[];
  notFound: UserIdentifier[];
}

export interface ListUsersResult {
  users: UserRecord[];
  pageToken?: string;
}

export interface FirebaseArrayIndexError {
  index: number;
  error: AdminAuthError;
}

export interface DeleteUsersResult {
  successCount: number;
  failureCount: number;
  errors: FirebaseArrayIndexError[];
}

export type UserImportResult = DeleteUsersResult;

type Bytes = Buffer | Uint8Array | { type: "Buffer"; data: number[] };

export interface UserImportRecord {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  phoneNumber?: string;
  photoURL?: string;
  disabled?: boolean;
  metadata?: { creationTime?: string; lastSignInTime?: string };
  providerData?: { uid: string; providerId: string; email?: string; displayName?: string; photoURL?: string; phoneNumber?: string }[];
  customClaims?: Record<string, unknown>;
  passwordHash?: Bytes;
  passwordSalt?: Bytes;
  tenantId?: string;
  multiFactor?: { enrolledFactors: CreateMultiFactorInfoRequest[] };
}

export interface UserImportOptions {
  hash: {
    algorithm: string;
    key?: Bytes;
    saltSeparator?: Bytes;
    rounds?: number;
    memoryCost?: number;
    parallelization?: number;
    blockSize?: number;
    derivedKeyLength?: number;
  };
}

export interface ActionCodeSettings {
  url: string;
  handleCodeInApp?: boolean;
  iOS?: { bundleId: string };
  android?: { packageName: string; installApp?: boolean; minimumVersion?: string };
  dynamicLinkDomain?: string;
  linkDomain?: string;
}

export interface SessionCookieOptions {
  /** Milliseconds, 5 minutes to 14 days. */
  expiresIn: number;
}

export interface DecodedIdToken {
  uid: string;
  sub: string;
  aud: string;
  iss: string;
  iat: number;
  exp: number;
  auth_time: number;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  phone_number?: string;
  firebase: { identities: Record<string, unknown>; sign_in_provider: string; sign_in_second_factor?: string; second_factor_identifier?: string };
  [claim: string]: unknown;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+[1-9]\d{1,14}$/;
const JWKS_CACHE_MS = 5 * 60 * 1000;
const MIN_SESSION_COOKIE_MS = 5 * 60 * 1000;
const MAX_SESSION_COOKIE_MS = 14 * 24 * 60 * 60 * 1000;
const NOT_FOUND = "There is no user record corresponding to the provided identifier.";

const EMULATOR_SESSION_ISSUER = "https://session.firebase.google.com/";

/** An unsigned JWT (`alg: none`, empty signature), the Auth emulator's token format. */
export function unsignedJwt(payload: Record<string, unknown>): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(payload)}.`;
}

/** Whether a token's header says `alg: none`. */
function unsignedHeader(token: string): boolean {
  try {
    return JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8"))?.alg === "none";
  } catch {
    return false;
  }
}

/** The claims of an unsigned (emulator) JWT whose issuer, audience and expiry are right. */
function verifyUnsigned(token: string, issuer: string, audience: string): Record<string, any> {
  const parts = token.split(".");
  let payload: any = null;
  try {
    payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
  } catch {}
  if (parts.length !== 3 || parts[2] !== "" || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new joseErrors.JWTInvalid("malformed unsigned token");
  }
  if (payload.iss !== issuer) throw new joseErrors.JWTClaimValidationFailed("unexpected iss", payload, "iss", "check_failed");
  if (payload.aud !== audience) throw new joseErrors.JWTClaimValidationFailed("unexpected aud", payload, "aud", "check_failed");
  if (typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) throw new joseErrors.JWTExpired("expired", payload);
  return payload;
}

const notFound = () => new AdminAuthError("auth/user-not-found", NOT_FOUND);

function assertUid(uid: unknown): asserts uid is string {
  if (typeof uid !== "string" || !uid || uid.length > 128) {
    throw new AdminAuthError("auth/invalid-uid", "The uid must be a non-empty string with at most 128 characters.");
  }
}

function toBuffer(v: Bytes | undefined | null): Buffer | null {
  if (v == null) return null;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "object" && (v as any).type === "Buffer" && Array.isArray((v as any).data)) return Buffer.from((v as any).data);
  if (typeof v === "string") return Buffer.from(v, "base64");
  throw new AdminAuthError("auth/invalid-argument", "Expected a Buffer.");
}

export class Auth {
  private readonly pool: Pool;
  private readonly keyFn: () => Uint8Array;
  private keyCache: Uint8Array | null = null;
  private readonly issuer: string;
  private readonly audience: string;
  private jwks: { set: ReturnType<typeof createLocalJWKSet>; kids: Set<string>; at: number } | null = null;
  private readonly remoteKeys: IdTokenVerifier | null;
  private readonly defaultCheckRevoked: boolean;
  private readonly audit: AuditLogger | null | undefined;
  private readonly secret: string | undefined;
  private readonly onEvent: AuthEventSink | null;
  private readonly emailActionUrl: string | null;
  private readonly appOrigin: string;
  /** Unsigned emulator tokens accepted (AdminAuthConfig.emulator). */
  readonly emulator: boolean;

  constructor(config: AdminAuthConfig = {}) {
    const env = process.env;
    this.pool =
      config.pool ??
      new Pool({ connectionString: config.databaseUrl ?? env.CINDER_AUTH_DATABASE_URL ?? env.DATABASE_URL, max: 5 });
    const secret = config.secret ?? env.BETTER_AUTH_SECRET;
    // Resolved on first use so read-only callers do not need the secret.
    this.keyFn = () => (this.keyCache ??= customTokenKey({ ...env, BETTER_AUTH_SECRET: secret }, config.customTokenSecret));
    this.issuer = config.issuer ?? env.CINDER_AUTH_ISSUER ?? env.BETTER_AUTH_URL ?? "http://localhost:3000";
    this.audience = config.audience ?? env.CINDER_AUTH_PROJECT_ID ?? DEFAULT_PROJECT_ID;
    const jwksUrl = config.jwksUrl ?? env.CINDER_AUTH_JWKS_URL;
    this.remoteKeys = jwksUrl ? createJwksVerifier({ jwksUrl, issuer: this.issuer, audience: this.audience }) : null;
    this.defaultCheckRevoked = config.checkRevoked ?? true;
    this.audit = config.audit;
    this.secret = secret;
    // Default: the cinder_events outbox of this database (a no-op until installEventsSchema ran there).
    this.onEvent = config.onEvent === undefined ? outboxEventSink(this.pool) : config.onEvent;
    this.emailActionUrl = config.emailActionUrl ?? env.CINDER_AUTH_EMAIL_ACTION_URL ?? null;
    this.appOrigin = new URL(env.BETTER_AUTH_URL ?? this.issuer).origin;
    this.emulator = config.emulator === true;
    if (this.emulator && env.NODE_ENV === "production") {
      throw new Error("cinder auth: emulator mode accepts unsigned ID tokens and is refused with NODE_ENV=production");
    }
  }

  private requireSecret(what: string): string {
    if (!this.secret || this.secret.length < 32) {
      throw new AdminAuthError("auth/internal-error", `${what} needs the auth secret (BETTER_AUTH_SECRET, or secret in the config).`);
    }
    return this.secret;
  }

  // ------------------------------------------------------------------ users

  async getUser(uid: string): Promise<UserRecord> {
    assertUid(uid);
    const { rows } = await this.pool.query(`select * from "user" where id = $1`, [uid]);
    if (!rows[0]) throw notFound();
    return this.toUserRecord(rows[0]);
  }

  async getUserByEmail(email: string): Promise<UserRecord> {
    if (typeof email !== "string" || !EMAIL_RE.test(email)) {
      throw new AdminAuthError("auth/invalid-email", "The email address is improperly formatted.");
    }
    const { rows } = await this.pool.query(`select * from "user" where email = $1`, [email.toLowerCase()]);
    if (!rows[0]) throw notFound();
    return this.toUserRecord(rows[0]);
  }

  async getUserByPhoneNumber(phoneNumber: string): Promise<UserRecord> {
    if (typeof phoneNumber !== "string" || !PHONE_RE.test(phoneNumber)) {
      throw new AdminAuthError("auth/invalid-phone-number", "The phone number must be a non-empty E.164 standard compliant identifier string.");
    }
    const { rows } = await this.pool.query(`select * from "user" where "phoneNumber" = $1 order by "createdAt" limit 1`, [phoneNumber]);
    if (!rows[0]) throw notFound();
    return this.toUserRecord(rows[0]);
  }

  /** The user linked to this provider account (`google.com` + Google sub, ...); phone and email by their value. */
  async getUserByProviderUid(providerId: string, uid: string): Promise<UserRecord> {
    if (typeof providerId !== "string" || !providerId) throw new AdminAuthError("auth/invalid-provider-id", "The providerId must be a valid supported provider identifier string.");
    if (typeof uid !== "string" || !uid) throw new AdminAuthError("auth/invalid-uid", "The uid must be a non-empty string.");
    if (providerId === "phone") return this.getUserByPhoneNumber(uid);
    if (providerId === "email" || providerId === "password") return this.getUserByEmail(uid);
    const { rows } = await this.pool.query(
      `select u.* from "user" u join account a on a."userId" = u.id where a."providerId" = $1 and a."accountId" = $2 limit 1`,
      [fromFirebaseProviderId(providerId), uid]
    );
    if (!rows[0]) throw notFound();
    return this.toUserRecord(rows[0]);
  }

  /** Up to 100 users by uid, email, phone number or provider account, in one round of queries. */
  async getUsers(identifiers: UserIdentifier[]): Promise<GetUsersResult> {
    if (!Array.isArray(identifiers)) throw new AdminAuthError("auth/argument-error", "identifiers parameter must be an array");
    if (identifiers.length > 100) throw new AdminAuthError("auth/maximum-user-count-exceeded", "`identifiers` parameter must have <= 100 entries.");
    const uids: string[] = [];
    const emails: string[] = [];
    const phones: string[] = [];
    const providers: { providerId: string; accountId: string }[] = [];
    for (const id of identifiers) {
      const x = id as any;
      if (x && "uid" in x) {
        assertUid(x.uid);
        uids.push(x.uid);
      } else if (x && "email" in x) {
        if (typeof x.email !== "string" || !EMAIL_RE.test(x.email)) throw new AdminAuthError("auth/invalid-email", "The email address is improperly formatted.");
        emails.push(x.email.toLowerCase());
      } else if (x && "phoneNumber" in x) {
        if (typeof x.phoneNumber !== "string" || !PHONE_RE.test(x.phoneNumber)) throw new AdminAuthError("auth/invalid-phone-number", "The phone number must be E.164.");
        phones.push(x.phoneNumber);
      } else if (x && "providerId" in x && "providerUid" in x) {
        if (x.providerId === "phone") phones.push(String(x.providerUid));
        else if (x.providerId === "email" || x.providerId === "password") emails.push(String(x.providerUid).toLowerCase());
        else providers.push({ providerId: fromFirebaseProviderId(String(x.providerId)), accountId: String(x.providerUid) });
      } else {
        throw new AdminAuthError("auth/argument-error", "Unrecognized identifier: " + JSON.stringify(id));
      }
    }
    const { rows } = await this.pool.query(
      `select distinct u.* from "user" u
        where u.id = any($1) or u.email = any($2) or u."phoneNumber" = any($3)
           or exists (select 1 from account a, unnest($4::text[], $5::text[]) as p(pid, aid)
                       where a."userId" = u.id and a."providerId" = p.pid and a."accountId" = p.aid)`,
      [uids, emails, phones, providers.map((p) => p.providerId), providers.map((p) => p.accountId)]
    );
    const users = await toUserRecords(this.pool, rows);
    const { rows: links } = providers.length
      ? await this.pool.query(`select "userId", "providerId", "accountId" from account where "providerId" = any($1) and "accountId" = any($2)`, [
          providers.map((p) => p.providerId),
          providers.map((p) => p.accountId),
        ])
      : { rows: [] as any[] };
    const found = (id: any) => {
      if ("uid" in id) return users.some((u) => u.uid === id.uid);
      if ("email" in id) return users.some((u) => u.email === String(id.email).toLowerCase());
      if ("phoneNumber" in id) return users.some((u) => u.phoneNumber === id.phoneNumber);
      if (id.providerId === "phone") return users.some((u) => u.phoneNumber === id.providerUid);
      if (id.providerId === "email" || id.providerId === "password") return users.some((u) => u.email === String(id.providerUid).toLowerCase());
      return links.some((l) => l.providerId === fromFirebaseProviderId(id.providerId) && l.accountId === String(id.providerUid));
    };
    return { users, notFound: identifiers.filter((id) => !found(id)) };
  }

  /**
   * One page of users in uid order. `pageToken` comes from the previous page; none on the last page. Stable under
   * concurrent sign-ups: a page continues after the last uid of the previous one.
   */
  async listUsers(maxResults = 1000, pageToken?: string): Promise<ListUsersResult> {
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 1000) {
      throw new AdminAuthError("auth/argument-error", "Required \"maxResults\" must be a positive integer that does not exceed 1000.");
    }
    // Firebase's page token is the uid of the last user of the previous page (users come in uid order), so the uid
    // of any user works as a starting point.
    if (pageToken !== undefined && pageToken !== null && (typeof pageToken !== "string" || !pageToken || pageToken.length > 128)) {
      throw new AdminAuthError("auth/invalid-page-token", "The page token must be a valid non-empty string.");
    }
    const after = pageToken ?? null;
    const { rows } = await this.pool.query(
      `select * from "user" where ($1::text is null or id collate "C" > $1) order by id collate "C" limit $2`,
      [after, maxResults]
    );
    const users = await toUserRecords(this.pool, rows);
    const last = rows.at(-1);
    // As in Firebase: a full page has a page token, even when no user follows (the next page is then empty).
    return rows.length === maxResults && last ? { users, pageToken: String(last.id) } : { users };
  }

  async createUser(properties: CreateRequest = {}): Promise<UserRecord> {
    validateProperties(properties, true);
    const uid = properties.uid ?? generateFirebaseUid();
    if (typeof uid !== "string" || !uid || uid.length > 128) {
      throw new AdminAuthError("auth/invalid-uid", "The uid must be a non-empty string with at most 128 characters.");
    }
    const email = properties.email ? properties.email.toLowerCase() : null;
    const factors = properties.multiFactor?.enrolledFactors ?? [];
    validateFactors(factors);
    await this.tx(async (db) => {
      const exists = await db.query(`select id, email from "user" where id = $1 or ($2::text is not null and email = $2)`, [uid, email]);
      if (exists.rows.some((r) => r.id === uid)) throw new AdminAuthError("auth/uid-already-exists", "The user with the provided uid already exists.");
      if (exists.rows.length) throw new AdminAuthError("auth/email-already-exists", "The email address is already in use by another account.");
      if (properties.phoneNumber) await assertPhoneFree(db, properties.phoneNumber, uid);
      const now = new Date();
      await db.query(
        `insert into "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt", "phoneNumber", disabled, "twoFactorEnabled")
         values ($1, $2, $3, $4, $5, $6, $6, $7, $8, false)`,
        [
          uid,
          properties.displayName ?? "",
          email ?? placeholderEmail(uid),
          !!properties.emailVerified,
          properties.photoURL ?? null,
          now,
          properties.phoneNumber ?? null,
          !!properties.disabled,
        ]
      );
      if (properties.password !== undefined) await this.setPassword(db, uid, properties.password);
      if (factors.length) await replaceFactors(db, uid, factors);
      await this.emit(db, "auth.user.created", uid);
    }).catch(mapPgError);
    auditAdminAuth(this.audit, "auth.admin_user_create", uid, { password: properties.password !== undefined, disabled: !!properties.disabled });
    return this.getUser(uid);
  }

  async updateUser(uid: string, properties: UpdateRequest): Promise<UserRecord> {
    validateProperties(properties, false);
    const before = await this.getUser(uid);
    const factors = properties.multiFactor ? (properties.multiFactor.enrolledFactors ?? []) : null;
    if (factors) validateFactors(factors);
    const unlink = properties.providersToUnlink ?? [];
    if (!Array.isArray(unlink) || unlink.some((p) => typeof p !== "string" || !p)) {
      throw new AdminAuthError("auth/argument-error", "providersToUnlink must be an array of provider ids.");
    }
    const link = properties.providerToLink;
    if (link && (typeof link.providerId !== "string" || !link.providerId || typeof link.uid !== "string" || !link.uid)) {
      throw new AdminAuthError("auth/invalid-provider-uid", "providerToLink needs providerId and uid.");
    }
    const sets: string[] = [];
    const vals: unknown[] = [uid];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (properties.email !== undefined) {
      if (properties.email === null) throw new AdminAuthError("auth/invalid-email", "The email address cannot be deleted.");
      set("email", properties.email.toLowerCase());
    }
    if (properties.emailVerified !== undefined) set(`"emailVerified"`, !!properties.emailVerified);
    if (properties.displayName !== undefined) set("name", properties.displayName ?? "");
    if (properties.photoURL !== undefined) set("image", properties.photoURL);
    const clearPhone = unlink.includes("phone");
    if (properties.phoneNumber !== undefined) set(`"phoneNumber"`, properties.phoneNumber);
    else if (clearPhone) set(`"phoneNumber"`, null);
    if (properties.disabled !== undefined) set("disabled", !!properties.disabled);
    if (properties.email && before.email !== properties.email.toLowerCase()) set(`"isAnonymous"`, false);
    await this.tx(async (db) => {
      if (properties.phoneNumber) await assertPhoneFree(db, properties.phoneNumber, uid);
      if (sets.length) {
        sets.push(`"updatedAt" = now()`);
        await db.query(`update "user" set ${sets.join(", ")} where id = $1`, vals);
      }
      if (properties.password !== undefined) await this.setPassword(db, uid, properties.password);
      // As in Firebase, a new password or address ends every session: whoever knew the old one is signed out.
      if (properties.password !== undefined || (properties.email !== undefined && (properties.email ?? "").toLowerCase() !== (before.email ?? "").toLowerCase())) await this.endSessions(db, uid);
      else if (properties.disabled) await db.query(`delete from session where "userId" = $1`, [uid]);
      for (const p of unlink) {
        if (p === "phone") continue;
        await db.query(`delete from account where "userId" = $1 and "providerId" = $2`, [uid, p === "password" ? "credential" : fromFirebaseProviderId(p)]);
      }
      if (link) {
        if (link.providerId === "phone" || link.providerId === "password" || link.providerId === "email") {
          throw new AdminAuthError("auth/invalid-provider-id", "providerToLink takes a federated provider; set phoneNumber or email instead.");
        }
        const pid = fromFirebaseProviderId(link.providerId);
        const owner = await db.query(`select id, "userId" from account where "providerId" = $1 and "accountId" = $2`, [pid, link.uid]);
        if (owner.rows[0] && owner.rows[0].userId !== uid) throw new AdminAuthError("auth/uid-already-exists", "The provider account is already linked to another user.");
        let accountRowId: string = owner.rows[0]?.id;
        if (!owner.rowCount) {
          await db.query(`delete from account where "userId" = $1 and "providerId" = $2`, [uid, pid]);
          accountRowId = crypto.randomUUID();
          await db.query(`insert into account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, $3, $4, now(), now())`, [
            accountRowId,
            link.uid,
            pid,
            uid,
          ]);
        }
        // The identity's own profile (firebase-admin UserProvider: displayName, email, photoURL, phoneNumber).
        await saveProviderProfile(db, accountRowId, link);
      }
      if (factors) await replaceFactors(db, uid, factors);
    }).catch((e) => {
      if (e?.code === "23505") throw duplicateRow(e);
      throw e;
    });
    // Field names only, never values (a new password is never logged).
    auditAdminAuth(this.audit, properties.password !== undefined ? "auth.admin_password_change" : "auth.admin_user_update", uid, {
      fields: Object.keys(properties).filter((k) => (properties as any)[k] !== undefined),
      ...(properties.disabled !== undefined ? { disabled: !!properties.disabled } : {}),
    });
    return this.getUser(uid);
  }

  async deleteUser(uid: string): Promise<void> {
    await this.getUser(uid);
    await this.tx((db) => this.deleteRows(db, [uid]));
    auditAdminAuth(this.audit, "auth.admin_user_delete", uid);
  }

  /** Deletes up to 1000 users. A uid without a user counts as deleted, as in firebase-admin. */
  async deleteUsers(uids: string[]): Promise<DeleteUsersResult> {
    if (!Array.isArray(uids)) throw new AdminAuthError("auth/argument-error", "uids must be an array");
    if (uids.length > 1000) throw new AdminAuthError("auth/maximum-user-count-exceeded", "`uids` parameter must have <= 1000 entries.");
    const errors: FirebaseArrayIndexError[] = [];
    const valid: string[] = [];
    uids.forEach((uid, index) => {
      try {
        assertUid(uid);
        valid.push(uid);
      } catch (e) {
        errors.push({ index, error: e as AdminAuthError });
      }
    });
    const deleted = valid.length ? await this.tx((db) => this.deleteRows(db, [...new Set(valid)])) : [];
    for (const uid of deleted) auditAdminAuth(this.audit, "auth.admin_user_delete", uid);
    return { successCount: uids.length - errors.length, failureCount: errors.length, errors };
  }

  private async deleteRows(db: PoolClient, uids: string[]): Promise<string[]> {
    const { rows } = await db.query(`select * from "user" where id = any($1) for update`, [uids]);
    if (!rows.length) return [];
    const ids = rows.map((r: any) => r.id);
    const records = this.onEvent ? await toUserRecords(db, rows) : [];
    for (const table of ["session", "account", `"twoFactor"`]) await db.query(`delete from ${table} where "userId" = any($1)`, [ids]);
    await db.query(`delete from ${MFA_FACTOR_TABLE} where user_id = any($1)`, [ids]).catch(ignoreMissingTable);
    await db.query(`delete from "user" where id = any($1)`, [ids]);
    for (const r of records) await this.onEvent!({ kind: "auth.user.deleted", subject: r.uid, data: r.toJSON() as Record<string, unknown> }, db);
    return ids;
  }

  private async emit(db: PoolClient, kind: "auth.user.created" | "auth.user.deleted", uid: string) {
    if (!this.onEvent) return;
    const { rows } = await db.query(`select * from "user" where id = $1`, [uid]);
    const [rec] = await toUserRecords(db, rows);
    if (rec) await this.onEvent({ kind, subject: uid, data: rec.toJSON() as Record<string, unknown> }, db);
  }

  // ------------------------------------------------------------------ import

  /**
   * firebase-admin importUsers: up to 1000 users, created or overwritten by uid, with password hashes (SCRYPT with
   * the project's Firebase hash parameters, or STANDARD_SCRYPT), provider links, custom claims and phone second
   * factors. Imported hashes are re-hashed with Cinder's own at the user's first sign-in.
   */
  async importUsers(users: UserImportRecord[], options?: UserImportOptions): Promise<UserImportResult> {
    if (!Array.isArray(users)) throw new AdminAuthError("auth/argument-error", "users must be an array");
    if (users.length > 1000) throw new AdminAuthError("auth/maximum-user-count-exceeded", "A maximum of 1000 users can be imported at once.");
    const needsHash = users.some((u) => u?.passwordHash != null);
    const packer = needsHash ? this.hashPacker(options) : null;
    const errors: FirebaseArrayIndexError[] = [];
    const prepared: { index: number; u: UserImportRecord }[] = [];
    users.forEach((u, index) => {
      try {
        validateImportUser(u);
        prepared.push({ index, u });
      } catch (e) {
        errors.push({ index, error: e instanceof AdminAuthError ? e : new AdminAuthError("auth/invalid-argument", String((e as Error)?.message ?? e)) });
      }
    });
    const imported: string[] = [];
    await this.tx(async (db) => {
      for (const { index, u } of prepared) {
        await db.query("savepoint u");
        try {
          const created = await this.importOne(db, u, packer);
          await db.query("release savepoint u");
          imported.push(u.uid);
          if (created) await this.emit(db, "auth.user.created", u.uid);
        } catch (e: any) {
          await db.query("rollback to savepoint u");
          const err =
            e instanceof AdminAuthError
              ? e
              : e?.code === "23505"
                ? duplicateRow(e)
                : new AdminAuthError("auth/internal-error", String(e?.message ?? e));
          errors.push({ index, error: err });
        }
      }
    });
    errors.sort((a, b) => a.index - b.index);
    auditAdminAuth(this.audit, "auth.admin_user_import", imported.length === 1 ? imported[0]! : null, { count: imported.length, failed: errors.length });
    return { successCount: users.length - errors.length, failureCount: errors.length, errors };
  }

  private hashPacker(options: UserImportOptions | undefined): (hash: Buffer, salt: Buffer | null) => string {
    const h = options?.hash;
    if (!h || typeof h.algorithm !== "string") throw new AdminAuthError("auth/missing-hash-algorithm", "Importing users with password hashes requires that the hashing algorithm and its parameters be provided.");
    const bad = (msg: string) => new AdminAuthError("auth/invalid-hash-algorithm", msg);
    switch (h.algorithm) {
      case "SCRYPT": {
        const key = toBuffer(h.key);
        if (!key?.length) throw new AdminAuthError("auth/invalid-hash-key", "A non-empty key is required for SCRYPT.");
        if (!Number.isInteger(h.rounds) || h.rounds! < 1 || h.rounds! > 8) throw new AdminAuthError("auth/invalid-hash-rounds", "A valid number of rounds (1 to 8) is required for SCRYPT.");
        if (!Number.isInteger(h.memoryCost) || h.memoryCost! < 1 || h.memoryCost! > 14) throw new AdminAuthError("auth/invalid-hash-memory-cost", "A valid memoryCost (1 to 14) is required for SCRYPT.");
        const secret = this.requireSecret("importUsers with SCRYPT");
        const params = { signerKey: key.toString("base64"), saltSeparator: (toBuffer(h.saltSeparator) ?? Buffer.alloc(0)).toString("base64"), rounds: h.rounds!, memCost: h.memoryCost! };
        return (hash, salt) => packFirebaseHashWithParams(hash.toString("base64"), (salt ?? Buffer.alloc(0)).toString("base64"), params, secret);
      }
      case "STANDARD_SCRYPT": {
        const p = { memoryCost: h.memoryCost!, blockSize: h.blockSize!, parallelization: h.parallelization!, derivedKeyLength: h.derivedKeyLength! };
        if (!Number.isInteger(p.memoryCost) || p.memoryCost < 2 || (p.memoryCost & (p.memoryCost - 1)) !== 0) throw new AdminAuthError("auth/invalid-hash-memory-cost", "STANDARD_SCRYPT needs memoryCost, a power of two.");
        if (!Number.isInteger(p.blockSize) || p.blockSize < 1) throw new AdminAuthError("auth/invalid-hash-block-size", "STANDARD_SCRYPT needs a positive blockSize.");
        if (!Number.isInteger(p.parallelization) || p.parallelization < 1) throw new AdminAuthError("auth/invalid-hash-parallelization", "STANDARD_SCRYPT needs a positive parallelization.");
        if (!Number.isInteger(p.derivedKeyLength) || p.derivedKeyLength < 1) throw new AdminAuthError("auth/invalid-hash-derived-key-length", "STANDARD_SCRYPT needs a positive derivedKeyLength.");
        return (hash, salt) => packStandardScrypt(hash.toString("base64"), (salt ?? Buffer.alloc(0)).toString("base64"), p);
      }
      default:
        throw bad(`The hash algorithm ${h.algorithm} is not supported by Cinder (SCRYPT and STANDARD_SCRYPT are). Users can reset their password, or import without passwordHash.`);
    }
  }

  /** Creates or overwrites one imported user. Returns whether the user is new. */
  private async importOne(db: PoolClient, u: UserImportRecord, packer: ((hash: Buffer, salt: Buffer | null) => string) | null): Promise<boolean> {
    const email = u.email ? u.email.toLowerCase() : null;
    const existing = await db.query(`select id, email from "user" where id = $1 for update`, [u.uid]);
    if (email) {
      const other = await db.query(`select 1 from "user" where email = $1 and id <> $2`, [email, u.uid]);
      if (other.rowCount) throw new AdminAuthError("auth/email-already-exists", "The email address is already in use by another account.");
    }
    if (u.phoneNumber) await assertPhoneFree(db, u.phoneNumber, u.uid);
    const created = u.metadata?.creationTime ? new Date(u.metadata.creationTime) : new Date();
    const lastSignIn = u.metadata?.lastSignInTime ? new Date(u.metadata.lastSignInTime) : null;
    const claims = u.customClaims && Object.keys(u.customClaims).length ? JSON.stringify(u.customClaims) : null;
    const factors = u.multiFactor?.enrolledFactors ?? [];
    const values = [
      u.uid,
      u.displayName ?? "",
      email ?? (existing.rows[0] && isPlaceholderEmail(existing.rows[0].email) ? existing.rows[0].email : placeholderEmail(u.uid)),
      !!u.emailVerified,
      u.photoURL ?? null,
      created,
      u.phoneNumber ?? null,
      !!u.disabled,
      claims,
      lastSignIn,
      factors.length > 0,
    ];
    if (existing.rowCount) {
      await db.query(
        `update "user" set name = $2, email = $3, "emailVerified" = $4, image = $5, "createdAt" = $6, "phoneNumber" = $7, disabled = $8,
           "customClaims" = $9, "lastSignInAt" = $10, "twoFactorEnabled" = $11, "isAnonymous" = false, "updatedAt" = now() where id = $1`,
        values
      );
      await db.query(`delete from account where "userId" = $1 and "providerId" <> 'credential'`, [u.uid]);
    } else {
      await db.query(
        `insert into "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt", "phoneNumber", disabled, "customClaims", "lastSignInAt", "twoFactorEnabled")
         values ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10, $11)`,
        values
      );
    }
    const hash = toBuffer(u.passwordHash);
    if (hash && packer) {
      const packed = packer(hash, toBuffer(u.passwordSalt));
      const upd = await db.query(`update account set password = $2, "updatedAt" = now() where "userId" = $1 and "providerId" = 'credential'`, [u.uid, packed]);
      if (!upd.rowCount) {
        await db.query(
          `insert into account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt") values ($1, $2, 'credential', $2, $3, $4, now())`,
          [crypto.randomUUID(), u.uid, packed, created]
        );
      }
    }
    let order = 0;
    for (const p of u.providerData ?? []) {
      if (p.providerId === "password" || p.providerId === "phone" || p.providerId === "email") continue;
      const pid = fromFirebaseProviderId(p.providerId);
      const owner = await db.query(`select id, "userId" from account where "providerId" = $1 and "accountId" = $2`, [pid, p.uid]);
      if (owner.rows[0] && owner.rows[0].userId !== u.uid) {
        throw new AdminAuthError("auth/uid-already-exists", `The ${p.providerId} account ${p.uid} is already linked to another user.`);
      }
      let accountRowId: string = owner.rows[0]?.id;
      if (!owner.rowCount) {
        accountRowId = crypto.randomUUID();
        // One millisecond apart, so providerData keeps the order it was imported in.
        await db.query(`insert into account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, now())`, [
          accountRowId,
          p.uid,
          pid,
          u.uid,
          new Date(created.getTime() + ++order),
        ]);
      }
      await saveProviderProfile(db, accountRowId, p);
    }
    await replaceFactors(db, u.uid, factors);
    return !existing.rowCount;
  }

  async setCustomUserClaims(uid: string, customUserClaims: Record<string, unknown> | null): Promise<void> {
    assertValidClaims(customUserClaims);
    await this.getUser(uid);
    // Like Firebase, clearing (null) leaves an empty claims object: the user record then reads customClaims {}.
    const value = JSON.stringify(customUserClaims ?? {});
    await this.pool.query(`update "user" set "customClaims" = $2, "updatedAt" = now() where id = $1`, [uid, value]);
    auditAdminAuth(this.audit, "auth.admin_claims_set", uid, { claimKeys: customUserClaims ? Object.keys(customUserClaims).slice(0, 20) : [] });
  }

  /** Ends every session of the user; ID tokens already issued fail `verifyIdToken(token, true)`. */
  async revokeRefreshTokens(uid: string): Promise<void> {
    await this.getUser(uid);
    await this.tx((db) => this.endSessions(db, uid));
    auditAdminAuth(this.audit, "auth.session_revoke", uid, { scope: "all_sessions" });
  }

  // ------------------------------------------------------------------ tokens

  async createCustomToken(uid: string, developerClaims?: object): Promise<string> {
    const token = await signCustomToken(this.keyFn(), uid, developerClaims as Record<string, unknown> | undefined);
    // Claim names only; the token itself is never logged.
    auditAdminAuth(this.audit, "auth.custom_token_issued", uid, { claimKeys: developerClaims ? Object.keys(developerClaims).slice(0, 20) : [] });
    return token;
  }

  async verifyIdToken(idToken: string, checkRevokedArg?: boolean): Promise<DecodedIdToken> {
    const checkRevoked = checkRevokedArg ?? this.defaultCheckRevoked;
    if (typeof idToken !== "string" || !idToken) {
      throw new AdminAuthError("auth/argument-error", "First argument to verifyIdToken() must be a Firebase ID token string.");
    }
    let payload: Record<string, any>;
    try {
      payload = await this.verifyJwt(idToken);
    } catch (e) {
      if (e instanceof AdminAuthError) throw e;
      if (e instanceof joseErrors.JWTExpired) {
        throw new AdminAuthError("auth/id-token-expired", "Firebase ID token has expired. Get a fresh ID token from your client app and try again.");
      }
      throw new AdminAuthError("auth/argument-error", "Firebase ID token has invalid signature or format.");
    }
    if (typeof payload.sub !== "string" || !payload.sub) {
      throw new AdminAuthError("auth/argument-error", 'Firebase ID token has no "sub" (subject) claim.');
    }
    if (checkRevoked) {
      const { rows } = await this.pool.query(`select disabled, "tokensValidAfter" from "user" where id = $1`, [payload.sub]);
      if (!rows[0]) throw new AdminAuthError("auth/user-not-found", "There is no user record corresponding to the provided identifier.");
      if (rows[0].disabled) throw new AdminAuthError("auth/user-disabled", "The user record is disabled.");
      const validAfter = rows[0].tokensValidAfter ? new Date(rows[0].tokensValidAfter).getTime() / 1000 : 0;
      if (payload.auth_time < validAfter) throw new AdminAuthError("auth/id-token-revoked", "The Firebase ID token has been revoked.");
      if (payload.sid) {
        const s = await this.pool.query(`select 1 from session where id = $1 and "expiresAt" > now()`, [payload.sid]);
        if (!s.rowCount) throw new AdminAuthError("auth/id-token-revoked", "The Firebase ID token has been revoked.");
      }
    }
    const { user_id: _userId, sid: _sid, ...rest } = payload;
    return { ...rest, uid: payload.sub } as DecodedIdToken;
  }

  // ------------------------------------------------------------------ session cookies

  /**
   * A session cookie from a fresh ID token (firebase-admin createSessionCookie). It lives `expiresIn` (5 minutes to
   * 14 days) and survives ID token refreshes; revokeRefreshTokens, disabling and deleting the user end it.
   */
  async createSessionCookie(idToken: string, sessionCookieOptions: SessionCookieOptions): Promise<string> {
    const expiresIn = sessionCookieOptions?.expiresIn;
    if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn < MIN_SESSION_COOKIE_MS || expiresIn > MAX_SESSION_COOKIE_MS) {
      throw new AdminAuthError("auth/invalid-session-cookie-duration", "The session cookie duration must be a valid number in milliseconds between 5 minutes and 2 weeks.");
    }
    const decoded = await this.verifyIdToken(idToken, true);
    // Every claim of the (now verified) ID token but its timing and issuer, user_id included, as Firebase's cookies.
    const raw = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, any>;
    // Backstop of the second-factor gate (mfa-gate.ts): no cookie for a session that skipped the user's second factor.
    if (typeof raw.sid === "string") {
      const [sr, ur] = await Promise.allSettled([
        this.pool.query(`select "signInProvider", "signInSecondFactor", "createdAt" from session where id = $1`, [raw.sid]),
        this.pool.query(`select id, "twoFactorEnabled" from "user" where id = $1`, [decoded.uid]),
      ]);
      if (sr.status === "rejected") throw sr.reason;
      if (ur.status === "rejected") throw ur.reason;
      const s = sr.value.rows[0];
      const u = ur.value.rows[0];
      if (s && u && !(await sessionMeetsSecondFactor(this.pool, u, s))) {
        throw new AdminAuthError("auth/invalid-id-token", "The ID token's session has not passed the user's second factor.");
      }
    }
    const { iat: _iat, exp: _exp, iss: _iss, aud: _aud, ...claims } = raw;
    const now = Math.floor(Date.now() / 1000);
    if (this.emulator) {
      // The Auth emulator's cookies: unsigned, issuer https://session.firebase.google.com/<project id>.
      const body = { ...claims, sub: decoded.sub, iss: EMULATOR_SESSION_ISSUER + this.audience, aud: this.audience, iat: now, exp: now + Math.floor(expiresIn / 1000) };
      return unsignedJwt(body);
    }
    const cookie = await new SignJWT({ ...claims, sub: decoded.sub })
      .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: "cinder-session-cookie-v1" })
      .setIssuer(this.sessionCookieIssuer())
      .setAudience(this.audience)
      .setIssuedAt(now)
      .setExpirationTime(now + Math.floor(expiresIn / 1000))
      .sign(this.sessionCookieKey());
    auditAdminAuth(this.audit, "auth.session_cookie_issued", decoded.sub, { expiresInSeconds: Math.floor(expiresIn / 1000) });
    return cookie;
  }

  /**
   * Verifies a session cookie. Revocation (revokeRefreshTokens), disabled and deleted users are checked by default
   * (`checkRevoked` in the config); pass false for firebase-admin's default of signature and expiry only.
   */
  async verifySessionCookie(sessionCookie: string, checkRevokedArg?: boolean): Promise<DecodedIdToken> {
    const checkRevoked = checkRevokedArg ?? this.defaultCheckRevoked;
    if (typeof sessionCookie !== "string" || !sessionCookie) {
      throw new AdminAuthError("auth/argument-error", "First argument to verifySessionCookie() must be a Firebase session cookie string.");
    }
    let payload: Record<string, any>;
    try {
      if (this.emulator && unsignedHeader(sessionCookie)) {
        payload = verifyUnsigned(sessionCookie, EMULATOR_SESSION_ISSUER + this.audience, this.audience);
      } else {
        ({ payload } = await jwtVerify(sessionCookie, this.sessionCookieKey(), {
          issuer: this.sessionCookieIssuer(),
          audience: this.audience,
          algorithms: ["HS256"],
        }));
      }
    } catch (e) {
      if (e instanceof joseErrors.JWTExpired) {
        throw new AdminAuthError("auth/session-cookie-expired", "The Firebase session cookie has expired.");
      }
      throw new AdminAuthError("auth/argument-error", "Firebase session cookie has invalid signature or format.");
    }
    if (typeof payload.sub !== "string" || !payload.sub) throw new AdminAuthError("auth/argument-error", 'Firebase session cookie has no "sub" (subject) claim.');
    if (checkRevoked) {
      const { rows } = await this.pool.query(`select disabled, "tokensValidAfter" from "user" where id = $1`, [payload.sub]);
      if (!rows[0]) throw notFound();
      if (rows[0].disabled) throw new AdminAuthError("auth/user-disabled", "The user record is disabled.");
      const validAfter = rows[0].tokensValidAfter ? new Date(rows[0].tokensValidAfter).getTime() / 1000 : 0;
      if (payload.auth_time < validAfter) throw new AdminAuthError("auth/session-cookie-revoked", "The Firebase session cookie has been revoked.");
    }
    const { sid: _sid, ...rest } = payload;
    return { ...rest, uid: payload.sub } as DecodedIdToken;
  }

  private sessionCookieKey(): Uint8Array {
    const secret = this.requireSecret("Session cookies");
    return new Uint8Array(createHash("sha256").update("cinder-session-cookie-v1\u0000" + secret).digest());
  }

  private sessionCookieIssuer(): string {
    return `${this.issuer.replace(/\/+$/, "")}/session-cookie`;
  }

  // ------------------------------------------------------------------ email action links

  /** A password reset link (firebase-admin generatePasswordResetLink). Sends nothing. */
  async generatePasswordResetLink(email: string, actionCodeSettings?: ActionCodeSettings): Promise<string> {
    const user = await this.userForLink(email);
    const code = await createPasswordResetCode(this.pool, user.id);
    auditAdminAuth(this.audit, "auth.admin_link_generated", user.id, { mode: "resetPassword" });
    return buildActionLink("resetPassword", code, settingsUrl(actionCodeSettings), this.linkOpts());
  }

  /** An email verification link (firebase-admin generateEmailVerificationLink). Sends nothing. */
  async generateEmailVerificationLink(email: string, actionCodeSettings?: ActionCodeSettings): Promise<string> {
    const user = await this.userForLink(email);
    const code = await createEmailVerificationCode(this.requireSecret("generateEmailVerificationLink"), user.email);
    auditAdminAuth(this.audit, "auth.admin_link_generated", user.id, { mode: "verifyEmail" });
    return buildActionLink("verifyEmail", code, settingsUrl(actionCodeSettings), this.linkOpts());
  }

  /** A link that moves the account to `newEmail` once opened (firebase-admin generateVerifyAndChangeEmailLink). */
  async generateVerifyAndChangeEmailLink(email: string, newEmail: string, actionCodeSettings?: ActionCodeSettings): Promise<string> {
    if (typeof newEmail !== "string" || !EMAIL_RE.test(newEmail)) throw new AdminAuthError("auth/invalid-email", "The new email address is improperly formatted.");
    const user = await this.userForLink(email);
    const taken = await this.pool.query(`select 1 from "user" where email = $1 and id <> $2`, [newEmail.toLowerCase(), user.id]);
    if (taken.rowCount) throw new AdminAuthError("auth/email-already-exists", "The email address is already in use by another account.");
    const code = await createEmailChangeCode(this.requireSecret("generateVerifyAndChangeEmailLink"), user.id, user.email, newEmail);
    auditAdminAuth(this.audit, "auth.admin_link_generated", user.id, { mode: "verifyAndChangeEmail" });
    return buildActionLink("verifyAndChangeEmail", code, settingsUrl(actionCodeSettings), this.linkOpts());
  }

  /**
   * An email sign-in link (firebase-admin generateSignInWithEmailLink): opened on `actionCodeSettings.url`, the page
   * calls signInWithEmailLink. The account is created on first use when the address has none, as in Firebase.
   * Like Firebase's backend, handleCodeInApp is not required here (only the web SDK's sendSignInLinkToEmail asks
   * for it): the link opens the continue URL either way.
   */
  async generateSignInWithEmailLink(email: string, actionCodeSettings: ActionCodeSettings): Promise<string> {
    if (typeof email !== "string" || !EMAIL_RE.test(email)) throw new AdminAuthError("auth/invalid-email", "The email address is improperly formatted.");
    const url = settingsUrl(actionCodeSettings);
    if (!url) throw new AdminAuthError("auth/missing-continue-uri", "A valid continue URL must be provided in the request.");
    const { rows } = await this.pool.query(`select id, disabled from "user" where email = $1`, [email.toLowerCase()]);
    if (rows[0]?.disabled) throw new AdminAuthError("auth/user-disabled", "The user record is disabled.");
    const code = await createEmailSignInCode(this.pool, email, { allowSignUp: !rows[0] });
    auditAdminAuth(this.audit, "auth.admin_link_generated", rows[0]?.id ?? "(new user)", { mode: "signIn" });
    return buildEmailSignInLink(url, code);
  }

  private async userForLink(email: string): Promise<{ id: string; email: string }> {
    if (typeof email !== "string" || !EMAIL_RE.test(email)) throw new AdminAuthError("auth/invalid-email", "The email address is improperly formatted.");
    const { rows } = await this.pool.query(`select id, email from "user" where email = $1`, [email.toLowerCase()]);
    if (!rows[0]) throw new AdminAuthError("auth/email-not-found", "There is no user record corresponding to the provided email.");
    return rows[0];
  }

  private linkOpts() {
    return { actionUrl: this.emailActionUrl, fallbackOrigin: this.appOrigin };
  }

  // ------------------------------------------------------------------ internals

  private async verifyJwt(token: string): Promise<Record<string, any>> {
    if (unsignedHeader(token)) {
      if (!this.emulator) throw new AdminAuthError("auth/argument-error", "Firebase ID token has invalid signature or format.");
      return verifyUnsigned(token, this.issuer, this.audience);
    }
    if (this.remoteKeys) {
      try {
        return await this.remoteKeys.verifyPayload(token);
      } catch (e) {
        if (e instanceof JwksUnavailableError) throw new AdminAuthError("auth/internal-error", e.message);
        if (e instanceof IdTokenError) throw new AdminAuthError(e.code, e.message);
        throw e;
      }
    }
    const header = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString() || "{}");
    if (!this.jwks || Date.now() - this.jwks.at > JWKS_CACHE_MS || (header.kid && !this.jwks.kids.has(header.kid))) {
      await this.loadJwks();
    }
    const { payload } = await jwtVerify(token, this.jwks!.set, {
      issuer: this.issuer,
      audience: this.audience,
      algorithms: [...ID_TOKEN_ALGORITHMS],
    });
    return payload as Record<string, any>;
  }

  private async loadJwks() {
    const { rows } = await this.pool.query(`select id, "publicKey", alg, crv from jwks`).catch((e) => {
      if (e?.code === "42P01") return { rows: [] as any[] };
      throw e;
    });
    const keys: JWK[] = rows.map((r) => ({ ...JSON.parse(r.publicKey), kid: r.id, ...(r.alg ? { alg: r.alg } : {}) }));
    const set: JSONWebKeySet = { keys };
    this.jwks = { set: createLocalJWKSet(set), kids: new Set(keys.map((k) => k.kid!)), at: Date.now() };
  }

  private async endSessions(db: PoolClient, uid: string) {
    await db.query(`delete from session where "userId" = $1`, [uid]);
    // Second precision, like Firebase's tokensValidAfterTime (auth_time is in seconds).
    await db.query(`update "user" set "tokensValidAfter" = date_trunc('second', now()) where id = $1`, [uid]);
  }

  private async setPassword(db: PoolClient, uid: string, password: string) {
    const hash = await hashPassword(password);
    const updated = await db.query(
      `update account set password = $2, "updatedAt" = now() where "userId" = $1 and "providerId" = 'credential'`,
      [uid, hash]
    );
    if (!updated.rowCount) {
      await db.query(
        `insert into account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         values ($1, $2, 'credential', $2, $3, now(), now())`,
        [crypto.randomUUID(), uid, hash]
      );
    }
  }

  private async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("begin");
      const out = await fn(db);
      await db.query("commit");
      return out;
    } catch (e) {
      await db.query("rollback").catch(() => {});
      throw e;
    } finally {
      db.release();
    }
  }

  private async toUserRecord(row: any): Promise<UserRecord> {
    const [rec] = await toUserRecords(this.pool, [row]);
    return rec!;
  }
}

function validateProperties(p: CreateRequest, creating: boolean) {
  if (p == null || typeof p !== "object") throw new AdminAuthError("auth/argument-error", "Properties must be an object.");
  if (p.email != null && (typeof p.email !== "string" || !EMAIL_RE.test(p.email))) {
    throw new AdminAuthError("auth/invalid-email", "The email address is improperly formatted.");
  }
  if (p.password !== undefined && (typeof p.password !== "string" || p.password.length < 6)) {
    throw new AdminAuthError("auth/invalid-password", "The password must be a string with at least 6 characters.");
  }
  if (p.photoURL != null && typeof p.photoURL !== "string") throw new AdminAuthError("auth/invalid-photo-url", "Invalid photoURL.");
  if (p.phoneNumber != null && !PHONE_RE.test(p.phoneNumber)) {
    throw new AdminAuthError("auth/invalid-phone-number", "The phone number must be a non-empty E.164 string.");
  }
  if (creating && p.uid !== undefined && (typeof p.uid !== "string" || !p.uid || p.uid.length > 128)) {
    throw new AdminAuthError("auth/invalid-uid", "The uid must be a non-empty string with at most 128 characters.");
  }
}

function validateFactors(factors: CreateMultiFactorInfoRequest[]) {
  if (!Array.isArray(factors)) throw new AdminAuthError("auth/invalid-enrolled-factors", "enrolledFactors must be an array.");
  if (factors.length > 5) throw new AdminAuthError("auth/maximum-second-factor-count-exceeded", "The maximum allowed number of second factors on a user has been exceeded.");
  for (const f of factors) {
    // TOTP factors can only be kept (named by uid), not created: their secret comes from the user's own enrolment.
    if (f && (f as any).factorId === "totp" && typeof f.uid === "string" && f.uid) continue;
    if (!f || f.factorId !== "phone") throw new AdminAuthError("auth/unsupported-second-factor", "Only phone second factors can be added by the admin SDK.");
    if (typeof f.phoneNumber !== "string" || !PHONE_RE.test(f.phoneNumber)) throw new AdminAuthError("auth/invalid-phone-number", "The second factor phone number must be E.164.");
    if (f.uid !== undefined && (typeof f.uid !== "string" || !f.uid || f.uid.length > 128)) throw new AdminAuthError("auth/invalid-uid", "The second factor uid is invalid.");
    if (f.enrollmentTime !== undefined && Number.isNaN(new Date(f.enrollmentTime).getTime())) {
      throw new AdminAuthError("auth/invalid-enrollment-time", "The second factor enrollmentTime must be a valid UTC date string.");
    }
  }
  const phones = factors.filter((f) => f.factorId === "phone").map((f) => f.phoneNumber);
  if (new Set(phones).size !== phones.length) {
    throw new AdminAuthError("auth/second-factor-already-in-use", "The same phone number is enrolled twice.");
  }
  const ids = factors.map((f) => f.uid).filter((id) => id !== undefined);
  if (new Set(ids).size !== ids.length) throw new AdminAuthError("auth/second-factor-already-in-use", "The same second factor uid is used twice.");
}

/**
 * Sets the user's second factors to `factors` (firebase-admin semantics: the list replaces the enrolled one). Phone
 * factors are written; a TOTP factor stays only when the list names it by uid.
 */
async function replaceFactors(db: PoolClient, uid: string, factors: CreateMultiFactorInfoRequest[]) {
  const keepTotp = factors.filter((f) => (f as any).factorId === "totp").map((f) => f.uid!);
  await db.query(`delete from ${MFA_FACTOR_TABLE} where user_id = $1 and not (factor_id = 'totp' and id = any($2))`, [uid, keepTotp]);
  if (!keepTotp.includes("totp")) await db.query(`delete from "twoFactor" where "userId" = $1`, [uid]);
  // Factors are read back by enrollment time; a microsecond per position keeps the caller's order when times are equal.
  for (const [i, f] of factors.entries()) {
    if (f.factorId !== "phone") continue;
    await db.query(
      `insert into ${MFA_FACTOR_TABLE} (id, user_id, factor_id, display_name, phone_number, enrolled_at)
       values ($1, $2, 'phone', $3, $4, $5::timestamptz + $6::int * interval '1 microsecond')`,
      [f.uid ?? generateFirebaseUid(), uid, f.displayName ?? null, f.phoneNumber, f.enrollmentTime ? new Date(f.enrollmentTime) : new Date(), i]
    );
  }
  const { rows } = await db.query(
    `select (exists (select 1 from ${MFA_FACTOR_TABLE} where user_id = $1) or exists (select 1 from "twoFactor" where "userId" = $1)) as on`,
    [uid]
  );
  await db.query(`update "user" set "twoFactorEnabled" = $2 where id = $1`, [uid, !!rows[0].on]);
}

/** One phone number, one account (Firebase's rule; the index is not unique, so it is checked here). */
async function assertPhoneFree(db: PoolClient, phone: string, uid: string) {
  const { rowCount } = await db.query(`select 1 from "user" where "phoneNumber" = $1 and id <> $2`, [phone, uid]);
  if (rowCount) throw new AdminAuthError("auth/phone-number-already-exists", "The user with the provided phone number already exists.");
}

function ignoreMissingTable(e: any) {
  if (e?.code !== "42P01") throw e;
  return { rows: [], rowCount: 0 };
}

function validateImportUser(u: UserImportRecord) {
  if (!u || typeof u !== "object") throw new AdminAuthError("auth/invalid-argument", "Each user must be an object.");
  assertUid(u.uid);
  if (u.email != null && (typeof u.email !== "string" || !EMAIL_RE.test(u.email))) throw new AdminAuthError("auth/invalid-email", "The email address is improperly formatted.");
  if (u.phoneNumber != null && (typeof u.phoneNumber !== "string" || !PHONE_RE.test(u.phoneNumber))) {
    throw new AdminAuthError("auth/invalid-phone-number", "The phone number must be a non-empty E.164 standard compliant identifier string.");
  }
  if (u.customClaims != null) assertValidClaims(u.customClaims);
  for (const k of ["creationTime", "lastSignInTime"] as const) {
    const v = u.metadata?.[k];
    if (v != null && Number.isNaN(new Date(v).getTime())) throw new AdminAuthError(k === "creationTime" ? "auth/invalid-creation-time" : "auth/invalid-last-sign-in-time", `${k} must be a valid UTC date string.`);
  }
  for (const p of u.providerData ?? []) {
    if (!p || typeof p.providerId !== "string" || !p.providerId) throw new AdminAuthError("auth/invalid-provider-id", "The providerId must be a valid supported provider identifier string.");
    if (typeof p.uid !== "string" || !p.uid) throw new AdminAuthError("auth/invalid-provider-uid", "The provider uid must be a non-empty string.");
  }
  if (u.multiFactor) validateFactors(u.multiFactor.enrolledFactors ?? []);
}

function settingsUrl(s: ActionCodeSettings | undefined): string | null {
  if (s === undefined || s === null) return null;
  if (typeof s !== "object" || typeof s.url !== "string") throw new AdminAuthError("auth/invalid-continue-uri", "The continue URL must be a valid URL string.");
  try {
    new URL(s.url);
  } catch {
    throw new AdminAuthError("auth/invalid-continue-uri", "The continue URL must be a valid URL string.");
  }
  return s.url;
}

/** A unique violation while writing a user: a second factor's uid another user has, else the email address. */
function duplicateRow(e: any): AdminAuthError {
  return e?.table === MFA_FACTOR_TABLE
    ? new AdminAuthError("auth/second-factor-already-in-use", "The second factor uid is already used by another account.")
    : new AdminAuthError("auth/email-already-exists", "The email address is already in use by another account.");
}

function mapPgError(e: any): never {
  if (e?.code === "23505") {
    if (String(e.constraint ?? e.detail ?? "").includes("email")) {
      throw new AdminAuthError("auth/email-already-exists", "The email address is already in use by another account.");
    }
    throw new AdminAuthError("auth/uid-already-exists", "The user with the provided uid already exists.");
  }
  throw e;
}

// ------------------------------------------------------------------ module surface (firebase-admin/auth)

const instances = new Map<string, Auth>();
let defaultConfig: AdminAuthConfig = {};

/** Optional: set the pool/secret before the first getAuth() (otherwise env is used). */
export function configureAuth(config: AdminAuthConfig) {
  defaultConfig = config;
  instances.clear();
}

/**
 * `getAuth()` / `getAuth(app)` as in `firebase-admin/auth`. Every app name maps to the same user store
 * (Firebase apps of one project share users too); the instance is cached per name.
 */
export function getAuth(app?: { name?: string } | null): Auth {
  const name = app?.name ?? "[DEFAULT]";
  let inst = instances.get(name);
  if (!inst) instances.set(name, (inst = remoteAuthIfConfigured() ?? new Auth(defaultConfig)));
  return inst;
}

/**
 * Servers without database access (serverless functions, other hosts) use the auth server's admin RPC instead:
 * env CINDER_AUTH_REMOTE_URL, when no auth pool / database URL is configured. See admin-rpc.ts.
 *
 * The generic DATABASE_URL never opts out of the remote: an app's env often carries an unrelated DATABASE_URL, and
 * falling back to it would send every admin call to the wrong database. Only an explicit auth database wins.
 */
function remoteAuthIfConfigured(): Auth | null {
  const env = process.env;
  if (defaultConfig.pool || defaultConfig.databaseUrl || env.CINDER_AUTH_DATABASE_URL) return null;
  return remoteAuthFromEnv(env) as unknown as Auth | null;
}

/** Namespaced style: `admin.auth()` / `admin.auth(app)`. */
export const auth = (app?: { name?: string } | null) => getAuth(app);

