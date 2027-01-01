# Auth conformance: the official Firebase Auth suites against Cinder

Two official test suites run unchanged against Cinder's Identity Toolkit wire server, each in its own Auth emulator mode (`FIREBASE_AUTH_EMULATOR_HOST`):

- firebase/firebase-admin-node `v14.7.0`, `test/integration/auth.spec.ts` (mocha).
- firebase/firebase-js-sdk `firebase@13.5.1`, `packages/auth/test/integration/flows`, in Node and in headless Chromium (vitest, Playwright).

## Running it

```sh
bun packages/conformance/auth/run-auth.ts --suite all      # or admin, js-node, js-browser
```

The runner clones the suites shallow at their tags into `$CINDER_CONFORMANCE_DIR/auth` (default `../cinder-conformance/auth` next to the repo, never inside it), installs and builds them on the first run, starts Cinder in process on port 23099 with its own Postgres database `cinder_conf3`, and writes `packages/conformance/results/auth.json`.
`--grep` narrows to matching test names; `CINDER_REPO=<checkout>` runs another Cinder checkout behind the same harness.
The js-sdk wants Node 24; the runner installs with `--ignore-engines`, and Node 22 works.

What the runner changes outside Cinder: a placeholder `config/project.json` in the js-sdk checkout (the suite reads it even in emulator mode) and trusted origins for `http://localhost` (the suites' continue URLs and the browser page).
No test file is edited.

## The Auth emulator mode

The suites talk to the Auth emulator, so Cinder has an emulator mode of its own, for test setups only:

```ts
const emu = createAuthEmulatorStore();                         // @cinderdb/wire
const server = createAuthServer({ ..., emulator: true, email: emu.email, phone: { sendSms: emu.sendSms, ... } });
const admin = new AdminAuth({ ..., emulator: true });          // @cinderdb/auth/admin
createIdentityToolkitHandler({ server, admin, emulator: emu });
```

With it on, Cinder behaves like `firebase emulators:start --only auth`:

- `/emulator/v1/projects/{project}/accounts` (DELETE clears every account), `/oobCodes` and `/verificationCodes` (the email and SMS codes sent).
- Unsigned ID tokens and session cookies (`alg: none`), as firebase-admin expects from the emulator, and JSON custom tokens (`{"uid": ..., "claims": ...}`).
- Fake identity providers: a JSON object or an unsigned JWT as the provider's token, for any provider, under Firebase's one-account-per-email rules.
- The emulator's fake reCAPTCHA site key, `Bearer owner` admin calls from anywhere, and password hashes in admin lookups.

`createAuthServer({ emulator: true })` throws when `NODE_ENV` is `production`; never turn it on where real users sign in.

## What does not pass, and why

- The three "allows the user to update profile" tests (email, custom token and IdP accounts, in Node and in the browser) set `photoURL` to `photo-url` and `http://photo.test/david.png`.
  Cinder stores a photo URL only when it is an https URL on a public DNS name (`packages/auth/src/update-user-validation.ts`), on purpose.
- Tests the suites skip in emulator mode (tenants, SAML and OIDC provider configs, project config, TOTP, password policy, reCAPTCHA Enterprise, hosting links, real password hashes) are not run.
