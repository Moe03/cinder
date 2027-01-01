// The admin side of the Identity Toolkit REST API, what firebase-admin's `getAuth()` calls
// (`/identitytoolkit.googleapis.com/v1/projects/{projectId}/accounts...`), mapped onto @cinderdb/auth admin.
//
//   accounts:lookup     getUser, getUserByEmail, getUserByPhoneNumber, getUserByProviderUid, getUsers
//   accounts:batchGet   listUsers
//   accounts            createUser
//   accounts:update     updateUser, setCustomUserClaims (customAttributes), revokeRefreshTokens (validSince)
//   accounts:delete     deleteUser
//   accounts:batchDelete  deleteUsers
//   accounts:batchCreate  importUsers (with the hash options)
//   accounts:sendOobCode  generatePasswordResetLink, generateEmailVerificationLink, generateSignInWithEmailLink,
//                         generateVerifyAndChangeEmailLink (returnOobLink: the link is returned, no email is sent)
//   :createSessionCookie  createSessionCookie
//
// Who may call it: firebase-admin reaches a custom auth endpoint only through FIREBASE_AUTH_EMULATOR_HOST, and then
// always sends `Authorization: Bearer owner` over plain HTTP. "owner" is no secret, so it is accepted only from the
// client addresses in `ownerFrom` (loopback, a private network, a sidecar), or from anywhere in `emulatorMode`
// (development only). Other clients send `Bearer <token>` with one of `tokens`. Anything else is refused with 401 /
// 403; there is no default access. Every change goes through @cinderdb/auth admin, so its validation, events and
// audit log apply.

import { BlockList, isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Auth as AdminAuth, UserRecord } from "@cinderdb/auth/admin";
import { timingSafeEqual } from "node:crypto";

export interface IdentityAdminAccess {
  /** Bearer tokens accepted as admin (compared in constant time). At least 32 characters. */
  tokens?: string[];
  /**
   * Client addresses (IPs or CIDRs, IPv4 or IPv6) whose `Bearer owner` is accepted: firebase-admin with
   * FIREBASE_AUTH_EMULATOR_HOST always sends that. Only the TCP peer address counts, never X-Forwarded-For.
   */
  ownerFrom?: string[];
  /**
   * Development only: `Bearer owner` from any address, and the unsigned custom tokens firebase-admin mints in emulator
   * mode are accepted by accounts:signInWithCustomToken. Never turn this on in production.
   */
  emulatorMode?: boolean;
}

export class IdtkError extends Error {
  /** The auth server's error body this error was mapped from, when there was one. */
  detail?: any;
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const bad = (m: string) => new IdtkError(400, m);
const msString = (s: string | null | undefined): string | undefined => (s ? String(new Date(s).getTime()) : undefined);
/** GetOobCodeRequest.requestType by its protobuf number, which the Android SDK sends. */
const OOB_REQUEST_TYPES: Record<string, string> = { 1: "PASSWORD_RESET", 2: "OLD_EMAIL_AGREE", 3: "NEW_EMAIL_ACCEPT", 4: "VERIFY_EMAIL", 5: "RECOVER_EMAIL", 6: "EMAIL_SIGNIN", 7: "VERIFY_AND_CHANGE_EMAIL", 8: "REVERT_SECOND_FACTOR_ADDITION" };
export const oobRequestType = (v: unknown): string => OOB_REQUEST_TYPES[String(v)] ?? String(v ?? "");

const PHONE_RE = /^\+[1-9]\d{1,14}$/;
const REDACTED = "UkVEQUNURUQ=";

/** A @cinderdb/auth UserRecord as Identity Toolkit user JSON (what firebase-admin's UserRecord parses). */
export function userJson(u: UserRecord, passwordHash?: string | null): Record<string, unknown> {
  const out: Record<string, unknown> = { localId: u.uid };
  if (u.email) out.email = u.email;
  out.emailVerified = !!u.emailVerified;
  if (u.displayName) out.displayName = u.displayName;
  if (u.photoURL) out.photoUrl = u.photoURL;
  if (u.phoneNumber) out.phoneNumber = u.phoneNumber;
  if (u.disabled) out.disabled = true;
  // Left out when empty, as Firebase does (the Go Admin SDK compares nil with an empty list).
  if (u.providerData?.length) out.providerUserInfo = u.providerData.map((p) => ({
    providerId: p.providerId,
    rawId: p.uid,
    ...(p.providerId !== "password" && p.providerId !== "phone" ? { federatedId: p.uid } : {}),
    ...(p.email ? { email: p.email } : {}),
    ...(p.displayName ? { displayName: p.displayName } : {}),
    ...(p.photoURL ? { photoUrl: p.photoURL } : {}),
    ...(p.phoneNumber ? { phoneNumber: p.phoneNumber } : {}),
  }));
  // Password hashes never leave the server (Firebase redacts them without the export permission too), except to the
  // emulator's clients (`passwordHash` given), which get them like the Auth emulator hands out its own.
  if (u.passwordHash) {
    // Cinder's own scrypt hashes are "<salt hex>:<key hex>", handed out as Firebase's passwordHash + salt pair.
    const own = passwordHash ? /^([0-9a-f]+):([0-9a-f]+)$/i.exec(passwordHash) : null;
    if (own) {
      out.passwordHash = Buffer.from(own[2]!, "hex").toString("base64");
      out.salt = Buffer.from(own[1]!, "hex").toString("base64");
    } else {
      out.passwordHash = passwordHash ? Buffer.from(passwordHash, "utf8").toString("base64") : REDACTED;
    }
  }
  // Firebase sets validSince when the account is created; cinder records it only on revocation.
  const validSince = u.tokensValidAfterTime ?? u.metadata?.creationTime;
  if (validSince) out.validSince = String(Math.floor(new Date(validSince).getTime() / 1000));
  out.createdAt = msString(u.metadata?.creationTime);
  if (u.metadata?.lastSignInTime) out.lastLoginAt = msString(u.metadata.lastSignInTime);
  if (u.metadata?.lastRefreshTime) out.lastRefreshAt = new Date(u.metadata.lastRefreshTime).toISOString();
  if (u.customClaims) out.customAttributes = JSON.stringify(u.customClaims);
  const factors = u.multiFactor?.enrolledFactors ?? [];
  if (factors.length) {
    out.mfaInfo = factors.map((f) => ({
      mfaEnrollmentId: f.uid,
      ...(f.displayName ? { displayName: f.displayName } : {}),
      ...(f.factorId === "phone" ? { phoneInfo: f.phoneNumber, unobfuscatedPhoneInfo: f.phoneNumber } : { totpInfo: {} }),
      ...(f.enrollmentTime ? { enrolledAt: new Date(f.enrollmentTime).toISOString() } : {}),
    }));
  }
  return out;
}

/** @cinderdb/auth admin error codes to Identity Toolkit server error strings (firebase-admin maps them back). */
function serverCode(e: any, context?: "link" | "user"): IdtkError {
  const code = String(e?.code ?? "");
  const msg = String(e?.message ?? "");
  const map: Record<string, string> = {
    "auth/user-not-found": context === "link" ? "EMAIL_NOT_FOUND" : "USER_NOT_FOUND",
    "auth/email-not-found": context === "user" ? "USER_NOT_FOUND" : "EMAIL_NOT_FOUND",
    "auth/email-already-exists": "EMAIL_EXISTS",
    "auth/uid-already-exists": "DUPLICATE_LOCAL_ID",
    "auth/phone-number-already-exists": "PHONE_NUMBER_EXISTS",
    "auth/invalid-email": "INVALID_EMAIL",
    "auth/invalid-password": "WEAK_PASSWORD",
    "auth/claims-too-large": "CLAIMS_TOO_LARGE",
    "auth/forbidden-claim": "FORBIDDEN_CLAIM",
    "auth/invalid-claims": "INVALID_CLAIMS",
    "auth/invalid-session-cookie-duration": "INVALID_DURATION",
    "auth/id-token-expired": "TOKEN_EXPIRED",
    "auth/id-token-revoked": "TOKEN_EXPIRED",
    "auth/user-disabled": "USER_DISABLED",
    "auth/invalid-continue-uri": "INVALID_CONTINUE_URI",
    "auth/missing-continue-uri": "INVALID_CONTINUE_URI",
    "auth/unauthorized-continue-uri": "UNAUTHORIZED_DOMAIN",
    "auth/invalid-page-token": "INVALID_PAGE_SELECTION",
    "auth/invalid-provider-id": "INVALID_PROVIDER_ID",
    "auth/second-factor-already-in-use": "DUPLICATE_MFA_ENROLLMENT_ID",
    "auth/maximum-second-factor-count-exceeded": "SECOND_FACTOR_LIMIT_EXCEEDED",
    "auth/unsupported-second-factor": "UNSUPPORTED_SECOND_FACTOR",
  };
  if (code === "auth/invalid-phone-number") return bad(`${/second factor/i.test(msg) ? "INVALID_MFA_PHONE_NUMBER" : "INVALID_PHONE_NUMBER"} : Invalid format.`);
  if (map[code]) return bad(`${map[code]}${msg && map[code] === "WEAK_PASSWORD" ? " : " + msg : ""}`);
  if (code === "auth/argument-error" && /ID token/i.test(msg)) return bad("INVALID_ID_TOKEN");
  if (code === "auth/internal-error" || !code.startsWith("auth/")) return new IdtkError(500, "INTERNAL_ERROR");
  return bad(`INVALID_ARGUMENT : ${msg}`.slice(0, 300));
}

function constantEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Normalises ::ffff:1.2.3.4 to 1.2.3.4. */
function peer(addr: string | undefined): string | null {
  if (!addr) return null;
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  return m ? m[1] : addr;
}

/**
 * The admin credential check. `anonymousOwner`: a request without an Authorization header counts as `Bearer owner`
 * (the Cloud Storage client sends none to a custom endpoint), so it is accepted only where `owner` is.
 */
export function adminGate(access: IdentityAdminAccess | undefined, opts: { anonymousOwner?: boolean } = {}): (req: IncomingMessage) => void {
  if (access?.emulatorMode && process.env.NODE_ENV === "production") {
    throw new Error("cinder wire: emulatorMode accepts Bearer owner from any address and unsigned custom tokens, and is refused with NODE_ENV=production");
  }
  const tokens = access?.tokens ?? [];
  for (const t of tokens) {
    if (typeof t !== "string" || t.length < 32) throw new Error("cinder wire: identity admin tokens must be strings of at least 32 characters");
    if (t === "owner") throw new Error('cinder wire: "owner" is not a secret; list the addresses allowed to send it in ownerFrom');
  }
  const owners = new BlockList();
  let anyOwner = false;
  for (const spec of access?.ownerFrom ?? []) {
    const [ip, bits] = spec.split("/");
    const fam = isIP(ip);
    if (!fam) throw new Error(`cinder wire: ownerFrom entry ${spec} is not an IP address or CIDR`);
    const type = fam === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) owners.addAddress(ip, type);
    else owners.addSubnet(ip, Number(bits), type);
    anyOwner = true;
  }
  return (req) => {
    const raw = req.headers.authorization;
    const m = typeof raw === "string" ? /^Bearer\s+(.+)$/i.exec(raw.trim()) : null;
    if (!m && !(opts.anonymousOwner && (raw === undefined || raw === ""))) throw new IdtkError(401, "UNAUTHENTICATED : admin credentials are required");
    const token = m ? m[1].trim() : "owner";
    if (token === "owner" || (access?.emulatorMode && token.toLowerCase() === "owner")) {
      if (access?.emulatorMode) return;
      const ip = peer(req.socket?.remoteAddress);
      if (anyOwner && ip && owners.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4")) return;
      if (!m) throw new IdtkError(401, "UNAUTHENTICATED : admin credentials are required");
      throw new IdtkError(403, "INSUFFICIENT_PERMISSION : Bearer owner is accepted only from the addresses in ownerFrom");
    }
    if (tokens.some((t) => constantEqual(t, token))) return;
    throw new IdtkError(403, "INSUFFICIENT_PERMISSION");
  };
}

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const b64 = (v: unknown): Buffer | undefined => (typeof v === "string" && v ? Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64") : undefined);

/** Second factors as the server takes them for one user: a phone number listed twice is one factor (the first). */
export function distinctFactors(list: any[]): any[] {
  const phones = new Set<string>();
  return list.filter((f) => {
    // A factor of neither kind is a phone factor without its number; read as TOTP it would replace a working factor.
    if (f?.phoneInfo === undefined && f?.totpInfo) return true;
    if (typeof f.phoneInfo !== "string" || !PHONE_RE.test(f.phoneInfo)) throw bad("INVALID_MFA_PHONE_NUMBER : Invalid format.");
    return !phones.has(f.phoneInfo) && !!phones.add(f.phoneInfo);
  });
}

export function factorsFrom(list: any[]): any[] {
  return list.map((f) => ({
    ...(f.mfaEnrollmentId ? { uid: String(f.mfaEnrollmentId) } : {}),
    factorId: f.phoneInfo !== undefined ? "phone" : "totp",
    phoneNumber: f.phoneInfo,
    ...(f.displayName ? { displayName: String(f.displayName) } : {}),
    ...(f.enrolledAt ? { enrollmentTime: String(f.enrolledAt) } : {}),
  }));
}

/** What makes one user of accounts:batchCreate unreadable, or null (Firebase's words). */
function importEntryError(u: any): string | null {
  if (typeof u?.localId !== "string" || !u.localId) return "localId is missing";
  if (Array.isArray(u.mfaInfo) && u.mfaInfo.length) {
    if (!u.email) return "Second factor account requires email to be presented.";
    if (!u.emailVerified) return "Second factor account requires email to be verified.";
  }
  if (u?.customAttributes) {
    let claims: unknown;
    try {
      claims = JSON.parse(String(u.customAttributes));
    } catch {}
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return "Invalid custom claims provided.";
  }
  // Firebase fills in the password and phone entries itself.
  for (const p of Array.isArray(u?.providerUserInfo) ? u.providerUserInfo : []) if (p?.providerId !== "password" && p?.providerId !== "phone") if (!p?.rawId || !p?.providerId) return "federatedId or (providerId & rawId) is required";
  return null;
}

/** The message of one user accounts:batchCreate could not import, in Firebase's words. */
function importMessage(e: any): string {
  const code = String(e?.code ?? "");
  const msg = String(e?.message ?? "");
  if (code === "auth/invalid-email") return "email is invalid";
  if (code === "auth/invalid-phone-number") return /second factor/i.test(msg) ? "Phone number format is invalid" : "phone number format is invalid";
  if (code === "auth/claims-too-large") return "Custom claims provided are too large.";
  if (code === "auth/argument-error" && /reserved/.test(msg)) return "Custom claims provided include a reserved claim.";
  if (code === "auth/email-already-exists") return "email exists in other account in database";
  if (code === "auth/uid-already-exists") return "raw id exists in other account in database";
  return serverCode(e).message;
}

/** Refuses a whole import whose users contradict each other (UploadAccountRequest's sanityCheck and allowOverwrite). */
function checkImport(b: any, users: any[]): void {
  const once = (seen: Set<string>, key: string, message: string) => {
    if (seen.has(key)) throw bad(message);
    seen.add(key);
  };
  if (b.sanityCheck) {
    const emails = new Set<string>();
    const identities = new Set<string>();
    for (const u of users) if (u?.email) once(emails, String(u.email).toLowerCase(), `DUPLICATE_EMAIL : ${u.email}`);
    for (const u of users) for (const p of arr(u?.providerUserInfo)) once(identities, `${p?.providerId}:${p?.rawId}`, `DUPLICATE_RAW_ID : Provider id(${p?.providerId}), Raw id(${p?.rawId})`);
  }
  if (!b.allowOverwrite) {
    const uids = new Set<string>();
    for (const u of users) once(uids, String(u?.localId ?? ""), `DUPLICATE_LOCAL_ID : ${u?.localId ?? ""}`);
  }
}

/**
 * The admin methods, keyed by REST verb; `body` is the parsed JSON (or query parameters for GET).
 * `passwordHashes`: only in the Auth emulator mode, the stored password hashes of these users (uid -> hash).
 */
export function adminMethods(admin: AdminAuth, passwordHashes?: (uids: string[]) => Promise<Map<string, string>>) {
  const usersJson = async (users: UserRecord[]) => {
    const hashes = passwordHashes && users.length ? await passwordHashes(users.map((u) => u.uid)) : null;
    return users.map((u) => userJson(u, hashes?.get(u.uid)));
  };
  const wrap = async <T>(fn: () => Promise<T>, context?: "link" | "user"): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof IdtkError) throw e;
      throw serverCode(e, context);
    }
  };

  /** The users that exist among `uids`. */
  const existing = async (uids: string[]): Promise<Map<string, UserRecord>> => {
    const ids = [...new Set(uids)].filter((u) => u && u.length <= 128);
    const pages: string[][] = [];
    for (let i = 0; i < ids.length; i += 100) pages.push(ids.slice(i, i + 100));
    const found = await Promise.all(pages.map((page) => wrap(() => admin.getUsers(page.map((uid) => ({ uid }))))));
    return new Map(found.flatMap((r) => r.users).map((u) => [u.uid, u]));
  };

  return {
    async lookup(b: any) {
      const ids: any[] = [];
      for (const uid of arr(b.localId)) ids.push({ uid: String(uid) });
      for (const email of arr(b.email)) ids.push({ email: String(email) });
      for (const phoneNumber of arr(b.phoneNumber)) ids.push({ phoneNumber: String(phoneNumber) });
      for (const f of arr(b.federatedUserId)) ids.push({ providerId: String(f.providerId), providerUid: String(f.rawId) });
      if (b.idToken) {
        const d = await wrap(() => admin.verifyIdToken(String(b.idToken), true));
        ids.push({ uid: d.uid });
      }
      if (!ids.length) throw bad("INVALID_ARGUMENT : no user identifier");
      const r = await wrap(() => admin.getUsers(ids));
      return { kind: "identitytoolkit#GetAccountInfoResponse", ...(r.users.length ? { users: await usersJson(r.users) } : {}) };
    },
    async batchGet(q: any) {
      const max = q.maxResults === undefined ? 1000 : Number(q.maxResults);
      const r = await wrap(() => admin.listUsers(max, q.nextPageToken || undefined));
      return { kind: "identitytoolkit#DownloadAccountResponse", users: await usersJson(r.users), ...(r.pageToken ? { nextPageToken: r.pageToken } : {}) };
    },
    async create(b: any) {
      if (b.idToken !== undefined && b.localId !== undefined) throw bad("UNEXPECTED_PARAMETER : User ID");
      const u = await wrap(() =>
        admin.createUser({
          ...(b.localId !== undefined ? { uid: String(b.localId) } : {}),
          ...(b.email !== undefined ? { email: b.email } : {}),
          ...(b.emailVerified !== undefined ? { emailVerified: !!b.emailVerified } : {}),
          ...(b.password !== undefined ? { password: String(b.password) } : {}),
          ...(b.displayName !== undefined ? { displayName: b.displayName } : {}),
          ...(b.photoUrl !== undefined ? { photoURL: b.photoUrl } : {}),
          ...(b.phoneNumber !== undefined ? { phoneNumber: b.phoneNumber } : {}),
          ...(b.disabled !== undefined ? { disabled: !!b.disabled } : {}),
          ...(Array.isArray(b.mfaInfo) ? { multiFactor: { enrolledFactors: factorsFrom(b.mfaInfo) } } : {}),
        } as any)
      );
      return { kind: "identitytoolkit#SignupNewUserResponse", localId: u.uid, ...(u.displayName ? { displayName: u.displayName } : {}), ...(u.email ? { email: u.email } : {}) };
    },
    async update(b: any) {
      const uid = b.localId;
      if (typeof uid !== "string" || !uid) throw bad("MISSING_LOCAL_ID");
      const del = new Set<string>(arr(b.deleteAttribute).map(String));
      const delProviders = arr(b.deleteProvider).map(String);
      const props: Record<string, unknown> = {};
      if (b.email !== undefined) props.email = b.email;
      if (b.emailVerified !== undefined) props.emailVerified = !!b.emailVerified;
      if (b.password !== undefined) props.password = String(b.password);
      if (b.displayName !== undefined) props.displayName = b.displayName;
      if (b.photoUrl !== undefined) props.photoURL = b.photoUrl;
      if (del.has("DISPLAY_NAME")) props.displayName = null;
      if (del.has("PHOTO_URL")) props.photoURL = null;
      if (b.phoneNumber !== undefined) props.phoneNumber = b.phoneNumber;
      if (delProviders.includes("phone")) props.phoneNumber = null;
      const unlink = delProviders.filter((p) => p !== "phone");
      if (unlink.length) props.providersToUnlink = unlink;
      if (b.disableUser !== undefined) props.disabled = !!b.disableUser;
      if (b.linkProviderUserInfo) {
        const l = b.linkProviderUserInfo;
        props.providerToLink = {
          providerId: String(l.providerId ?? ""),
          uid: String(l.rawId ?? l.uid ?? ""),
          ...(l.displayName ? { displayName: String(l.displayName) } : {}),
          ...(l.email ? { email: String(l.email) } : {}),
          ...(l.photoUrl ? { photoURL: String(l.photoUrl) } : {}),
          ...(l.phoneNumber ? { phoneNumber: String(l.phoneNumber) } : {}),
        };
      }
      if (b.mfa !== undefined) {
        const list = b.mfa?.enrollments ?? [];
        // Anything else would read as "no factors" and take the user's second factors away.
        if (!Array.isArray(list)) throw bad("Invalid JSON payload received. /mfa/enrollments must be array");
        props.multiFactor = { enrolledFactors: list.length ? factorsFrom(distinctFactors(list)) : null };
      }
      if (Object.keys(props).length) await wrap(() => admin.updateUser(uid, props as any));
      if (b.customAttributes !== undefined) {
        let claims: Record<string, unknown> | null;
        try {
          claims = JSON.parse(String(b.customAttributes));
        } catch {
          throw bad("INVALID_CLAIMS");
        }
        if (claims !== null && (typeof claims !== "object" || Array.isArray(claims))) throw bad("INVALID_CLAIMS");
        await wrap(() => admin.setCustomUserClaims(uid, claims && Object.keys(claims).length ? claims : null));
      }
      if (b.validSince !== undefined) await wrap(() => admin.revokeRefreshTokens(uid));
      if (!Object.keys(props).length && b.customAttributes === undefined && b.validSince === undefined) await wrap(() => admin.getUser(uid));
      return { kind: "identitytoolkit#SetAccountInfoResponse", localId: uid };
    },
    async delete(b: any) {
      if (typeof b.localId !== "string" || !b.localId) throw bad("MISSING_LOCAL_ID");
      await wrap(() => admin.deleteUser(b.localId));
      return { kind: "identitytoolkit#DeleteAccountResponse" };
    },
    async batchDelete(b: any) {
      const uids = arr(b.localIds).map(String);
      if (!uids.length || uids.length > 1000) throw bad("LOCAL_ID_LIST_EXCEEDS_LIMIT");
      // Without force (firebase-admin always sends it) only disabled accounts go.
      const users = b.force ? null : await existing(uids);
      const errors: { index: number; localId: string; message: string }[] = [];
      const at: number[] = [];
      uids.forEach((localId, index) => {
        const u = users?.get(localId);
        if (u && !u.disabled) errors.push({ index, localId, message: "NOT_DISABLED : Disable the account before batch deletion." });
        else at.push(index);
      });
      const r = await wrap(() => admin.deleteUsers(at.map((i) => uids[i])));
      for (const x of r.errors) errors.push({ index: at[x.index], localId: uids[at[x.index]], message: serverCode(x.error).message });
      errors.sort((x, y) => x.index - y.index);
      return errors.length ? { errors } : {};
    },
    async batchCreate(b: any) {
      // A user that cannot be read is an error of that entry alone, never of the whole import.
      const error: { index: number; message: string }[] = [];
      const at: number[] = [];
      const all = arr(b.users);
      if (!all.length) throw bad("MISSING_USER_ACCOUNT");
      checkImport(b, all);
      const known = b.allowOverwrite ? null : await existing(all.map((u: any) => String(u?.localId ?? "")));
      const entries = all.filter((u: any, index: number) => {
        const message = importEntryError(u) ?? (known?.has(u.localId) ? "localId belongs to an existing account - can not overwrite." : null);
        if (message) error.push({ index, message });
        else at.push(index);
        return !message;
      });
      const users = entries.map((u: any) => ({
        uid: String(u.localId ?? ""),
        ...(u.email !== undefined ? { email: u.email } : {}),
        ...(u.emailVerified !== undefined ? { emailVerified: !!u.emailVerified } : {}),
        ...(u.displayName !== undefined ? { displayName: u.displayName } : {}),
        ...(u.photoUrl !== undefined ? { photoURL: u.photoUrl } : {}),
        ...(u.phoneNumber !== undefined ? { phoneNumber: u.phoneNumber } : {}),
        ...(u.disabled !== undefined ? { disabled: !!u.disabled } : {}),
        ...(u.createdAt || u.lastLoginAt
          ? { metadata: { ...(u.createdAt ? { creationTime: new Date(Number(u.createdAt)).toUTCString() } : {}), ...(u.lastLoginAt ? { lastSignInTime: new Date(Number(u.lastLoginAt)).toUTCString() } : {}) } }
          : {}),
        ...(Array.isArray(u.providerUserInfo)
          ? { providerData: u.providerUserInfo.map((p: any) => ({ uid: String(p.rawId), providerId: String(p.providerId), ...(p.email ? { email: p.email } : {}), ...(p.displayName ? { displayName: p.displayName } : {}), ...(p.photoUrl ? { photoURL: p.photoUrl } : {}), ...(p.phoneNumber ? { phoneNumber: p.phoneNumber } : {}) })) }
          : {}),
        ...(u.customAttributes ? { customClaims: JSON.parse(String(u.customAttributes)) } : {}),
        ...(u.passwordHash ? { passwordHash: b64(u.passwordHash) } : {}),
        ...(u.salt ? { passwordSalt: b64(u.salt) } : {}),
        ...(Array.isArray(u.mfaInfo) ? { multiFactor: { enrolledFactors: factorsFrom(u.mfaInfo) } } : {}),
      }));
      const options = b.hashAlgorithm
        ? {
            hash: {
              algorithm: String(b.hashAlgorithm),
              ...(b.signerKey ? { key: b64(b.signerKey) } : {}),
              ...(b.saltSeparator ? { saltSeparator: b64(b.saltSeparator) } : {}),
              ...(b.rounds !== undefined ? { rounds: Number(b.rounds) } : {}),
              ...(b.memoryCost !== undefined ? { memoryCost: Number(b.memoryCost) } : {}),
              ...(b.cpuMemCost !== undefined ? { memoryCost: Number(b.cpuMemCost) } : {}),
              ...(b.parallelization !== undefined ? { parallelization: Number(b.parallelization) } : {}),
              ...(b.blockSize !== undefined ? { blockSize: Number(b.blockSize) } : {}),
              ...(b.dkLen !== undefined ? { derivedKeyLength: Number(b.dkLen) } : {}),
            },
          }
        : undefined;
      const r = await wrap(() => admin.importUsers(users as any, options as any));
      for (const x of r.errors) error.push({ index: at[x.index], message: importMessage(x.error) });
      // rawPassword: a password in the clear, hashed here (passwordHash goes first, as in Firebase).
      const failed = new Set(r.errors.map((x) => x.index));
      for (const [i, u] of entries.entries()) {
        if (failed.has(i) || !u.rawPassword || u.passwordHash) continue;
        await admin.updateUser(u.localId, { password: String(u.rawPassword) }).catch((e) => error.push({ index: at[i], message: serverCode(e).message }));
      }
      error.sort((x, y) => x.index - y.index);
      return error.length ? { error } : {};
    },
    async sendOobCode(b: any) {
      if (!b.returnOobLink) throw bad("OPERATION_NOT_ALLOWED : the admin API returns links (returnOobLink); it does not send email");
      // cinder builds every action link on its own action URL: it hosts no Firebase Hosting link domain to put
      // them on, so any linkDomain is one the project does not own (Firebase's error, word for word).
      if (b.linkDomain !== undefined && b.linkDomain !== "") {
        throw bad(
          "INVALID_HOSTING_LINK_DOMAIN : The provided hosting link domain is not configured in Firebase Hosting or is not owned by the current project. This cannot be a default hosting domain (web.app or firebaseapp.com)."
        );
      }
      const settings = b.continueUrl ? { url: String(b.continueUrl), ...(b.canHandleCodeInApp !== undefined ? { handleCodeInApp: !!b.canHandleCodeInApp } : {}) } : undefined;
      const type = oobRequestType(b.requestType);
      const byUser = type === "VERIFY_EMAIL" || type === "VERIFY_AND_CHANGE_EMAIL";
      if (type === "VERIFY_AND_CHANGE_EMAIL" && !b.newEmail) throw bad("MISSING_NEW_EMAIL");
      let email = String(b.email ?? "");
      if (byUser && b.idToken) {
        const uid = (await wrap(() => admin.verifyIdToken(String(b.idToken), true))).uid;
        email = (await wrap(() => admin.getUser(uid))).email ?? "";
      }
      if (!email) throw bad("MISSING_EMAIL");
      let link: string;
      switch (type) {
        case "PASSWORD_RESET":
          link = await wrap(() => admin.generatePasswordResetLink(email, settings), "link");
          break;
        case "VERIFY_EMAIL":
          link = await wrap(() => admin.generateEmailVerificationLink(email, settings), "user");
          break;
        case "EMAIL_SIGNIN":
          link = await wrap(() => admin.generateSignInWithEmailLink(email, settings ?? ({} as any)), "link");
          break;
        case "VERIFY_AND_CHANGE_EMAIL":
          link = await wrap(() => admin.generateVerifyAndChangeEmailLink(email, String(b.newEmail), settings), "user");
          break;
        default:
          throw bad("INVALID_REQ_TYPE");
      }
      return { kind: "identitytoolkit#GetOobConfirmationCodeResponse", email, oobCode: new URL(link).searchParams.get("oobCode"), oobLink: link };
    },
    async createSessionCookie(b: any) {
      if (!b.idToken) throw bad("MISSING_ID_TOKEN");
      // Without a duration a cookie lasts 14 days, the longest Firebase allows.
      const secs = Number(b.validDuration || 14 * 24 * 3600);
      if (!Number.isFinite(secs)) throw bad("INVALID_DURATION");
      const sessionCookie = await wrap(() => admin.createSessionCookie(String(b.idToken ?? ""), { expiresIn: secs * 1000 }));
      return { sessionCookie };
    },
  };
}
