# @cinderdb/auth

A self-hosted auth server, browser client and admin SDK that work with code written for Firebase Auth.
It runs on your own PostgreSQL, is built on [Better Auth](https://www.better-auth.com), and imports your Firebase users with their passwords.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase is a trademark of Google LLC.

## What you get

- **Server** (`@cinderdb/auth/server`): Better Auth configured to behave like Firebase Auth.
  Users keep their Firebase uids, ID tokens are Firebase-shaped JWTs (`sub`, `user_id`, `auth_time`, `firebase.sign_in_provider`, custom claims), signed with Ed25519 and published as a JWKS.
- **HTTP front** (`@cinderdb/auth/http`) and a CLI (`cinder-auth serve`): CORS for your origins, a health check, and the admin RPC for servers without database access.
- **Browser client** (`@cinderdb/auth/web`): the `firebase/auth` functions most apps use, with the same names, arguments, error codes and listener behaviour.
- **Admin SDK** (`@cinderdb/auth/admin`): the `firebase-admin/auth` methods most backends use, talking to Postgres directly.
  `@cinderdb/auth/admin-rpc` offers the same surface over HTTP, and `@cinderdb/auth/jwks` verifies ID tokens anywhere with only `fetch` and Web Crypto (edge runtimes included).
- **Migration** (`@cinderdb/auth/import`, `@cinderdb/auth/scrypt`): imports a `firebase auth:export` file and verifies Firebase's scrypt password hashes on first sign-in, then re-hashes them.
  An optional session bridge signs in users who are still signed in on your Firebase build, so nobody is logged out by the switch.

## Quick start

You need Node 20.19+ or Bun 1.4+, and PostgreSQL 14 or later.

```sh
npm install @cinderdb/auth
```

Not on npm yet: until the first release, the install above 404s.
Add the package from a clone of the repository as [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app) describes, and run its commands with `bunx` from your app (`bunx cinder-auth ...` in place of `npx cinder-auth ...`).

```sh
export CINDER_AUTH_DATABASE_URL=postgres://localhost:5432/myapp
export BETTER_AUTH_SECRET="$(openssl rand -base64 48)"   # 32+ characters
export BETTER_AUTH_URL=http://localhost:7201              # public origin of the auth server
export CINDER_AUTH_TRUSTED_ORIGINS=http://localhost:3000 # your app
export CINDER_AUTH_PROJECT_ID=myapp                        # the "aud" of ID tokens
export CINDER_AUTH_SERVER_KEY="$(openssl rand -base64 48)" # enables the admin RPC

npx cinder-auth migrate     # creates the tables
npx cinder-auth serve       # listens on 127.0.0.1:7201 (PORT, HOST)
```

Put a TLS-terminating reverse proxy in front of it, set `CINDER_AUTH_TRUST_PROXY=1`, and set `CINDER_AUTH_TRUSTED_PROXIES` to its addresses if it is not on the same machine, so rate limits see the real client (see "Rate limits" below).

To deliver email, point `CINDER_AUTH_EMAIL_WEBHOOK_URL` at your mailer and set `CINDER_AUTH_EMAIL_WEBHOOK_SECRET` (see "Email webhook" below).

### In the browser

Point your Firebase Auth imports at `@cinderdb/auth/web` (a bundler alias does it without touching your code), then configure the server origin once:

```ts
import { configureWebAuth, getAuth, onAuthStateChanged, signInWithEmailAndPassword } from "@cinderdb/auth/web";

configureWebAuth({ baseURL: "https://auth.example.com" });

const auth = getAuth();
onAuthStateChanged(auth, (user) => console.log(user?.uid ?? "signed out"));
await signInWithEmailAndPassword(auth, "ada@example.com", "a-strong-password");
const idToken = await auth.currentUser!.getIdToken();
```

With the app object from `@cinderdb/web/app`, `getAuth(app)` reads the server origin from the app's options, and that app's Firestore and Storage send this auth's ID token without any extra wiring:

```ts
import { initializeApp } from "@cinderdb/web/app";
import { getAuth } from "@cinderdb/auth/web";

const app = initializeApp({ projectId: "my-app", cinder: { authUrl: "https://auth.example.com" } });
export const auth = getAuth(app);
```

### On your backend

```ts
import { getAuth } from "@cinderdb/auth/admin";

// Uses CINDER_AUTH_DATABASE_URL and BETTER_AUTH_SECRET; or configureAuth({ pool, secret, issuer, audience }).
const decoded = await getAuth().verifyIdToken(idToken);
await getAuth().setCustomUserClaims(decoded.uid, { role: "admin" });
```

Servers without database access set `CINDER_AUTH_REMOTE_URL` and `CINDER_AUTH_SERVER_KEY` instead; `getAuth()` then returns the RPC client with the same methods.
Add `CINDER_AUTH_JWKS_URL` and `CINDER_AUTH_ISSUER` to verify ID tokens locally without one RPC per request.

### Embedding the server in your own app

```ts
import { createAuthServer, isServerCaller } from "@cinderdb/auth/server";
import { createAuthHttpHandler } from "@cinderdb/auth/http";

const server = createAuthServer({
  pool,                                   // a pg Pool
  baseURL: "https://auth.example.com",
  secret: process.env.BETTER_AUTH_SECRET,
  projectId: "myapp",
  trustedOrigins: ["https://app.example.com", "https://*.example.com"],
  email: {
    sendOtp: ({ email, otp }) => mailer.send(email, `Your code: ${otp}`),
    sendSignInLink: ({ email, url }) => mailer.send(email, `Sign in: ${url}`),
    sendResetPassword: ({ email, url }) => mailer.send(email, `Reset: ${url}`),
  },
  customClaims: async ({ user }) => ({ tenant: await tenantOf(user.id) }),
  audit: (event) => auditQueue.push(event),
  rateLimitExempt: (req) => isServerCaller(req, process.env.CINDER_AUTH_SERVER_KEY),
});
await server.migrate();

const handler = createAuthHttpHandler({ server, serverKey: process.env.CINDER_AUTH_SERVER_KEY });
// Pass the socket address: it is the rate-limit key (see "Rate limits").
Bun.serve({ port: 7201, fetch: (req, srv) => handler(req, { ip: srv.requestIP(req)?.address }) });
// or: http.createServer(toNodeListener(handler))
```

`server.handler(req, { ip })` alone is a fetch-style handler you can mount at `/api/auth` in any fetch-based framework.
Where the framework does not give you the socket address (most route handlers), set `trustProxy: true` and let your platform's proxy set `X-Forwarded-For`.

## Supported

| Area | Browser (`/web`) | Server (`/admin`) |
|---|---|---|
| Email and password | `signInWithEmailAndPassword`, `createUserWithEmailAndPassword` (off by default, see below) | `createUser`, `updateUser({ password })` |
| Email link | `sendSignInLinkToEmail`, `isSignInWithEmailLink`, `signInWithEmailLink` (existing accounts only) | |
| Email one-time code | Better Auth's email OTP endpoints | |
| Google | `signInWithPopup(auth, new GoogleAuthProvider())` | |
| Custom tokens | `signInWithCustomToken` | `createCustomToken(uid, claims)` |
| TOTP second factor | `getMultiFactorResolver`, `TotpMultiFactorGenerator` | `multiFactor.enrolledFactors` on user records |
| Sessions and tokens | `onAuthStateChanged`, `onIdTokenChanged`, `getIdToken`, `getIdTokenResult`, `signOut`, `setPersistence`, several named apps | `verifyIdToken`, `revokeRefreshTokens` |
| Users | `currentUser`, `updateProfile`, `user.reload()`, `deleteUser` / `user.delete()` | `getUser`, `getUserByEmail`, `updateUser`, `deleteUser`, `setCustomUserClaims` |
| Password and email changes | `updatePassword`, `verifyBeforeUpdateEmail`, `sendEmailVerification`, `applyActionCode` (`updateEmail` fails with `auth/operation-not-allowed`, as in Firebase projects with email enumeration protection) | `updateUser({ email, password })` |
| Password reset | `sendPasswordResetEmail`, `verifyPasswordResetCode`, `confirmPasswordReset` | |
| Reauthentication | `reauthenticateWithCredential` with `EmailAuthProvider.credential(email, password)`, `reauthenticateWithPopup`, `signInWithCredential` (email and password) | |
| Apps | `getAuth(app)` with the app from `@cinderdb/web/app` (`options.cinder.authUrl`) | |
| Errors | `AuthError` with Firebase `auth/...` codes | `auth/...` codes |

## Not supported

Be sure your app does not depend on these before you switch:

- Phone number sign-in and SMS second factor.
- Anonymous sign-in (anonymous Firebase sessions are also refused by the session bridge).
- `signInWithRedirect` and `getRedirectResult`; only the popup flow is implemented for Google.
- Social providers other than Google (Apple, Facebook, GitHub, Microsoft, Twitter, generic OIDC/SAML) in the Firebase-shaped client.
  Better Auth supports many of them, but they are not wired into `/web` yet.
- `listUsers`, `getUsers`, `deleteUsers`, `importUsers` (use the import CLI), `createSessionCookie` / `verifySessionCookie`, email action links generated by the admin SDK (`generatePasswordResetLink` and friends), tenants, project config and user-management of providers.
- `linkWithCredential`, `linkWithPopup`, `unlink`, `checkActionCode`, `EmailAuthProvider.credentialWithLink`, `user.providerData` and `fetchSignInMethodsForEmail` in the browser client.
- `updateEmail` without verification: use `verifyBeforeUpdateEmail` (Firebase projects with email enumeration protection, the default since 2023, refuse it the same way).
- Localised emails: `auth.languageCode` is not sent to the server, so your mailer chooses the language.
- This server does not speak Google's Identity Toolkit protocol itself; `@cinderdb/wire` (the wire role of `cinder serve`) serves it in front of this server, so the official `firebase/auth` SDK can sign in with email and password, email links and custom tokens ([docs/wire.md](../../docs/wire.md)).
  Other clients can use Better Auth's HTTP API or the JWKS directly.
- App Check, reCAPTCHA Enterprise and blocking functions.
- `connectAuthEmulator` is accepted and does nothing: point `configureWebAuth({ baseURL })` or the app's `authUrl` at a local server instead.

## Security defaults

These are on unless you change them.

- **No open password sign-up.**
  `createUserWithEmailAndPassword` creates an account for an address nobody has proven, so anyone could pre-register someone else's address and keep that access after the real owner signs in with a code, a link or Google.
  Turn it on with `passwordSignUp: true` (env `CINDER_AUTH_PASSWORD_SIGNUP=1`) only if you accept that or verify addresses before granting anything.
  Accounts are otherwise created by email codes, Google, custom tokens or the admin SDK.
- **Email links only for existing accounts**, at most 3 per 15 minutes and 10 per day per address (`magicLinkPerEmail`), and the answer is the same whether a link was sent or not.
  The count is kept in Postgres, so it holds across processes and restarts.
- **Email links expire after 15 minutes, work once, and only go to exact origins.**
  The link carries its code in your page's URL (as Firebase's links do).
  It is only sent to an origin listed exactly in `trustedOrigins` (or the server's own), never one that matches only through a `*` pattern; set `emailLinkOrigins` to choose the list yourself, and `emailLinkExpiresIn` for another lifetime.
  On the landing page, send `Referrer-Policy: no-referrer` and call `stripEmailLinkParams()` before any third-party script loads, so the code reaches neither the Referer header nor analytics.
- **TOTP codes work once.**
  Better Auth accepts a code for its whole validity window; this server records each code used at sign-in in Postgres, so a second use (repeated or concurrent) fails and its session is removed.
  Backup codes are already spent atomically by Better Auth.
- **Revocation is checked by default.**
  `verifyIdToken(token)` refuses tokens of revoked sessions, tokens issued before `revokeRefreshTokens()`, and disabled or deleted users (one indexed query).
  This differs from firebase-admin; pass `checkRevoked: false` to `new Auth()` or as the second argument to get Firebase's behaviour.
  The RPC client keeps Firebase's default (`false`) because each check is a network call.
- **ID token algorithm pinned** to Ed25519, so a key set entry can never make the verifier accept another algorithm.
- **No tokens in URLs or listings.**
  `signInWithEmailLink()` removes `oobCode` from the address bar as soon as it reads it (`stripEmailLinkParams()` lets you do it before analytics scripts load), and `/list-sessions` answers without session tokens.
- **Identity claims come only from the user record.**
  `email`, `email_verified`, `phone_number`, `name` and `picture` are refused in `setCustomUserClaims` and `createCustomToken`, and dropped from stored or bridged claims, so a user without an email can never carry someone else's address in an ID token.
  Firebase allows these names as custom claims; this is stricter on purpose.
- **Signed email webhook.**
  The CLI signs each email request with `CINDER_AUTH_EMAIL_WEBHOOK_SECRET`; it never sends the admin server key, and refuses plain http except to localhost.
- **Profile input checks** on `/update-user` (`updateProfile`): names of at most 120 characters without markup or control characters; images only as https URLs on public host names.
- **Password reset, verification and email change links** follow the email link rules: the same per-address limit, exact `emailLinkOrigins` only (a foreign `actionCodeSettings.url` fails with `auth/unauthorized-continue-uri`), and the same answer whether an email went out or not.
  Reset and verification links go to existing accounts only; an email change link goes only to an address no account uses.
  A verification email is sent only for the signed-in user.
  The links point at `emailActionUrl` (Firebase's custom action URL; default the `actionCodeSettings.url`, else the server origin) with `?mode=resetPassword|verifyEmail|verifyAndChangeEmail&oobCode=...&continueUrl=...`; that page calls `confirmPasswordReset` or `applyActionCode`.
- **Recent sign-in for sensitive changes.**
  `updatePassword`, `verifyBeforeUpdateEmail` and `deleteUser` fail with `auth/requires-recent-login` when the session started more than 5 minutes ago (`recentLoginMaxAge`); `reauthenticateWithCredential` starts a fresh window.
  A new password ends the user's other sessions, and a password reset ends all of them.
- **The admin RPC refuses to run in a browser**, needs a server key of at least 32 characters, and only exposes an allowlist of methods.

## Rate limits

Better Auth's per-IP limiter is on by default, whatever `NODE_ENV` says.
Turn it off only on purpose, with `rateLimit: false` or `CINDER_AUTH_RATE_LIMIT=off`; the CLI's `listening` line shows the effective state.
On top of its defaults, these one-time-token routes are stricter per client address (`TOKEN_ENDPOINT_RATE_LIMITS`):

| Route | Limit |
|---|---|
| `/sign-in/magic-link` | 3 per 10 minutes |
| `/verify-email`, `/reset-password`, `/reset-password/*` | 10 per 10 minutes |
| `/request-password-reset`, `/send-verification-email`, `/account/verify-before-update-email` | 5 per 10 minutes |
| `/account/password-reset-info` | 10 per 10 minutes |
| `/custom-token/sign-in` | 30 per 10 minutes |
| `/firebase-bridge/sign-in` | 30 per minute, plus per-uid and failure limits |

Override with `rateLimit: { rules: { "/path": { window, max } | false } }`.
Requests that carry the server key (`x-cinder-server-key`) can be exempted with `rateLimitExempt: (req) => isServerCaller(req, key)`; the CLI does this when `CINDER_AUTH_SERVER_KEY` is set.

### Which client address

The limits are per client address, and the server works it out the same way for every limiter:

- `trustProxy` off (the default): the socket address.
  `X-Forwarded-For` is ignored, so a client cannot invent addresses to get fresh limits.
  Use this when clients connect to the server directly.
- `trustProxy: true` (env `CINDER_AUTH_TRUST_PROXY=1`): `X-Forwarded-For` with the socket address appended, read from the right, skipping your proxies (`trustedProxies` / `CINDER_AUTH_TRUSTED_PROXIES`; loopback is always included).
  The first address that is not one of your proxies is the client, so anything a client writes in front of it does not count.
  Use this behind your own reverse proxy, or when the handler cannot see the socket address.

A request for which no address can be found is refused with 400 (`CLIENT_ADDRESS_UNKNOWN`) instead of sharing one limit with every other such request.

### Several processes

Better Auth keeps its counters in memory by default, so with several processes each one has its own.
Use `rateLimit: { storage: "database" }` to share them through Postgres.
The per-address email link count is always in Postgres.
The session bridge's extra per-IP, per-uid and failure counters stay in memory per process; Better Auth's limiter on `/firebase-bridge/sign-in` still applies across processes with database storage.

## Email webhook

With `CINDER_AUTH_EMAIL_WEBHOOK_URL`, the CLI POSTs each email as JSON (`kind`, `email`, and `url` or `otp`) to your mailer.
`kind` is `sign-in-link`, `otp`, `reset-password`, `verify-email` or `verify-and-change-email` (which also carries `currentEmail`, the address being replaced).
The URL must be https (plain http only to localhost), and redirects are not followed.
Each request is signed with `CINDER_AUTH_EMAIL_WEBHOOK_SECRET` (32+ characters, not the server key):

```
x-cinder-timestamp: <unix seconds>
x-cinder-signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Check it in the receiver before trusting the body, and refuse requests older than a few minutes:

```ts
import { verifyEmailWebhook } from "@cinderdb/auth/email-webhook";

const body = await req.text();
if (!(await verifyEmailWebhook({ secret: process.env.CINDER_AUTH_EMAIL_WEBHOOK_SECRET!, body, headers: req.headers }))) {
  return new Response("bad signature", { status: 401 });
}
```

When you embed the server, pass your own `email` senders instead; `createEmailWebhookSender({ url, secret })` builds the same signed sender.

## Audit events

Pass `audit: (event) => ...` to `createAuthServer` and `new Auth()`, or call `setAuditLogger()` once.
Events cover sign-in success and failure, sign-up, sign-out, revocations, password and two-factor changes, rate-limited requests and every admin change.
They never contain passwords, tokens or cookies.
`jsonLineAuditLogger()` writes one JSON line per event; the CLI enables it with `CINDER_AUTH_AUDIT=stdout`.

## Environment

| Variable | Used by | Meaning |
|---|---|---|
| `CINDER_AUTH_DATABASE_URL` (or `DATABASE_URL`) | server, admin, CLI | Postgres connection |
| `BETTER_AUTH_SECRET` | server, admin | 32+ random characters; also derives the custom token key |
| `BETTER_AUTH_URL` | server | public origin of the auth server; default issuer |
| `CINDER_AUTH_TRUSTED_ORIGINS` | server | comma-separated app origins (CSRF and CORS) |
| `CINDER_AUTH_PROJECT_ID` | server, admin | ID token audience (default `cinder`) |
| `CINDER_AUTH_ISSUER` | server, admin, RPC client | ID token issuer (default `BETTER_AUTH_URL`) |
| `CINDER_AUTH_SERVER_KEY` | CLI, RPC client | enables the admin RPC; 32+ characters |
| `CINDER_AUTH_TRUST_PROXY=1` | server | read the client address from `X-Forwarded-For` (behind your proxy) |
| `CINDER_AUTH_TRUSTED_PROXIES` | server | CIDRs of your reverse proxies (loopback always included) |
| `CINDER_AUTH_EMAIL_LINK_ORIGINS` | server | exact origins that may receive email sign-in links |
| `CINDER_AUTH_EMAIL_ACTION_URL` | server | page for password reset, verification and email change links (Firebase's custom action URL) |
| `CINDER_AUTH_RATE_LIMIT=off` | server | turns the per-IP rate limiter off (on by default) |
| `CINDER_AUTH_CUSTOM_TOKEN_SECRET` | server, admin | separate key for custom tokens (optional) |
| `CINDER_AUTH_PASSWORD_SIGNUP=1` | server | open email + password sign-up |
| `CINDER_AUTH_TOTP_ISSUER` | server | name shown in authenticator apps |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | server | Google sign-in |
| `FIREBASE_SCRYPT_SIGNER_KEY`, `_SALT_SEPARATOR`, `_ROUNDS`, `_MEM_COST` | server | verify imported Firebase passwords |
| `CINDER_AUTH_FIREBASE_PROJECT_ID`, `CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS` | server | Firebase session bridge |
| `CINDER_AUTH_REMOTE_URL`, `CINDER_AUTH_JWKS_URL` | admin | use the RPC client; verify tokens from the JWKS |
| `CINDER_AUTH_EMAIL_WEBHOOK_URL` | CLI | POSTs each email (`kind`, `email`, `url` or `otp`) to your mailer; https or localhost |
| `CINDER_AUTH_EMAIL_WEBHOOK_SECRET` | CLI | signs the webhook requests; 32+ characters, required with the URL |
| `CINDER_AUTH_DEV_LOG_EMAIL=1` | CLI | prints links and codes to stdout (local development only) |
| `NEXT_PUBLIC_CINDER_AUTH_URL` | web | default server origin in the browser |

## Moving from Firebase Auth

See [MIGRATING.md](MIGRATING.md): export your users, import them with their password hashes, and optionally bridge live browser sessions.

## Tests

```sh
cd packages/auth
bun test    # needs a local Postgres; set CINDER_TEST_PG=postgres://user@host:5432 if it is not on localhost
```

Each test file creates and drops its own throwaway database.
No test talks to Google or any other outside service; Google is played by a local stand-in.

## License

Apache-2.0.
