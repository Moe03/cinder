# @cinderdb/triggers

Document triggers and scheduled jobs for cinder, in the style of Cloud Functions for Firestore: `onDocumentCreated`, `onDocumentUpdated`, `onDocumentDeleted`, `onDocumentWritten` and `onSchedule`.
They run in your own long-lived process, off the Postgres change feed.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase, Firestore and Cloud Functions are trademarks of Google LLC.

## Quick start

```ts
// functions.ts
import { onDocumentCreated, onSchedule } from "@cinderdb/triggers";
import { getFirestore } from "@cinderdb/admin";

export const countPosts = onDocumentCreated("posts/{postId}", async (event) => {
  await getFirestore().doc("stats/posts").set({ last: event.params.postId }, { merge: true });
});

export const nightly = onSchedule("0 3 * * *", async () => {
  // ...
});
```

```sh
CINDER_DATABASE_URL=postgres://... cinder-triggers ./functions.ts
```

`cinder-triggers` is the package's command (`bin`, built from `src/main.ts`; it runs under Bun, so the functions module can be TypeScript).
Until the packages are published there is no linked command: run `bun node_modules/@cinderdb/triggers/src/main.ts ./functions.ts` from your app (set up as in [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app)), or `bun packages/triggers/src/main.ts ./functions.ts` inside this repository.

Or embed the runner: `new TriggerRunner({ pool, listen, definitions: collectDefinitions(await import("./functions")) }).start()`.

## Delivery

- At least once, in commit order, one event at a time per handler.
  Use `event.id` to make handlers idempotent, as with Cloud Functions retries.
- Each handler has a durable cursor; a crash re-delivers from it, so nothing is lost.
- Failures retry with exponential backoff (up to 5 minutes between tries); after 8 attempts the event goes to a dead-letter table and the handler moves on.
- Several runner processes can run the same module: a lease gives each handler to one process at a time.
- A new handler starts at the current head: it does not see writes made before it first ran.
- Schedules run once per slot across all runners; missed slots are not replayed.
  `CINDER_TRIGGERS_SCHEDULES=off` runs document triggers only.

Environment: `CINDER_DATABASE_URL`, `CINDER_LISTEN_URL` (direct connection when the pool goes through PgBouncer), `CINDER_TRIGGERS_POOL_MAX`, `CINDER_PROJECT_ID`.

## Events outbox

`@cinderdb/triggers/events` owns the `cinder_events` table that the auth and storage servers publish to (`publishEvent(client, kind, subject, data)`), and `@cinderdb/triggers/event-runner` delivers its rows to handlers (`onCinderEvent`, `EventRunner`) with the same contract as document triggers.
`cinder-triggers` runs event definitions too.
The auth and storage triggers in the firebase-functions shapes, HTTPS and callable functions, and the host that serves a whole functions folder are in [@cinderdb/functions](../functions/README.md); the contract is in [docs/functions.md](../../docs/functions.md).

## Tests

```sh
bun test
```

## What does not work

- This package has no HTTPS or callable functions and no firebase-functions shaped auth or storage triggers; @cinderdb/functions builds those on top of it.
- Handlers run in your process, not in a managed, autoscaled environment; one slow handler holds back only its own queue.
- Per-handler order means a handler that keeps failing delays its later events until it succeeds or the event is dead-lettered.
- Event payloads follow the Cloud Functions v2 shape, but `event.source` and resource names are cinder's own.
