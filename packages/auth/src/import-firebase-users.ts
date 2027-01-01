/**
 * Imports a `firebase auth:export users.json --format=json` file into the Better Auth tables.
 *
 * Keeps: uid (as user.id), email, emailVerified, displayName, photoURL, phoneNumber, disabled, createdAt,
 * lastSignedInAt, custom claims (customAttributes), Google/other provider links, second factors (mfaInfo), and the Firebase scrypt
 * password hash + salt (stored as `firebase-scrypt$<hash>$<salt>`; verified at first login by server.ts
 * with FIREBASE_SCRYPT_* params, then re-hashed with Better Auth's default).
 *
 * Second factors keep their enrollment id, so users are asked for them at sign-in as before. Firebase exports
 * carry no TOTP secrets: such a factor is kept (sign-in still asks for it, so the account never silently loses its
 * second factor) and counted in `totpWithoutSecret`; remove it with admin updateUser or have the user re-enrol.
 *
 * Idempotent: re-running updates profile fields and adds missing provider links; a password that was
 * already re-hashed after a login is never overwritten.
 *
 * CLI: CINDER_AUTH_DATABASE_URL=postgres://... npx cinder-auth import users.json
 * Run `cinder-auth migrate` (server.ts `migrate()`) first so the tables exist.
 */
import { Pool, type PoolClient } from "pg";
import { packFirebaseHash, FIREBASE_HASH_PREFIX } from "./firebase-scrypt.ts";
import { fromFirebaseProviderId, parseClaims, placeholderEmail } from "./shared.ts";
import { MFA_FACTOR_TABLE } from "./user-record.ts";

export interface FirebaseExportUser {
  localId: string;
  email?: string;
  emailVerified?: boolean;
  passwordHash?: string;
  salt?: string;
  displayName?: string;
  photoUrl?: string;
  phoneNumber?: string;
  disabled?: boolean;
  createdAt?: string | number;
  lastSignedInAt?: string | number;
  customAttributes?: string;
  providerUserInfo?: { providerId: string; rawId: string; email?: string; displayName?: string; photoUrl?: string }[];
  mfaInfo?: {
    mfaEnrollmentId: string;
    displayName?: string;
    phoneInfo?: string;
    totpInfo?: Record<string, unknown>;
    enrolledAt?: string;
  }[];
}

export interface ImportResult {
  users: number;
  inserted: number;
  updated: number;
  passwords: number;
  providerLinks: number;
  /** Second factors written (mfaInfo). */
  secondFactors: number;
  /** TOTP factors kept without a secret (exports carry none); those users cannot finish a TOTP sign-in. */
  totpWithoutSecret: number;
  skipped: { uid: string; reason: string }[];
}

const toDate = (v: string | number | undefined) => (v === undefined || v === "" ? null : new Date(Number(v)));

export async function importFirebaseUsers(
  pool: Pool,
  input: { users: FirebaseExportUser[] },
  opts: { batchSize?: number } = {}
): Promise<ImportResult> {
  const result: ImportResult = { users: 0, inserted: 0, updated: 0, passwords: 0, providerLinks: 0, secondFactors: 0, totpWithoutSecret: 0, skipped: [] };
  const users = input.users ?? [];
  const batchSize = opts.batchSize ?? 500;
  for (let i = 0; i < users.length; i += batchSize) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      for (const u of users.slice(i, i + batchSize)) {
        result.users++;
        await db.query("savepoint u");
        try {
          await importOne(db, u, result);
          await db.query("release savepoint u");
        } catch (e: any) {
          await db.query("rollback to savepoint u");
          result.skipped.push({ uid: u.localId, reason: e?.detail ?? e?.message ?? String(e) });
        }
      }
      await db.query("commit");
    } catch (e) {
      await db.query("rollback").catch(() => {});
      throw e;
    } finally {
      db.release();
    }
  }
  return result;
}

async function importOne(db: PoolClient, u: FirebaseExportUser, result: ImportResult) {
  if (!u.localId) throw new Error("missing localId");
  const email = u.email ? u.email.toLowerCase() : null;
  const claims = parseClaims(u.customAttributes);
  const created = toDate(u.createdAt) ?? new Date();
  const existing = await db.query(`select id from "user" where id = $1`, [u.localId]);
  const values = [
    u.localId,
    u.displayName ?? "",
    email,
    !!u.emailVerified,
    u.photoUrl ?? null,
    created,
    u.phoneNumber ?? null,
    !!u.disabled,
    Object.keys(claims).length ? JSON.stringify(claims) : null,
    toDate(u.lastSignedInAt),
  ];
  if (existing.rowCount) {
    await db.query(
      `update "user" set name = $2, email = coalesce($3, email), "emailVerified" = $4, image = $5, "createdAt" = $6,
         "phoneNumber" = $7, disabled = $8, "customClaims" = $9, "lastSignInAt" = coalesce("lastSignInAt", $10), "updatedAt" = now()
       where id = $1`,
      values
    );
    result.updated++;
  } else {
    values[2] = email ?? placeholderEmail(u.localId);
    await db.query(
      `insert into "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt", "phoneNumber", disabled, "customClaims", "lastSignInAt", "twoFactorEnabled")
       values ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10, false)`,
      values
    );
    result.inserted++;
  }

  if (u.passwordHash) {
    const packed = packFirebaseHash(u.passwordHash, u.salt ?? "");
    const acc = await db.query(`select id, password from account where "userId" = $1 and "providerId" = 'credential'`, [u.localId]);
    if (!acc.rowCount) {
      await db.query(
        `insert into account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         values ($1, $2, 'credential', $2, $3, $4, now())`,
        [crypto.randomUUID(), u.localId, packed, created]
      );
      result.passwords++;
    } else if (String(acc.rows[0].password ?? "").startsWith(FIREBASE_HASH_PREFIX) && acc.rows[0].password !== packed) {
      await db.query(`update account set password = $2, "updatedAt" = now() where id = $1`, [acc.rows[0].id, packed]);
      result.passwords++;
    }
  }

  for (const p of u.providerUserInfo ?? []) {
    if (p.providerId === "password" || p.providerId === "phone") continue; // covered by the credential row / user.phoneNumber
    const providerId = fromFirebaseProviderId(p.providerId);
    const found = await db.query(`select 1 from account where "providerId" = $1 and "accountId" = $2`, [providerId, p.rawId]);
    if (found.rowCount) continue;
    await db.query(
      `insert into account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, now())`,
      [crypto.randomUUID(), p.rawId, providerId, u.localId, created]
    );
    result.providerLinks++;
  }

  if (u.mfaInfo) {
    await db.query(`delete from ${MFA_FACTOR_TABLE} where user_id = $1`, [u.localId]);
    for (const [i, f] of u.mfaInfo.entries()) {
      if (!f?.mfaEnrollmentId) throw new Error("mfaInfo entry without mfaEnrollmentId");
      const enrolled = f.enrolledAt ? new Date(f.enrolledAt) : created;
      if (f.phoneInfo) {
        await db.query(
          `insert into ${MFA_FACTOR_TABLE} (id, user_id, factor_id, display_name, phone_number, enrolled_at) values ($1, $2, 'phone', $3, $4, $5::timestamptz + $6::int * interval '1 microsecond')`, // keeps their order
          [f.mfaEnrollmentId, u.localId, f.displayName ?? null, f.phoneInfo, enrolled, i]
        );
      } else if (f.totpInfo) {
        await db.query(
          `insert into ${MFA_FACTOR_TABLE} (id, user_id, factor_id, display_name, totp_secret, enrolled_at) values ($1, $2, 'totp', $3, null, $4)`,
          [f.mfaEnrollmentId, u.localId, f.displayName ?? null, enrolled]
        );
        result.totpWithoutSecret++;
      } else {
        continue;
      }
      result.secondFactors++;
    }
    await db.query(`update "user" set "twoFactorEnabled" = exists (select 1 from ${MFA_FACTOR_TABLE} where user_id = $1) where id = $1`, [u.localId]);
  }
}
