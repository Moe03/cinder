# Local emulators and deploy (`cinder emulators:start`, `cinder deploy`)

`cinder emulators:start` is Cinder's stand-in for `firebase emulators:start`.
It reads the same `firebase.json` and serves Firestore, the Realtime Database, Storage, Auth and Cloud Functions on the ports in its `emulators` block, on Postgres instead of in memory.
Existing test suites written for the Firebase emulators run against it unchanged: `@firebase/rules-unit-testing`, `connectFirestoreEmulator`, `connectAuthEmulator`, `connectStorageEmulator`, `connectDatabaseEmulator`, `connectFunctionsEmulator`, firebase-admin with `FIRESTORE_EMULATOR_HOST`.

`cinder deploy` is the stand-in for `firebase deploy --only firestore:rules,firestore:indexes,storage`.
It reads `firebase.json`, `firestore.rules`, `firestore.indexes.json` and `storage.rules` unchanged.

Both are development tools.
The emulators accept unsigned tokens, let anyone swap the rules and wipe the data, never start from `cinder serve`, and refuse to start with `NODE_ENV=production`.

## Start

```sh
export CINDER_DATABASE_URL=postgres://localhost:5432/myapp_dev
cinder emulators:start                       # every emulator in firebase.json
cinder emulators:start --only firestore,auth --project demo-myapp
cinder emulators:exec "npm test"             # start, run the command with the emulator env vars, stop
```

| Option | Meaning |
| --- | --- |
| `--only a,b` | `firestore`, `storage`, `auth`, `functions`, `database` (default: every one in firebase.json) |
| `--project ID` | project id (default: `.firebaserc` default, `GCLOUD_PROJECT`, else `demo-cinder`) |
| `--config FILE` | firebase.json (default `./firebase.json`) |
| `--allow-remote-db` | allow a `CINDER_DATABASE_URL` that is not on localhost |

`CINDER_EMULATORS_DEBUG=1` adds the functions host's info logs.
Everything binds 127.0.0.1.

`emulators:exec` sets `FIRESTORE_EMULATOR_HOST`, `FIREBASE_AUTH_EMULATOR_HOST`, `FIREBASE_DATABASE_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST`, `STORAGE_EMULATOR_HOST`, `FIREBASE_EMULATOR_HUB` and `GCLOUD_PROJECT` for the command.

## What each emulator serves

| Emulator | Served by | Notes |
| --- | --- | --- |
| firestore | `@cinderdb/wire` (gRPC, REST, WebChannel) on Postgres | `firestore.rules` from firebase.json enforced by `@cinderdb/rules`; without a rules file everything is allowed, as in the Firestore emulator |
| storage | Firebase Storage REST and the Cloud Storage JSON API, objects in memory | `storage.rules` enforced; without rules every request is denied |
| auth | the Identity Toolkit and Secure Token REST APIs on `@cinderdb/auth` | email and password, anonymous, custom tokens (also firebase-admin's unsigned emulator tokens); email links and codes are printed to the log instead of sent, and listed on `/emulator/v1/projects/{p}/oobCodes` and `verificationCodes`; firebase-admin's `verifyIdToken` works |
| database | `@cinderdb/database` on the same Postgres | every namespace a client names; `database.rules` from firebase.json (one file, or one per instance), open without one, as in the emulator |
| functions | `@cinderdb/functions` on the `functions.source` folder, unchanged | HTTPS and callable functions at `/{project}/{region}/{name}`, streaming callables, Firestore, Auth and Storage triggers |
| hub | discovery and the trigger switch | `GET /emulators`, `PUT /functions/disableBackgroundTriggers`, `PUT /functions/enableBackgroundTriggers` |

## Emulator-only endpoints

These are what the Firebase test tools call, with the emulators' request and response shapes and error messages.

| Endpoint | Port | Used by |
| --- | --- | --- |
| `PUT /emulator/v1/projects/{p}:securityRules` with `{"rules":{"files":[{"content":...}]}}` | Firestore | `initializeTestEnvironment({firestore: {rules}})`; a compile error answers 400 `INVALID_ARGUMENT` and keeps the old rules |
| `GET /emulator/v1/projects/{p}:securityRules` | Firestore | reading the loaded rules |
| `DELETE /emulator/v1/projects/{p}/databases/(default)/documents` | Firestore | `clearFirestore()` |
| `PUT /internal/setRules` with `{"rules":{"files":[{"name","content","resource?"}]}}` | Storage | `initializeTestEnvironment({storage: {rules}})` |
| `PUT /.settings/rules.json?ns=...` | Database | `initializeTestEnvironment({database: {rules}})`; the next start goes back to the rules in firebase.json |
| `DELETE /emulator/v1/projects/{p}/accounts` | Auth | clearing the users |
| `PUT /functions/disableBackgroundTriggers`, `.../enableBackgroundTriggers` | hub | `withFunctionTriggersDisabled()`; events written while disabled are consumed without running, as in the emulator |

The trust model is the emulators' one:

- `Bearer owner` is an admin and skips the rules (`withSecurityRulesDisabled`, firebase-admin in emulator mode).
- Any three-part JWT is accepted without checking its signature, including the unsigned `mockUserToken` tokens the SDKs build; expiry is ignored (mock tokens are issued at time 0).

## Differences from the Firebase emulators

- Data lives in Postgres, so Firestore documents, Realtime Database data and Auth users survive a restart (the Firebase emulators start empty unless `--import` is given). Use a database per project, and `clearFirestore()` or `DELETE .../documents` to reset.
- One project per process. Rules loaded for another project id are stored but judge nothing, and clearing another project is a successful no-op.
- Clearing truncates the document tables: no triggers or listeners fire for the removed documents.
- Storage objects are in memory and are lost on restart.
- Not served: the Pub/Sub, Eventarc, Hosting and Data Connect emulators, and the Emulator UI. `--only pubsub` fails with a clear message.

## Deploy

```sh
cinder deploy --only firestore:rules,firestore:indexes,storage
cinder deploy --dry-run              # compile and plan everything, change nothing
```

| Target | Goes to |
| --- | --- |
| `firestore:indexes` | the `docstore_ix_*` Postgres indexes of `CINDER_DATABASE_URL` (`ensureDocstoreIndexes`: builds what is missing, concurrently, idempotent; indexes not in the file are kept and listed) |
| `firestore:rules` | the Firestore rules of a running `cinder emulators:start` (`FIRESTORE_EMULATOR_HOST` or `--firestore-host`) |
| `storage` | the storage rules of that stack (`FIREBASE_STORAGE_EMULATOR_HOST` or `--storage-host`), one file or one per bucket |
| `firestore` | `firestore:rules` and `firestore:indexes` |

As with `firebase deploy`, every selected file is compiled first and nothing is applied when one fails.
Rules that Firebase would accept but that use something Cinder cannot enforce are refused too (`cinder-rules check` errors), so a deploy never leaves rules running that mean something else.
A production Cinder server takes its rules from its own configuration, not from a deploy; `cinder deploy --dry-run` checks them for it.

## Conformance

The suites in `packages/conformance` run the official tests against these commands and against Google's emulators, unchanged:

```sh
bun packages/conformance/rules/run-rules.ts                        # @firebase/rules-unit-testing tests + rules scenarios
bun packages/conformance/functions/run-functions.ts                # @firebase/functions tests + functions scenarios
bun packages/conformance/rules/run-rules.ts --target emulator      # the same on Google's emulators (reference)
```

The upstream checkouts go in `../cinder-conformance` (firebase-js-sdk `firebase@13.5.1`, firebase-tools `v15.11.0`), never into this repository.
Results are written to `packages/conformance/results/`.
