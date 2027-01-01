# Wire protocol: official SDKs on Cinder

`@cinderdb/wire` speaks Google's own protocols on top of Cinder, so the unmodified official SDKs connect by endpoint, the same way they reach the Firebase emulators.
Nothing in your app changes except where the SDK points.

- [What it serves](#what-it-serves)
- [Running the server](#running-the-server)
- [Connecting each SDK](#connecting-each-sdk)
- [Security model](#security-model)
- [Coverage](#coverage)
- [Known limits](#known-limits)
- [Tests](#tests)

## What it serves

One port serves all of these, cleartext or TLS:

- Firestore over gRPC (HTTP/2), the transport of firebase-admin, the Google Cloud client libraries (Node, Python, Go, Java, ...) and the firebase web SDK in Node.
- Firestore REST v1 (`/v1/projects/{p}/databases/{d}/documents...`), the transport of `firebase/firestore/lite` and of plain HTTP clients.
- Firestore over WebChannel (`/google.firestore.v1.Firestore/Listen/channel` and `/Write/channel`), the transport of the browser build of `firebase/firestore`, so live listeners, offline persistence and transactions work in the browser unmodified.
- The Identity Toolkit and Secure Token REST APIs (`/identitytoolkit.googleapis.com/v1/accounts:*`, `/v2/accounts/mfa*`, `/securetoken.googleapis.com/v1/token`), what `firebase/auth` calls, mapped onto `@cinderdb/auth`.
- The admin side of the Identity Toolkit (`/identitytoolkit.googleapis.com/v1/projects/{p}/accounts...`), what firebase-admin's `getAuth()` calls, behind admin credentials.
- The Firebase Storage REST API (`/v0/b/{bucket}/o...`), what `firebase/storage` calls, mapped onto `@cinderdb/storage`.
- The Cloud Storage JSON API v1 subset (`/storage/v1/b/...`, `/upload/storage/v1/...`, `/download/storage/v1/...`) and V4 signed URLs, what firebase-admin's `getStorage()` and `@google-cloud/storage` call, behind admin credentials.

The server tells gRPC and HTTP/1.1 apart on the same port (the HTTP/2 preface for cleartext, ALPN for TLS).
REST over HTTP/2 works too.

## Running the server

### With `cinder serve`

The `wire` role runs it next to the other roles, on a port of its own (gRPC needs HTTP/2):

```sh
export CINDER_WIRE_PORT=7102                       # default 7102; setting it also adds wire to --roles all
export CINDER_WIRE_ADMIN_TOKEN=<32+ random characters>   # trusted servers (firebase-admin) skip the rules with it
export CINDER_WIRE_ADMIN_FROM=192.0.2.0/24          # optional: where firebase-admin getAuth() / getStorage() connect from
cinder serve --roles all                           # or --roles gateway,wire,auth,storage
```

The role uses the config's `rules` and the same token verification as the gateway, the gateway's flags and limits (`gateway.allowCollectionGroupList`, `gateway.maxQueryResults`, ...), and the gateway's live query hub when the gateway runs in the same process (its own change feed otherwise).
With the auth role in the same process it also serves the Identity Toolkit and Secure Token endpoints, and with the storage role the Firebase Storage endpoints, through the same `storage.authorize`, and the Cloud Storage JSON API.
The admin side of the Identity Toolkit and the Cloud Storage JSON API ([Admin credentials](#admin-credentials)) accepts the admin tokens, and the credential-less calls `firebase-admin`'s `getAuth()` and `getStorage()` make through `FIREBASE_AUTH_EMULATOR_HOST` and `FIREBASE_STORAGE_EMULATOR_HOST` from the addresses in `CINDER_WIRE_ADMIN_FROM` (or `wire.adminFrom`); with neither, every admin call is refused.
`wire.customTokenSigners` and `wire.urlSigners` list the service accounts whose custom tokens and V4 signed URLs are accepted, and `CINDER_WIRE_PUBLIC_URL` (or `wire.publicUrl`) is the URL clients reach the port at.
`CINDER_PROJECT_ID` (or `wire.projectId` in the config) refuses requests for other project ids, and `CINDER_WIRE_TLS_CERT_FILE` with `CINDER_WIRE_TLS_KEY_FILE` (or `wire.tls`) turns on TLS.
`wire.options` in the config passes any other `createWireServer` option.
`packages/cli/test/serve-wire.test.ts` runs this end to end with `firebase-admin` and the `firebase` web SDK.

### As a library

```ts
import { createWireServer, createIdentityToolkitHandler, createFirebaseStorageHandler, createGcsJsonApiHandler } from "@cinderdb/wire";
import { createAuthServer } from "@cinderdb/auth";
import { Auth as AdminAuth } from "@cinderdb/auth/admin";
import { createStorage } from "@cinderdb/storage";
import { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";
import { createPolicy } from "@cinderdb/policy";

const authServer = createAuthServer({ pool, baseURL: "https://api.example.com" /* ... */ });
const admin = new AdminAuth({ pool, issuer: "https://api.example.com" });
const storage = createStorage({ adapter, defaultBucket: "my-app.appspot.com" });

const feed = new ChangeFeed({ pool, listen: databaseUrl });
await feed.start();
const hub = new SubscriptionHub({ feed, engine: await loadCoreEngine() });

const wire = createWireServer({
  pool,
  projectId: "my-app",
  policy: createPolicy({ /* your rules */ }),
  authenticate: async (token) => {
    const d = await admin.verifyIdToken(token, true).catch(() => null);
    return d ? { uid: d.uid, claims: d, expiresAt: d.exp * 1000 } : null;
  },
  adminTokens: [process.env.CINDER_WIRE_ADMIN_TOKEN!],
  realtime: { hub },
  http: [
    createIdentityToolkitHandler({
      server: authServer,
      admin,
      projectId: "my-app",
      // firebase-admin getAuth(): see "Admin credentials" below.
      adminAccess: { tokens: [process.env.CINDER_ADMIN_API_TOKEN!], ownerFrom: ["192.0.2.0/24"] },
      // Service accounts whose RS256 custom tokens (admin.auth().createCustomToken) are accepted.
      customTokenSigners: [{ clientEmail: sa.client_email, publicKey: saPublicKeyPem }],
    }),
    createFirebaseStorageHandler({ storage, secret: process.env.CINDER_STORAGE_SECRET!, authorize }),
    createGcsJsonApiHandler({
      storage,
      secret: process.env.CINDER_GCS_SECRET!,
      access: { tokens: [process.env.CINDER_ADMIN_API_TOKEN!], ownerFrom: ["192.0.2.0/24"] },
      urlSigners: [{ clientEmail: sa.client_email, publicKey: saPublicKeyPem }],
    }),
  ],
  tls: { key, cert },
});
await wire.listen(443);
```

`policy` and `authenticate` are required: there is no default policy.
`authorize` for storage is the same callback `createStorageHandler` takes.
The WebChannel transport is on by default; `webchannel: { allowedOrigins: [...] }` limits its CORS origins and `webchannel: false` turns it off.
The sign-in methods follow the Cinder auth server's own configuration: anonymous accounts, phone codes (`phone.sendSms`), Google and other providers, and two-factor authentication are served when the auth server has them on.

## Connecting each SDK

firebase-admin (Node), against a trusted-server token:

```ts
const db = getFirestore(initializeApp({ projectId: "my-app" }));
db.settings({ host: "api.example.com:443", ssl: true, customHeaders: { Authorization: `Bearer ${process.env.CINDER_WIRE_ADMIN_TOKEN}` } });
```

For a cleartext local server use `ssl: false`.
With a certificate from a private CA (or self-signed), also pass `sslCreds: grpc.credentials.createSsl(caCertificate)` from `@grpc/grpc-js`, or the client keeps retrying with UNAVAILABLE.
`FIRESTORE_EMULATOR_HOST=host:port` works too: the SDK then sends `Bearer owner`, which Cinder accepts only when you list `"owner"` in `adminTokens` (do that for local development only).

firebase web SDK (browser or Node):

```ts
connectFirestoreEmulator(getFirestore(app), "api.example.com", 443);
connectAuthEmulator(getAuth(app), "https://api.example.com", { disableWarnings: true });
connectStorageEmulator(getStorage(app), "api.example.com", 443);
```

The web SDK then sends the signed-in user's ID token, minted by Cinder auth, and the Firestore side judges every request by your policy.
In Node the web SDK uses gRPC; `firebase/firestore/lite` uses REST in every environment.

In the browser, the full `firebase/firestore` uses WebChannel: the same `connectFirestoreEmulator` call is all it needs.

firebase-admin Auth and Storage (Node), on a trusted server:

```ts
process.env.FIREBASE_AUTH_EMULATOR_HOST = "auth.internal:9099";
process.env.FIREBASE_STORAGE_EMULATOR_HOST = "storage.internal:9199";
const app = initializeApp({ projectId: "my-app", storageBucket: "my-app.appspot.com", credential: cert(serviceAccount) });
await getAuth(app).createUser({ email: "a@example.com" });
await getStorage(app).bucket().file("reports/q1.pdf").save(bytes);
```

firebase-admin reaches custom Auth and Storage endpoints only through these variables, over cleartext HTTP, and sends `Bearer owner` (Auth) or no credentials (Storage).
So the server must trust that caller by address: list the server's private network in `ownerFrom` and keep the port off the public internet (or put a TLS proxy that adds `Authorization: Bearer <admin token>` in front).
The `cert(serviceAccount)` credential is only needed for signed URLs; Cinder never calls Google.

Python (google-cloud-firestore), Go, Java and the other Google Cloud client libraries: set `FIRESTORE_EMULATOR_HOST=host:port`, or give the client a custom endpoint and an `Authorization: Bearer <admin token>` header.

## Security model

The Firestore service enforces Cinder's policy exactly like the WebSocket gateway in `@cinderdb/realtime`:

- A bearer token equal to one of `adminTokens` (compared in constant time) is a trusted server: no policy and no result caps, like `@cinderdb/admin`.
- Any other bearer token goes through `authenticate`; a token it rejects is `UNAUTHENTICATED`, never anonymous.
- No token is an anonymous caller (uid null), unless `allowAnonymous: false`, which makes it `UNAUTHENTICATED`.
- Every read, query, aggregation, listener target and write of an end user is checked by `policy.check`; writes go through `policy.checkWrites` with the versions the transaction read.
- Documents an end user receives pass through `policy.redact`, on reads, queries, listeners and write results alike.
- The gateway's flags and limits apply unchanged: `allowCollectionGroupList`, `allowAnonymousWrites`, the result caps, and the filter and value limits.
- `ListCollectionIds`, `PartitionQuery` and `ListDocuments` with `showMissing` are refused for end users, since a policy cannot judge them.
- Listen streams end with `UNAUTHENTICATED` once the token expires (after `authGraceMs`), and re-check their targets every `reauthIntervalMs`; a target the policy no longer allows is removed with `PERMISSION_DENIED`.
- Denials and writes are reported to `onAudit`.
- Internal errors reach clients as a generic message; details go to `onError`.

The Identity Toolkit endpoints never touch the auth tables themselves: every call is forwarded to the Cinder auth server's own routes, so its rate limits, sign-up switch, recent-login checks, email link rules, disabled users and audit events apply.
Routes that act as a user (`lookup`, `update`, `delete`, `sendOobCode` for email verification) first verify the ID token with revocation checks, then act through that token's own session.

The Storage endpoints go through `createStorageHandler` in process for every write, delete, listing and metadata call, so `authorize`, the size caps, the content type policy and the upload token rules apply.
`firebase/storage` sends `Authorization: Firebase <ID token>`; `authorize` sees it as `Authorization: Bearer <ID token>`.
Download URLs carry a per-object download token (an HMAC of the bucket and name under a key derived from `secret`), which reads that one object without other credentials, as Firebase's download tokens do.
Resumable uploads from `firebase/storage` are authorized at the start (declared size and type), and their chunks are staged in the storage backend, so a session survives restarts and works across processes.

The WebChannel transport runs the same Listen and Write code as gRPC, so policies, redaction, token expiry and re-authentication apply unchanged.
It reads the bearer token from the headers the SDK puts in the handshake, never from cookies.
A session runs as the caller its handshake authenticated, and its id is a random 144-bit value.

### Admin credentials

The admin side of the Identity Toolkit and the Cloud Storage JSON API are admin only.
`adminAccess` (Identity Toolkit) and `access` (GCS) take the same shape, and with neither set every admin call is refused:

- `tokens`: bearer tokens accepted as admin, at least 32 characters, compared in constant time; `"owner"` is refused as a configured token.
- `ownerFrom`: IPs or CIDRs whose `Bearer owner` (Auth) or credential-less request (Storage) counts as admin; only the TCP peer address counts, never `X-Forwarded-For`.
- `emulatorMode`: development only, refused with `NODE_ENV=production`; admin from any address, and the unsigned custom tokens firebase-admin mints in emulator mode are accepted.
  With the auth role in the same process, `CINDER_WIRE_EMULATOR_MODE=1` also issues unsigned ID tokens and session cookies and keeps emails for `/emulator/v1/projects/{p}/oobCodes` instead of sending them.

An end user's ID token on an admin route is refused with 403, a missing credential with 401, and another project id with `INVALID_PROJECT_ID`.
Custom tokens are accepted when Cinder minted them, when a service account in `customTokenSigners` signed them (RS256, audience, issuer, subject and expiry checked), or, only in `emulatorMode`, unsigned.
V4 signed URLs (GOOG4-RSA-SHA256) are honoured only for service accounts listed in `urlSigners`: the credential scope, date, expiry (at most 7 days), signed headers (host always, Content-Type when signed) and the RSA signature over the canonical request are checked, and a changed path, method or query is refused.

Phone sign-in, multi-factor and provider sign-in forward to the auth server's own routes, so its code expiry, attempt limits, rate limits and provider token verification apply.
`signInWithIdp` accepts provider ID tokens (`id_token` in `postBody`, for example `GoogleAuthProvider.credential(idToken)`), which the auth server verifies against the provider's keys and your client id.
A reauthentication with an unknown phone number is refused with `USER_NOT_FOUND`.

Firestore `maximum` and `minimum` transforms are resolved inside the commit's transaction, with the document locked, and a policy judges the value they will write.

## Coverage

Firestore (`google.firestore.v1.Firestore`, gRPC and REST):

| Method | Status |
| --- | --- |
| GetDocument, BatchGetDocuments | Supported, with masks, transactions and `newTransaction`. |
| ListDocuments | Supported, with paging (ordered by name) and masks; `showMissing` is admin only. |
| CreateDocument, UpdateDocument, DeleteDocument | Supported, with preconditions and masks. |
| Commit, BatchWrite | Supported: set, merge, update masks, deletes, preconditions, `verify`, and the transforms serverTimestamp, increment, maximum, minimum, arrayUnion and arrayRemove. |
| BeginTransaction, Rollback | Supported, read-write and read-only. |
| RunQuery | Supported: field, unary and composite (and, or) filters, orderBy, cursors, offset, limit, select, collection groups, findNearest, explain. |
| RunAggregationQuery | Supported: count (with upTo), sum, avg, up to 5 per query, explain. |
| Listen | Supported: document and query targets, resume tokens (deltas plus an existence filter), `once` targets, removal on policy change. |
| Write (stream) | Supported: handshake, stream tokens, one commit per request. |
| ListCollectionIds, PartitionQuery | Supported for admin tokens. |

The REST side serves the same methods at `/v1` and `/v1beta1`; the streaming methods (RunQuery, BatchGetDocuments) return JSON arrays.
WebChannel serves Listen and Write (the two streams the browser SDK opens it for, in streaming and long-polling mode); the browser SDK sends its other calls over REST, which the same port serves.

Identity Toolkit (client side): `accounts:signUp` (email and password, or anonymous without an email), `accounts:signInWithPassword` (with `mfaPendingCredential` when a second factor is enrolled), `accounts:signInWithCustomToken`, `accounts:signInWithEmailLink`, `accounts:signInWithIdp` (provider ID tokens, sign-in and linking), `accounts:sendVerificationCode` and `accounts:signInWithPhoneNumber` (sign-in, linking and reauthentication), `accounts:lookup`, `accounts:update` (display name, photo URL, password, `oobCode` for email verification), `accounts:sendOobCode` (PASSWORD_RESET, VERIFY_EMAIL, EMAIL_SIGNIN, VERIFY_AND_CHANGE_EMAIL), `accounts:resetPassword`, `accounts:delete`, `v2/accounts/mfaEnrollment:start|finalize|withdraw` and `v2/accounts/mfaSignIn:start|finalize` (SMS and TOTP), `recaptchaParams`, `v2/recaptchaConfig`, and the Secure Token refresh grant.

Identity Toolkit (admin side, firebase-admin `getAuth()`): createUser, getUser, getUserByEmail, getUserByPhoneNumber, getUserByProviderUid, getUsers, updateUser, setCustomUserClaims, deleteUser, deleteUsers, listUsers (paged), importUsers (including Firebase SCRYPT hashes), revokeRefreshTokens, createSessionCookie, generatePasswordResetLink, generateEmailVerificationLink and generateSignInWithEmailLink.

Firebase Storage: multipart uploads (uploadBytes, uploadString), resumable uploads (uploadBytesResumable, with query and cancel), downloads (`alt=media`, Range, HEAD), download URLs with tokens, getMetadata, updateMetadata, list and listAll, and delete.

Cloud Storage JSON API (firebase-admin `getStorage()`, `@google-cloud/storage`): bucket get and exists, file save (simple, multipart and resumable, streamed), createWriteStream, download and createReadStream (with ranges), exists, getMetadata, setMetadata, getFiles (prefix, delimiter, paging, matchGlob), copy, move, rename, combine (compose), delete, makePublic and makePrivate (on backends with public objects), the generation and metageneration preconditions, resumable sessions that survive restarts, and V4 signed URLs for read, write and delete.

## Known limits

- gRPC-web is not served (no Firebase SDK uses it).
- Doubles that are whole numbers within 2^53 come back as integers, because Cinder stores numbers as JSON.
  Integers keep all 64 bits.
- Reads at a past `readTime` (point-in-time reads) are refused with `FAILED_PRECONDITION`.
- Kindless queries (no collection in `from`) are for trusted servers, with `__name__` filters and order only; end users get `PERMISSION_DENIED`.
- A `maximum` or `minimum` transform on a document that an earlier write of the same commit changes is judged by a policy against the stored document, not the earlier write's result; admin writes are not affected.
- In REST explain output, plan summaries are returned as a Struct whose field order may differ from Google's.
- `accounts:signInWithIdp` accepts provider ID tokens only: OAuth access tokens, authorization codes, OAuth 1 secrets and redirect results (`signInWithPopup`, `signInWithRedirect`) are refused with `OPERATION_NOT_ALLOWED`; use Cinder's own web client for redirect flows.
- An unknown or expired phone `sessionInfo` answers `SESSION_EXPIRED` (the Auth emulator says `INVALID_SESSION_INFO`); a reauthentication with an unknown number answers `USER_NOT_FOUND` (the emulator creates the account).
- The Node build of `firebase/auth` refuses phone sign-in by itself, so phone and SMS multi-factor are tested over REST; browsers need a reCAPTCHA verifier unless the auth server turns app verification off.
- firebase-admin's `verifyIdToken` and `verifySessionCookie` cannot verify Cinder tokens (they expect Google's keys); verify them with `@cinderdb/auth/admin`.
- firebase-admin reaches custom Auth and Storage endpoints over cleartext HTTP only (its emulator variables), so admin traffic belongs on a private network or behind a TLS proxy.
- Tenants (`/projects/{p}/tenants/...`) and project configuration calls are refused.
- Wrong passwords and unknown emails both return `INVALID_LOGIN_CREDENTIALS` (auth/invalid-credential), like Firebase with email enumeration protection; the Auth emulator returns them separately.
- Refresh tokens are Cinder session tokens: they end when the session ends, which Firebase refresh tokens only do on revocation.
- Changing the email address directly (`updateEmail`) is refused; use `verifyBeforeUpdateEmail`, as current Firebase projects require.
- Cloud Storage keeps only the live generation of an object: reads naming another `generation` answer 404, and object versioning is not served.
- ACLs other than making an object public or private, IAM, bucket creation and bucket metadata changes, `startOffset` / `endOffset` listings and holds or retention fields answer 501.
- The metadata fields of a resumable GCS upload (cacheControl, metadata, ...) are applied right after the upload finishes, so the object reports metageneration 2.
- Signed URLs: only V4 with RSA (service account keys); V2 and HMAC keys are refused, and signed POST policies are not served.

## Tests

Parity suites run the same SDK code against the emulators and against Cinder and require identical results:

- `admin-parity.test.ts`: the parity scenario corpus of `packages/parity-tests`, with firebase-admin on both sides.
- `web-sdk.test.ts`: `firebase/firestore` (gRPC in Node): CRUD, queries, transactions, batches, listeners and resume after going offline.
- `web-lite.test.ts`: `firebase/firestore/lite` (REST).
- `python-client.test.ts`: the Python `google-cloud-firestore` client (set `WIRE_PYTHON` to a Python that has it).
- `auth-sdk.test.ts`: `firebase/auth` against the Auth emulator, plus Cinder ID tokens used by `firebase/firestore`.
- `storage-sdk.test.ts`: `firebase/storage` against the Storage emulator, plus per-user `authorize` rules and resumable sessions across a restart.
- `browser-sdk.test.ts`: the browser build of `firebase/firestore` over WebChannel in headless Chromium (Playwright), against the Firestore emulator and Cinder, plus policies and token expiry in the browser.
- `webchannel.test.ts`: the WebChannel protocol itself (handshake, streaming and long-polling back channels, acknowledgements, session limits, CORS).
- `admin-auth.test.ts`: firebase-admin `getAuth()` against the Auth emulator, plus the admin gate, custom token signers and SCRYPT imports.
- `auth-methods.test.ts`: anonymous and provider sign-in with `firebase/auth`, phone sign-in, linking, reauthentication and SMS and TOTP multi-factor against the Auth emulator.
- `admin-storage.test.ts`: firebase-admin `getStorage()` against the Storage emulator, plus the admin gate, compose, preconditions, resumable sessions across a restart and V4 signed URLs.
- `minmax.test.ts`: the `maximum` and `minimum` transforms against the Firestore emulator, plus a policy judging their result.

`security.test.ts` and `units.test.ts` need no emulator.
`bun run test` in `packages/wire` (and `bun scripts/test-all.ts`) starts the Firestore emulator and, through the firebase CLI, the Auth and Storage emulators on free ports, runs every suite against them, and stops them; a suite that cannot reach its emulator fails the run.
Run single files with `bun test` and the emulator hosts in `WIRE_EMULATOR_HOST`, `WIRE_AUTH_EMULATOR_HOST` and `WIRE_STORAGE_EMULATOR_HOST`; suites whose emulator is not running are then skipped.
