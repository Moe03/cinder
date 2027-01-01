# Moving from Firebase Auth to @cinderdb/auth

This guide moves your users, with their passwords, from a Firebase project to your own auth server.
Nobody has to reset a password, and with the optional session bridge nobody is signed out.

Read the "Not supported" list in [README.md](README.md) first.
If your app relies on phone sign-in, anonymous users, redirect sign-in or social providers other than Google, plan for those before you switch.

## 1. Set up the server

Follow the quick start in the README: create the database, set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `CINDER_AUTH_TRUSTED_ORIGINS` and `CINDER_AUTH_PROJECT_ID`, then run `npx cinder-auth migrate`.
Do not open it to users yet.

## 2. Get your password hash parameters

In the Firebase console, open Authentication, then Users, then the menu next to "Add user", then "Password hash parameters".
Copy the four values into the server's environment:

```sh
export FIREBASE_SCRYPT_SIGNER_KEY="<base64_signer_key>"
export FIREBASE_SCRYPT_SALT_SEPARATOR="<base64_salt_separator>"
export FIREBASE_SCRYPT_ROUNDS=8
export FIREBASE_SCRYPT_MEM_COST=14
```

Treat the signer key as a secret: with it and an export, password hashes can be attacked offline.
Store it the way you store `BETTER_AUTH_SECRET`.

## 3. Export your users

```sh
npx firebase-tools auth:export users.json --format=json --project <your-firebase-project-id>
```

The file holds password hashes and personal data.
Keep it off shared machines and delete it when you are done.

## 4. Import them

```sh
CINDER_AUTH_DATABASE_URL=postgres://... npx cinder-auth import users.json
```

The import keeps, for every user:

- the Firebase uid, as the user id (so every `uid` stored in your own data stays valid);
- email, email verified, display name, photo URL, phone number, disabled flag, creation and last sign-in time;
- custom claims (`customAttributes`);
- linked Google (and other provider) accounts, keyed by the provider's own user id, so "Sign in with Google" lands in the same account;
- the scrypt password hash and salt.

Passwords are checked against the Firebase hash on the first sign-in, then re-hashed with Better Auth's default algorithm, so the Firebase parameters are only needed until everyone has signed in once.

The import is idempotent.
Run it once now to test, and again right before you switch to pick up users who signed up in between.
It never overwrites a password that was already re-hashed.
It prints a summary with any skipped users and why.

Not carried over:

- TOTP and SMS second factors are not in Firebase's export.
  Users with a second factor enrol again (TOTP) after the switch.
- Anonymous users and phone-only users have no supported sign-in method here.
- Sessions: Firebase refresh tokens cannot be moved.
  Use the session bridge (step 6) if users must stay signed in.

You can also call `importFirebaseUsers(pool, { users })` from `@cinderdb/auth/import` in your own script.

## 5. Switch your code

Browser code: alias `firebase/auth` to `@cinderdb/auth/web` in your bundler, or change the imports, and call `configureWebAuth({ baseURL })` once at startup.
`getAuth(app)` accepts your existing Firebase app objects; each app name keeps its own session.

Backend code: alias `firebase-admin/auth` to `@cinderdb/auth/admin`, or change the imports.
`getAuth().verifyIdToken()` now verifies tokens from your server: the issuer is your `BETTER_AUTH_URL` (or `CINDER_AUTH_ISSUER`) and the audience your `CINDER_AUTH_PROJECT_ID`, not `securetoken.google.com`.
Any other service that verifies Firebase ID tokens itself must switch to your JWKS at `https://<auth server>/api/auth/jwks` (Ed25519) with that issuer and audience.

Note that `verifyIdToken(token)` checks revocation by default here (see "Security defaults" in the README).

Custom tokens minted by `createCustomToken` are only redeemable on this server, and Firebase custom tokens are not accepted here.

## 6. Optional: keep users signed in (session bridge)

Users who are signed in on your Firebase build have a Firebase session in their browser.
The bridge trades it for a session on your server on their first visit after the switch.

On the server, name your Firebase project:

```sh
export CINDER_AUTH_FIREBASE_PROJECT_ID=<your-firebase-project-id>
```

The server then accepts `POST /api/auth/firebase-bridge/sign-in` with a Firebase ID token, checks it against Google's public keys (fetched at runtime), and signs in the user with the same uid.
Disabled users, revoked tokens, anonymous users and uids that were not imported are refused.

In the browser:

```ts
import { configureWebAuth } from "@cinderdb/auth/web";
import { runFirebaseBridge } from "@cinderdb/auth/firebase-bridge-web";

configureWebAuth({
  baseURL: "https://auth.example.com",
  legacySession: (ctx) => runFirebaseBridge({ projectId: "<your-firebase-project-id>" }, ctx),
});
```

It reads the session the Firebase SDK left in IndexedDB or localStorage, refreshes the ID token with Google while your Firebase project still exists, and runs at most once per app name per browser (a sign-out is final).

If you shut the Firebase project down, browsers can no longer refresh their Firebase tokens.
`CINDER_AUTH_FIREBASE_STALE_GRACE_DAYS` (at most 90) lets the server accept an expired Firebase token once, within that many days of its expiry, with every other check unchanged.
It is off by default because a token leaked within the window could be replayed once.
Google stops publishing an old signing key some time after rotating it; if you need to accept tokens signed with such a key, save Google's key set before the switch (`curl https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`) and pass it as `firebaseBridge.archiveKeys`.

Turn the bridge off (unset the variable) once your active users have moved.

## 7. Switch over

1. Re-run the import.
2. Deploy the auth server and your code changes.
3. Watch the audit events for `auth.sign_in_failed` spikes (`CINDER_AUTH_AUDIT=stdout`, or your own logger).
4. Keep the Firebase project until the bridge has done its work and you no longer need to roll back.

Rolling back means pointing your code at Firebase again; users created or passwords changed on the new server in the meantime are not copied back.
