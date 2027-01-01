// The Identity Toolkit and Secure Token REST APIs (what firebase/auth calls) on @cinderdb/auth.
//
// Every request is forwarded to the cinder auth server's own routes (Better Auth plus cinder's plugins) through
// `server.handler`, so its rules apply unchanged: rate limits, the sign-up switch, recent-login checks for
// sensitive changes, email link origins, per-address email limits, disabled users and audit events. Nothing here
// writes to the auth tables itself.
//
// Mapping (Firebase -> cinder auth):
//   accounts:signUp              -> POST /sign-up/email, then GET /token
//   accounts:signInWithPassword  -> POST /sign-in/email, then GET /token
//   accounts:signInWithCustomToken -> POST /custom-token/sign-in (cinder admin custom tokens)
//   accounts:signInWithEmailLink -> GET /magic-link/verify
//   accounts:lookup              -> verifyIdToken (revocation checked) + the user record
//   accounts:update              -> /update-user, /account/update-password, GET /verify-email (oobCode)
//   accounts:sendOobCode         -> /request-password-reset, /send-verification-email, /sign-in/magic-link
//   accounts:resetPassword       -> /account/password-reset-info, /reset-password
//   accounts:delete              -> POST /account/delete
//   securetoken token refresh    -> GET /token with the session
// The refresh token is the cinder session token: it is a bearer secret like Firebase's refresh token, it ends
// when the session ends (sign-out, password change on another session, revokeRefreshTokens, session expiry).
// ID tokens are cinder's Ed25519 JWTs (the Firestore wire server and cinder admin verify them).

import type { IncomingMessage, ServerResponse } from "node:http";
import { createPublicKey, randomUUID, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { AuthServer } from "@cinderdb/auth";
import type { Auth as AdminAuth } from "@cinderdb/auth/admin";
import { adminGate, adminMethods, distinctFactors, factorsFrom, IdtkError, oobRequestType, userJson, type IdentityAdminAccess } from "./identity-admin";
import type { AuthEmulatorStore } from "./identity-emulator";

/** A Google service account whose RS256 custom tokens (firebase-admin createCustomToken with real credentials) sign in. */
export interface CustomTokenSigner {
  /** The service account's client_email (the token's iss and sub). Also accepted as client_email. */
  clientEmail?: string;
  client_email?: string;
  /** Its public key or X.509 certificate (PEM), or its private key (PEM, as in the service account JSON). */
  publicKey?: string;
  certificate?: string;
  privateKey?: string;
  private_key?: string;
}

/** client_email -> public key, for service accounts trusted to sign (custom tokens, signed URLs). */
export function signerKeys(list: readonly CustomTokenSigner[] | undefined): Map<string, KeyObject> {
  const out = new Map<string, KeyObject>();
  for (const sa of list ?? []) {
    const email = sa.clientEmail ?? sa.client_email;
    const pem = sa.publicKey ?? sa.certificate ?? sa.privateKey ?? sa.private_key;
    if (!email || !pem) throw new Error("cinder wire: a service account signer needs clientEmail and a key or certificate");
    out.set(email, createPublicKey(pem));
  }
  return out;
}

export interface IdentityToolkitOptions {
  /** The cinder auth server (createAuthServer). */
  server: AuthServer;
  /** cinder admin auth for the same database and issuer (verifies ID tokens, reads user records). */
  admin: AdminAuth;
  /** When set, only these API keys (`?key=`) are accepted. Default: any key, like the Auth emulator. */
  apiKeys?: string[];
  /** Allowed CORS origins (default any). The auth server's own trustedOrigins still applies to the Origin sent on. */
  allowedOrigins?: string[];
  /** Path prefix in front of /identitytoolkit.googleapis.com and /securetoken.googleapis.com (default none). */
  prefix?: string;
  maxBodyBytes?: number;
  onError?: (e: unknown) => void;
  /**
   * Who may call the admin API (`/v1/projects/{projectId}/accounts...`, what firebase-admin's auth uses). Default:
   * nobody. See IdentityAdminAccess and docs/wire.md.
   */
  adminAccess?: IdentityAdminAccess;
  /** Project id in admin API paths (default: the auth server's projectId). Other projects are refused. */
  projectId?: string;
  /** Service accounts whose RS256 custom tokens accounts:signInWithCustomToken accepts, besides cinder's own. */
  customTokenSigners?: CustomTokenSigner[];
  /**
   * Development only: behave like the Firebase Auth emulator (createAuthEmulatorStore() in identity-emulator.ts):
   * its /emulator/v1 endpoints (clear accounts, read the email and SMS codes), its token formats (unsigned ID tokens;
   * `admin` must be created with `emulator: true`), JSON custom tokens, and `Bearer owner` admin calls from anywhere
   * (adminAccess.emulatorMode). Never turn this on where real users sign in.
   */
  emulator?: AuthEmulatorStore;
}

/** Identity Toolkit v3 relyingparty method names to their v1 accounts:{method} equivalents. */
const V3_METHODS: Record<string, string> = {
  signupNewUser: "signUp",
  verifyPassword: "signInWithPassword",
  verifyCustomToken: "signInWithCustomToken",
  emailLinkSignin: "signInWithEmailLink",
  verifyAssertion: "signInWithIdp",
  sendVerificationCode: "sendVerificationCode",
  verifyPhoneNumber: "signInWithPhoneNumber",
  getAccountInfo: "lookup",
  setAccountInfo: "update",
  getOobConfirmationCode: "sendOobCode",
  resetPassword: "resetPassword",
  deleteAccount: "delete",
};

/** The reCAPTCHA token the Auth emulator answers recaptchaParams with. */
const EMULATOR_RECAPTCHA_STOKEN = "This-is-a-fake-token__Dont-send-this-to-the-Recaptcha-service__The-Auth-Emulator-does-not-support-Recaptcha";
/** The site key the Auth emulator answers recaptchaParams with. */
const EMULATOR_RECAPTCHA_SITE_KEY = "Fake-key__Do-not-send-this-to-Recaptcha_";

const CUSTOM_TOKEN_AUD = "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";

const bad = (m: string) => new IdtkError(400, m);

/** Methods with an admin form, by the name after "accounts:", and the admin route each one is. */
const BARE_ADMIN: Record<string, string> = { signUp: "", lookup: "lookup", update: "update", delete: "delete", sendOobCode: "sendOobCode" };

/** Better Auth / cinder auth error codes to Identity Toolkit error strings. */
function mapAuthError(status: number, body: any): IdtkError {
  const code = String(body?.code ?? "");
  if (status === 429) return bad("TOO_MANY_ATTEMPTS_TRY_LATER");
  if (/SIGN_UP_DISABLED|SIGNUP_DISABLED/.test(code)) return bad("OPERATION_NOT_ALLOWED");
  switch (code) {
    case "USER_ALREADY_EXISTS":
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL":
      return bad("EMAIL_EXISTS");
    case "INVALID_EMAIL_OR_PASSWORD":
    case "INVALID_PASSWORD":
    case "CREDENTIAL_ACCOUNT_NOT_FOUND":
      return bad("INVALID_LOGIN_CREDENTIALS");
    case "INVALID_EMAIL":
      return bad("INVALID_EMAIL");
    case "PASSWORD_TOO_SHORT":
      return bad("WEAK_PASSWORD : Password should be at least 8 characters");
    case "PASSWORD_TOO_LONG":
      return bad("WEAK_PASSWORD : Password is too long");
    case "USER_DISABLED":
    case "BANNED_USER":
      return bad("USER_DISABLED");
    case "REQUIRES_RECENT_LOGIN":
    case "SESSION_NOT_FRESH":
      return bad("CREDENTIAL_TOO_OLD_LOGIN_AGAIN");
    case "INVALID_CUSTOM_TOKEN":
      return bad("INVALID_CUSTOM_TOKEN");
    case "INVALID_TOKEN":
    case "EXPIRED_TOKEN":
      return bad("INVALID_OOB_CODE");
    case "TOKEN_EXPIRED":
      return bad("EXPIRED_OOB_CODE");
    case "INVALID_CALLBACK_URL":
    case "INVALID_REDIRECT_URL":
      return bad("INVALID_CONTINUE_URI");
    case "INVALID_PHONE_NUMBER":
      return bad("INVALID_PHONE_NUMBER : Invalid format.");
    case "SECOND_FACTOR_EXISTS":
      return bad(/phone/i.test(String(body?.message ?? "")) ? "SECOND_FACTOR_EXISTS : Phone number already enrolled as second factor for this account." : "SECOND_FACTOR_EXISTS");
    case "EMAIL_LINK_ORIGIN_NOT_ALLOWED":
      return bad("UNAUTHORIZED_DOMAIN");
    case "OPERATION_NOT_ALLOWED":
      return bad("OPERATION_NOT_ALLOWED");
    case "VALIDATION_ERROR":
      if (/email/i.test(String(body?.message ?? ""))) return bad("INVALID_EMAIL");
      return bad(`INVALID_ARGUMENT : ${String(body?.message ?? code)}`.slice(0, 200));
    case "INVALID_NAME":
    case "INVALID_IMAGE_URL":
      return bad(`INVALID_ARGUMENT : ${String(body?.message ?? code)}`.slice(0, 200));
    case "UNAUTHORIZED":
      return bad("INVALID_ID_TOKEN");
    case "USER_NOT_FOUND":
      return bad("USER_NOT_FOUND");
    case "INVALID_CODE":
      return bad("INVALID_CODE");
    case "INVALID_VERIFICATION_ID":
      return bad("INVALID_SESSION_INFO");
    case "INVALID_TWO_FACTOR_COOKIE":
      return bad("INVALID_PENDING_TOKEN");
    case "UNSUPPORTED_FIRST_FACTOR":
      return bad(`UNSUPPORTED_FIRST_FACTOR : ${String(body?.message ?? "A phone number cannot be set as a first factor on an SMS based MFA user.")}`);
    case "INVALID_MFA_PENDING_CREDENTIAL":
      return bad("INVALID_MFA_PENDING_CREDENTIAL");
    case "UNVERIFIED_EMAIL":
      return bad("UNVERIFIED_EMAIL : Need to verify email first before enrolling second factors.");
    case "PROVIDER_NOT_FOUND":
    case "ID_TOKEN_NOT_SUPPORTED":
      return bad("OPERATION_NOT_ALLOWED");
    case "OAUTH_LINK_ERROR":
      return bad("FEDERATED_USER_ID_ALREADY_LINKED");
    case "SOCIAL_ACCOUNT_ALREADY_LINKED":
      return bad("FEDERATED_USER_ID_ALREADY_LINKED");
    case "EMAIL_NOT_VERIFIED":
      return bad("EMAIL_EXISTS");
    case "FAILED_TO_GET_USER_INFO":
    case "USER_EMAIL_NOT_FOUND":
      return bad("INVALID_IDP_RESPONSE");
  }
  if (status === 401) return bad("INVALID_ID_TOKEN");
  if (status >= 500) return new IdtkError(500, "INTERNAL_ERROR");
  return bad(code || "INVALID_ARGUMENT");
}

function errorBody(e: IdtkError) {
  return { error: { code: e.status, message: e.message, errors: [{ message: e.message, domain: "global", reason: "invalid" }] } };
}

async function readRaw(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > max) throw new IdtkError(413, "INVALID_ARGUMENT : request too large");
    chunks.push(ch as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A cinder session token, the refresh tokens' format. */
const SESSION_TOKEN_RE = /^[A-Za-z0-9]{32}(\.[A-Za-z0-9+/=_%-]+)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const msString = (iso: string | null | undefined): string | undefined => (iso ? String(new Date(iso).getTime()) : undefined);

/** The same claims as an unsigned JWT (`alg: none`, empty signature), the Auth emulator's token format. */
function unsigned(token: string): string {
  return `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${token.split(".")[1] ?? ""}.`;
}

/** Unsigned base64url JSON segment. */
function jwtPart(s: string | undefined): any {
  try {
    return JSON.parse(Buffer.from(s ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function createIdentityToolkitHandler(opts: IdentityToolkitOptions) {
  const { server, admin } = opts;
  const prefix = (opts.prefix ?? "").replace(/\/+$/, "");
  const maxBody = opts.maxBodyBytes ?? 1 << 20;
  const ttl = 3600;
  const emu = opts.emulator ?? null;
  if (emu && !(admin as { emulator?: boolean }).emulator) throw new Error("cinder wire: the Auth emulator mode needs the admin auth created with emulator: true");
  if (emu && !(server as { emulator?: boolean }).emulator) throw new Error("cinder wire: the Auth emulator mode needs the auth server created with emulator: true");
  const adminAccess: IdentityAdminAccess | undefined = emu ? { ...opts.adminAccess, emulatorMode: true } : opts.adminAccess;
  const gate = adminGate(adminAccess);
  // The emulator hands out password hashes to admin calls; cinder does so only in that mode.
  const adminApi = adminMethods(
    admin,
    emu
      ? async (uids) => {
          const { rows } = await server.pool.query(`select "userId", password from account where "providerId" = 'credential' and password is not null and "userId" = any($1)`, [uids]);
          return new Map(rows.map((r: any) => [String(r.userId), String(r.password)]));
        }
      : undefined
  );
  const projectId = opts.projectId ?? server.projectId;
  const signers = signerKeys(opts.customTokenSigners);

  /**
   * A custom token minted elsewhere: RS256 by a configured service account (firebase-admin with real credentials), or
   * the unsigned tokens firebase-admin mints in emulator mode (only with adminAccess.emulatorMode). Returns null for
   * cinder's own tokens, which the auth server verifies itself.
   */
  function foreignCustomToken(token: string): { uid: string; claims?: Record<string, unknown> } | null {
    if (emu && token.trimStart().startsWith("{")) {
      // The Auth emulator also takes a custom token as plain JSON: {"uid": "...", "claims": {...}}.
      let o: any = null;
      try {
        o = JSON.parse(token);
      } catch {}
      if (!o || typeof o !== "object" || Array.isArray(o)) throw bad("INVALID_CUSTOM_TOKEN");
      if (!o.uid) throw bad("MISSING_IDENTIFIER");
      if (typeof o.uid !== "string" || o.uid.length > 128) throw bad("INVALID_CUSTOM_TOKEN");
      if (o.tenant_id || o.tenantId) throw bad("UNSUPPORTED_TENANT_OPERATION");
      const claims = o.claims && typeof o.claims === "object" && !Array.isArray(o.claims) ? o.claims : undefined;
      return { uid: o.uid, ...(claims ? { claims } : {}) };
    }
    const parts = token.split(".");
    const header = jwtPart(parts[0]);
    if (parts.length !== 3 || !header || typeof header !== "object") throw bad("INVALID_CUSTOM_TOKEN");
    if (header.alg === "HS256") return null;
    const payload = jwtPart(parts[1]);
    if (!payload || typeof payload !== "object") throw bad("INVALID_CUSTOM_TOKEN");
    if (emu) {
      // The Auth emulator reads any token without checking its signature or its times (a dev-only mode).
    } else if (header.alg === "none") {
      if (!adminAccess?.emulatorMode || parts[2] !== "") throw bad("INVALID_CUSTOM_TOKEN");
    } else if (header.alg === "RS256") {
      const key = typeof payload.iss === "string" ? signers.get(payload.iss) : undefined;
      if (!key || payload.sub !== payload.iss) throw bad("INVALID_CUSTOM_TOKEN");
      const ok = cryptoVerify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
      if (!ok) throw bad("INVALID_CUSTOM_TOKEN");
    } else throw bad("INVALID_CUSTOM_TOKEN");
    const now = Math.floor(Date.now() / 1000);
    if (payload.aud !== CUSTOM_TOKEN_AUD) throw bad("INVALID_CUSTOM_TOKEN");
    if (!emu && (typeof payload.exp !== "number" || payload.exp < now)) throw bad("INVALID_CUSTOM_TOKEN");
    if (!emu && typeof payload.iat === "number" && (payload.iat > now + 300 || payload.exp - payload.iat > 3600)) throw bad("INVALID_CUSTOM_TOKEN");
    if (emu && !payload.uid) throw bad("MISSING_IDENTIFIER");
    if (typeof payload.uid !== "string" || !payload.uid || payload.uid.length > 128) throw bad("INVALID_CUSTOM_TOKEN");
    if (payload.tenant_id) throw bad("UNSUPPORTED_TENANT_OPERATION");
    const claims = payload.claims && typeof payload.claims === "object" && !Array.isArray(payload.claims) ? payload.claims : undefined;
    return { uid: payload.uid, ...(claims ? { claims } : {}) };
  }

  /** Calls a cinder auth route as the original client (its address, origin and user agent). */
  async function call(
    req: IncomingMessage,
    route: string,
    init: { method?: "GET" | "POST"; body?: unknown; query?: Record<string, string>; session?: string; cookie?: string }
  ): Promise<{ data: any; sessionToken: string | null; cookies: string }> {
    const url = new URL(server.basePath + route, server.baseURL);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    const headers = new Headers();
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (init.session) headers.set("authorization", `Bearer ${init.session}`);
    if (init.cookie) headers.set("cookie", init.cookie);
    for (const h of ["origin", "user-agent", "x-forwarded-for", "x-real-ip", "forwarded"]) {
      const v = req.headers[h];
      if (typeof v === "string") headers.set(h, v);
    }
    // The only cookie sent on is the pending credential the client put in its request body, so no page can have made a
    // browser add it. Better Auth asks every request with a cookie for an Origin, which the native SDKs do not send.
    if (init.cookie && !headers.has("origin")) headers.set("origin", url.origin);
    const res = await server.handler(
      new Request(url, { method: init.method ?? "POST", headers, redirect: "manual", ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }),
      { ip: req.socket?.remoteAddress ?? null }
    );
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    if (res.status >= 400) {
      const e = mapAuthError(res.status, data);
      e.detail = data;
      throw e;
    }
    const set = typeof (res.headers as any).getSetCookie === "function" ? ((res.headers as any).getSetCookie() as string[]) : [];
    const cookies = set.map((c) => c.split(";")[0]!.trim()).filter((c) => c && !/=$/.test(c)).join("; ");
    return { data, sessionToken: res.headers.get("set-auth-token") ?? data?.token ?? null, cookies };
  }

  async function idTokenFor(req: IncomingMessage, session: string): Promise<string> {
    try {
      const { data } = await call(req, "/token", { method: "GET", session });
      if (!data?.token) throw bad("TOKEN_EXPIRED");
      // The emulator's ID tokens are unsigned; firebase-admin in emulator mode accepts no other kind.
      return emu ? unsigned(String(data.token)) : data.token;
    } catch (e) {
      if (e instanceof IdtkError && e.message === "INVALID_ID_TOKEN") throw bad("TOKEN_EXPIRED");
      throw e;
    }
  }

  /** The session behind a (verified, unrevoked) ID token, for routes that act as the user. */
  async function sessionOf(idToken: unknown): Promise<{ uid: string; session: string }> {
    const tok = str(idToken);
    if (!tok) throw bad("MISSING_ID_TOKEN");
    let decoded: any;
    try {
      decoded = await admin.verifyIdToken(tok, true);
    } catch (e: any) {
      // A revoked token (revokeRefreshTokens, sign-out elsewhere) is TOKEN_EXPIRED for Firebase, like an old one.
      if (e?.code === "auth/id-token-expired" || e?.code === "auth/id-token-revoked") throw bad("TOKEN_EXPIRED");
      if (e?.code === "auth/user-disabled") throw bad("USER_DISABLED");
      if (e?.code === "auth/user-not-found") throw bad("USER_NOT_FOUND");
      throw bad("INVALID_ID_TOKEN");
    }
    const payload = JSON.parse(Buffer.from(tok.split(".")[1] ?? "", "base64url").toString() || "{}");
    const sid = str(payload.sid);
    if (!sid) throw bad("INVALID_ID_TOKEN");
    const { rows } = await server.pool.query(`select token from session where id = $1 and "userId" = $2 and "expiresAt" > now()`, [sid, decoded.uid]);
    if (!rows[0]) throw bad("TOKEN_EXPIRED");
    return { uid: decoded.uid, session: rows[0].token };
  }

  /** Identity Toolkit UserInfo for a user id (accounts:lookup shape). */
  async function userInfo(uid: string): Promise<Record<string, any>> {
    try {
      return userJson(await admin.getUser(uid));
    } catch (e: any) {
      if (e?.code === "auth/user-not-found") throw bad("USER_NOT_FOUND");
      throw e;
    }
  }

  /** The session token and a fresh ID token, as Identity Toolkit token fields. */
  async function tokens(req: IncomingMessage, session: string) {
    return { idToken: await idTokenFor(req, session), refreshToken: session, expiresIn: String(ttl) };
  }

  /** mfaEnrollment:finalize and mfaSignIn:finalize answer with the two tokens only (no expiresIn). */
  async function mfaTokens(req: IncomingMessage, session: string) {
    return { idToken: await idTokenFor(req, session), refreshToken: session };
  }

  /** Better Auth provider id of a Firebase provider id (google.com, apple.com, oidc.x, ...). */
  function providerOf(providerId: string): string {
    const map: Record<string, string> = { "google.com": "google", "apple.com": "apple", "facebook.com": "facebook", "github.com": "github", "microsoft.com": "microsoft", "twitter.com": "twitter" };
    if (map[providerId]) return map[providerId];
    if (/^oidc\.[A-Za-z0-9_.-]+$/.test(providerId)) return providerId;
    throw bad(`INVALID_PROVIDER_ID : Provider Id is not supported: ${providerId}`);
  }

  /**
   * The multi-factor pending credential, carried by the client: the auth server's signed challenge cookie when it set
   * one (Better Auth's own TOTP needs it), else the pending sign-in's id (mfa-gate.ts).
   */
  const PENDING_ID_RE = /^2fa-[A-Za-z0-9]{32}$/;
  const pendingOf = (cookies: string, id?: unknown) =>
    cookies ? Buffer.from(cookies, "utf8").toString("base64url") : typeof id === "string" && PENDING_ID_RE.test(id) ? id : "";
  function pendingArgs(pending: unknown): { cookie?: string; body: { mfaPendingCredential?: string } } {
    const p = str(pending);
    if (!p) throw bad("MISSING_MFA_PENDING_CREDENTIAL");
    if (PENDING_ID_RE.test(p)) return { body: { mfaPendingCredential: p } };
    const c = Buffer.from(p, "base64url").toString("utf8");
    if (!/^[^\s;=]+=[^;]*(; [^\s;=]+=[^;]*)*$/.test(c)) throw bad("INVALID_PENDING_TOKEN");
    return { cookie: c, body: {} };
  }

  /** mfaInfo entries of the second factors of a pending sign-in (phone numbers masked). */
  async function pendingHints(req: IncomingMessage, credential: string) {
    const a = pendingArgs(credential);
    const { data } = await call(req, "/mfa/sign-in/hints", { body: a.body, ...(a.cookie ? { cookie: a.cookie } : {}) });
    return (Array.isArray(data?.hints) ? data.hints : []).map((h: any) => ({
      mfaEnrollmentId: h.uid,
      ...(h.displayName ? { displayName: h.displayName } : {}),
      ...(h.factorId === "phone" ? { phoneInfo: h.phoneNumber } : { totpInfo: {} }),
      ...(h.enrollmentTime ? { enrolledAt: new Date(h.enrollmentTime).toISOString() } : {}),
    }));
  }

  /**
   * The answer to a first factor of a user with second factors (Firebase: mfaPendingCredential + mfaInfo, no
   * tokens). `data` is the auth server's challenge answer, or null to start one for the signed-in `session` (a
   * link, which Firebase also makes pass a second factor).
   */
  async function pendingSignIn(
    req: IncomingMessage,
    kind: string,
    from: { data: any; cookies: string } | { session: string; signInProvider: string },
    extra: Record<string, unknown> = {}
  ) {
    let credential: string;
    let uid: string | undefined;
    if ("session" in from) {
      const { data } = await call(req, "/mfa/sign-in/pending", { body: { signInProvider: from.signInProvider }, session: from.session });
      credential = pendingOf("", data?.mfaPendingCredential);
    } else {
      credential = pendingOf(from.cookies, from.data?.mfaPendingCredential);
      uid = from.data?.user?.uid ? String(from.data.user.uid) : undefined;
    }
    if (!credential) throw new IdtkError(500, "INTERNAL_ERROR");
    return {
      kind: `identitytoolkit#${kind}`,
      ...(uid ? { localId: uid } : {}),
      ...extra,
      mfaPendingCredential: credential,
      mfaInfo: await pendingHints(req, credential),
    };
  }

  /** Whether the user has second factors (a link then asks for one, as Firebase does). */
  async function hasSecondFactors(uid: string): Promise<boolean> {
    const { rows } = await server.pool.query(`select "twoFactorEnabled" from "user" where id = $1`, [uid]);
    return !!rows[0]?.twoFactorEnabled;
  }

  /** Session id + factor in one sessionInfo string, since mfaSignIn:finalize names no enrollment for SMS. */
  const mfaSession = (factorUid: string, sessionInfo: string) => Buffer.from(JSON.stringify({ f: factorUid, s: sessionInfo })).toString("base64url");
  function mfaSessionOf(v: unknown): { f: string; s: string } {
    try {
      const o = JSON.parse(Buffer.from(String(v ?? ""), "base64url").toString("utf8"));
      if (typeof o?.f === "string" && typeof o?.s === "string") return o;
    } catch {}
    throw bad("INVALID_SESSION_INFO");
  }

  /** The sign-in response fields for a fresh session. */
  async function signedIn(req: IncomingMessage, session: string | null, kind: string, extra: Record<string, unknown> = {}) {
    if (!session) throw new IdtkError(500, "INTERNAL_ERROR");
    const idToken = await idTokenFor(req, session);
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString() || "{}");
    const info = await userInfo(String(payload.sub));
    return {
      kind: `identitytoolkit#${kind}`,
      localId: info.localId,
      ...(info.email ? { email: info.email } : {}),
      ...(info.displayName ? { displayName: info.displayName } : {}),
      idToken,
      refreshToken: session,
      expiresIn: String(ttl),
      ...extra,
    };
  }

  /**
   * Emulator mode: the Auth emulator's fake identity providers take the credential's token (id_token, access_token or
   * oauth_token) as the provider's claims, a JSON object or a JWT (no signature is checked), for any provider.
   */
  function emulatorIdpClaims(post: URLSearchParams): { claims: Record<string, unknown>; token: string; kind: "id" | "access" } | null {
    const id = post.get("id_token");
    const token = id ?? post.get("access_token") ?? post.get("oauth_token");
    if (!token) return null;
    let claims: unknown = null;
    if (token.trim().startsWith("{")) {
      try {
        claims = JSON.parse(token);
      } catch {
        return null;
      }
    } else {
      const parts = token.split(".");
      if (parts.length === 3 && jwtPart(parts[0])?.alg) claims = jwtPart(parts[1]);
    }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
    return { claims: claims as Record<string, unknown>, token, kind: id ? "id" : "access" };
  }

  /** The provider's account id as Firebase writes it in federatedId. */
  const federatedIdOf = (providerId: string, id: unknown) => (providerId === "google.com" && id ? `https://accounts.google.com/${id}` : id);

  /**
   * What the provider said about the user, as signInWithIdp answers it: the names, and rawUserInfo (the profile of
   * getAdditionalUserInfo), which for Google has its userinfo fields besides the token's.
   */
  function idpProfile(providerId: string, claims: Record<string, any>) {
    const google = {
      granted_scopes: `openid https://www.googleapis.com/auth/userinfo.profile${claims.email ? " https://www.googleapis.com/auth/userinfo.email" : ""}`,
      id: claims.sub,
      ...(claims.email ? { verified_email: !!claims.email_verified } : {}),
      locale: claims.locale ?? "en",
    };
    return {
      ...(claims.name ? { fullName: claims.name } : {}),
      ...(claims.given_name ? { firstName: claims.given_name } : {}),
      ...(claims.family_name ? { lastName: claims.family_name } : {}),
      ...(claims.screen_name ? { screenName: claims.screen_name } : {}),
      rawUserInfo: JSON.stringify(providerId === "google.com" ? { ...claims, ...google } : claims),
    };
  }

  async function emulatorIdpSignIn(req: IncomingMessage, b: any, providerId: string, fake: NonNullable<ReturnType<typeof emulatorIdpClaims>>) {
    const claims = fake.claims;
    if (typeof claims.sub !== "string" || !claims.sub) throw bad("INVALID_IDP_RESPONSE : the token has no sub claim");
    const session = b.idToken ? (await sessionOf(b.idToken)).session : undefined;
    const body = { providerId, claims };
    const echo = b.returnIdpCredential !== false ? (fake.kind === "id" ? { oauthIdToken: fake.token } : { oauthAccessToken: fake.token }) : {};
    let r: Awaited<ReturnType<typeof call>>;
    try {
      r = await call(req, "/emulator/idp-sign-in", { body, ...(session ? { session } : {}) });
    } catch (e) {
      if (e instanceof IdtkError && e.message === "NEED_CONFIRMATION") {
        // Firebase answers 200 with needConfirmation (the SDK's auth/account-exists-with-different-credential).
        const email = String(claims.email);
        const [owner, methods] = await Promise.all([admin.getUserByEmail(email).catch(() => null), call(req, "/account/sign-in-methods", { body: { email } })]);
        return {
          kind: "identitytoolkit#VerifyAssertionResponse",
          needConfirmation: true,
          providerId,
          federatedId: federatedIdOf(providerId, claims.sub),
          ...(owner ? { localId: owner.uid } : {}),
          email,
          verifiedProvider: methods.data?.methods ?? [],
          ...echo,
        };
      }
      if (e instanceof IdtkError && e.message === "ALREADY_LINKED_TO_USER") {
        // The user has this very identity: a 200 without tokens (the SDK's auth/credential-already-in-use).
        return { kind: "identitytoolkit#VerifyAssertionResponse", errorMessage: "FEDERATED_USER_ID_ALREADY_LINKED", providerId, federatedId: federatedIdOf(providerId, claims.sub), ...echo };
      }
      throw e;
    }
    const pendingExtra = async (u: string) => {
      const i = await userInfo(u);
      return { providerId, federatedId: federatedIdOf(providerId, claims.sub), localId: u, ...(i.email ? { email: i.email } : {}), emailVerified: !!i.emailVerified, ...echo, isNewUser: !!r.data?.isNewUser };
    };
    // A user with second factors: a pending credential instead of tokens (operations.js signInWithIdp), for a
    // sign-in and for a link alike.
    if (r.data?.twoFactorRedirect) return pendingSignIn(req, "VerifyAssertionResponse", { data: r.data, cookies: r.cookies }, await pendingExtra(String(r.data.user?.uid ?? "")));
    const sessionToken = session ?? r.sessionToken;
    if (!sessionToken) throw new IdtkError(500, "INTERNAL_ERROR");
    const uid = String(r.data?.user?.uid ?? "");
    if (session && (await hasSecondFactors(uid))) return pendingSignIn(req, "VerifyAssertionResponse", { session, signInProvider: providerId }, await pendingExtra(uid));
    const info = await userInfo(uid);
    return {
      kind: "identitytoolkit#VerifyAssertionResponse",
      federatedId: federatedIdOf(providerId, claims.sub),
      providerId,
      localId: uid,
      ...(info.email ? { email: info.email } : {}),
      emailVerified: !!info.emailVerified,
      ...(info.displayName ? { displayName: info.displayName } : {}),
      ...(info.photoUrl ? { photoUrl: info.photoUrl } : {}),
      ...(await tokens(req, sessionToken)),
      ...echo,
      ...idpProfile(providerId, claims),
      isNewUser: !!r.data?.isNewUser,
    };
  }

  const methods: Record<string, (req: IncomingMessage, b: any) => Promise<unknown>> = {
    async signUp(req, b) {
      const email = str(b.email);
      // Only an admin chooses the uid; second factors are enrolled (mfaEnrollment), not declared. The Auth emulator
      // takes the latter here, for tests.
      if (b.localId) throw bad("UNEXPECTED_PARAMETER : User ID");
      const factors = Array.isArray(b.mfaInfo) && b.mfaInfo.length ? distinctFactors(b.mfaInfo) : null;
      if (factors && !emu) throw bad("OPERATION_NOT_ALLOWED : second factors are enrolled with mfaEnrollment:start");
      const withFactors = async (r: Promise<any>) => {
        const out = await r;
        if (factors) await admin.updateUser(String(out.localId), { multiFactor: { enrolledFactors: factorsFrom(factors.map(({ mfaEnrollmentId: _id, ...f }: any) => f)) } } as any);
        return out;
      };
      if (b.idToken) {
        // linkWithCredential(user, EmailAuthProvider.credential(email, password)): the password goes to the signed-in user.
        if (!email) throw bad("MISSING_EMAIL");
        if (!EMAIL_RE.test(email)) throw bad("INVALID_EMAIL");
        const password = str(b.password);
        if (!password) throw bad("MISSING_PASSWORD");
        const { session } = await sessionOf(b.idToken);
        await call(req, "/account/link-credential", { body: { email, password }, session });
        return withFactors(signedIn(req, session, "SignupNewUserResponse"));
      }
      if (!email) {
        if (b.password) throw bad("MISSING_EMAIL");
        // An empty address is a form sent empty, not a wish for an anonymous account.
        if (b.email === "") throw bad("INVALID_EMAIL");
        // signInAnonymously (the auth server's `anonymous` switch, like Firebase's provider setting).
        // Off: ADMIN_ONLY_OPERATION, what Firebase answers when the anonymous provider is disabled.
        const { sessionToken } = await call(req, "/anonymous/sign-in", { body: {} }).catch((e) => {
          throw e instanceof IdtkError && e.message === "OPERATION_NOT_ALLOWED" ? bad("ADMIN_ONLY_OPERATION") : e;
        });
        return signedIn(req, sessionToken, "SignupNewUserResponse");
      }
      if (!EMAIL_RE.test(email)) throw bad("INVALID_EMAIL");
      const password = str(b.password);
      if (!password) throw bad("MISSING_PASSWORD");
      const { sessionToken } = await call(req, "/sign-up/email", { body: { email, password, name: str(b.displayName) ?? "" } });
      return withFactors(signedIn(req, sessionToken, "SignupNewUserResponse"));
    },
    async signInWithPassword(req, b) {
      if (b.email === undefined) throw bad("MISSING_EMAIL");
      const email = str(b.email);
      if (!email || !EMAIL_RE.test(email)) throw bad("INVALID_EMAIL");
      const password = str(b.password);
      if (!password) throw bad("MISSING_PASSWORD");
      const { data, sessionToken, cookies } = await call(req, "/sign-in/email", { body: { email, password } }).catch(async (e) => {
        // Without email enumeration protection Firebase tells an unknown address from a wrong password.
        if (!(e instanceof IdtkError) || e.message !== "INVALID_LOGIN_CREDENTIALS" || server.emailEnumerationProtection !== false) throw e;
        throw bad((await admin.getUserByEmail(email).catch(() => null)) ? "INVALID_PASSWORD" : "EMAIL_NOT_FOUND");
      });
      // The second step: mfaSignIn:start / mfaSignIn:finalize with this pending credential.
      if (data?.twoFactorRedirect) return pendingSignIn(req, "VerifyPasswordResponse", { data, cookies }, { email, registered: true });
      return signedIn(req, sessionToken, "VerifyPasswordResponse", { registered: true });
    },
    async signInWithCustomToken(req, b) {
      let token = str(b.token);
      if (!token) throw bad("MISSING_CUSTOM_TOKEN");
      const foreign = foreignCustomToken(token);
      if (foreign) {
        // Verified here; the sign-in itself still goes through the auth server's own route (rate limits, disabled
        // users, audit) with an equivalent cinder token.
        try {
          token = await admin.createCustomToken(foreign.uid, foreign.claims);
        } catch (e: any) {
          const reserved = /claim "([^"]+)" is reserved/.exec(String(e?.message ?? ""));
          throw bad(reserved ? `FORBIDDEN_CLAIM : ${reserved[1]}` : "INVALID_CUSTOM_TOKEN");
        }
      }
      const { sessionToken, data } = await call(req, "/custom-token/sign-in", { body: { token } });
      return signedIn(req, sessionToken, "VerifyCustomTokenResponse", { isNewUser: !!data?.isNewUser });
    },
    async signInWithEmailLink(req, b) {
      const oobCode = str(b.oobCode);
      if (!oobCode) throw bad("MISSING_OOB_CODE");
      if (b.idToken) {
        // linkWithCredential(user, EmailAuthProvider.credentialWithLink(email, link)).
        const { uid, session } = await sessionOf(b.idToken);
        await call(req, "/account/link-email-link", { body: { token: oobCode }, session });
        // Firebase answers a link to a user with second factors with a pending credential (operations.js signInWithEmailLink).
        if (await hasSecondFactors(uid)) {
          const info = await userInfo(uid);
          return pendingSignIn(req, "EmailLinkSigninResponse", { session, signInProvider: "emailLink" }, { localId: uid, ...(info.email ? { email: info.email } : {}), isNewUser: false });
        }
        return signedIn(req, session, "EmailLinkSigninResponse", { isNewUser: false });
      }
      const email = str(b.email);
      if (email) {
        // The link was sent to another address (Firebase: INVALID_EMAIL), and it stays usable for that one.
        const { data } = await call(req, "/account/check-action-code", { body: { code: oobCode } }).catch(() => ({ data: null }));
        if (data?.operation === "EMAIL_SIGNIN" && data.data?.email && String(data.data.email).toLowerCase() !== email.toLowerCase()) throw bad("INVALID_EMAIL : The email provided does not match the sign-in email address.");
      }
      const before = email ? await admin.getUserByEmail(email).catch(() => null) : null;
      const { sessionToken, data, cookies } = await call(req, "/magic-link/verify", { method: "GET", query: { token: oobCode } });
      if (data?.twoFactorRedirect) {
        const uid = String(data.user?.uid ?? "");
        const info = uid ? await userInfo(uid) : null;
        return pendingSignIn(req, "EmailLinkSigninResponse", { data, cookies }, { ...(info?.email ? { email: info.email } : {}), isNewUser: false });
      }
      // A used or unknown code redirects without a session.
      if (!sessionToken) throw bad("INVALID_OOB_CODE");
      return signedIn(req, sessionToken, "EmailLinkSigninResponse", { isNewUser: !!email && !before });
    },
    async sendVerificationCode(req, b) {
      const phoneNumber = str(b.phoneNumber);
      if (!phoneNumber) throw bad("INVALID_PHONE_NUMBER : Invalid format.");
      const appToken = str(b.recaptchaToken) ?? str(b.captchaResponse) ?? str(b.playIntegrityToken) ?? str(b.safetyNetToken);
      const { data } = await call(req, "/phone/send-code", { body: { phoneNumber, ...(appToken ? { appToken } : {}), purpose: "signIn" } });
      return { sessionInfo: data.verificationId };
    },
    async signInWithPhoneNumber(req, b) {
      if (b.temporaryProof) {
        const phoneNumber = str(b.phoneNumber);
        if (!phoneNumber) throw bad("MISSING_PHONE_NUMBER");
        if (b.idToken) {
          // A proof is given for a number another account has: linking it again says so, with the real error.
          const { uid } = await sessionOf(b.idToken);
          const owner = await admin.getUserByPhoneNumber(phoneNumber).catch(() => null);
          if (owner && owner.uid !== uid) throw bad("PHONE_NUMBER_EXISTS");
          throw bad("OPERATION_NOT_ALLOWED : a temporary proof signs in; it does not link");
        }
        const { data } = await call(req, "/phone/sign-in-with-proof", { body: { phoneNumber, temporaryProof: String(b.temporaryProof) } });
        const r = await signedIn(req, data.token, "VerifyPhoneNumberResponse");
        return { ...r, isNewUser: false, phoneNumber: (await userInfo(String(r.localId))).phoneNumber };
      }
      const sessionInfo = str(b.sessionInfo);
      if (!sessionInfo) throw bad("MISSING_SESSION_INFO");
      const code = str(b.code);
      if (!code) throw bad("MISSING_CODE");
      if (b.idToken) {
        // linkWithPhoneNumber / updatePhoneNumber (the same request; linkWithPhoneNumber checks for a linked number
        // itself): the code proves the number, which becomes the signed-in user's.
        const { uid, session } = await sessionOf(b.idToken);
        try {
          await call(req, "/phone/verify", { body: { verificationId: sessionInfo, code, operation: "update" }, session });
        } catch (e) {
          // Another account has the number: Firebase answers 200 with a temporary proof to sign in to that one.
          if (e instanceof IdtkError && e.detail?.temporaryProof) return { temporaryProof: e.detail.temporaryProof, phoneNumber: e.detail.phoneNumber };
          throw e;
        }
        const info = await userInfo(uid);
        return { ...(await tokens(req, session)), localId: uid, isNewUser: false, phoneNumber: info.phoneNumber };
      }
      if (b.operation === "REAUTH" || b.operation === 2) {
        // Reauthentication must not create an account: the number has to belong to one already.
        // The auth server's phone sign-in creates unknown numbers' accounts, so one created here is removed again.
        const { data } = await call(req, "/phone/verify", { body: { verificationId: sessionInfo, code, operation: "signIn" } });
        if (data?.isNewUser) {
          await admin.deleteUser(String(data.user?.uid ?? data.user?.id ?? ""));
          throw bad("USER_NOT_FOUND");
        }
        const r = await signedIn(req, data.token, "VerifyPhoneNumberResponse");
        return { ...r, isNewUser: false, phoneNumber: (await userInfo(String(r.localId))).phoneNumber };
      }
      const { data } = await call(req, "/phone/verify", { body: { verificationId: sessionInfo, code, operation: "signIn" } });
      const r = await signedIn(req, data.token, "VerifyPhoneNumberResponse");
      return { ...r, isNewUser: !!data.isNewUser, phoneNumber: (await userInfo(String(r.localId))).phoneNumber };
    },
    async signInWithIdp(req, b) {
      // The Auth emulator also reads the provider's answer from the page it came back to.
      const inUri = emu && !b.postBody && typeof b.requestUri === "string" ? /[?#](.*)$/.exec(b.requestUri)?.[1] : undefined;
      const post = new URLSearchParams(String(b.postBody ?? inUri ?? ""));
      if (inUri === undefined && (b.sessionId || b.pendingToken || (!b.postBody && b.requestUri))) {
        throw bad("OPERATION_NOT_ALLOWED : redirect and popup sign-in go through @cinderdb/auth/web; send the provider's ID token in postBody");
      }
      const providerId = post.get("providerId");
      if (!providerId) throw bad("INVALID_IDP_RESPONSE : providerId is missing in postBody");
      const fake = emu ? emulatorIdpClaims(post) : null;
      if (fake) return emulatorIdpSignIn(req, b, providerId, fake);
      const provider = providerOf(providerId);
      const token = post.get("id_token");
      if (!token) {
        if (post.get("access_token") || post.get("code") || post.get("oauth_token_secret")) {
          throw bad("OPERATION_NOT_ALLOWED : only provider ID tokens (id_token) are accepted; access tokens and codes are not");
        }
        throw bad("INVALID_IDP_RESPONSE : id_token is missing in postBody");
      }
      const idTokenBody = { token, ...(post.get("nonce") ? { nonce: post.get("nonce")! } : {}), ...(post.get("access_token") ? { accessToken: post.get("access_token")! } : {}) };
      const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn();
        } catch (e) {
          if (e instanceof IdtkError && /^(INVALID_OOB_CODE|INVALID_ID_TOKEN)$/.test(e.message)) throw bad("INVALID_IDP_RESPONSE : The supplied auth credential is malformed or has expired.");
          throw e;
        }
      };
      let uid: string;
      let session: string;
      let isNewUser = false;
      const claims = jwtPart(token.split(".")[1]) ?? {};
      const pendingExtra = async (u: string) => {
        const info = await userInfo(u);
        return { providerId, federatedId: federatedIdOf(providerId, claims.sub), localId: u, ...(info.email ? { email: info.email } : {}), emailVerified: !!info.emailVerified, ...(b.returnIdpCredential !== false ? { oauthIdToken: token } : {}) };
      };
      if (b.idToken) {
        const s = await sessionOf(b.idToken);
        await wrap(() => call(req, "/link-social", { body: { provider, idToken: idTokenBody }, session: s.session }));
        ({ uid, session } = s);
        // A link to a user with second factors: a pending credential, as Firebase (operations.js signInWithIdp).
        if (await hasSecondFactors(uid)) return pendingSignIn(req, "VerifyAssertionResponse", { session, signInProvider: providerId }, await pendingExtra(uid));
      } else {
        const { sessionToken, data, cookies } = await wrap(() => call(req, "/sign-in/social", { body: { provider, idToken: idTokenBody } }));
        if (data?.twoFactorRedirect) return pendingSignIn(req, "VerifyAssertionResponse", { data, cookies }, await pendingExtra(String(data.user?.uid ?? "")));
        if (!sessionToken) throw new IdtkError(500, "INTERNAL_ERROR");
        session = sessionToken;
        uid = String(data?.user?.id ?? "");
        const { rows } = await server.pool.query(`select count(*)::int as n from session where "userId" = $1`, [uid]);
        isNewUser = rows[0]?.n === 1;
      }
      const info = await userInfo(uid);
      const { rows } = await server.pool.query(`select "accountId" from account where "userId" = $1 and "providerId" = $2 limit 1`, [uid, provider]);
      return {
        kind: "identitytoolkit#VerifyAssertionResponse",
        federatedId: federatedIdOf(providerId, rows[0]?.accountId ?? claims.sub),
        providerId,
        localId: uid,
        ...(info.email ? { email: info.email } : {}),
        emailVerified: !!info.emailVerified,
        ...(info.displayName ? { displayName: info.displayName } : {}),
        ...(info.photoUrl ? { photoUrl: info.photoUrl } : {}),
        ...(await tokens(req, session)),
        ...(b.returnIdpCredential !== false ? { oauthIdToken: token } : {}),
        ...idpProfile(providerId, claims),
        isNewUser,
      };
    },
    async lookup(_req, b) {
      if (!b.idToken) throw bad("MISSING_ID_TOKEN");
      const { uid } = await sessionOf(b.idToken);
      return { kind: "identitytoolkit#GetAccountInfoResponse", users: [await userInfo(uid)] };
    },
    async update(req, b) {
      if (b.oobCode && !b.idToken) {
        // applyActionCode: email verification (and verify-and-change-email) links.
        // The answer names the account and the verified address, read from the code before it is used up.
        const { data } = await call(req, "/account/check-action-code", { body: { code: String(b.oobCode) } }).catch(() => ({ data: null }));
        await call(req, "/verify-email", { method: "GET", query: { token: String(b.oobCode) } }).catch((e) => {
          if (emu && e instanceof IdtkError && e.message === "EMAIL_EXISTS") emu.used(String(b.oobCode));
          throw e;
        });
        const email = (data as any)?.data?.email;
        const owner = email ? await admin.getUserByEmail(email).catch(() => null) : null;
        return { kind: "identitytoolkit#SetAccountInfoResponse", ...(owner ? { localId: owner.uid } : {}), ...(email ? { email, emailVerified: true } : {}), ...((data as any)?.operation === "VERIFY_AND_CHANGE_EMAIL" ? { newEmail: email } : {}) };
      }
      const { uid, session } = await sessionOf(b.idToken);
      // An identity is linked with the provider's own proof (signInWithIdp), never on the client's word.
      if (b.linkProviderUserInfo !== undefined) throw bad("OPERATION_NOT_ALLOWED : link a provider with accounts:signInWithIdp");
      // updateEmail: the auth server refuses it with email enumeration protection on (verifyBeforeUpdateEmail then).
      if (b.email !== undefined) await call(req, "/account/update-email", { body: { email: String(b.email) }, session });
      if (Array.isArray(b.deleteProvider)) {
        // unlink(user, providerId)
        for (const providerId of b.deleteProvider) await call(req, "/account/unlink", { body: { providerId: String(providerId) }, session });
      }
      const del = new Set<string>(Array.isArray(b.deleteAttribute) ? b.deleteAttribute : []);
      const profile: Record<string, unknown> = {};
      if (b.displayName !== undefined) profile.name = String(b.displayName);
      if (b.photoUrl !== undefined) profile.image = String(b.photoUrl);
      if (del.has("DISPLAY_NAME")) profile.name = "";
      if (del.has("PHOTO_URL")) profile.image = null;
      if (Object.keys(profile).length) await call(req, "/update-user", { body: profile, session });
      let tokens: Record<string, unknown> = {};
      if (b.password !== undefined) {
        const pw = str(b.password);
        if (!pw) throw bad("WEAK_PASSWORD : Password should be at least 8 characters");
        await call(req, "/account/update-password", { body: { newPassword: pw }, session });
        tokens = { idToken: await idTokenFor(req, session), refreshToken: session, expiresIn: String(ttl) };
      } else if ((b.returnSecureToken && Object.keys(profile).length) || b.email !== undefined || Array.isArray(b.deleteProvider)) {
        tokens = { idToken: await idTokenFor(req, session), refreshToken: session, expiresIn: String(ttl) };
      }
      const info = await userInfo(uid);
      const { createdAt: _c, lastLoginAt: _l, lastRefreshAt: _r, validSince: _v, customAttributes: _a, ...rest } = info;
      return { kind: "identitytoolkit#SetAccountInfoResponse", ...rest, ...tokens };
    },
    async createAuthUri(req, b) {
      // fetchSignInMethodsForEmail. Redirect sign-in (authUri) goes through @cinderdb/auth/web instead.
      const email = str(b.identifier) ?? str(b.email);
      if (!email) throw bad("MISSING_IDENTIFIER");
      if (!b.continueUri) throw bad("MISSING_CONTINUE_URI");
      if (!EMAIL_RE.test(email)) throw bad("INVALID_IDENTIFIER");
      if (!URL.canParse(String(b.continueUri))) throw bad("INVALID_CONTINUE_URI");
      const { data } = await call(req, "/account/sign-in-methods", { body: { email } });
      const methods: string[] = Array.isArray(data?.methods) ? data.methods : [];
      return {
        kind: "identitytoolkit#CreateAuthUriResponse",
        registered: methods.length > 0,
        // Left out with email enumeration protection, as in Firebase, which then says nothing about the address.
        ...(server.emailEnumerationProtection === false ? { allProviders: [...new Set(methods.map((m) => (m === "emailLink" ? "password" : m)))], signinMethods: methods } : {}),
        sessionId: str(b.sessionId) ?? randomUUID(),
      };
    },
    async sendOobCode(req, b) {
      const type = oobRequestType(b.requestType);
      const cont = str(b.continueUrl);
      if (type === "PASSWORD_RESET") {
        const email = str(b.email);
        if (!email) throw bad("MISSING_EMAIL");
        await call(req, "/request-password-reset", { body: { email, ...(cont ? { redirectTo: cont } : {}) } });
        return { kind: "identitytoolkit#GetOobConfirmationCodeResponse", email };
      }
      if (type === "VERIFY_EMAIL") {
        if (!b.idToken) throw bad("INVALID_ID_TOKEN");
        const { uid, session } = await sessionOf(b.idToken);
        const info = await userInfo(uid);
        if (!info.email) throw bad("MISSING_EMAIL");
        await call(req, "/send-verification-email", { body: { email: info.email, ...(cont ? { callbackURL: cont } : {}) }, session });
        return { kind: "identitytoolkit#GetOobConfirmationCodeResponse", email: info.email };
      }
      if (type === "EMAIL_SIGNIN") {
        const email = str(b.email);
        if (!email) throw bad("MISSING_EMAIL");
        // The Auth emulator does not ask for a continue URL.
        const callbackURL = cont ?? (emu ? "http://localhost" : null);
        if (!callbackURL) throw bad("MISSING_CONTINUE_URI");
        await call(req, "/sign-in/magic-link", { body: { email, callbackURL } });
        return { kind: "identitytoolkit#GetOobConfirmationCodeResponse", email };
      }
      if (type === "VERIFY_AND_CHANGE_EMAIL") {
        const newEmail = str(b.newEmail);
        if (!newEmail) throw bad("MISSING_NEW_EMAIL");
        const { uid, session } = await sessionOf(b.idToken);
        const { email } = await userInfo(uid);
        // Said only where Firebase says it: with email enumeration protection the answer tells nothing.
        if (server.emailEnumerationProtection === false && (await admin.getUserByEmail(newEmail).catch(() => null))) throw bad("EMAIL_EXISTS");
        await call(req, "/account/verify-before-update-email", { body: { newEmail, ...(cont ? { continueUrl: cont } : {}) }, session });
        return { kind: "identitytoolkit#GetOobConfirmationCodeResponse", ...(email ? { email } : {}) };
      }
      throw bad("INVALID_REQ_TYPE");
    },
    async resetPassword(req, b) {
      const oobCode = str(b.oobCode);
      if (!oobCode) throw bad("MISSING_OOB_CODE");
      if (b.newPassword === undefined) {
        // checkActionCode: what the code is for, without using it up. An email sign-in code does not tell its address.
        const { data } = await call(req, "/account/check-action-code", { body: { code: oobCode } });
        const requestType = data?.operation;
        const { email, previousEmail } = data?.data ?? {};
        return {
          kind: "identitytoolkit#ResetPasswordResponse",
          requestType,
          ...(requestType === "EMAIL_SIGNIN" ? {} : requestType === "VERIFY_AND_CHANGE_EMAIL" ? { email: previousEmail, newEmail: email } : { email }),
        };
      }
      const { data } = await call(req, "/account/password-reset-info", { body: { token: oobCode } });
      await call(req, "/reset-password", { body: { token: oobCode, newPassword: String(b.newPassword) } });
      return { kind: "identitytoolkit#ResetPasswordResponse", email: data?.email, requestType: "PASSWORD_RESET" };
    },
    async delete(req, b) {
      const { session } = await sessionOf(b.idToken);
      await call(req, "/account/delete", { body: {}, session });
      return { kind: "identitytoolkit#DeleteAccountResponse" };
    },
  };

  /** Identity Toolkit v2 multi-factor routes (/v2/accounts/mfaEnrollment:*, /v2/accounts/mfaSignIn:*). */
  const mfa: Record<string, (req: IncomingMessage, b: any) => Promise<unknown>> = {
    async "mfaEnrollment:start"(req, b) {
      const { session } = await sessionOf(b.idToken);
      if (b.totpEnrollmentInfo) {
        const { data } = await call(req, "/mfa/totp/secret", { body: {}, session });
        return {
          totpSessionInfo: {
            sharedSecretKey: data.secretKey,
            verificationCodeLength: data.codeLength,
            hashingAlgorithm: data.hashingAlgorithm,
            periodSec: data.codeIntervalSeconds,
            sessionInfo: data.sessionInfo,
            finalizeEnrollmentTime: data.enrollmentCompletionDeadline,
          },
        };
      }
      const phone = b.phoneEnrollmentInfo;
      if (!phone) throw bad("INVALID_ARGUMENT : phoneEnrollmentInfo or totpEnrollmentInfo is required");
      const phoneNumber = str(phone.phoneNumber);
      if (!phoneNumber) throw bad("MISSING_PHONE_NUMBER");
      const appToken = str(phone.recaptchaToken) ?? str(phone.captchaResponse) ?? str(phone.playIntegrityToken);
      const { data } = await call(req, "/mfa/phone/start-enrollment", { body: { phoneNumber, ...(appToken ? { appToken } : {}) }, session });
      return { phoneSessionInfo: { sessionInfo: data.sessionInfo } };
    },
    async "mfaEnrollment:finalize"(req, b) {
      const { session } = await sessionOf(b.idToken);
      const displayName = str(b.displayName);
      if (b.totpVerificationInfo) {
        const v = b.totpVerificationInfo;
        if (!str(v.verificationCode)) throw bad("MISSING_CODE");
        await call(req, "/mfa/enroll", { body: { factorId: "totp", sessionInfo: String(v.sessionInfo ?? ""), code: String(v.verificationCode), displayName }, session });
      } else if (b.phoneVerificationInfo) {
        const v = b.phoneVerificationInfo;
        if (!str(v.code)) throw bad("MISSING_CODE");
        await call(req, "/mfa/enroll", { body: { factorId: "phone", sessionInfo: String(v.sessionInfo ?? ""), code: String(v.code), displayName }, session });
      } else throw bad("INVALID_ARGUMENT : phoneVerificationInfo or totpVerificationInfo is required");
      return mfaTokens(req, session);
    },
    async "mfaEnrollment:withdraw"(req, b) {
      const { session } = await sessionOf(b.idToken);
      const id = str(b.mfaEnrollmentId);
      if (!id) throw bad("MISSING_MFA_ENROLLMENT_ID");
      await call(req, "/mfa/unenroll", { body: { factorUid: id }, session });
      return tokens(req, session);
    },
    async "mfaSignIn:start"(req, b) {
      const pending = pendingArgs(b.mfaPendingCredential);
      const id = str(b.mfaEnrollmentId);
      if (!id) throw bad("MISSING_MFA_ENROLLMENT_ID");
      const info = b.phoneSignInInfo ?? {};
      const appToken = str(info.recaptchaToken) ?? str(info.captchaResponse) ?? str(info.playIntegrityToken);
      const { data } = await call(req, "/mfa/sign-in/send-sms", { body: { factorUid: id, ...(appToken ? { appToken } : {}), ...pending.body }, ...(pending.cookie ? { cookie: pending.cookie } : {}) });
      return { phoneResponseInfo: { sessionInfo: mfaSession(id, data.sessionInfo) } };
    },
    async "mfaSignIn:finalize"(req, b) {
      const pending = pendingArgs(b.mfaPendingCredential);
      let body: Record<string, string>;
      let route = "/mfa/sign-in/finalize";
      if (b.totpVerificationInfo) {
        const id = str(b.mfaEnrollmentId);
        if (!id) throw bad("MISSING_MFA_ENROLLMENT_ID");
        const code = String(b.totpVerificationInfo.verificationCode ?? "");
        // "totp" is the authenticator of cinder's built-in two-factor plugin.
        if (id === "totp") {
          route = "/two-factor/verify-totp";
          body = { code };
        } else body = { factorUid: id, code };
      } else if (b.phoneVerificationInfo) {
        const v = b.phoneVerificationInfo;
        const { f, s: sessionInfo } = mfaSessionOf(v.sessionInfo);
        body = { factorUid: f, code: String(v.code ?? ""), sessionInfo };
      } else throw bad("INVALID_ARGUMENT : phoneVerificationInfo or totpVerificationInfo is required");
      if (route === "/two-factor/verify-totp" && !pending.cookie) throw bad("INVALID_PENDING_TOKEN");
      const { data, sessionToken } = await call(req, route, { body: { ...body, ...(route === "/two-factor/verify-totp" ? {} : pending.body) }, ...(pending.cookie ? { cookie: pending.cookie } : {}) });
      const session = sessionToken ?? data?.token;
      if (!session) throw new IdtkError(500, "INTERNAL_ERROR");
      return mfaTokens(req, session);
    },
  };

  async function refresh(req: IncomingMessage, b: Record<string, unknown>) {
    // Google's token endpoint takes the form names and, in JSON, the camelCase ones.
    const grant = b.grant_type ?? b.grantType;
    if (!grant) throw bad("MISSING_GRANT_TYPE");
    if (grant !== "refresh_token") throw bad("INVALID_GRANT_TYPE");
    const rt = str(b.refresh_token ?? b.refreshToken);
    if (!rt) throw bad("MISSING_REFRESH_TOKEN");
    let idToken: string;
    try {
      idToken = await idTokenFor(req, rt);
    } catch (e) {
      if (e instanceof IdtkError && (e.message === "TOKEN_EXPIRED" || e.message === "INVALID_ID_TOKEN")) {
        // A refresh token this server once gave out, whose session is over (signed out, revoked, disabled, expired):
        // TOKEN_EXPIRED, on which firebase/auth signs the user out. INVALID_REFRESH_TOKEN would leave them half in.
        throw bad(SESSION_TOKEN_RE.test(rt) ? "TOKEN_EXPIRED" : "INVALID_REFRESH_TOKEN");
      }
      throw e;
    }
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString() || "{}");
    return {
      access_token: idToken,
      expires_in: String(ttl),
      token_type: "Bearer",
      refresh_token: rt,
      id_token: idToken,
      user_id: payload.sub,
      project_id: server.projectId,
    };
  }

  /** The Auth emulator's /emulator/v1/projects/{p}/... endpoints (only with `emulator`). */
  async function emulatorRoute(what: string, method: string): Promise<unknown> {
    if (what === "accounts" && method === "DELETE") {
      // Every account goes, through admin (events, sessions, factors), like the emulator's reset; so do the codes.
      for (;;) {
        const page = await admin.listUsers(1000);
        if (!page.users.length) break;
        const r = await admin.deleteUsers(page.users.map((u) => u.uid));
        if (r.failureCount) throw new IdtkError(500, "INTERNAL_ERROR");
      }
      emu!.clear();
      return {};
    }
    if (what === "oobCodes" && method === "GET") return { oobCodes: emu!.oobCodes() };
    if (what === "verificationCodes" && method === "GET") return { verificationCodes: emu!.verificationCodes() };
    throw new IdtkError(404, "NOT_FOUND");
  }

  function cors(req: IncomingMessage, res: ServerResponse, methods = "POST, OPTIONS") {
    const origin = req.headers.origin;
    if (!origin || (opts.allowedOrigins && !opts.allowedOrigins.includes(origin))) return;
    res.setHeader("access-control-allow-origin", opts.allowedOrigins ? origin : "*");
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-methods", methods);
    res.setHeader("access-control-allow-headers", String(req.headers["access-control-request-headers"] ?? "content-type, x-client-version, x-firebase-gmpid, x-firebase-client, x-firebase-appcheck, x-firebase-locale"));
    res.setHeader("access-control-max-age", "3600");
  }

  function send(res: ServerResponse, status: number, body: unknown) {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(s) });
    res.end(s);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
    // The legacy v3 relyingparty paths (www.googleapis.com/identitytoolkit/v3/relyingparty/{method}) that older
    // SDKs and firebase-admin's integration suites still post to: the same methods under their old names.
    const v3 = /^\/www\.googleapis\.com\/identitytoolkit\/v3\/relyingparty\/([A-Za-z]+)$/.exec(p);
    const idtk = v3 ? [p, Object.hasOwn(V3_METHODS, v3[1]) ? V3_METHODS[v3[1]] : `v3:${v3[1]}`] : /^\/identitytoolkit\.googleapis\.com\/v1\/accounts:([A-Za-z]+)$/.exec(p);
    // The Auth emulator also takes admin calls without a project in the path, told apart by their credentials.
    const bare = emu && idtk && req.method === "POST" && /^Bearer /i.test(String(req.headers.authorization ?? "")) ? BARE_ADMIN[idtk[1]] : undefined;
    const v2 = /^\/identitytoolkit\.googleapis\.com\/v2\/accounts\/(mfa(?:Enrollment|SignIn):[A-Za-z]+)$/.exec(p);
    const sts = p === "/securetoken.googleapis.com/v1/token";
    const emuPath = emu ? /^\/emulator\/v1\/projects\/([^/]+)\/(accounts|oobCodes|verificationCodes)$/.exec(p) : null;
    if (emuPath) {
      cors(req, res, "GET, DELETE, OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      try {
        if (decodeURIComponent(emuPath[1]) !== projectId) throw bad("INVALID_PROJECT_ID");
        send(res, 200, await emulatorRoute(emuPath[2], String(req.method)));
      } catch (e) {
        const err = e instanceof IdtkError ? e : new IdtkError(500, "INTERNAL_ERROR");
        if (!(e instanceof IdtkError)) opts.onError?.(e);
        send(res, err.status, errorBody(err));
      }
      return true;
    }
    if (p === "/identitytoolkit.googleapis.com/v1/recaptchaParams" || p === "/identitytoolkit.googleapis.com/v2/recaptchaConfig") {
      cors(req, res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      try {
        const key = url.searchParams.get("key");
        if (opts.apiKeys && (!key || !opts.apiKeys.includes(key))) throw bad("API key not valid. Please pass a valid API key.");
        const { data } = await call(req, "/phone/recaptcha-params", { method: "GET" });
        // Emulator mode without a site key: the Auth emulator's fake key, so RecaptchaVerifier renders its mock widget.
        const siteKey = data?.recaptchaSiteKey ?? (emu ? EMULATOR_RECAPTCHA_SITE_KEY : null);
        if (p.endsWith("recaptchaParams")) send(res, 200, { kind: "identitytoolkit#GetRecaptchaParamResponse", ...(emu ? { recaptchaStoken: EMULATOR_RECAPTCHA_STOKEN } : {}), ...(siteKey ? { recaptchaSiteKey: siteKey } : {}) });
        // reCAPTCHA Enterprise is not used: nothing is enforced through this config.
        else send(res, 200, { recaptchaEnforcementState: [] });
      } catch (e) {
        const err = e instanceof IdtkError ? e : new IdtkError(500, "INTERNAL_ERROR");
        if (!(e instanceof IdtkError)) opts.onError?.(e);
        send(res, err.status, errorBody(err));
      }
      return true;
    }
    const adm = bare !== undefined ? ["", encodeURIComponent(projectId), undefined, bare] : /^\/identitytoolkit\.googleapis\.com\/v1\/projects\/([^/:]+)(\/tenants\/[^/:]+)?(?:\/accounts(?::([A-Za-z]+))?|:([A-Za-z]+))$/.exec(p);
    if (adm) {
      cors(req, res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      try {
        gate(req);
        if (decodeURIComponent(adm[1]!) !== projectId) throw bad("INVALID_PROJECT_ID");
        if (adm[2]) throw bad("UNSUPPORTED_TENANT_OPERATION : tenants are not supported");
        const verb = adm[3] ?? (adm[4] ? `:${adm[4]}` : "");
        let body: any = {};
        if (req.method === "GET") body = Object.fromEntries(url.searchParams);
        else if (req.method === "POST") {
          const raw = await readRaw(req, maxBody);
          if (raw) {
            try {
              body = JSON.parse(raw);
            } catch {
              throw bad("INVALID_ARGUMENT : Invalid JSON payload received.");
            }
          }
        } else throw new IdtkError(404, "NOT_FOUND");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("INVALID_ARGUMENT");
        const route: Record<string, (b: any) => Promise<unknown>> = {
          "": adminApi.create,
          lookup: adminApi.lookup,
          batchGet: adminApi.batchGet,
          update: adminApi.update,
          delete: adminApi.delete,
          batchDelete: adminApi.batchDelete,
          batchCreate: adminApi.batchCreate,
          sendOobCode: adminApi.sendOobCode,
          ":createSessionCookie": adminApi.createSessionCookie,
        };
        // The Auth emulator does not ask for a continue URL.
        if (verb === "sendOobCode") body.requestType = oobRequestType(body.requestType);
        if (emu && verb === "sendOobCode" && body.requestType === "EMAIL_SIGNIN" && !body.continueUrl) body.continueUrl = "http://localhost";
        const fn = route[verb];
        if (!fn || (req.method === "GET") !== (verb === "batchGet")) throw new IdtkError(404, `NOT_FOUND : ${verb || "accounts"} is not implemented`);
        const out: any = await fn(body);
        if (emu && verb === "sendOobCode" && out.oobCode) emu.generated({ email: out.email, requestType: body.requestType, oobCode: out.oobCode, oobLink: out.oobLink });
        send(res, 200, out);
      } catch (e) {
        const err = e instanceof IdtkError ? e : new IdtkError(500, "INTERNAL_ERROR");
        if (!(e instanceof IdtkError)) opts.onError?.(e);
        send(res, err.status, errorBody(err));
      }
      return true;
    }
    if (!idtk && !sts && !v2) return false;
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }
    try {
      if (req.method !== "POST") throw new IdtkError(404, "NOT_FOUND");
      const key = url.searchParams.get("key");
      if (opts.apiKeys && (!key || !opts.apiKeys.includes(key))) throw bad("API key not valid. Please pass a valid API key.");
      const raw = await readRaw(req, maxBody);
      const ct = String(req.headers["content-type"] ?? "");
      let body: any = {};
      if (ct.includes("application/x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(raw));
      else if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          throw bad("INVALID_ARGUMENT : Invalid JSON payload received.");
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("INVALID_ARGUMENT");
      let out: unknown;
      if (sts) out = await refresh(req, body);
      else if (v2) {
        const fn = mfa[v2[1]];
        if (!fn) throw new IdtkError(404, `NOT_FOUND : ${v2[1]} is not implemented`);
        out = await fn(req, body);
        const sms = str((body.phoneVerificationInfo as any)?.sessionInfo);
        if (emu && sms) emu.used(v2[1] === "mfaSignIn:finalize" ? mfaSessionOf(sms).s : sms);
      } else {
        const fn = Object.hasOwn(methods, idtk![1]) ? methods[idtk![1]] : undefined;
        if (!fn) throw new IdtkError(404, `NOT_FOUND : ${v3 ? `relyingparty/${v3[1]}` : `accounts:${idtk![1]}`} is not implemented`);
        out = await fn(req, body);
        // checkActionCode (resetPassword without a new password) only reads its code.
        const used = str(body.sessionInfo) ?? (idtk![1] === "resetPassword" && body.newPassword === undefined ? null : str(body.oobCode));
        if (emu && used) emu.used(used);
      }
      send(res, 200, out);
    } catch (e) {
      const err = e instanceof IdtkError ? e : new IdtkError(500, "INTERNAL_ERROR");
      if (!(e instanceof IdtkError)) opts.onError?.(e);
      send(res, err.status, errorBody(err));
    }
    return true;
  };
}
