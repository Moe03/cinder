# @cinderdb/admin

A server-side SDK that works with code written for the `firebase-admin/firestore` API, backed by your own PostgreSQL.
Point your existing server code at it and keep using `collection()`, `doc()`, queries, batches, transactions and `onSnapshot`.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Firestore are trademarks of Google LLC.

## Quick start

```sh
bun add @cinderdb/admin pg
export CINDER_DATABASE_URL=postgres://app:secret@localhost:5432/app
```

```ts
import { getFirestore, FieldValue, ensureSchema } from "@cinderdb/admin";

const db = getFirestore();
await ensureSchema(db); // once, at deploy time

await db.collection("posts").doc("p1").set({ title: "Hello", likes: 0 });
await db.doc("posts/p1").update({ likes: FieldValue.increment(1) });
const published = await db.collection("posts").where("published", "==", true).orderBy("title").get();
const stop = db.doc("posts/p1").onSnapshot((s) => console.log(s.data()));
```

In most code the only change is the import: `firebase-admin/firestore` becomes `@cinderdb/admin`.

## Configuration

- `CINDER_DATABASE_URL`, or `configureDocstore({ pool | connectionString, databases })`.
- Named databases (`getFirestore("eu-data")`) live in their own Postgres schema, or in another database with `CINDER_DATABASE_URL_EU_DATA`.
- Without Postgres access (serverless), set `CINDER_REMOTE_URL` and `CINDER_SERVER_TOKEN` to use a cinder server's REST API.
- A server that owns only some databases sets `CINDER_LOCAL_DATABASES` and `CINDER_REMOTE_<DB>_URL` for the others.
- `setDocstoreHooks({ readTransform, trace })`: transform field values as they are read (for example decrypting), and wrap every operation for tracing.

Every `CINDER_*` variable also reads its older `DOCSTORE_*` name.

## Tests

```sh
bun test
```

Tests use a local Postgres (`CINDER_TEST_PG`) and are skipped without one.
`@cinderdb/parity-tests` runs the same scenarios against Google's Firestore emulator and diffs the results.

## What does not work

- Server-side only: there is no security-rules evaluation on this path (as with `firebase-admin`).
- `sum()` / `average()` aggregations and `findNearest()` vector search read every matching document and compute in memory; they are correct but not fast on large collections.
- Documents may be up to 8 MiB (Firestore: 1 MiB), so a write the emulator rejects as too large succeeds here.
- No `bundle()`, no query `explain()` and no partition queries.
- Queries without a matching index still run (as scans) instead of failing with a "create this index" error.
