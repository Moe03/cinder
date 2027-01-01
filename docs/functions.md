# Functions

`@cinderdb/functions` runs a Cloud Functions for Firebase codebase on Cinder.
The `cinder-functions` host loads your existing `functions/` folder and serves every function it exports: HTTPS and callable functions, Firestore triggers, auth triggers and blocking functions, storage triggers and schedules.
The `firebase-functions` and `firebase-admin` imports in the folder's own files resolve to Cinder, so the code runs unchanged.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Functions are trademarks of Google LLC.

## Quick start

```sh
CINDER_DATABASE_URL=postgres://localhost:5432/app \
CINDER_FUNCTIONS_HOOK_SECRET=change-me-to-a-long-random-string \
bun packages/functions/src/main.ts ./functions
```

The host finds the entry file the way the Firebase CLI does (package.json `main`, else `index.js`), and also takes `src/index.ts` or `index.ts`, since Bun runs TypeScript directly.
It listens on `PORT` (default 8080) and logs one `started` line that lists every function by kind.
`GET /__cinder/health` answers 200 with the same list.

Options: `--port N`, `--host H`, `--root v1|v2`, `--keep-admin`, `--no-shim`.

Embedding instead of the command:

```ts
import { FunctionsHost } from "@cinderdb/functions/host";
import { loadFunctionsModule } from "@cinderdb/functions/load";

const { module } = await loadFunctionsModule("./functions");
const host = new FunctionsHost({ module, port: 8080 });
await host.start();
```

`port: false` starts no server; mount `host.handle(req, res)` in your own `node:http` server.

## Imports

The host rewrites the specifiers in the functions folder's own files (not in node_modules) when it loads them.
Bun 1.4 does not run resolver plugins for bare package names, so the shim is a Bun loader that rewrites the source text.
You can also change the imports yourself and run the folder with `--no-shim`:

| Firebase | Cinder |
|---|---|
| `firebase-functions` before 6.0, `firebase-functions/v1` | `@cinderdb/functions` (v1 API), `@cinderdb/functions/v1` |
| `firebase-functions` since 6.0, `firebase-functions/v2` | `@cinderdb/functions/v2` |
| `firebase-functions/v2/https` (and `/https`) | `@cinderdb/functions/v2/https` |
| `firebase-functions/v2/firestore` (and `/firestore`) | `@cinderdb/functions/v2/firestore` |
| `firebase-functions/v2/identity` (and `/identity`) | `@cinderdb/functions/v2/identity` |
| `firebase-functions/v2/storage` (and `/storage`) | `@cinderdb/functions/v2/storage` |
| `firebase-functions/v2/scheduler` (and `/scheduler`) | `@cinderdb/functions/v2/scheduler` |
| `firebase-functions/v2/options`, `firebase-functions/v2/core` | `@cinderdb/functions/v2/options`, `@cinderdb/functions/v2/core` |
| `firebase-functions/logger`, `firebase-functions/params` | `@cinderdb/functions/logger`, `@cinderdb/functions/params` |
| `firebase-functions/v1/https` and the other v1 subpaths | `@cinderdb/functions/v1/https` and so on |
| `firebase-admin` (namespaced `admin.initializeApp()`, `admin.firestore()`, ...) | `@cinderdb/functions/firebase-admin/index` |
| `firebase-admin/app` | `@cinderdb/functions/firebase-admin/app` |
| `firebase-admin/firestore` | `@cinderdb/admin` |
| `firebase-admin/auth` | `@cinderdb/auth/admin` |
| `firebase-admin/storage` | `@cinderdb/storage/admin` |

What the bare `firebase-functions` root means follows the version in the folder's package.json: below 6 it is the v1 API, from 6 on (or with no version) the v2 API.
`--root v1` or `--root v2` overrides it.
`--keep-admin` leaves `firebase-admin` imports alone, for example when `@cinderdb/switch` handles them during a migration.
Other `firebase-admin` services (messaging, Realtime Database, ...) are not mapped.

Grouped exports (`export const admin = { create: onCall(...) }`) are named with a dash, `admin-create`, as on Firebase.

## HTTPS functions

`onRequest` handlers get Express-shaped `req` and `res`, as on Cloud Functions: the body is already parsed by content type (`req.body`, `req.rawBody`), `req.query`, `req.path`, `req.get()`, `res.status()`, `res.json()`, `res.send()`, `res.set()`, `res.redirect()` and the rest.
An Express app passed as the handler (`onRequest(app)`) works, because the helpers sit on prototypes that Express replaces with its own.

URLs: `/{name}` and anything below it (`/{name}/users/1` reaches the function with `req.path === "/users/1"`), and the emulator layout `/{projectId}/{region}/{name}/...`.
The v2 `cors` option works as on Firebase (default off for onRequest).
A handler that runs past `timeoutSeconds` (default 60) gets a 408 if it has not answered yet.

## Callable functions

`onCall` (v2, `(request) => ...`) and `functions.https.onCall` (v1, `(data, context) => ...`) speak the callable protocol of `firebase-functions`:

- Request: `POST`, `Content-Type: application/json`, body `{"data": ...}`, optional `Authorization: Bearer <ID token>`.
- Success: 200 `{"result": ...}`.
- Error: the code's HTTP status and `{"error": {"status": "PERMISSION_DENIED", "message": "...", "details": ...}}`.
- A thrown `HttpsError` is sent as is; any other error is logged and sent as `INTERNAL` with the message `INTERNAL`.
- A body with keys other than `data`, another method or another content type is `INVALID_ARGUMENT` "Bad Request"; a bad token is 401 `UNAUTHENTICATED`.
- CORS is on by default, preflight included.

`request.auth` is `{ uid, token, rawToken }` from a verified Cinder ID token.
The host verifies with `getAuth().verifyIdToken()` of `@cinderdb/auth/admin`, configured from its environment (`CINDER_AUTH_DATABASE_URL`, or `CINDER_AUTH_JWKS_URL` to use the auth server's public keys); `FunctionsHost({ verifyIdToken })` replaces it.
App Check is not verified: `request.app` is always undefined and `enforceAppCheck` is ignored.
Streaming works (`request.acceptsStreaming`, `response.sendChunk`, `response.signal`): the official `firebase/functions` client reads it with `.stream()`; `@cinderdb/functions/web` has no `.stream()` yet.

### Client

```ts
import { getFunctions, httpsCallable } from "@cinderdb/functions/web";

const functions = getFunctions(app); // app.options.cinder.functionsUrl = "https://functions.example.com"
const { data } = await httpsCallable(functions, "add")({ a: 1, b: 2 });
```

Where calls go, first match wins: `connectFunctionsEmulator(functions, host, port)`, a URL passed as `getFunctions(app, "https://...")`, `app.options.cinder.functionsUrl`, `configureFunctionsWeb({ url })`.
The ID token of the app's signed-in user (`getAuth(app)` of `@cinderdb/auth/web`) is sent along; `configureFunctionsWeb({ getAuthToken })` supplies one otherwise.
Errors are `FunctionsError` with `code` `functions/<code>`, `message` and decoded `details`, as in `firebase/functions`.
`httpsCallableFromURL` works too.
The official `firebase/functions` client also works against the host through `connectFunctionsEmulator`; the tests run it.

## Firestore triggers

v2 `onDocumentCreated` / `Updated` / `Deleted` / `Written` and v1 `functions.firestore.document(path).onCreate` / `onUpdate` / `onDelete` / `onWrite` run on `@cinderdb/triggers` off the Postgres change feed (see packages/triggers/README.md for the delivery contract).
`functions.firestore.database(id).document(path)` watches another database.
The `*WithAuthContext` variants deliver `authType: "unknown"` and no `authId`, because the change feed does not record who made a write.

## Schedules

v2 `onSchedule` and v1 `functions.pubsub.schedule(expr).timeZone(tz).onRun(context => ...)` both run as cron entries, once per slot across all hosts.
`CINDER_TRIGGERS_SCHEDULES=off` turns them off on a host.

## Auth triggers

- v1 `functions.auth.user().onCreate((user, context) => ...)` and `.onDelete(...)` run off the `auth.user.created` and `auth.user.deleted` events of the outbox below.
  `user` is a firebase-admin `UserRecord` shaped object with `toJSON()`.
- Blocking functions: v2 `beforeUserCreated` / `beforeUserSignedIn` (`firebase-functions/v2/identity`) and v1 `functions.auth.user().beforeCreate` / `.beforeSignIn`.
  At most one of each per project, as on Firebase.
  A thrown error refuses the sign-up or sign-in; a returned `{ displayName, photoURL, emailVerified, disabled, customClaims, sessionClaims }` changes the user (sessionClaims only in beforeSignIn).
  Returned claims are checked as Firebase does: reserved names (`exp`, `iat`, `firebase`, ...) and more than 1000 characters of claims are refused.
- `beforeEmailSent` and `beforeSmsSent` are not supported.

## Storage triggers

v2 `onObjectFinalized`, `onObjectDeleted`, `onObjectMetadataUpdated` and v1 `functions.storage.object()` / `functions.storage.bucket(name).object()` with `onFinalize`, `onDelete`, `onMetadataUpdate` run off the `storage.object.*` events of the outbox.
A trigger with a bucket fires for that bucket only.
One without fires for the default bucket (`CINDER_STORAGE_BUCKET`, else `FIREBASE_CONFIG.storageBucket`), and for every bucket when no default is configured.
`onObjectArchived` / `onArchive` are not supported: Cinder storage keeps no object versions.

## The events outbox (contract for the auth and storage servers)

This is shared contract A of the build plan.
Auth and storage publish events here; the functions host delivers them.

Table, created by `installEventsSchema(pool)` from `@cinderdb/triggers/events`:

```sql
cinder_events(id bigserial, kind text, subject text, data jsonb, created_at timestamptz)
```

Writer side:

```ts
import { installEventsSchema, publishEvent } from "@cinderdb/triggers/events";

await installEventsSchema(pool); // in your migrate step; idempotent
await publishEvent(client, "auth.user.created", user.uid, userRecord.toJSON());
```

- `client` is anything with pg's `query(text, values)`: a Pool, a PoolClient or a Client.
  Pass the client of the write's own transaction, so the event commits with the write and a rollback drops it.
- `publishEvent` returns the event id, or null when nothing was stored: when no handler has ever consumed that kind, or when the outbox is not installed on that database.
  So writers can always call it; it never throws for a missing table.
- Publish once per committed change, after any check that can still refuse it.

| Kind | Subject | Data |
|---|---|---|
| `auth.user.created` | uid | the new user, firebase-admin `UserRecord.toJSON()` shape |
| `auth.user.deleted` | uid | the user as it was before the delete, same shape |
| `storage.object.finalized` | `${bucket}/${name}` | the object resource (`File.getMetadata()` shape): `bucket`, `name`, `size` as a decimal string, `contentType`, `md5Hash`, `crc32c`, `generation`, `metageneration`, `timeCreated`, `updated`, `metadata`, ... |
| `storage.object.deleted` | `${bucket}/${name}` | the object resource as it was before the delete |
| `storage.object.metadataUpdated` | `${bucket}/${name}` | the object resource after the change |

The TypeScript types are `AuthUserEventData` and `StorageObjectEventData` in `@cinderdb/triggers/events`.

The outbox must live in the database the functions host reads events from: `CINDER_EVENTS_DATABASE_URL` on the host, which defaults to `CINDER_DATABASE_URL`.

Delivery, for every handler: at least once, in id order, one event at a time; a durable cursor moves past an event only after the handler resolved or the event was dead-lettered (`cinder_event_dead_letters`), so a crash repeats only the event that was in flight.
Failures retry with exponential backoff, eight attempts by default.
Several hosts can run the same module; a lease gives each handler to one host at a time.
A new handler starts at the current head and does not see older events, like a newly deployed Cloud Function.
Ids are taken under a transaction-scoped advisory lock and read only up to a safe watermark, so an id that commits after a higher one is never skipped (the same scheme as the docstore change feed).
Delivered events are pruned after 24 hours.

## Blocking functions (contract for the auth server)

The auth server asks the functions host before it creates a user (`beforeCreate`) and before it completes a sign-in (`beforeSignIn`).

Client side, from `@cinderdb/triggers/events`:

```ts
import { createBlockingHookClient, BlockingHookError, type BlockingHooks } from "@cinderdb/triggers/events";

const hooks: BlockingHooks = createBlockingHookClient({ url: process.env.CINDER_FUNCTIONS_URL!, secret: process.env.CINDER_FUNCTIONS_HOOK_SECRET! });
const changes = await hooks.beforeCreate?.({ user, providerId: "password", ipAddress, userAgent, locale, additionalUserInfo, credential });
```

- `user` has the `AuthUserEventData` shape; `providerId` is the Firebase id of the sign-in method (`password`, `google.com`, `emailLink`, `custom`, `anonymous`, ...).
- It resolves with the changes to apply (`BlockingHookResponse`), or null when there are none or the host defines no function for that event.
- It rejects with `BlockingHookError` (`code` such as `permission-denied`, `message`, `details`) when the function refused, and with code `unavailable` or `deadline-exceeded` when the host could not be asked within the timeout (default 7 seconds).
  In every rejection the auth server must refuse the operation (fail closed), as Identity Platform does, and answer the client with `auth/internal-error` carrying the message.
- A host in the same process exposes the same interface as `host.blockingHooks`, so the auth server can take a `BlockingHooks` object either way.

Wire format: `POST {host}/__cinder/blocking/{beforeCreate|beforeSignIn}`, `Authorization: Bearer <CINDER_FUNCTIONS_HOOK_SECRET>`, body `{"data": <request>}`.
Answers: 200 `{"result": <changes or null>}`, or the callable error shape; 404 with status `NOT_FOUND` means no function for that event.
The host refuses requests without the secret (401), and the endpoint is off (503) until a secret of at least 16 characters is set.

## Other APIs

- `functions.config()` reads `CLOUD_RUNTIME_CONFIG` (JSON or a path) or `.runtimeconfig.json` in the working directory, as the emulator does.
- `firebase-functions/params` reads every parameter and secret from the host's environment; there is no deploy-time prompt and no Secret Manager.
- `firebase-functions/logger` writes Cloud Logging shaped JSON lines.
- `setGlobalOptions`, `region()`, `runWith()` and every placement, sizing and scaling option are accepted and ignored.
- `onInit(callback)` runs once, after the module loaded and before the host serves anything.

## Not supported

Each of these loads, so a folder that uses it still starts; the host lists them in a `function_not_supported` log line and does not run them.

- Pub/Sub topic triggers (`functions.pubsub.topic().onPublish`, `onMessagePublished`).
- Cloud Tasks queues (`functions.tasks.taskQueue()`, `onTaskDispatched`).
- Realtime Database triggers (v1 `functions.database`, v2 `onValue*`).
- `beforeEmailSent`, `beforeSmsSent`, storage archive triggers.

Not available at all: Eventarc custom events, Remote Config, Analytics, Test Lab and Alerts triggers (their imports are not mapped), App Check enforcement, and `firebase deploy` of functions.
You run the host yourself, as many copies as you like; Firestore triggers, events and schedules are coordinated through Postgres, HTTP requests through your load balancer.

## Environment

| Variable | Used for |
|---|---|
| `CINDER_DATABASE_URL` | Firestore triggers, schedules, and events unless the next one is set |
| `CINDER_EVENTS_DATABASE_URL` | the database of the `cinder_events` outbox |
| `CINDER_LISTEN_URL`, `CINDER_EVENTS_LISTEN_URL` | direct connections for LISTEN when the pools go through PgBouncer |
| `CINDER_FUNCTIONS_HOOK_SECRET` | the blocking endpoint's shared secret (at least 16 characters) |
| `CINDER_PROJECT_ID` | project id in resource names and emulator-style URLs |
| `CINDER_STORAGE_BUCKET` | default bucket of storage triggers |
| `CINDER_TRIGGERS_SCHEDULES` | `off` runs no schedules on this host |
| `CINDER_FUNCTIONS_POOL_MAX` | pool size of the pools the host opens (default 10) |
| `PORT` | HTTP port (default 8080) |
| `CINDER_AUTH_DATABASE_URL` or `CINDER_AUTH_JWKS_URL` | ID token verification for callables (see @cinderdb/auth) |
