# Auth

`@cinderdb/auth` is a self-hosted auth server with clients shaped like `firebase/auth` and `firebase-admin/auth`.
It is built on [Better Auth](https://www.better-auth.com) and stores users and sessions in PostgreSQL.

It covers the parts of Firebase Auth that most web apps use, not all of it.
Check the table in [compatibility.md](compatibility.md#auth) before you plan a move.

## The pieces

| Piece | Import | Runs on |
|---|---|---|
| Auth server | `@cinderdb/auth` (`createAuthServer`) and `@cinderdb/auth/http`, or the `cinder-auth` command | Your server |
| Browser client | `@cinderdb/auth/web` | Browsers |
| Admin client | `@cinderdb/auth/admin` | Your backend, with database access |
| Remote admin client | `@cinderdb/auth/admin-rpc` | Your backend, without database access |
| Token verifier | `@cinderdb/auth/jwks` | Any server or edge runtime |
| User import | `@cinderdb/auth/import` and `cinder-auth import` | One-off migration |

## How it fits together

1. The browser signs in against the auth server (email and password, email link, Google popup, custom token, optionally with a TOTP second factor).
2. The server keeps the session in Postgres and hands out short-lived **ID tokens**: Ed25519-signed JWTs with a Firebase-shaped payload (`sub`, `aud`, `iss`, `auth_time`, custom claims).
3. Your backend verifies ID tokens with `verifyIdToken`, as it would with `firebase-admin`.
4. `cinder` verifies the same token when a browser connects, and again on every refresh and every few minutes, and passes `{ uid, claims }` to your policy.

User ids stay Firebase uids.
Imported users keep theirs, and new users get 28-character ids in the same style, so documents keyed by uid keep working.

## Run the server

The quickest way is the command line:

```sh
export CINDER_AUTH_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export BETTER_AUTH_URL=http://localhost:7201          # the public origin of the auth server
export CINDER_AUTH_TRUSTED_ORIGINS=http://localhost:3000
export CINDER_AUTH_PROJECT_ID=my-app                   # becomes the ID token audience

bun packages/auth/src/cli.ts migrate   # creates or upgrades the tables
bun packages/auth/src/cli.ts serve     # listens on PORT (default 7201)
```

From an app set up as in [getting started](getting-started.md#using-cinder-from-your-own-app), the same commands are `bunx cinder-auth migrate` and `bunx cinder-auth serve`; once the package is published, `npx cinder-auth ...`.

Optional settings include `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for Google sign-in, and `CINDER_AUTH_SERVER_KEY` to enable the admin RPC for backends without database access.
To deliver email (sign-in links, one-time codes, password resets, verification and email change links), set `CINDER_AUTH_EMAIL_WEBHOOK_URL` to your mailer and `CINDER_AUTH_EMAIL_WEBHOOK_SECRET` to a secret of 32 or more characters.
Each request is signed with that secret (`x-cinder-signature`, an HMAC of the timestamp and the body), never carries the admin key, and goes only to https (or localhost); check the signature in your mailer with `verifyEmailWebhook()` from `@cinderdb/auth/email-webhook`.
Password reset, verification and email change links open the page in `CINDER_AUTH_EMAIL_ACTION_URL` (`emailActionUrl`), the Cinder counterpart of Firebase's custom email action handler.
It receives `?mode=resetPassword|verifyEmail|verifyAndChangeEmail&oobCode=...&continueUrl=...` and calls `verifyPasswordResetCode` and `confirmPasswordReset`, or `applyActionCode`.
Without it, the links go to the `actionCodeSettings.url` the app passed, else to the auth server's origin.
Its origin is added to the origins allowed to receive email links.
The [package README](../packages/auth/README.md) lists every variable.

To embed it in your own server instead, `createAuthServer(config)` returns a fetch-style handler you can mount at `/api/auth`, and `createAuthHttpHandler()` from `@cinderdb/auth/http` adds CORS, a health check and the admin RPC.

### Safe defaults

Some defaults are stricter than Firebase's, and each can be relaxed in the config:

- open sign-up with email and password is off until you turn it on;
- email links have per-address limits; a link to a new address creates the account when it is opened, as in Firebase (`emailLinkSignUp: false` or `CINDER_AUTH_EMAIL_LINK_SIGNUP=0` limits links to existing accounts);
- email enumeration protection is on (`emailEnumerationProtection`), as in Firebase projects created since 2023: `fetchSignInMethodsForEmail` answers `[]`;
- email links expire after 15 minutes, work once, and are only sent to exact origins (`emailLinkOrigins`, by default the entries of `trustedOrigins` without wildcards, plus the server's own origin);
- the per-address rate limiter is on whatever `NODE_ENV` says, and one-time-token routes have tighter limits per client address;
- changing the password or email address and deleting the account need a sign-in from the last 5 minutes (`recentLoginMaxAge`), otherwise they fail with `auth/requires-recent-login`;
- Better Auth's telemetry is off (`telemetry: { enabled: false }`), so the server reports nothing to a third party; only setting `BETTER_AUTH_TELEMETRY=1` yourself turns it on;
- a TOTP code can be used only once, even by concurrent requests;
- identity claims (`email`, `email_verified`, `phone_number`, `name`, `picture`) are reserved: `setCustomUserClaims` and `createCustomToken` refuse them, so they always come from the user record (Firebase allows them).

### Behind a proxy

Rate limits are per client address.
By default that is the socket address, and `X-Forwarded-For` is ignored, so clients cannot invent addresses.
Behind your own reverse proxy, set `CINDER_AUTH_TRUST_PROXY=1` (`trustProxy: true`): the server then reads `X-Forwarded-For` from the right, skipping your proxies (loopback, plus `CINDER_AUTH_TRUSTED_PROXIES`).
A request whose address cannot be found is refused with 400.

## In the browser

```ts
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  configureWebAuth,
  bindDocstoreAuth,
} from "@cinderdb/auth/web";
import { notifyDocstoreAuthChanged, setDocstoreAuthTokenProvider } from "@cinderdb/web";

configureWebAuth({ baseURL: "https://auth.example.com" });

// Send the signed-in user's ID token to the Cinder gateway, and reconnect when the user changes.
bindDocstoreAuth(setDocstoreAuthTokenProvider, notifyDocstoreAuthChanged);

const auth = getAuth();
onAuthStateChanged(auth, (user) => console.log(user ? `signed in as ${user.uid}` : "signed out"));
await signInWithEmailAndPassword(auth, "ada@example.com", "a long passphrase");
```

Each Firebase app name keeps its own session, so an app that uses a second named app for, say, an admin view keeps both sessions apart.

With the app object from `@cinderdb/web/app`, `getAuth(app)` takes the server origin from `options.cinder.authUrl`, and that app's Firestore and Storage send the signed-in user's ID token without `bindDocstoreAuth`:

```ts
import { initializeApp } from "@cinderdb/web/app";
import { getAuth } from "@cinderdb/auth/web";

const app = initializeApp({ ...firebaseConfig, cinder: { authUrl: "https://auth.example.com" } });
export const auth = getAuth(app);
```

### Account changes

The account functions of `firebase/auth` work as they do there:

| Task | Functions |
|---|---|
| Profile | `updateProfile(user, { displayName, photoURL })`, `user.reload()` |
| Password | `updatePassword(user, newPassword)` |
| Email address | `verifyBeforeUpdateEmail(user, newEmail, actionCodeSettings?)`; the address changes when the link is opened |
| Email verification | `sendEmailVerification(user, actionCodeSettings?)`, then `applyActionCode(auth, oobCode)` on the action page |
| Password reset | `sendPasswordResetEmail(auth, email, actionCodeSettings?)`, then `verifyPasswordResetCode(auth, oobCode)` and `confirmPasswordReset(auth, oobCode, newPassword)` on the action page |
| Reauthentication | `reauthenticateWithCredential(user, EmailAuthProvider.credential(email, password))`, `reauthenticateWithPopup(user, provider)` |
| Sign in with a credential | `signInWithCredential(auth, EmailAuthProvider.credential(email, password))` |
| Delete the account | `deleteUser(user)` or `user.delete()` |

`updatePassword`, `verifyBeforeUpdateEmail` and `deleteUser` need a recent sign-in (see the safe defaults above); reauthenticate first, as with Firebase.
A new password ends the user's other sessions, and a password reset ends all of them.
Reset and verification emails go only to existing accounts, an email change link only to an address no account uses, and the answer is the same whether an email went out or not.
`updateEmail` fails with `auth/operation-not-allowed`, as in Firebase projects with email enumeration protection: use `verifyBeforeUpdateEmail`.

## On your backend

With database access:

```ts
import { getAuth } from "@cinderdb/auth/admin";

const auth = getAuth();
const decoded = await auth.verifyIdToken(idToken);
await auth.setCustomUserClaims(decoded.uid, { role: "editor" });
```

`verifyIdToken` also checks revocation and disabled users by default, which costs one indexed query.
Pass `checkRevoked: false` to get `firebase-admin`'s default behaviour.

Errors carry Firebase codes such as `auth/user-not-found`, so existing `catch` blocks keep working.

Without database access (for example an edge function), verify tokens locally against the server's public keys:

```ts
import { createJwksVerifier } from "@cinderdb/auth/jwks";

const verifier = createJwksVerifier({
  jwksUrl: "https://auth.example.com/api/auth/jwks",
  issuer: "https://auth.example.com",
  audience: "my-app",
});
const { uid } = await verifier.verifyIdToken(idToken);
```

Keys are cached and refetched when a token names an unknown key id, with a cooldown, so forged tokens cannot flood the auth server.

## Connect it to Cinder

`cinder` verifies browser ID tokens against the auth server's public keys when you point it there:

```sh
export CINDER_AUTH_JWKS_URL=https://auth.example.com/api/auth/jwks
export CINDER_AUTH_ISSUER=https://auth.example.com     # BETTER_AUTH_URL of the auth server
export CINDER_AUTH_AUDIENCE=my-app                     # CINDER_AUTH_PROJECT_ID of the auth server
```

The token's `sub` becomes `r.v.uid` in your policy, and its other non-standard claims, custom claims included, are in `r.ctx.claims`.
`bindDocstoreAuth()` (above) makes the browser send each refreshed token on the open socket, so sessions outlive the one-hour token lifetime without reconnecting; a token that expires without a refresh closes the session.
Any OIDC provider works the same way.

To decide yourself, put an `authenticate` function in `cinder.config.ts` instead; it replaces the JWKS settings:

```ts
import { createJwksVerifier } from "@cinderdb/auth/jwks";

const verifier = createJwksVerifier({ jwksUrl: "https://auth.example.com/api/auth/jwks", issuer: "https://auth.example.com", audience: "my-app" });

export default {
  rules,
  authenticate: async (token: string | undefined) => {
    if (!token) return null; // anonymous session; the policy decides what it may read
    try {
      const decoded = await verifier.verifyIdToken(token);
      return { uid: decoded.uid, claims: decoded, expiresAt: decoded.exp * 1000 };
    } catch {
      return null; // a rejected token closes the socket with 4401
    }
  },
};
```

## Moving users from Firebase Auth

Export your users with the Firebase CLI, then import the file:

```sh
firebase auth:export users.json --format=json --project <your-project>
bun packages/auth/src/cli.ts import users.json
```

Users keep their uids, emails, profile fields, disabled flags, provider links and custom claims.
The import is idempotent, so you can run it again shortly before the switch to pick up new users.
They also keep their passwords: Cinder verifies Firebase's modified scrypt hashes on first sign-in, then re-hashes the password with Better Auth's own algorithm.
For that, set the hash parameters from your Firebase project (Authentication, Users, "Password hash parameters") as `FIREBASE_SCRYPT_SIGNER_KEY`, `FIREBASE_SCRYPT_SALT_SEPARATOR`, `FIREBASE_SCRYPT_ROUNDS` and `FIREBASE_SCRYPT_MEM_COST`.
Treat these values as secrets.

Active Firebase sessions do not carry over by themselves.
`@cinderdb/auth` includes an optional bridge that trades a valid Firebase ID token from the browser for a Cinder session once, so signed-in users are not signed out by the switch.
The server checks that the token is a genuine Firebase ID token of your project (Google's signing keys, issuer, audience, expiry) before it creates a session.
It is off unless you set `CINDER_AUTH_FIREBASE_PROJECT_ID` (or `firebaseBridge: { projectId }`).
The [migration guide](migration-guide.md) describes when to use it.

## Sign-in methods

| Method | Server config | Browser API |
|---|---|---|
| Email and password | `passwordSignUp` for open sign-up | `signInWithEmailAndPassword`, `createUserWithEmailAndPassword` |
| Email link | `email.sendSignInLink` or `mailerEmailSenders(mailer)` | `sendSignInLinkToEmail`, `isSignInWithEmailLink`, `signInWithEmailLink` |
| Anonymous | `anonymous: true` or `CINDER_AUTH_ANONYMOUS=1` | `signInAnonymously` |
| Google | `google` or `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | `GoogleAuthProvider` |
| GitHub, Apple, Microsoft, Facebook, Twitter/X | `oauth: { github: { clientId, clientSecret } }` or `<NAME>_CLIENT_ID` / `<NAME>_CLIENT_SECRET` (`MICROSOFT_TENANT_ID`) | `GithubAuthProvider`, `FacebookAuthProvider`, `TwitterAuthProvider`, `new OAuthProvider("apple.com")`, `new OAuthProvider("microsoft.com")` |
| Any OpenID Connect provider | `oidc: { acme: { issuer, clientId, clientSecret } }` | `new OAuthProvider("oidc.acme")` |
| Phone (SMS) | `phone: { sendSms, verifyAppToken }` | `RecaptchaVerifier`, `signInWithPhoneNumber`, `PhoneAuthProvider` |
| Custom token | `createCustomToken` on the admin side | `signInWithCustomToken` |

Provider sign-ins work with `signInWithPopup`, `signInWithRedirect` and `getRedirectResult`.
The redirect page must be on an `emailLinkOrigins` origin.
The provider's callback hands the page a one-time code that only the browser tab which started the redirect can redeem, so a session token never shows up in the address bar.
`getAdditionalUserInfo(result)` gives `isNewUser`, the provider's profile and, for GitHub and Twitter, the username; `GithubAuthProvider.credentialFromResult(result)` and the other providers' equivalents give the provider access token.

### Phone numbers

`sendSms({ phoneNumber, code, purpose })` is yours to write with any SMS gateway.
Codes are stored hashed in Postgres, expire after 5 minutes, and allow 5 wrong tries.
Sends are limited per number (3 per 15 minutes and 10 per day by default, `phone.perNumber`).
`verifyAppToken` checks the token of the app verifier before any SMS goes out; `recaptchaVerifier({ secretKey })` checks a Google reCAPTCHA token, and `RecaptchaVerifier` in the browser renders the widget for `phone.recaptchaSiteKey`.
`testNumbers: { "+15555550100": "123456" }` sign in with a fixed code and send nothing, for tests and app review.

### Linking accounts

`linkWithCredential`, `linkWithPopup`, `linkWithRedirect` and `linkWithPhoneNumber` add a sign-in method and keep the uid, so an anonymous user becomes a permanent one without losing data.
`unlink(user, providerId)` removes one; the last method of an account cannot be removed.
A provider account or phone number that already belongs to another user fails with `auth/credential-already-in-use`.
`user.providerData` lists the linked methods as in Firebase.

### Multi-factor auth

Users with a verified email can enrol TOTP (`TotpMultiFactorGenerator`) and SMS (`PhoneMultiFactorGenerator`) second factors, up to 5.
A password sign-in of such a user fails with `auth/multi-factor-auth-required`; `getMultiFactorResolver(auth, error)` lists the hints and finishes the sign-in with a code.
The ID token then carries `firebase.sign_in_second_factor` (`phone` or `totp`) and `firebase.second_factor_identifier` (the uid of the enrolled factor).
The admin SDK sets phone factors through `multiFactor.enrolledFactors`, and an empty list removes all factors.

### beforeAuthStateChanged

`beforeAuthStateChanged(auth, callback, onAbort)` runs before the signed-in user changes.
A callback that throws blocks the change: a sign-in fails with `auth/login-blocked` and its session is ended on the server.

## Admin SDK additions

- `updateUser(uid, { password })` and a new `email` end every session of the user, as in Firebase; the user signs in again.
- `listUsers(maxResults, pageToken)` pages through all users (at most 1,000 per page) in uid order, so pages never repeat or skip a user.
- `getUsers([...identifiers])` (uid, email, phone number or provider uid, at most 100) and `deleteUsers(uids)` (at most 1,000).
- `getUserByPhoneNumber` and `getUserByProviderUid`.
- `importUsers(users, { hash })` with Firebase `SCRYPT` (signer key, salt separator, rounds, memory cost) and `STANDARD_SCRYPT`; users sign in with their old password, which is then re-hashed.
  The signer key is stored encrypted with the server secret.
  Second factors (`multiFactor.enrolledFactors`) and provider links (`providerData`) are imported too.
- `generatePasswordResetLink`, `generateEmailVerificationLink`, `generateVerifyAndChangeEmailLink` and `generateSignInWithEmailLink` return Firebase-shaped action links (`mode`, `oobCode`, `continueUrl`) to send with your own mailer.
- `createSessionCookie(idToken, { expiresIn })` (5 minutes to 14 days) and `verifySessionCookie(cookie, checkRevoked)`.
  A cookie stays valid after the user signs out in the browser, as in Firebase; `revokeRefreshTokens(uid)` ends it.

## Email

`mailerEmailSenders(mailer, { appName, templates })` turns one `send({ to, subject, text, html, kind })` function into all the email senders of the server: sign-in links, password reset, email verification, email change and one-time codes.
The default templates are plain and can be replaced per kind.

## Events and blocking functions

The server writes `auth.user.created` and `auth.user.deleted` to the `cinder_events` outbox of `@cinderdb/triggers`, with the user record as `data`, so `@cinderdb/functions` can run `onCreate` and `onDelete` auth triggers.
Admin writes publish inside their own transaction, so a write that fails publishes nothing.
A sign-up through the auth server is written by Better Auth in its own transaction, so its event is published right after that commit (with retries); a crash in between loses that one event.
`migrate()` installs the outbox tables; `onEvent: null` turns events off and `onEvent: fn` sends them elsewhere.

With `CINDER_FUNCTIONS_URL` and `CINDER_FUNCTIONS_HOOK_SECRET` set (or `blockingHooks`), every sign-up asks the functions host's `beforeUserCreated` and every new session asks `beforeUserSignedIn`.
Their answers can change the display name, photo, verified flag, disabled flag and custom claims, and `beforeUserSignedIn` can add session claims to the ID token.
A hook that refuses, or a host that cannot be reached, fails the operation closed with `auth/internal-error` and the hook's message.
Users created with the admin SDK do not run `beforeUserCreated`, as in Firebase.

## What is missing

- A custom-token sign-in does not ask for the second factor, and a user with second factors cannot sign in with a phone number, both as in Firebase.
- `firebase auth:export` files have no TOTP secrets, so imported TOTP factors are kept (and asked for) but cannot be passed; those users need an admin to clear the factor, then enrol again.
- `importUsers` supports `SCRYPT` and `STANDARD_SCRYPT`; `BCRYPT`, `PBKDF2_SHA256`, the `HMAC_*` and the plain `SHA*`/`MD5` algorithms fail with `auth/invalid-hash-algorithm`.
- `photoURL` must be an https URL on a public host; Firebase stores any string.
- Multi-tenancy (`tenantManager`), SAML providers, the SAML and OIDC provider config API, project config and `getAuth().emulatorConfig`-only features are not implemented.
- Popup, redirect and phone flows need a browser; React Native and Cordova helpers are not included.

Better Auth itself supports many more providers and plugins; adding them to the Firebase-shaped API is a good first contribution.
