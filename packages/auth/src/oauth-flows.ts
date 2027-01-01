/**
 * OAuth flows the Firebase client needs beyond the sign-in popup: signInWithRedirect / getRedirectResult,
 * reauthenticateWithRedirect, linkWithPopup and linkWithRedirect, for every configured provider (Google, GitHub,
 * Apple, Microsoft, Facebook, Twitter/X and generic OIDC).
 *
 *   1. POST {basePath}/cinder-oauth/prepare (bearer for link and reauthenticate) stores a single-use intent and
 *      returns `startUrl`.
 *   2. The browser navigates (top level, or in the popup) to GET {basePath}/cinder-oauth/start?intent=..., which
 *      starts Better Auth's sign-in or link-social flow with first-party cookies and a signed flow cookie.
 *   3. On the provider callback, a hook takes over the response:
 *      - popup: a page that posts the result to the opener (origin and nonce checked by the client);
 *      - redirect: a 302 to the app page with `?cinder_oauth_result=<code>`; the page redeems the code with
 *        POST {basePath}/cinder-oauth/redeem { code, nonce }, where only the browser that started the flow knows
 *        the nonce (it sent its sha256 at step 1), so a result code alone is worthless.
 *
 * App pages that receive codes in their URL must be on an exact `emailLinkOrigins` origin; popup openers must be
 * trusted origins. Server only.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { APIError, createAuthEndpoint, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import type { Pool } from "pg";
import * as z from "zod";
import { randomToken } from "./action-codes.ts";
import { endPendingSignIn, pendingSignInOf } from "./mfa-gate.ts";
import { setSessionProvider } from "./identity.ts";
import { isPlaceholderEmail, toFirebaseProviderId } from "./shared.ts";

export const OAUTH_INTENT_PREFIX = "cinder-oauth-intent:";
export const OAUTH_RESULT_PREFIX = "cinder-oauth-result:";
export const OAUTH_RESULT_PARAM = "cinder_oauth_result";
export const OAUTH_FLOW_MESSAGE_TYPE = "cinder:oauth";
const FLOW_COOKIE = "cinder.oauth_flow";
const INTENT_TTL_SECONDS = 10 * 60;
const RESULT_TTL_SECONDS = 3 * 60;

type Mode = "signIn" | "link" | "reauthenticate";
type Transport = "redirect" | "popup";

interface Intent {
  provider: string;
  mode: Mode;
  transport: Transport;
  redirectUrl: string | null;
  popupOrigin: string | null;
  popupNonce: string | null;
  nonceHash: string | null;
  scopes: string[];
  loginHint: string | null;
  userId: string | null;
  sessionToken: string | null;
  /** The session a link belongs to: in the flow cookie instead of its token. */
  sessionId?: string;
}

export interface OAuthFlowResult {
  mode: Mode;
  providerId: string;
  /** Session token of the sign-in (signIn, reauthenticate). */
  token?: string;
  linked?: boolean;
  /** Firebase additionalUserInfo: whether this sign-in created the account, the provider's profile, its username. */
  isNewUser?: boolean;
  profile?: Record<string, unknown>;
  username?: string;
  error?: { code: string; message: string };
  /** A user with second factors: no session yet, the pending sign-in a second factor completes (mfa-gate.ts). */
  mfa?: { mfaPendingCredential: string; signInProvider: string };
}

/** Profile fields never sent to the browser (some providers echo tokens or secrets in the user payload). */
const PROFILE_DROP = /token|secret|password|^nonce$|^at_hash$|^c_hash$/i;

/** The provider profile as Firebase's additionalUserInfo.profile: plain JSON, at most 16 KB, without token fields. */
function profileForClient(profile: unknown): Record<string, unknown> | undefined {
  if (!profile || typeof profile !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(profile as Record<string, unknown>)) if (!PROFILE_DROP.test(k) && v !== undefined) out[k] = v;
  try {
    const json = JSON.stringify(out);
    return json.length <= 16_384 ? (JSON.parse(json) as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Profile email the provider returned during this request (for an anonymous account that links its first provider). */
export const providerProfileStore = new AsyncLocalStorage<{
  email?: string;
  emailVerified?: boolean;
  /** The provider's raw profile (additionalUserInfo.profile). */
  profile?: Record<string, unknown>;
  username?: string;
  /** Set when this request created a user (additionalUserInfo.isNewUser). */
  createdUserId?: string;
}>();

/** Wraps a provider's `mapProfileToUser` so the request remembers the email the provider vouched for. */
export function rememberProfileEmail<T extends Record<string, any>>(providerOptions: T): T {
  const inner = providerOptions.mapProfileToUser as ((p: any) => any) | undefined;
  return {
    ...providerOptions,
    mapProfileToUser: async (profile: any) => {
      const mapped = inner ? await inner(profile) : {};
      const store = providerProfileStore.getStore();
      if (store) {
        store.profile = profileForClient(profile);
        const login = profile?.login ?? profile?.username ?? profile?.screen_name ?? profile?.preferred_username;
        if (typeof login === "string") store.username = login;
        const email = mapped?.email ?? profile?.email ?? profile?.mail ?? profile?.data?.email;
        if (typeof email === "string") {
          store.email = email.toLowerCase();
          const v = mapped?.emailVerified ?? profile?.email_verified ?? profile?.verified_email ?? profile?.verified;
          store.emailVerified = v === true || v === "true";
        }
      }
      return mapped ?? {};
    },
  };
}

/** Better Auth callback error -> Firebase error code. */
export function firebaseOAuthError(code: string | null | undefined): string {
  switch (String(code ?? "").toLowerCase()) {
    case "account_not_linked":
    case "unable_to_link_account":
    case "email_doesn't_match":
    case "email_does_not_match":
      return "auth/account-exists-with-different-credential";
    case "account_already_linked_to_different_user":
      return "auth/credential-already-in-use";
    case "access_denied":
      return "auth/user-cancelled";
    case "signup_disabled":
    case "new_user_signup_disabled":
      return "auth/admin-restricted-operation";
    case "user_disabled":
    case "banned":
      return "auth/user-disabled";
    case "provider_not_found":
      return "auth/operation-not-allowed";
    case "state_mismatch":
    case "state_not_found":
    case "invalid_callback_request":
      return "auth/missing-or-invalid-nonce";
    default:
      return "auth/internal-error";
  }
}

const COMPLETE_SCRIPT = `(function () {
  var el = document.getElementById("cinder-oauth-result");
  if (!el) return;
  var p;
  try { p = JSON.parse(el.textContent || ""); } catch (e) { return; }
  var target = window.opener || window.parent;
  if (target && target !== window) {
    try { target.postMessage(p.message, p.targetOrigin); } catch (e) {}
  }
  window.close();
})();`;
const COMPLETE_SCRIPT_HASH = "sha256-" + createHash("sha256").update(COMPLETE_SCRIPT).digest("base64");

function inlineJson(v: unknown): string {
  return JSON.stringify(v).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export interface OAuthFlowDeps {
  pool: Pool;
  secret: string;
  baseURL: string;
  basePath: string;
  /** Exact origins that may receive a result code in their URL. */
  linkOrigins: Set<string>;
  /** Late-bound Better Auth instance (for auth.api.signInSocial / linkSocial). */
  auth: () => any;
}

export function createOAuthFlows(d: OAuthFlowDeps) {
  const mac = (s: string) => createHmac("sha256", d.secret).update("cinder-oauth-flow\u0000" + s).digest("base64url");
  const secure = d.baseURL.startsWith("https://");
  const cookiePath = d.basePath.replace(/\/+$/, "") || "/";
  const prefix = d.baseURL.replace(/\/+$/, "") + d.basePath.replace(/\/+$/, "");

  function flowCookie(value: string, maxAge: number): string {
    return `${FLOW_COOKIE}=${value}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  function readFlowCookie(headers: Headers | undefined): Intent | null {
    const raw = headers?.get("cookie") ?? "";
    for (const part of raw.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k !== FLOW_COOKIE) continue;
      const [body, sig] = rest.join("=").split(".");
      if (!body || !sig) return null;
      const expected = Buffer.from(mac(body));
      const got = Buffer.from(sig);
      if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
      try {
        return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      } catch {
        return null;
      }
    }
    return null;
  }

  const originOf = (u: string) => {
    try {
      const o = new URL(u).origin;
      return o === "null" ? null : o;
    } catch {
      return null;
    }
  };

  /** GET {basePath}/cinder-oauth/start: served by server.ts before Better Auth (it needs auth.api with headers). */
  async function start(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get("intent") ?? "";
    const html = (status: number, text: string) =>
      new Response(`<!doctype html><meta charset="utf-8"><title>Sign-in</title><p>${text}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    if (!/^[A-Za-z0-9]{16,64}$/.test(id)) return html(400, "This sign-in link is not valid.");
    const { rows } = await d.pool.query(`delete from verification where identifier = $1 and "expiresAt" > now() returning value`, [OAUTH_INTENT_PREFIX + id]);
    if (!rows[0]) return html(400, "This sign-in link has expired. Start again from the app.");
    const intent = JSON.parse(rows[0].value) as Intent;
    const doneURL = `${prefix}/cinder-oauth/done`;
    const headers = new Headers();
    for (const h of ["user-agent", "x-cinder-client-ip"]) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    let result: { headers: Headers; response: any };
    try {
      if (intent.mode === "link") {
        headers.set("authorization", `Bearer ${intent.sessionToken}`);
        result = await d.auth().api.linkSocialAccount({
          body: { provider: intent.provider, callbackURL: doneURL, errorCallbackURL: doneURL, disableRedirect: true, ...(intent.scopes.length ? { scopes: intent.scopes } : {}) },
          headers,
          returnHeaders: true,
        });
      } else {
        result = await d.auth().api.signInSocial({
          body: {
            provider: intent.provider,
            callbackURL: doneURL,
            errorCallbackURL: doneURL,
            newUserCallbackURL: doneURL,
            disableRedirect: true,
            ...(intent.scopes.length ? { scopes: intent.scopes } : {}),
            ...(intent.loginHint ? { loginHint: intent.loginHint } : {}),
          },
          headers,
          returnHeaders: true,
        });
      }
    } catch (e: any) {
      console.warn("[cinder/auth] OAuth flow could not start:", e?.body?.code ?? e?.message ?? e);
      return finish(intent, { mode: intent.mode, providerId: intent.provider, error: { code: firebaseOAuthError(e?.body?.code), message: e?.body?.message ?? "The sign-in could not start." } });
    }
    const target = result.response?.url;
    if (typeof target !== "string" || !target) return html(500, "The sign-in could not start.");
    const out = new Headers({ location: target, "cache-control": "no-store" });
    for (const c of result.headers.getSetCookie?.() ?? []) out.append("set-cookie", c);
    const { sessionToken, ...marker } = intent;
    if (intent.mode === "link") marker.sessionId = (await d.pool.query(`select id from session where token = $1`, [sessionToken])).rows[0]?.id;
    const body = Buffer.from(JSON.stringify(marker)).toString("base64url");
    out.append("set-cookie", flowCookie(`${body}.${mac(body)}`, INTENT_TTL_SECONDS));
    return new Response(null, { status: 302, headers: out });
  }

  /** Delivers a flow result to the page that started it (popup message or redirect with a result code). */
  async function finish(intent: Omit<Intent, "sessionToken">, result: OAuthFlowResult): Promise<Response> {
    const clear = flowCookie("", 0);
    if (intent.transport === "popup") {
      const message = { type: OAUTH_FLOW_MESSAGE_TYPE, nonce: intent.popupNonce ?? "", ...result };
      const page = `<!doctype html><html><head><meta charset="utf-8"><title>Completing sign-in</title></head><body>
<script type="application/json" id="cinder-oauth-result">${inlineJson({ message, targetOrigin: intent.popupOrigin })}</script>
<script>${COMPLETE_SCRIPT}</script></body></html>`;
      return new Response(page, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": `default-src 'none'; script-src '${COMPLETE_SCRIPT_HASH}'; base-uri 'none'`,
          "cache-control": "no-store",
          "set-cookie": clear,
        },
      });
    }
    const code = randomToken(40);
    await d.pool.query(
      `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ($1, $2, $3, now() + make_interval(secs => $4), now(), now())`,
      [crypto.randomUUID(), OAUTH_RESULT_PREFIX + code, JSON.stringify({ result, nonceHash: intent.nonceHash }), RESULT_TTL_SECONDS]
    );
    const back = new URL(intent.redirectUrl!);
    back.searchParams.set(OAUTH_RESULT_PARAM, code);
    const headers = new Headers({ location: back.toString(), "cache-control": "no-store" });
    headers.append("set-cookie", clear);
    return new Response(null, { status: 302, headers });
  }

  const plugin = {
    id: "cinder-oauth-flows",
    endpoints: {
      oauthPrepare: createAuthEndpoint(
        "/cinder-oauth/prepare",
        {
          method: "POST",
          body: z.object({
            provider: z.string().min(1).max(128),
            mode: z.enum(["signIn", "link", "reauthenticate"]),
            transport: z.enum(["redirect", "popup"]),
            redirectUrl: z.string().max(2048).optional(),
            nonceHash: z.string().max(128).optional(),
            popupOrigin: z.string().max(512).optional(),
            popupNonce: z.string().max(128).optional(),
            scopes: z.array(z.string().max(256)).max(50).optional(),
            loginHint: z.string().max(320).optional(),
          }),
        },
        async (ctx) => {
          const b = ctx.body;
          const providers: any[] = (ctx.context as any).socialProviders ?? [];
          if (!providers.some((p) => p.id === b.provider)) {
            throw new APIError("BAD_REQUEST", { code: "OPERATION_NOT_ALLOWED", message: `The ${b.provider} provider is not enabled on this server.` });
          }
          let userId: string | null = null;
          let sessionToken: string | null = null;
          if (b.mode !== "signIn") {
            const session: any = await getSessionFromCtx(ctx).catch(() => null);
            if (!session) throw new APIError("UNAUTHORIZED", { code: "UNAUTHORIZED", message: "Sign in first." });
            userId = session.user.id;
            sessionToken = b.mode === "link" ? session.session.token : null;
          }
          if (b.transport === "redirect") {
            const o = b.redirectUrl ? originOf(b.redirectUrl) : null;
            if (!o || !d.linkOrigins.has(o)) {
              throw new APIError("BAD_REQUEST", { code: "EMAIL_LINK_ORIGIN_NOT_ALLOWED", message: "The redirect page's origin is not allowed (emailLinkOrigins)." });
            }
            if (!b.nonceHash || !/^[A-Za-z0-9_-]{43}$/.test(b.nonceHash)) throw new APIError("BAD_REQUEST", { code: "VALIDATION_ERROR", message: "nonceHash is required" });
          } else if (!b.popupOrigin || !ctx.context.isTrustedOrigin(b.popupOrigin, { allowRelativePaths: false })) {
            throw new APIError("FORBIDDEN", { code: "INVALID_ORIGIN", message: "The popup opener's origin is not trusted." });
          }
          const intent: Intent = {
            provider: b.provider,
            mode: b.mode,
            transport: b.transport,
            redirectUrl: b.transport === "redirect" ? b.redirectUrl! : null,
            popupOrigin: b.transport === "popup" ? b.popupOrigin! : null,
            popupNonce: b.popupNonce ?? null,
            nonceHash: b.nonceHash ?? null,
            scopes: b.scopes ?? [],
            loginHint: b.loginHint ?? null,
            userId,
            sessionToken,
          };
          const id = randomToken(32);
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: OAUTH_INTENT_PREFIX + id,
            value: JSON.stringify(intent),
            expiresAt: new Date(Date.now() + INTENT_TTL_SECONDS * 1000),
          });
          return ctx.json({ startUrl: `${prefix}/cinder-oauth/start?intent=${id}` });
        }
      ),

      oauthRedeem: createAuthEndpoint(
        "/cinder-oauth/redeem",
        { method: "POST", body: z.object({ code: z.string().min(1).max(128), nonce: z.string().min(1).max(256) }) },
        async (ctx) => {
          const { rows } = await d.pool.query(`delete from verification where identifier = $1 and "expiresAt" > now() returning value`, [OAUTH_RESULT_PREFIX + ctx.body.code]);
          if (!rows[0]) throw new APIError("BAD_REQUEST", { code: "INVALID_TOKEN", message: "The redirect result has expired or was already used." });
          const { result, nonceHash } = JSON.parse(rows[0].value);
          const expected = Buffer.from(String(nonceHash ?? ""));
          const got = Buffer.from(createHash("sha256").update(ctx.body.nonce).digest("base64url"));
          if (!nonceHash || expected.length !== got.length || !timingSafeEqual(expected, got)) {
            // A forged or replayed result: end the session it would have handed out.
            if (result?.token) await ctx.context.internalAdapter.deleteSession(result.token).catch(() => {});
            if (result?.mfa?.mfaPendingCredential) await endPendingSignIn(d.pool, String(result.mfa.mfaPendingCredential)).catch(() => {});
            throw new APIError("BAD_REQUEST", { code: "MISSING_OR_INVALID_NONCE", message: "This redirect result was started in another browser." });
          }
          return ctx.json(result);
        }
      ),

      oauthDone: createAuthEndpoint("/cinder-oauth/done", { method: "GET" }, async (ctx) => {
        // Reached only when the flow cookie is gone (an expired or foreign flow); the hook below answers the rest.
        return ctx.json({ status: false, message: "No sign-in in progress." });
      }),
    },
    hooks: {
      after: [
        {
          // linkWithCredential with the provider's ID token: the same as a finished link flow.
          matcher: (ctx: any) => ctx.path === "/link-social" && !!ctx.body?.idToken,
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned as any;
            if (!returned || returned instanceof Error || isAPIError(returned) || (returned instanceof Response && !returned.ok)) return;
            const session = ctx.context.session as any;
            if (!session?.user?.id) return;
            await afterLink(session.user.id);
            await setSessionProvider(d.pool, session, toFirebaseProviderId(String((ctx.body as any).provider)));
          }),
        },
        {
          matcher: (ctx: any) => !!(ctx.path?.startsWith("/callback/") || ctx.path?.startsWith("/oauth2/callback/")),
          handler: createAuthMiddleware(async (ctx) => {
            const intent = readFlowCookie(ctx.headers as Headers | undefined);
            if (!intent) return;
            const location = ctx.context.responseHeaders?.get("location");
            if (!location) return;
            const loc = new URL(location, d.baseURL);
            const remembered = providerProfileStore.getStore();
            const extra = {
              ...(remembered?.profile ? { profile: remembered.profile } : {}),
              ...(remembered?.username ? { username: remembered.username } : {}),
            };
            const errorCode = loc.searchParams.get("error");
            const pending = pendingSignInOf(ctx);
            let result: OAuthFlowResult;
            if (pending) {
              // The provider sign-in passed for a user with second factors: no session, the challenge goes back
              // (popup message to the trusted opener, or the nonce-bound redirect result).
              result = { mode: intent.mode, providerId: intent.provider, mfa: { mfaPendingCredential: pending.credential, signInProvider: pending.signInProvider }, ...extra };
            } else if (errorCode) {
              result = { mode: intent.mode, providerId: intent.provider, error: { code: firebaseOAuthError(errorCode), message: loc.searchParams.get("error_description") ?? errorCode } };
            } else if (intent.mode === "link") {
              result = { mode: "link", providerId: intent.provider, linked: true, isNewUser: false, ...extra };
              await afterLink(intent.userId!);
              if (intent.sessionId) await setSessionProvider(d.pool, { session: { id: intent.sessionId }, user: await userOf(intent.userId!) }, toFirebaseProviderId(intent.provider));
            } else {
              const setCookies: string[] = (ctx.context.responseHeaders as any)?.getSetCookie?.() ?? [];
              const name = ctx.context.authCookies.sessionToken.name;
              let token: string | undefined;
              for (const raw of setCookies) {
                const first = raw.split(";")[0] ?? "";
                const eq = first.indexOf("=");
                if (first.slice(0, eq).trim() === name) token = decodeURIComponent(first.slice(eq + 1)).split(".")[0];
              }
              result = token
                ? { mode: intent.mode, providerId: intent.provider, token, isNewUser: !!remembered?.createdUserId, ...extra }
                : { mode: intent.mode, providerId: intent.provider, error: { code: "auth/internal-error", message: "The provider sign-in did not produce a session." } };
            }
            const res = await finish(intent, result);
            // The session cookie Better Auth set stays on the auth origin (same-origin apps); the redirect replaces its target.
            ctx.context.responseHeaders?.delete("location");
            ctx.context.returned = res as any;
          }),
        },
      ],
    },
  } as const;

  const userOf = async (id: string) => (await d.pool.query(`select "twoFactorEnabled" from "user" where id = $1`, [id])).rows[0];

  /** An anonymous account that linked a provider is a full account now, with the provider's email when it has none. */
  async function afterLink(userId: string) {
    const remembered = providerProfileStore.getStore();
    const { rows } = await d.pool.query(`select email, "isAnonymous" from "user" where id = $1`, [userId]);
    if (!rows[0]) return;
    const adopt = remembered?.email && isPlaceholderEmail(rows[0].email) ? remembered.email : null;
    if (adopt) {
      const taken = await d.pool.query(`select 1 from "user" where email = $1 and id <> $2`, [adopt, userId]);
      if (!taken.rowCount) {
        await d.pool.query(`update "user" set email = $2, "emailVerified" = $3, "isAnonymous" = false, "updatedAt" = now() where id = $1`, [userId, adopt, !!remembered!.emailVerified]);
        return;
      }
    }
    if (rows[0].isAnonymous) await d.pool.query(`update "user" set "isAnonymous" = false, "updatedAt" = now() where id = $1`, [userId]);
  }

  return { plugin, start };
}
