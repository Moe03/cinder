# @cinderdb/functions

Runs a Cloud Functions for Firebase codebase on Cinder: HTTPS (`onRequest`), callable (`onCall`), Firestore, auth, blocking, storage and scheduled functions, in the v1 and v2 API shapes, plus the `httpsCallable` web client.
The `cinder-functions` host loads an existing `functions/` folder unchanged and serves every function it exports.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Functions are trademarks of Google LLC.

## Quick start

```sh
CINDER_DATABASE_URL=postgres://... CINDER_FUNCTIONS_HOOK_SECRET=... cinder-functions ./functions
```

Until the packages are published there is no linked command: run `bun node_modules/@cinderdb/functions/src/main.ts ./functions` from your app, or `bun packages/functions/src/main.ts ./functions` inside this repository.

`firebase-functions` and `firebase-admin` imports in the folder resolve to Cinder while the host loads it, so the code does not change.
To change the imports instead, map `firebase-functions` to `@cinderdb/functions` (v1, before 6.0) or `@cinderdb/functions/v2` (6.0 and later), and `firebase-functions/v2/https` to `@cinderdb/functions/v2/https` and so on.

In the browser:

```ts
import { getFunctions, httpsCallable } from "@cinderdb/functions/web";

const { data } = await httpsCallable(getFunctions(app), "add")({ a: 1, b: 2 });
```

The full guide, including the events outbox and blocking-hook contracts that the auth and storage servers implement, is [docs/functions.md](../../docs/functions.md).

## Tests

```sh
bun test src
```

The database tests need a local Postgres and are skipped without one.
The host test serves the fixture folder `src/__tests__/fixtures/mixed` (an unmodified mixed v1 and v2 functions entry) and calls it with this package's client and with the official `firebase/functions` client.

## What does not work

- Pub/Sub, Cloud Tasks, Realtime Database, Eventarc, Remote Config, Analytics, Test Lab and Alerts triggers, `beforeEmailSent`, `beforeSmsSent` and storage archive triggers.
- App Check enforcement and streaming callables.
- The `firebase-functions` shim needs Bun; on Node, change the imports.
- There is no `firebase deploy`: you run the host, and scale it, yourself.
