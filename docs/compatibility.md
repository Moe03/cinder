# Compatibility

Cinder aims to run existing JavaScript and TypeScript code written for the Firebase SDKs with only the imports changed, and to let the official SDKs connect by endpoint through its wire role.
This page lists what that covers today, what is different, and what is missing.
Every row marked Supported names the test that shows it; run those tests yourself before relying on a feature.

If something you rely on is not listed, assume it is missing and open an issue.

Cinder is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.

States used below:

- **Supported**: works as in Firebase, with the test that checks it.
- **Partial**: works, with the limits in the note.
- **Differs**: works, but on purpose not exactly as in Firebase.
- **Missing**: not there.
- **Cinder only**: has no Firebase counterpart.

Test paths are relative to the repository root.
"Parity" means the [parity tests](../packages/parity-tests), which run the same script on Google's Firestore emulator and on Cinder and compare the results value by value.

## The one thing to know first

Cinder offers two ways in, and they cover different clients.

- **Cinder's own packages, at the import level.**
  Your code imports `@cinderdb/admin`, `@cinderdb/web` and friends instead of the Firebase packages, with the same calls.
  This is the complete path: every row below without a wire note is about these packages, for JavaScript and TypeScript on the server (Node 20.19 or later, or Bun 1.4 or later) and in the browser.
  `cinder-codemod` rewrites the imports for you, and `@cinderdb/switch` redirects `firebase-admin` imports during a migration.
- **The official SDKs, by endpoint, through the wire role** (`@cinderdb/wire`, `cinder serve --roles wire`).
  It speaks Google's own protocols (Firestore gRPC, WebChannel and REST v1, the Identity Toolkit, Firebase Storage REST, the Cloud Storage JSON API), so `firebase-admin`, the `firebase` web SDK in the browser and in Node, `firebase/firestore/lite` and the Google Cloud client libraries connect unmodified, the way they reach the emulators.
  Native iOS, Android and Flutter SDKs are not tested; see [Official SDKs by endpoint](#official-sdks-by-endpoint-cinderdbwire) and [wire.md](wire.md).

## What Cinder does not replace

Cinder replaces Authentication, Cloud Firestore, the Realtime Database, Cloud Storage, Cloud Functions and their security rules.
It is not a replacement for all of Firebase, and it has nothing for:

- Cloud Messaging, In-App Messaging and Installations
- Remote Config and A/B Testing
- App Check (functions ignore its tokens)
- Analytics, Crashlytics and Performance Monitoring
- Hosting and App Hosting
- Data Connect
- Firebase AI Logic and Firebase ML
- Extensions
- App Distribution and Test Lab
- Dynamic Links (which Google has shut down)

An app that uses one of these keeps it on Firebase, or moves it to another service.
Inside the products Cinder does cover, tenants, SAML, point-in-time reads, Firestore's Enterprise edition, and the bucket settings of Google Cloud Storage (IAM, lifecycle, versioning, retention) are missing too.

## Which package replaces which

| Firebase package | Cinder package | Notes |
|---|---|---|
| `firebase/app` | `@cinderdb/web/app` | `initializeApp`, `getApp`, `getApps`, `deleteApp`; server URLs go in `options.cinder` |
| `firebase-admin/firestore` | `@cinderdb/admin` | Server code, talks to Postgres |
| `firebase/firestore` (modular API) | `@cinderdb/web` | Browser code, talks to the gateway |
| `firebase/firestore/lite` | `@cinderdb/web/lite` | |
| `firebase/compat/*` (namespaced v8 API) | `@cinderdb/compat` | `firebase.firestore()`, `firebase.auth()`, `firebase.storage()`; see [compat.md](compat.md) |
| `react-firebase-hooks/firestore` | `@cinderdb/react` | Same hooks and tuples |
| `firebase-admin/auth` | `@cinderdb/auth/admin` | Server side of auth |
| `firebase/auth` | `@cinderdb/auth/web` | Browser side of auth |
| `firebase-admin/storage` | `@cinderdb/storage` | Cloud Storage shaped `Bucket` and `File` |
| `firebase/storage` | `@cinderdb/storage/web` | Uploads go through your server's storage handler |
| `firebase-functions` | `@cinderdb/functions` | Your functions folder runs unchanged; see [functions.md](functions.md) |
| `firebase/functions` | `@cinderdb/functions/web` | `httpsCallable`, `getFunctions` |
| `firestore.rules`, `storage.rules` | `@cinderdb/rules` | The files run as they are; see [rules.md](rules.md) |
| `@firebase/rules-unit-testing` | `@cinderdb/rules/testing` | Same shape, in process, no emulator |
| `firestore.indexes.json` | `cinder db migrate` (`ensureDocstoreIndexes()` in `@cinderdb/core`) | Same file format, TTL policies included |
| Google's endpoints (`firestore.googleapis.com`, `identitytoolkit.googleapis.com`, `firebasestorage.googleapis.com`, `storage.googleapis.com`) | `@cinderdb/wire` (the wire role) | The official SDKs keep their imports and point at Cinder; see [wire.md](wire.md) |

In the browser, `initializeApp()` from `@cinderdb/web/app` takes your existing Firebase config plus a `cinder` block with the server URLs:

```ts
import { initializeApp } from "@cinderdb/web/app";

const app = initializeApp({
  ...firebaseConfig,
  cinder: {
    firestoreUrl: "wss://db.example.com/docstore/ws",
    authUrl: "https://auth.example.com",
    storageUrl: "https://api.example.com/storage",
    functionsUrl: "https://api.example.com/functions",
  },
});
```

`getFirestore(app)`, `getAuth(app)`, `getStorage(app)` and `getFunctions(app)` read their server from that block, and `getAuth(app)` hands the signed-in user's ID token to the same app's Firestore, Storage and Functions, as Firebase does.
The Firebase fields themselves (`apiKey`, `projectId`, ...) are kept on `app.options` but not used, except `storageBucket` as the default bucket.
The same name with the same options returns the same app, other options throw `app/duplicate-app`, and `deleteApp(app)` closes that app's Firestore and auth.
`initializeApp()` without options (Firebase Hosting auto-configuration) and `initializeServerApp` are missing.
Tests: `packages/web/src/__tests__/app.test.ts`.

## Firestore, server side (`@cinderdb/admin`)

| Feature | State | Test |
|---|---|---|
| `getFirestore()`, `initializeFirestore()`, named databases | Supported; each database id is a Postgres schema or its own connection | `packages/admin/src/__tests__/routing.test.ts`, `packages/admin/src/__tests__/realtime-schema.test.ts` |
| `doc().get/set/create/update/delete`, preconditions, `set(..., { merge })`, `mergeFields`, `FieldPath` updates | Supported | parity `scenarios/crud.ts`, `packages/admin/src/__tests__/admin.test.ts` |
| `collection().add()`, `listDocuments()`, `listCollections()`, `getAll()`, `select()`, `withConverter()` | Supported | parity `scenarios/crud.ts`, `packages/admin/src/__tests__/admin.test.ts` |
| `batch()`, `bulkWriter()`, `recursiveDelete()` | Supported; also through the official SDKs over gRPC and REST | parity `scenarios/batches.ts`, `packages/wire/src/__tests__/admin-sdk-conformance.test.ts`, `packages/admin/src/__tests__/admin.test.ts`, `packages/switch/src/__tests__/mode-change.test.ts` |
| `runTransaction()`, including `readOnly` | Supported; row locks and retries | parity `scenarios/transactions.ts` |
| `FieldValue.serverTimestamp/increment/arrayUnion/arrayRemove/delete` | Supported | parity `scenarios/transforms.ts` |
| `settings({ useBigInt: true })` | Supported; integers read as BigInt. Without it, and in `@cinderdb/web`, an integer beyond 2^53 is rounded to the nearest number, as in Google's SDKs | parity `scenarios/int64.ts` |
| Queries: `where` (all operators), `Filter.and/or`, `orderBy`, cursors, `limit`, `limitToLast`, `offset`, `collectionGroup()` | Supported | parity `scenarios/queries.ts`, `scenarios/cursors.ts` |
| `count()`, `sum()`, `average()` (`aggregate()`) | Supported; one SQL statement with Firestore's existence filter, NaN, infinity and Kahan rules; `average()` is always a double, an overflowing sum is infinite | parity `scenarios/aggregates.ts`, `packages/core/src/__tests__/aggregate.test.ts` |
| Aggregation with `limit()` and a partly missing field | Differs; Cinder filters on the field, then limits (the emulator's window depends on its plan) | `packages/core/src/__tests__/aggregate.test.ts` |
| `stream()`, `onSnapshot` on documents and queries | Supported; first callback is the full state, then only changes | parity `scenarios/realtime.ts` |
| `Timestamp`, `GeoPoint`, `Bytes`, references, `VectorValue` | Supported; vectors may hold NaN and infinities (`findNearest()` skips them) | parity `scenarios/types.ts`, `packages/wire/src/__tests__/sdk-conformance.test.ts` |
| `findNearest()` vector search | Supported; pgvector when installed, exact in memory otherwise; no approximate index | parity `scenarios/vectors.ts`, `packages/core/src/__tests__/vector-explain.test.ts` |
| `Firestore.bundle()` / `BundleBuilder` | Supported; firebase-admin's element format, which the real web SDK loads | parity `scenarios/bundles.ts`, `packages/admin/src/__tests__/bundle-web.test.ts` |
| `Query.explain()`, `explainStream()`, `AggregateQuery.explain()` | Partial; Postgres `EXPLAIN` in Firestore's shape, direct Postgres or over the wire, no emulator to compare with | `packages/admin/src/__tests__/admin.test.ts`, `packages/wire/src/__tests__/admin-sdk-conformance.test.ts` |
| `CollectionGroup.getPartitions()` | Partial; equal-size ranges of document names, direct Postgres only, no emulator to compare with | `packages/admin/src/__tests__/admin.test.ts` |
| TTL policies (`fieldOverrides` with `ttl: true`) | Supported; the `ttl` server role deletes expired documents within one interval, listeners see the deletes | `packages/core/src/__tests__/ttl.test.ts`, `packages/server/src/__tests__/stack.test.ts` |
| Single-field index overrides and exemptions | Supported; Cinder never refuses a query for a missing index | `packages/core/src/__tests__/indexes.test.ts` |
| Index management API calls | Missing; `cinder db migrate` builds the indexes of `firestore.indexes.json` | |
| Error shapes | Supported; numeric gRPC `code` and the `"6 ALREADY_EXISTS: ..."` message format | parity `scenarios/errors.ts` |

## Firestore, browser side (`@cinderdb/web`)

| Feature | State | Test |
|---|---|---|
| `getDoc`, `getDocs`, `getDocFromCache/Server`, `getDocsFromCache/Server` | Supported | `packages/web/src/__tests__/api.test.ts`, `packages/web/src/__tests__/fidelity.test.ts` |
| `setDoc`, `updateDoc`, `deleteDoc`, `addDoc`, `writeBatch` | Supported | `packages/web/src/__tests__/api.test.ts` |
| `runTransaction` | Supported; optimistic (version check and retry) | `packages/web/src/__tests__/api.test.ts` |
| Queries: `query`, `where`, `and`, `or`, `orderBy`, cursors, `limit`, `limitToLast` | Supported; compared with the real Firebase SDK on the emulator | `packages/web/src/__tests__/oracle.test.ts` |
| `orderBy()` with an unknown direction | Differs; rejected with `invalid-argument` when the query runs (the Firebase SDK accepts it and never settles) | `packages/web/src/__tests__/order-direction.test.ts` |
| `getCountFromServer`, `getAggregateFromServer` with `count`, `sum`, `average`; `aggregateFieldEqual`, `aggregateQuerySnapshotEqual` | Supported | `packages/web/src/__tests__/oracle.test.ts` |
| `onSnapshot`, `includeMetadataChanges`, `hasPendingWrites`, `fromCache`, `onSnapshotsInSync`, `waitForPendingWrites` | Supported; compared with the real Firebase SDK | `packages/web/src/__tests__/realtime.test.ts`, `packages/web/src/__tests__/fidelity.test.ts`, `packages/compat/test/firestore.test.ts` |
| Latency compensation, offline pending-write queue, `enableNetwork` / `disableNetwork` | Supported | `packages/web/src/__tests__/realtime.test.ts`, `packages/web/src/__tests__/persistence.test.ts`, `packages/web/src/__tests__/resilience.test.ts` |
| `persistentLocalCache()` (IndexedDB), single and multiple tab managers | Supported | `packages/web/src/__tests__/persistence.test.ts` |
| Writes right after a sign-in or user change | Supported; attributed to the user signed in when the write is made | `packages/web/src/__tests__/auth-switch.test.ts` |
| `loadBundle`, `namedQuery`, `LoadBundleTask` | Partial; named queries are kept in memory, not in IndexedDB; bundled `offset()` queries are refused | `packages/admin/src/__tests__/bundle-web.test.ts` |
| `setLogLevel` | Supported (debug, error, silent) | `packages/admin/src/__tests__/bundle-web.test.ts` |
| `persistentCacheIndexManager`, `setIndexConfiguration` and the other cache-index calls | Accepted, no effect; cached queries run in memory and need no index | `packages/admin/src/__tests__/bundle-web.test.ts` |
| `collectionGroup` queries from browsers | Opt-in; gateway `allowCollectionGroupList` plus a rule with `listGroup` (or a `match /{path=**}` rules file) | `packages/web/src/__tests__/gateway-flags.test.ts` |
| Writes by signed-out users | Opt-in; gateway `allowAnonymousWrites` plus a policy that allows them | `packages/web/src/__tests__/gateway-flags.test.ts`, `packages/policy/src/__tests__/engine.test.ts` |
| `connectFirestoreEmulator` | Accepted for import compatibility, no effect; point the client at Cinder with `options.cinder` | |
| Named apps and databases | Supported; each app name keeps its own session and cache | `packages/web/src/__tests__/app.test.ts` |

## Namespaced v8 API (`@cinderdb/compat`)

See [compat.md](compat.md).

| Feature | State | Test |
|---|---|---|
| `firebase/compat/app` (`firebase.initializeApp`, `firebase.app()`, `firebase.apps`, `app.delete()`) | Supported; server URLs in `options.cinder` | `packages/compat/test/firestore.test.ts`, `packages/compat/test/quickstart.test.ts` |
| `firebase.SDK_VERSION`, `registerVersion`, `setLogLevel`, `onLog` | Partial; present, not covered by a test | |
| `firebase/compat/firestore` (chained refs and queries, `onSnapshot` in all four forms, `batch`, `runTransaction`, converters) | Supported; shares one instance with `getFirestore(app)` | `packages/compat/test/firestore-parity.test.ts`, `packages/compat/test/quickstart.test.ts` |
| `firebase.firestore.FieldValue`, `FieldPath`, `Blob`, `Timestamp`, `GeoPoint` | Supported | `packages/compat/test/firestore-parity.test.ts` |
| `settings()`, `enablePersistence()`, `enableNetwork()`, `disableNetwork()`, `waitForPendingWrites()`, `onSnapshotsInSync()`, `terminate()` | Supported; `settings({ host, ssl })` is ignored | `packages/compat/test/firestore.test.ts` |
| `clearPersistence()` | Partial; present, not covered by a test | |
| `loadBundle`, `namedQuery` | Supported, with the limits of `@cinderdb/web` | `packages/compat/test/firestore.test.ts` |
| `firebase/compat/auth`: every sign-in method of `@cinderdb/auth/web`, providers, observers, `setPersistence`, v8 `UserCredential` with `additionalUserInfo` | Supported | `packages/compat/test/auth.test.ts`, `packages/compat/test/quickstart.test.ts` |
| `firebase.auth.PhoneAuthProvider`, `RecaptchaVerifier` with the v8 constructors | Supported | `packages/compat/test/auth.test.ts` |
| `firebase/compat/storage` (`ref`, `refFromURL`, `put`, `putString` in four formats, `UploadTask.on/then/cancel`, metadata, `list`, `listAll`, `delete`) | Supported | `packages/compat/test/storage.test.ts` |
| `@firebase/firestore-types` interfaces | Supported; compat objects are assignable to them | `packages/compat/test/types.test.ts` |
| `useEmulator` on each service | Supported; points the service at a local Cinder server | `packages/compat/test/auth.test.ts`, `packages/compat/test/storage.test.ts` |
| `firebase.database`, `firebase.functions`, `firebase.messaging`, `firebase.analytics` | Missing | |

## Security rules (`@cinderdb/rules`)

`firestore.rules` and `storage.rules` run as they are; see [rules.md](rules.md).
`createRulesPolicy(source, { data })` is the gateway policy and `createStorageAuthorize(source, opts)` the storage `authorize`.
Hand-written TypeScript rules with `@cinderdb/policy` still work, and can sit next to a rules file.

| Feature | State | Test |
|---|---|---|
| `firestore.rules` (rules_version 1 and 2) | Supported; 1244 request cases over 25 rules files diffed against the Firestore emulator, no mismatches | `packages/rules/src/__tests__/firestore.test.ts`, `packages/rules/src/__tests__/gateway-e2e.test.ts` |
| `storage.rules` | Supported; 98 request cases over 6 rules files diffed against the Storage emulator, through the engine and the real storage handler, no mismatches | `packages/rules/src/__tests__/storage.test.ts` |
| `get()`, `exists()`, `getAfter()`, `existsAfter()` | Supported; batches see each other's writes; 10 reads per operation, 20 per batch | `packages/rules/src/__tests__/firestore.test.ts` |
| `list` rules proven from the query | Supported; `where("owner", "==", uid)` passes an owner rule, an unconstrained query is denied | `packages/rules/src/__tests__/firestore.test.ts` |
| Collection-group rules (`match /{path=**}/...`) | Supported; needs the gateway's `allowCollectionGroupList` | `packages/rules/src/__tests__/gateway-e2e.test.ts` |
| `request.query.limit`, `offset`, `orderBy` | Supported | `packages/rules/src/__tests__/firestore.test.ts` |
| Rules builtins (string, list, set, map, map diff, timestamp, duration, math, hashing, latlng, bytes, path, regex) | Supported; 523 expressions diffed against the emulator; RE2 regexes translated | `packages/rules/src/__tests__/expressions.test.ts` |
| Deploy-time rules errors (duplicate functions, recursion, bad regex literals, ...) | Supported; same accept or reject as the emulator on 118 files | `packages/rules/src/__tests__/compile.test.ts` |
| `request.resource.metadata` (custom metadata) in storage rules | Supported; uploads and metadata updates pass it to `authorize` | `packages/rules/src/__tests__/storage.test.ts` |
| `firestore.get()` / `firestore.exists()` in storage rules | Partial; unit-tested, not diffed against linked emulators | `packages/rules/src/__tests__/storage.test.ts` |
| `request.resource.md5Hash`, `crc32c`, `etag` of an upload in storage rules | Differs; not known when an upload is authorized, so such conditions deny; `cinder-rules check` reports them | `packages/rules/src/__tests__/compile.test.ts` |
| `x is float` on a stored integral float (`1.0`) | Differs; stored as a JSON number, reads back as an int | |
| `cinder-rules check` | Cinder only; syntax and deploy errors and anything Cinder cannot run, with line and column; exits non-zero on an error | `packages/rules/src/__tests__/compile.test.ts` |
| `@firebase/rules-unit-testing` | Supported as `@cinderdb/rules/testing`, same shape, in process | `packages/rules/src/__tests__/testing.test.ts` |

## Auth

See [auth.md](auth.md).

| Feature | State | Test |
|---|---|---|
| Email and password, `createUserWithEmailAndPassword`, `signInWithEmailAndPassword` | Supported; open sign-up is off by default (`passwordSignUp`) | `packages/auth/test/web.test.ts` |
| Email link sign-in (`sendSignInLinkToEmail`, `isSignInWithEmailLink`, `signInWithEmailLink`) | Supported; creates the account on first use, as Firebase (`emailLinkSignUp: false` restricts it); the ID token names it `password` in `sign_in_provider`, as Firebase's does (earlier releases said `emailLink`, so change rules that compare with that) | `packages/auth/test/web.test.ts`, `packages/auth/test/web-parity.test.ts` |
| `signInWithCustomToken`; admin `createCustomToken` | Supported | `packages/auth/test/web.test.ts`, `packages/auth/test/admin.test.ts` |
| `signInAnonymously` | Supported; server option `anonymous` or `CINDER_AUTH_ANONYMOUS=1`; linking keeps the uid | `packages/auth/test/anonymous.test.ts` |
| Google, GitHub and any OIDC provider (`OAuthProvider("oidc.*")`), popup and redirect, `getRedirectResult` | Supported; the redirect page must be on an `emailLinkOrigins` origin | `packages/auth/test/oauth.test.ts`, `packages/auth/test/web.test.ts` |
| Facebook, Twitter/X, `OAuthProvider("apple.com")`, `OAuthProvider("microsoft.com")` | Partial; the same flow as GitHub, but no test signs in with these providers | |
| `getAdditionalUserInfo` | Supported; `isNewUser`, provider profile, username for GitHub and Twitter | `packages/auth/test/oauth.test.ts` |
| `linkWithCredential`, `linkWithPopup`, `linkWithRedirect`, `unlink` | Supported; `auth/credential-already-in-use`, `auth/provider-already-linked`, `auth/no-such-provider` | `packages/auth/test/anonymous.test.ts`, `packages/auth/test/oauth.test.ts` |
| `signInWithPhoneNumber`, `PhoneAuthProvider`, `RecaptchaVerifier`, `linkWithPhoneNumber`, `reauthenticateWithPhoneNumber`, `updatePhoneNumber` | Supported; you plug in the SMS sender; reCAPTCHA checked on the server with your secret key | `packages/auth/test/phone.test.ts` |
| `multiFactor`, `TotpMultiFactorGenerator`, `PhoneMultiFactorGenerator`, `getMultiFactorResolver` | Supported; asked for on every password, email link and provider sign-in, as in Firebase (custom tokens are not, and phone sign-in is refused for such users) | `packages/auth/test/mfa.test.ts`, `packages/auth/test/mfa-gate.test.ts` |
| `fetchSignInMethodsForEmail` | Supported; returns `[]` while `emailEnumerationProtection` is on (the default, as in new Firebase projects); lists `emailLink` for accounts that used one | `packages/auth/test/web-parity.test.ts`, `packages/wire/src/__tests__/auth-emulator.test.ts` |
| `checkActionCode`, `applyActionCode`, `sendPasswordResetEmail`, `verifyPasswordResetCode`, `confirmPasswordReset`, `sendEmailVerification`, `verifyBeforeUpdateEmail` | Supported | `packages/auth/test/web-account.test.ts`, `packages/auth/test/admin-links-cookies.test.ts` |
| `updatePassword`, `updateProfile`, `user.reload()`, `deleteUser`, `reauthenticateWithCredential` | Supported; sensitive changes need a sign-in from the last 5 minutes (`auth/requires-recent-login`) | `packages/auth/test/web-account.test.ts`, `packages/auth/test/oauth.test.ts` |
| `updateEmail` without verification | Supported when `emailEnumerationProtection` is off; `auth/operation-not-allowed` while it is on (the default), as in Firebase | `packages/auth/test/web-account.test.ts`, `packages/wire/src/__tests__/auth-emulator.test.ts` |
| `photoURL` values | Differs; only https URLs on public hosts are stored, anything else is `auth/invalid-argument` (Firebase stores any string) | `packages/auth/test/token-endpoint-limits.test.ts` |
| `onAuthStateChanged`, `onIdTokenChanged`, `beforeAuthStateChanged`, `getIdToken`, `getIdTokenResult` | Supported; a blocked sign-in's session is ended | `packages/auth/test/web.test.ts`, `packages/auth/test/before-auth-state.test.ts` |
| `user.providerData`, `user.isAnonymous`, `useDeviceLanguage` | Supported | `packages/auth/test/web-parity.test.ts`, `packages/auth/test/anonymous.test.ts` |
| Admin `verifyIdToken`, get, create, update, delete user, custom claims, `revokeRefreshTokens` | Supported; `verifyIdToken` also checks revocation and disabled users by default | `packages/auth/test/admin.test.ts` |
| Admin `updateUser` with a new password or email ends the user's sessions | Supported, as in Firebase | `packages/auth/test/oauth.test.ts` |
| Admin `listUsers`, `getUsers`, `deleteUsers`, `getUserByPhoneNumber`, `getUserByProviderUid` | Supported | `packages/auth/test/admin-users.test.ts` |
| Admin `importUsers` | Partial; `SCRYPT` and `STANDARD_SCRYPT` hashes (users keep their Firebase passwords), second factors, providerData; other hash algorithms are refused | `packages/auth/test/admin-users.test.ts`, `packages/auth/test/firebase-scrypt.test.ts` |
| Admin `generatePasswordResetLink`, `generateEmailVerificationLink`, `generateSignInWithEmailLink`, `generateVerifyAndChangeEmailLink` | Supported | `packages/auth/test/admin-links-cookies.test.ts` |
| Admin `createSessionCookie`, `verifySessionCookie` | Supported | `packages/auth/test/admin-links-cookies.test.ts` |
| Multi-tenancy (`tenantManager`) | Missing | |
| SAML sign-in, the SAML and OIDC provider config admin API, project config management | Missing; OIDC providers are set in the server config | |

## Cloud Functions (`@cinderdb/functions`)

See [functions.md](functions.md).
The functions role of `cinder serve` runs your functions folder in the server process; `cinder-functions ./functions` runs it on its own.

| Feature | State | Test |
|---|---|---|
| Hosting an existing functions folder, imports unchanged | Supported; imports rewritten while loading (Bun) | `packages/functions/src/__tests__/host.test.ts`, `packages/functions/src/__tests__/cli.test.ts` |
| v2 `onDocumentCreated/Updated/Deleted/Written`, v1 `functions.firestore.document(p).onCreate/onUpdate/onDelete/onWrite` | Supported; at least once, in commit order per handler, retries and a dead-letter table | `packages/triggers/src/__tests__/runner.test.ts`, `packages/functions/src/__tests__/protocol.test.ts` |
| `*WithAuthContext` variants | Partial; `authType` is always `"unknown"`, no `authId`; not covered by a test | |
| v2 `onSchedule`, v1 `functions.pubsub.schedule().timeZone().onRun()` | Supported; once per slot across hosts, missed slots are not replayed | `packages/functions/src/__tests__/inprocess.test.ts` |
| HTTPS `onRequest` (v1 and v2) | Supported; Express-shaped req and res, Express apps as handlers, `cors`, subpaths | `packages/functions/src/__tests__/express.test.ts`, `packages/functions/src/__tests__/protocol.test.ts`, `packages/functions/src/__tests__/host.test.ts` |
| HTTPS `onCall` (v1 and v2) and the callable protocol | Supported; `HttpsError` codes and statuses, Cinder ID tokens; App Check ignored | `packages/functions/src/__tests__/protocol.test.ts` |
| `httpsCallable`, `httpsCallableFromURL`, `getFunctions`, `connectFunctionsEmulator` (`@cinderdb/functions/web`) | Supported; the official `firebase/functions` client also works against the host | `packages/functions/src/__tests__/host.test.ts` |
| v1 `auth.user().onCreate/onDelete` | Supported; the auth server publishes the events | `packages/cli/test/serve-events.test.ts`, `packages/auth/test/events-blocking.test.ts` |
| Blocking `beforeUserCreated` / `beforeUserSignedIn`, v1 `beforeCreate` / `beforeSignIn` | Supported; a thrown error refuses the sign-up or sign-in | `packages/cli/test/serve-events.test.ts`, `packages/auth/test/events-blocking.test.ts`, `packages/functions/src/__tests__/inprocess.test.ts` |
| Storage `onObjectFinalized/Deleted/MetadataUpdated`, v1 `storage.object()` / `bucket()` | Supported; the storage server publishes the events | `packages/cli/test/serve-events.test.ts`, `packages/storage/test/outbox.test.ts`, `packages/functions/src/__tests__/inprocess.test.ts` |
| `functions.config()`, params, logger | Supported; config from `CLOUD_RUNTIME_CONFIG` or `.runtimeconfig.json`, params from the environment | `packages/functions/src/__tests__/config-params.test.ts` |
| `setGlobalOptions`, `region`, `runWith` | Accepted; placement options have no effect | `packages/functions/src/__tests__/host.test.ts` |
| Pub/Sub topics, Cloud Tasks, Realtime Database, Eventarc, `beforeEmailSent` / `beforeSmsSent`, `onObjectArchived` | Missing; the definitions load and are reported as unsupported, the rest of the folder runs | |
| Streaming callables (`sendChunk`, `response.signal`) | Partial; the host streams and the official `firebase/functions` client's `.stream()` reads it, `@cinderdb/functions/web` has no `.stream()` | `packages/functions/src/__tests__/streaming.test.ts`, `packages/conformance/functions/run-functions.ts` |
| Deployment and scaling | Partial; you run and scale the host, Postgres coordinates triggers, events and schedules | |

## Storage

See [storage.md](storage.md).

| Feature | State | Test |
|---|---|---|
| Server: `getStorage().bucket()`, `file().save/download/delete/exists/getMetadata/setMetadata`, `getFiles()` with prefixes and pages | Supported | `packages/storage/test/admin.test.ts` |
| Server: `getSignedUrl()` (read, write, resumable, delete), `makePublic()`, `getDownloadURL()` | Supported; write URLs need `writeUrlSigner`; at most 7 days, as V4 signing | `packages/storage/test/signed-urls.test.ts`, `packages/storage/test/private.test.ts` |
| Server: `getFiles({ matchGlob })` | Supported | `packages/storage/test/glob.test.ts` |
| Generations, metagenerations, preconditions (`ifGenerationMatch` and the rest) | Supported on memory, disk (one process) and S3 (ETag conditional writes); Bunny refuses with 501 | `packages/storage/test/generations.test.ts` |
| Browser: `ref`, `uploadBytes`, `uploadString`, `getDownloadURL`, `deleteObject`, `getBytes`, `getBlob`, `getStream` | Supported, through your server's storage handler | `packages/storage/test/web.test.ts`, `packages/storage/test/web-read.test.ts` |
| Browser: `uploadBytesResumable` and the `UploadTask` state machine | Supported; chunked sessions, progress per chunk, `pause()` / `resume()` / `cancel()`, Firebase's retry backoff, CRC-32C check | `packages/storage/test/resumable.test.ts`, `packages/storage/test/emulator-parity.test.ts` |
| Browser: resume an upload after a page reload | Cinder only; `configureStorageWeb({ uploadSessions: localStorage })` | `packages/storage/test/resumable.test.ts` |
| Browser: `list`, `listAll`, `getMetadata`, `updateMetadata` | Supported; `maxResults` counts items and prefixes in name order, as Cloud Storage | `packages/storage/test/web-read.test.ts`, `packages/storage/test/emulator-parity.test.ts` |
| Browser: `getStorage(app)`, `connectStorageEmulator` | Supported; one instance per app and bucket; the emulator call points at a local storage handler | `packages/storage/test/serve.test.ts` |
| Storage rules | Supported through `@cinderdb/rules`, or your own `authorize` function | `packages/rules/src/__tests__/storage.test.ts` |
| Storage trigger events (finalize, metadata, delete) | Supported; into the `cinder_events` outbox | `packages/storage/test/outbox.test.ts`, `packages/cli/test/serve-events.test.ts` |
| Standalone storage server | Supported; `cinder-storage serve`, Bun and Node | `packages/storage/test/serve.test.ts` |
| Backends | Local disk, S3-compatible services, Bunny, in-memory, or your own adapter | `packages/storage/test/backends.test.ts`, `packages/storage/test/adapters.test.ts` |
| Object versioning (noncurrent generations), `onObjectArchived` | Missing | |
| ACLs beyond public and private | Missing | |

## Moving off Firebase (`cinder migrate`)

See [migrate.md](migrate.md) for the guided path and [migration-guide.md](migration-guide.md) for the pieces underneath.

| Step | State | Test |
|---|---|---|
| One guided command: `init`, `doctor`, `plan`, `provision`, `export`, `backfill`, `livecopy`, `auth`, `storage`, `indexes`, `rules`, `codemod`, `verify`, `cutover`, `rollback`, `finish`, `status`, `run` | Supported; resumable state in `.cinder/state.json`, `--dry-run` everywhere, a full rehearsal on the emulators | `packages/cli/test/e2e-rehearsal.test.ts`, `packages/cli/test/units.test.ts` |
| Live mode never calls Google on its own | Supported; Google-side commands are printed for you to run | `packages/cli/test/live-guidance.test.ts` |
| Import codemod (`firebase/*` to `@cinderdb/*`, plus the `cinder` URL block in `initializeApp`) | Supported; modular, compat, admin and functions imports; reports what stays on Firebase with file and line | `packages/codemod/test/transform.test.ts`, `packages/codemod/test/next-app.test.ts` |
| Export from live Firestore | Partial; prints the `gcloud firestore export` commands, then reads the folder | `packages/cli/test/live-guidance.test.ts` |
| Auth export and import with password hashes | Supported; users sign in with their old passwords afterwards; MFA enrollments are not carried over | `packages/cli/test/e2e-rehearsal.test.ts` |
| Rules migration | Supported; `cinder migrate rules` runs `cinder-rules check` and the compiler on both files and fails on any error | `packages/cli/test/units.test.ts`, `packages/cli/test/e2e-rehearsal.test.ts` |
| Dual write, shadow reads, per-collection switching, kill switch | Supported | `packages/switch/src/__tests__/dual.test.ts`, `packages/switch/src/__tests__/mode-change.test.ts` |
| Live copy and reverse replay | Supported | `packages/sync/src/__tests__/cdc.test.ts`, `packages/sync/src/__tests__/reverse-replay.test.ts` |
| Live change-feed provisioning | Partial; `cinder migrate provision` prints every gcloud command and writes the sync config | `packages/cli/test/live-guidance.test.ts` |
| Teardown | Partial; `cinder migrate finish` prints the teardown commands | `packages/cli/test/live-guidance.test.ts` |

## Official SDKs by endpoint (`@cinderdb/wire`)

The wire role serves Google's protocols on a port of its own; the SDKs connect as they do to the emulators (`connectFirestoreEmulator`, `FIRESTORE_EMULATOR_HOST`, or a custom host).
End users are judged by the same rules, redaction and limits as the WebSocket gateway; trusted servers present an admin token.
The parity suites run the same SDK code against the emulators and against Cinder and require identical results.

| Feature | State | Test |
|---|---|---|
| Firestore gRPC (`google.firestore.v1.Firestore`), all 16 methods including the Listen and Write streams | Supported | `packages/wire/src/__tests__/admin-parity.test.ts`, `packages/wire/src/__tests__/web-sdk.test.ts` |
| Firestore REST v1: get, list, create, patch, delete, batchGet, commit, batchWrite, transactions, runQuery, runAggregationQuery, partitionQuery, listCollectionIds | Supported, including `@google-cloud/firestore` with `preferRest`; no REST listen or write streams, as with Google | `packages/wire/src/__tests__/web-lite.test.ts`, `packages/wire/src/__tests__/units.test.ts` |
| Trusted service accounts (`trustedServiceAccounts`): server SDKs sign in with their own service account tokens | Supported | `packages/wire/src/__tests__/service-accounts.test.ts` |
| Listen on named databases | Supported; each database has its own change feed | `packages/wire/src/__tests__/listen-conformance.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| `firebase-admin` (Node), unmodified, with a custom host and an admin token | Supported; the parity corpus gives identical results on the emulator and on Cinder | `packages/wire/src/__tests__/admin-parity.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| `firebase` web SDK in Node (gRPC), with `connectFirestoreEmulator` | Supported; CRUD, queries, transactions, listeners, resume after going offline | `packages/wire/src/__tests__/web-sdk.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| `firebase/firestore/lite` (REST), with `connectFirestoreEmulator` | Supported | `packages/wire/src/__tests__/web-lite.test.ts` |
| `firebase/firestore` in the browser (WebChannel): Listen and Write, streaming and long polling, resend of unacknowledged messages | Supported; the web scenarios run in headless Chromium against the emulator and Cinder with identical results | `packages/wire/src/__tests__/browser-sdk.test.ts`, `packages/wire/src/__tests__/webchannel.test.ts` |
| `firebase/firestore` offline persistence (IndexedDB) in the browser | Supported; resume tokens are honoured after a reload | `packages/wire/src/__tests__/browser-sdk.test.ts` |
| gRPC-web | Missing; no Firebase SDK uses it | |
| Google Cloud client libraries with `FIRESTORE_EMULATOR_HOST` or a custom endpoint | Partial; the Node, Python and Go clients run their own system tests; Java and others are untested | `packages/conformance/admin-firestore/run-admin-firestore.ts`, `packages/conformance/polyglot/run-polyglot.ts`, `packages/conformance/missed/run-missed.ts` |
| Native iOS, Android and Flutter SDKs | Partial; they speak the gRPC protocol served here, but none is tested | |
| Identity Toolkit (`firebase/auth` with `connectAuthEmulator`): sign-up, password, custom token and email link sign-in, lookup, update, `sendOobCode`, `createAuthUri`, linking and unlinking, password reset, delete, and the older v3 method names | Supported | `packages/wire/src/__tests__/auth-sdk.test.ts`, `packages/wire/src/__tests__/auth-emulator.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| Identity Toolkit anonymous sign-in | Supported | `packages/wire/src/__tests__/auth-methods.test.ts` |
| Identity Toolkit `signInWithIdp` | Partial; provider ID tokens (sign-in and linking) only, no OAuth access tokens, authorization codes or redirect results | `packages/wire/src/__tests__/auth-methods.test.ts` |
| Identity Toolkit phone sign-in (`sendVerificationCode`, `signInWithPhoneNumber`): sign-in, linking, reauthentication | Supported at the REST level the browser SDK uses (the Node build of `firebase/auth` refuses phone auth itself); a number another account has answers a `temporaryProof` | `packages/wire/src/__tests__/auth-methods.test.ts` |
| Identity Toolkit multi-factor (v2 `mfaEnrollment`, `mfaSignIn`): SMS and TOTP enroll, sign-in, withdraw | Supported, after every first factor | `packages/wire/src/__tests__/auth-methods.test.ts`, `packages/wire/src/__tests__/auth-mfa-gate.test.ts` |
| `firebase-admin/auth` (`getAuth()`) through `FIREBASE_AUTH_EMULATOR_HOST`: create, get by uid, email, phone or provider, getUsers, update, claims, delete, deleteUsers, listUsers, importUsers (SCRYPT), revoke, session cookies, email action links | Supported behind admin tokens or trusted addresses (`CINDER_WIRE_ADMIN_FROM`); identical to the Auth emulator; cleartext like every emulator host, so keep it on a private network or behind a TLS proxy | `packages/wire/src/__tests__/admin-auth.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| `firebase-admin` `createCustomToken` with a service account | Supported for service accounts in `customTokenSigners` (RS256) | `packages/wire/src/__tests__/admin-auth.test.ts` |
| `firebase-admin` `verifyIdToken` / `verifySessionCookie` | Partial; they work against `cinder emulators:start`; against a real server they check Google's keys, which Cinder cannot sign with, so use `@cinderdb/auth/admin` there | `packages/cli/test/emulators-deploy.test.ts` |
| Secure Token refresh | Supported; the refresh token is a Cinder session token, so it ends with the session | `packages/wire/src/__tests__/auth-sdk.test.ts` |
| Firebase Storage REST (`firebase/storage` with `connectStorageEmulator`): multipart and resumable uploads, downloads with Range, download tokens, metadata, list, delete | Supported; resumable sessions are staged in the storage backend, so they survive restarts and work across processes | `packages/wire/src/__tests__/storage-sdk.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| Cloud Storage JSON API (`firebase-admin/storage`, `@google-cloud/storage`) through `FIREBASE_STORAGE_EMULATOR_HOST`: save (simple, multipart, resumable, streams), download with ranges, exists, metadata, getFiles (prefix, delimiter, paging, matchGlob), copy, move, combine, delete, makePublic / makePrivate, preconditions | Supported behind admin tokens or trusted addresses; identical to the Storage emulator where it has the feature; no object versioning, ACLs beyond public and private, IAM, bucket changes, holds or retention (these answer 501); uploads with customer-supplied or KMS encryption keys are refused | `packages/wire/src/__tests__/admin-storage.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| V4 signed URLs (`getSignedUrl`) | Partial; V4 RSA for service accounts in `urlSigners` (read with response overrides, write, delete); no V2 URLs, HMAC keys or signed POST policies | `packages/wire/src/__tests__/admin-storage.test.ts` |
| Rules, redaction, write checks and gateway limits on every end-user request | Supported | `packages/wire/src/__tests__/security.test.ts`, `packages/cli/test/serve-wire.test.ts` |
| Integers beyond 2^53 | Supported; all 64 bits kept and compared exactly, increments stop at the int64 limits as Firestore's do. An integer outside int64 is refused (firebase-admin wraps a BigInt around without an error) | parity `scenarios/int64.ts` |
| Doubles that are whole numbers within 2^53 | Differs; they come back as integers, because numbers are stored as JSON | |
| `maximum` / `minimum` transforms | Supported; resolved in the commit transaction, and policies judge the value written | `packages/wire/src/__tests__/minmax.test.ts` |
| Point-in-time reads (`readTime`) | Missing; Cinder keeps no old versions and answers `FAILED_PRECONDITION`. A Listen with a `readTime` gets the current state, which is what the SDKs need to resume | `packages/wire/src/__tests__/listen-conformance.test.ts` |
| Kindless queries (every collection, `__name__` only), for trusted servers | Supported | `packages/core/src/__tests__/admin-sdk-queries.test.ts` |
| Document ids of the form `__id<number>__` | Supported; sorted before every other id, by number. Other `__.*__` ids are reserved | parity `scenarios/numeric-ids.ts` |
| `bucket.exists()` for a bucket nothing was written to | Supported; 404 unless it is the default or an allowed bucket | `packages/wire/src/__tests__/admin-storage.test.ts` |

## Realtime Database (`@cinderdb/database`)

See [database.md](database.md).
There is no Cinder client package: the official SDKs connect to the server by URL.

| Feature | State | Test |
|---|---|---|
| `firebase/database` (web and Node, modular and v8) over WebSocket and long polling | Supported | `packages/conformance/database/run-database.ts`, `packages/database/src/__tests__/server.test.ts` |
| `firebase-admin/database` | Supported; an admin token in production, `FIREBASE_DATABASE_EMULATOR_HOST` in development | `packages/conformance/database/run-database.ts`, `packages/database/src/__tests__/server.test.ts` |
| REST API: queries, `shallow`, ETags, server values, streaming | Supported | `packages/database/src/__tests__/server.test.ts` |
| Rules: `.read`, `.write`, `.validate`, `.indexOn`, `query.*` | Supported | `packages/database/src/__tests__/rules-query.test.ts` |
| Transactions, `onDisconnect`, presence | Supported; `onDisconnect` survives a crashed server process | `packages/database/src/__tests__/server.test.ts` |
| Several server processes on one database | Supported; long polling needs sticky routing | `packages/database/src/__tests__/server.test.ts` |
| Realtime Database triggers, backups, the profiler, a data import from Firebase | Missing | |

## Local emulators (`cinder emulators:start`)

See [emulators.md](emulators.md).
Development only: every mode below is off in `cinder serve` and refuses to start with `NODE_ENV=production`.

| Feature | State | Test |
|---|---|---|
| `cinder emulators:start` / `emulators:exec` from an unchanged `firebase.json`: Firestore, Auth, Storage, Functions, Realtime Database, hub | Supported; no Pub/Sub, Eventarc, Hosting or Data Connect emulator and no Emulator UI | `packages/cli/test/emulators-deploy.test.ts` |
| `@firebase/rules-unit-testing`: `initializeTestEnvironment`, `withSecurityRulesDisabled`, `clearFirestore`, `clearStorage`, `withFunctionTriggersDisabled` | Supported | `packages/conformance/rules/run-rules.ts` |
| Auth emulator endpoints (`/emulator/v1`), unsigned ID tokens, JSON custom tokens, fake identity providers | Supported | `packages/wire/src/__tests__/auth-emulator.test.ts`, `packages/auth/test/admin-emulator.test.ts` |
| `cinder deploy --only firestore:rules,firestore:indexes,storage` | Supported; indexes go to Postgres, rules to the running emulators | `packages/cli/test/emulators-deploy.test.ts` |
| A normal server refuses unsigned tokens, `owner` and the emulator endpoints | Supported | `packages/cli/test/serve-wire.test.ts`, `packages/cli/test/production-guards.test.ts` |

## Running it

See [ops.md](ops.md) and [self-hosting.md](self-hosting.md).

| Feature | State | Test |
|---|---|---|
| One command for every role: `cinder serve --roles gateway,wire,database,auth,storage,functions,ttl,console` (or `all`, `all,-ttl`) | Cinder only | `packages/server/src/__tests__/stack.test.ts` |
| The wire role in `cinder serve`, on its own port, with the Identity Toolkit (and its admin API), Firebase Storage REST and the Cloud Storage JSON API when auth and storage run too | Cinder only | `packages/cli/test/serve-wire.test.ts` |
| Auth and storage events and blocking functions wired to the functions role in `cinder serve` | Supported | `packages/cli/test/serve-events.test.ts` |
| Admin console on `/console`: data browser, queries, users, storage, live changes, migration status, trigger and event dead letters | Supported (the Firebase console's counterpart); dead letters can be replayed, one or in bulk, confirmed and audited | `packages/server/src/__tests__/console-e2e.test.ts`, `packages/console/src/__tests__/api.test.ts` |
| Prometheus `/metrics` | Supported (Cloud Monitoring's counterpart) | `packages/server/src/__tests__/metrics.test.ts` |
| OpenTelemetry tracing | Missing | |
| `cinder backup` / `cinder restore` in Firestore's managed export format | Supported, with document create and update times and auth users, and optionally storage object metadata (not the bytes); trigger state is not kept | `packages/server/src/__tests__/backup.test.ts` |
| Docker image, compose stack, Helm chart | Untested; linted, and the image steps were replayed without Docker, but the image has never been built and the chart never installed | |

## Behaviour that differs on purpose

| Topic | Firestore | Cinder |
|---|---|---|
| Maximum document size | 1 MiB | 8 MiB |
| Query without a matching composite index | Rejected with a link to create the index | Runs; may be slow until you add the index |
| Single-field indexes | Automatic on every field | Equality works on any field through a GIN index; sorted and range queries on large collections need an index you declare |
| Write rate per document | Soft limit of about one write per second | No such limit; Postgres row locks serialise writes to one row |
| Transactions on the server | Pessimistic; readers of one document share its lock | Pessimistic; a read locks for itself. One that waits longer than 2 s goes on without a lock and the commit checks what was read, so transactions that wait for each other are retried and not stuck |
| Billing | Per read, write and delete | Your Postgres server |

## Google's own test suites

The official test suites of the Firebase and Google Cloud SDKs run against Cinder, unmodified, from pinned release tags (`packages/conformance`).
"Ran" leaves out the tests a suite skips by itself against an emulator.
Every failure is listed in the results files, `packages/conformance/results/*.json`, with its reason, or for the web and Node Firestore suites (`firestore-web.json`, `admin-firestore.json`) with its error; the tables below give the causes.

| Suite | Passed of ran | Skipped | What fails |
|---|---|---|---|
| firebase-js-sdk Firestore, browser (WebChannel, memory and IndexedDB) | 1175 of 1185 | 901 | production-only auth tests, and a few tests that queue behind the browser's six-connection limit (Google's emulator fails those too; they pass when run alone) |
| firebase-js-sdk Firestore, Node (gRPC) | 549 of 553 | 454 | production-only auth tests |
| firebase-js-sdk Firestore lite (REST) | 198 of 198 | 249 | |
| nodejs-firestore system tests, gRPC | 342 of 464 | 310 | 120 tracing tests that need Google Cloud, and 2 point-in-time reads |
| nodejs-firestore system tests, REST | 342 of 464 | 310 | the same |
| firebase-admin-node Firestore | 7 of 7 | 0 | |
| python-firestore system tests | 264 of 296 | 551 | point-in-time reads |
| firebase-admin-python integration tests | 45 of 84 | 0 | multi-tenancy, the SAML and OIDC provider config API, and one test that calls Google's token service |
| firebase-admin-node, firebase-js-sdk Auth (Node and browser) | 297 of 303 | 83 | photo URLs that are not public https |
| firebase-js-sdk and firebase-admin-node Realtime Database | 1183 of 1183 | 47 | |
| firebase-js-sdk Storage | 15 of 16 | 0 | a test that expects the production host in a URL |
| firebase-admin-node Storage | 3 of 4 | 0 | a test that reads from the production host |
| `@firebase/rules-unit-testing` | 42 of 42 | 0 | |
| firebase-js-sdk Functions | 67 of 67 | 0 | |

More suites run by `packages/conformance/missed`, many of them in the mode meant for Google's production servers ([conformance-missed.md](conformance-missed.md)).
There a local stand-in answers for Google's host names, so fewer tests skip themselves.

| Suite | Passed of ran | Skipped | What fails |
|---|---|---|---|
| firebase-js-sdk Firestore, production mode, browser | 1188 of 1200 | 886 | no bloom filter for resumed queries, and no missing-index error |
| firebase-js-sdk Firestore, production mode, Node | 554 of 560 | 447 | the same |
| firebase-js-sdk Firestore lite, browser | 199 of 199 | 249 | |
| firebase-js-sdk Firestore compat, browser | 706 of 709 | 27 | -0 is stored as 0, and two tests that queue behind the browser's six-connection limit (Google's emulator gives the same 706 of 709) |
| firebase-js-sdk Firestore compat, Node | 316 of 317 | 16 | the same -0 test |
| firebase-js-sdk Auth compat, browser and Node | 89 of 95 | 9 | photo URLs that are not public https |
| firebase-js-sdk Auth browser flows (WebDriver) | 17 of 20 | 0 | a page that loads an older SDK from Google |
| firebase-js-sdk Functions (browser) and Functions compat (browser and Node) | 95 of 95 | 0 | |
| firebase-js-sdk Storage (browser) and Storage compat (browser and Node) | 37 of 38 | 0 | a test that expects the production host in a URL |
| nodejs-firestore system tests, production mode | 394 of 397 | 318 | point-in-time reads and Cloud Trace |
| nodejs-storage system tests | 65 of 162 | 17 | bucket settings, IAM, ACLs, retention, encryption keys; about 74 more tests never start |
| python-firestore system tests, production mode | 424 of 590 | 4 | query profiles without Google's figures, data a Google project was given beforehand, point-in-time reads, Enterprise pipelines |
| Go Firestore | 107 of 111 | 5 | point-in-time reads, the missing-index error, a routing header |
| Go Storage, emulator tests | 37 of 58 | 25 | bucket settings, IAM, ACLs, notifications, HMAC keys |
| Go Storage, integration tests | 0 of 1 | 0 | needs Google: the set-up makes a zonal bucket, and no test starts |
| Go Admin SDK | 38 of 49 | 0 | tenants, project config, SAML and OIDC provider management, other password hashes |
| firebase-admin-node Auth, production mode | 60 of 84 | 26 | tenants, Dynamic Links, Hosting link domains, other password hashes, checks against Google's keys |
| firebase-admin-node app, functions and security rules | 13 of 25 | 0 | the Security Rules management API |
| firebase-admin-python Realtime Database and Storage | 44 of 44 | 0 | |
| firebase-tools, the Auth emulator's own specs | 183 of 362 | 1 | 122 need the project config or tenant API; the rest are differences listed with their reasons |
| firebase-tools, the Storage emulator's own specs | 71 of 106 | 0 | uploads without a declared size, download tokens, `--import` |
| firebase-functions SDK specs | 35 of 313 | 0 | the SDK's internals and Google's deploy manifest, which Cinder does not have |

The Java, C#, PHP and Ruby server SDKs and the native mobile SDKs have not been run.

## How the claims are checked

The [parity tests](../packages/parity-tests) run 62 scenario scripts against Google's Firestore emulator and against Cinder, and compare the results value by value.
`bun scripts/test-all.ts` runs them with an emulator of their own, next to every package's tests.
The rules and storage packages have their own differential suites against the Firestore and Storage emulators, `@cinderdb/compat` replays a v8 quickstart on both, and `@cinderdb/wire` runs the official SDKs against the Firestore, Auth and Storage emulators and against Cinder (its package test starts those emulators itself).
The emulator is not identical to production Firestore, and our scenarios do not cover everything, so treat a passing run as strong evidence, not proof.

The packages' own tests use `firebase` 10.14 and `firebase-admin` 13.6; Google's suites run at the tags in `packages/conformance` (firebase 13.5.1, firebase-admin-node 14.7.0).
Behaviour of newer SDK versions may differ in details.
