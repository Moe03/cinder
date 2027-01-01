/**
 * firebase-admin `UserRecord` built from the Better Auth tables, for many users at once (three queries per batch,
 * whatever its size). Used by admin.ts and by the auth events. Server only.
 */
import { parseClaims, realEmail, toFirebaseProviderId } from "./shared.ts";

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface UserInfo {
  uid: string;
  email?: string;
  displayName?: string;
  photoURL?: string;
  phoneNumber?: string;
  providerId: string;
  toJSON(): object;
}

export interface UserMetadata {
  creationTime: string;
  lastSignInTime: string | null;
  lastRefreshTime: string | null;
  toJSON(): object;
}

export interface MultiFactorInfo {
  uid: string;
  factorId: "totp" | "phone";
  displayName?: string;
  enrollmentTime: string;
  phoneNumber?: string;
  toJSON(): object;
}

export interface UserRecord {
  uid: string;
  email?: string;
  emailVerified: boolean;
  displayName?: string;
  photoURL?: string;
  phoneNumber?: string;
  disabled: boolean;
  metadata: UserMetadata;
  providerData: UserInfo[];
  customClaims?: Record<string, unknown>;
  tokensValidAfterTime?: string;
  passwordHash?: string;
  multiFactor?: { enrolledFactors: MultiFactorInfo[]; toJSON(): object };
  toJSON(): object;
}

/**
 * Runs the queries at once on a Pool; one after another on a single client (a transaction), where pg does not
 * allow overlapping queries.
 */
async function each<T extends unknown[]>(db: Queryable, fns: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  if ("totalCount" in (db as object)) return (await Promise.all(fns.map((f) => f()))) as T;
  const out: unknown[] = [];
  for (const f of fns) out.push(await f());
  return out as T;
}

/** Table of second factors (TOTP and SMS) enrolled the Firebase way (created by the auth server's migrate()). */
export const MFA_FACTOR_TABLE = "cinder_mfa_factor";

export function utcString(d: Date | string | null | undefined): string | null {
  return d ? new Date(d).toUTCString() : null;
}

export function withToJSON<T extends object>(obj: T): T & { toJSON(): object } {
  const plain = { ...obj };
  return Object.assign(obj, { toJSON: () => JSON.parse(JSON.stringify(plain)) });
}

/** Firebase masks the phone number of a second factor shown before sign-in: +*******1234. */
export function maskPhoneNumber(phone: string): string {
  return phone.length <= 4 ? phone : "+" + "*".repeat(Math.max(phone.length - 5, 1)) + phone.slice(-4);
}

export interface FactorRow {
  id: string;
  user_id: string;
  factor_id: "totp" | "phone";
  display_name: string | null;
  phone_number: string | null;
  enrolled_at: Date | string;
}

export function factorInfo(f: FactorRow, opts: { maskPhone?: boolean } = {}): MultiFactorInfo {
  return withToJSON({
    uid: f.id,
    factorId: f.factor_id,
    ...(f.display_name ? { displayName: f.display_name } : {}),
    enrollmentTime: utcString(f.enrolled_at)!,
    ...(f.factor_id === "phone" && f.phone_number ? { phoneNumber: opts.maskPhone ? maskPhoneNumber(f.phone_number) : f.phone_number } : {}),
  });
}

/** Second factors of these users: Firebase-style enrolments, plus a TOTP set up with Better Auth's /two-factor/enable. */
export async function loadFactors(db: Queryable, userIds: string[]): Promise<Map<string, FactorRow[]>> {
  const out = new Map<string, FactorRow[]>();
  if (!userIds.length) return out;
  const [own, legacy] = await each<[{ rows: any[] }, { rows: any[] }]>(db, [
    () => db
      .query(`select id, user_id, factor_id, display_name, phone_number, enrolled_at from ${MFA_FACTOR_TABLE} where user_id = any($1) order by enrolled_at, id`, [userIds])
      .catch((e: any) => (e?.code === "42P01" ? { rows: [] } : Promise.reject(e))),
    () => db
      .query(`select "userId" as user_id from "twoFactor" where "userId" = any($1) and coalesce(verified, true)`, [userIds])
      .catch((e: any) => (e?.code === "42P01" || e?.code === "42703" ? { rows: [] } : Promise.reject(e))),
  ]);
  for (const r of legacy.rows) {
    const list = out.get(r.user_id) ?? [];
    list.push({ id: "totp", user_id: r.user_id, factor_id: "totp", display_name: null, phone_number: null, enrolled_at: new Date(0) });
    out.set(r.user_id, list);
  }
  for (const r of own.rows as FactorRow[]) {
    const list = out.get(r.user_id) ?? [];
    list.push(r);
    out.set(r.user_id, list);
  }
  return out;
}

/**
 * The profile a federated identity carries of its own (Firebase providerUserInfo: displayName, email, photoUrl,
 * phoneNumber per provider), when it was given one (importUsers, updateUser providerToLink). One row per account row.
 */
export const PROVIDER_PROFILE_TABLE = "cinder_provider_profile";

export interface ProviderProfile {
  displayName?: string | null;
  email?: string | null;
  photoURL?: string | null;
  phoneNumber?: string | null;
}

export interface AccountRow {
  userId?: string;
  providerId: string;
  accountId: string;
  password?: string | null;
  profile?: ProviderProfile | null;
}

/** The account rows of these users, oldest first, each with its provider profile when it has one. */
export async function loadAccounts(db: Queryable, userIds: string[]): Promise<AccountRow[]> {
  if (!userIds.length) return [];
  const { rows } = await db
    .query(
      `select a."userId", a."providerId", a."accountId", a.password, p.account_id as p_id, p.display_name, p.email as p_email, p.photo_url, p.phone_number
         from account a left join ${PROVIDER_PROFILE_TABLE} p on p.account_id = a.id
        where a."userId" = any($1) order by a."createdAt", a.id`,
      [userIds]
    )
    .catch((e: any) =>
      // A database migrated before the profile table existed.
      e?.code === "42P01" ? db.query(`select "userId", "providerId", "accountId", password from account where "userId" = any($1) order by "createdAt", id`, [userIds]) : Promise.reject(e)
    );
  return rows.map((r) => ({
    userId: r.userId,
    providerId: r.providerId,
    accountId: r.accountId,
    password: r.password,
    profile: r.p_id ? { displayName: r.display_name, email: r.p_email, photoURL: r.photo_url, phoneNumber: r.phone_number } : null,
  }));
}

/** Stores (or replaces) the provider profile of an account row. */
export async function saveProviderProfile(db: Queryable, accountRowId: string, p: ProviderProfile): Promise<void> {
  await db.query(
    `insert into ${PROVIDER_PROFILE_TABLE} (account_id, display_name, email, photo_url, phone_number) values ($1, $2, $3, $4, $5)
     on conflict (account_id) do update set display_name = excluded.display_name, email = excluded.email, photo_url = excluded.photo_url, phone_number = excluded.phone_number`,
    [accountRowId, p.displayName || null, p.email || null, p.photoURL || null, p.phoneNumber || null]
  );
}

/** Firebase providerData from account rows plus the user's phone number. */
export function providerDataOf(row: any, accounts: AccountRow[]): UserInfo[] {
  const email = realEmail(row.email);
  // The email link identity is the "password" provider in Firebase's providerData, once, with or without a password.
  const hasPassword = accounts.some((a) => a.providerId === "credential");
  const listed = accounts.filter((a) => a.providerId !== "emailLink" || !hasPassword);
  const data: UserInfo[] = listed.map((a) => {
    if (a.providerId === "emailLink") a = { ...a, providerId: "credential" };
    const providerId = toFirebaseProviderId(a.providerId);
    const isPassword = providerId === "password";
    const p = !isPassword ? a.profile : null;
    if (p) {
      // The identity's own profile, as it was given (Firebase keeps it apart from the user's).
      return withToJSON({
        uid: a.accountId,
        ...(p.displayName ? { displayName: p.displayName } : {}),
        ...(p.email ? { email: p.email } : {}),
        ...(p.photoURL ? { photoURL: p.photoURL } : {}),
        ...(p.phoneNumber ? { phoneNumber: p.phoneNumber } : {}),
        providerId,
      });
    }
    return withToJSON({
      uid: isPassword ? (email ?? row.id) : a.accountId,
      ...(email ? { email } : {}),
      ...(row.name ? { displayName: row.name } : {}),
      ...(row.image ? { photoURL: row.image } : {}),
      providerId,
    });
  });
  if (row.phoneNumber) data.push(withToJSON({ uid: row.phoneNumber, phoneNumber: row.phoneNumber, providerId: "phone" }));
  return data;
}

/** UserRecords for user rows (`select * from "user"`), in the same order. */
export async function toUserRecords(db: Queryable, rows: any[]): Promise<UserRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [{ rows: accounts }, { rows: sessions }, factors] = await each<[{ rows: any[] }, { rows: any[] }, Map<string, FactorRow[]>]>(db, [
    () => loadAccounts(db, ids).then((rows) => ({ rows })),
    () => db.query(`select "userId", max("updatedAt") as last from session where "userId" = any($1) group by "userId"`, [ids]),
    () => loadFactors(db, ids),
  ]);
  const accountsBy = new Map<string, any[]>();
  for (const a of accounts) {
    const list = accountsBy.get(a.userId) ?? [];
    list.push(a);
    accountsBy.set(a.userId, list);
  }
  const lastBy = new Map<string, Date>(sessions.map((s: any) => [s.userId, s.last]));
  return rows.map((row) => {
    const accs = accountsBy.get(row.id) ?? [];
    const email = realEmail(row.email);
    const claims = parseClaims(row.customClaims);
    const credential = accs.find((a) => a.providerId === "credential");
    const metadata = withToJSON({
      creationTime: utcString(row.createdAt)!,
      lastSignInTime: utcString(row.lastSignInAt),
      lastRefreshTime: utcString(lastBy.get(row.id) ?? null),
    });
    const enrolled = (factors.get(row.id) ?? []).map((f) => factorInfo(f));
    return withToJSON({
      uid: row.id,
      ...(email ? { email } : {}),
      emailVerified: !!row.emailVerified,
      ...(row.name ? { displayName: row.name } : {}),
      ...(row.image ? { photoURL: row.image } : {}),
      ...(row.phoneNumber ? { phoneNumber: row.phoneNumber } : {}),
      disabled: !!row.disabled,
      metadata,
      providerData: providerDataOf(row, accs),
      // Absent until claims are first set; {} once they were cleared (Firebase keeps the empty object too).
      ...(row.customClaims != null ? { customClaims: claims } : {}),
      ...(row.tokensValidAfter ? { tokensValidAfterTime: utcString(row.tokensValidAfter)! } : {}),
      ...(credential?.password ? { passwordHash: "REDACTED" } : {}),
      multiFactor: withToJSON({ enrolledFactors: enrolled }),
    });
  });
}

/** The user record JSON for the events (plain data, no methods). */
export async function userRecordJson(db: Queryable, uid: string): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query(`select * from "user" where id = $1`, [uid]);
  if (!rows[0]) return null;
  const [rec] = await toUserRecords(db, rows);
  return rec!.toJSON() as Record<string, unknown>;
}
