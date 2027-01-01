# Moving a live app off Cloud Firestore

This is the playbook for moving a running app from Cloud Firestore to Cinder on Postgres without downtime and without a big-bang switch.
Every step can be undone, most of them by changing one setting, and nothing is deleted on the Firestore side until you decide it is over.

The order is:

1. [Prepare](#1-prepare)
2. [Backfill](#2-backfill)
3. [Verify](#3-verify)
4. [Keep Postgres current: dual write and the live copy](#4-keep-postgres-current)
5. [Shadow reads](#5-shadow-reads)
6. [Switch reads, collection by collection](#6-switch-reads-collection-by-collection)
7. [The kill switch](#7-the-kill-switch)
8. [Cut over writes](#8-cut-over-writes)
9. [Roll back](#9-roll-back)
10. [Finish](#10-finish)

Authentication is a separate, smaller move with its own guide: [packages/auth/MIGRATING.md](../packages/auth/MIGRATING.md).
You can do it before, after or in the middle of the data move.

Cinder is not affiliated with or endorsed by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.

## The pieces

| Package | Runs where | Job in the migration |
|---|---|---|
| `@cinderdb/switch` | inside your app | stands in for `firebase-admin`: dual writes, shadow reads, read switching per collection, kill switch, write cutover |
| `@cinderdb/backfill` | next to Postgres, as a command | copies a Firestore export or the live API into Postgres, then verifies every document |
| `@cinderdb/sync` | next to Postgres, as a service | live copy from Firestore change events, completeness checks, the cutover fence, replay back to Firestore for a rollback |
| `@cinderdb/admin` | inside your app | the Firestore Admin API on Postgres, which the switch hands out once a collection or database moves |

The data lands in the table `docstore_docs` (one row per document, in the `public` schema for the `(default)` database and in `docstore_<id>` for a named one).
The backfill and the live copy share one more table, `cdc_ledger`, the origin ledger: it records, per path, the Firestore time of the last copy and the row version that copy produced.
That is how every tool tells "this row came from Firestore" apart from "your app wrote this row on Postgres", which matters for the checks and for a rollback.

The packages are not on npm yet.
Until they are, add them to your app's workspace as [getting-started.md](getting-started.md#using-cinder-from-your-own-app) describes, and run the commands with `bunx` from your app (`bunx cinder-backfill`, `bunx cinder-sync`), as below.
After the first release they are `npx cinder-backfill` and `npx cinder-sync` from the `@cinderdb/backfill` and `@cinderdb/sync` packages.

## Rules that hold at every step

- Firestore stays the source of truth until step 8.
  Before that, Postgres is a copy you can drop and rebuild at any time.
- Every change is a setting, not a deploy, wherever possible: the switch re-reads `CINDER_SWITCH_CONFIG_FILE` and `CINDER_KILL_SWITCH_FILE` once a second, and the live copy re-reads its mode file every 10 seconds.
- Move one thing at a time, watch it, then move the next.
- Rehearse on the emulators first.
  Every tool runs against the Firestore and Pub/Sub emulators, and the live-write paths refuse to run against real Firestore unless you pass an explicit flag.

## 1. Prepare

**Check compatibility.**
Read [compatibility.md](compatibility.md) and grep your code for the APIs listed as missing.
The switch forwards everything it does not handle to the real SDK, but once a collection's reads move to Postgres, those reads go through `@cinderdb/admin`.

**Create the database.**
PostgreSQL 14 or later, with no extensions, is enough ([self-hosting.md](self-hosting.md)).
Size it for your data plus indexes; the backfill reports how much it wrote.
Set `CINDER_DATABASE_URL` for your app and keep the URL out of config files you commit.

**Route `firebase-admin` through the switch.**
Install `@cinderdb/switch`, `@cinderdb/admin` and `pg`, keep `firebase-admin` installed, and add the resolver for your runtime (a Bun preload, a Node `--require`, or the Next.js aliases).
[The switch README](../packages/switch/README.md#wiring-no-call-site-edits) shows each one.
No call site changes.

Deploy with `CINDER_MODE=firestore` (the default).
In this mode the switch is a pure pass-through: same instances, no hooks, Cinder is never loaded.
Your app behaves exactly as before, and you have a place to turn the next dials.

**Indexes.**
If you have a `firestore.indexes.json`, build the same indexes on Postgres with `ensureDocstoreIndexes()` from a deploy step (see [self-hosting.md](self-hosting.md)), so the composite queries you rely on are fast there too.
It uses `CREATE INDEX CONCURRENTLY`, so you can run it again after the backfill.

## 2. Backfill

Copy what Firestore holds today into Postgres.
Two sources:

- **A managed export** (`gcloud firestore export gs://<bucket>`), downloaded to the machine that runs the backfill.
  It reads every document once and costs export reads, not document reads.
  Best for large databases.
- **The live API** (`--api`), partitioned and rate limited (`--max-docs-per-sec`).
  Simplest for small and medium databases.

```sh
bunx cinder-backfill load --pg "$CINDER_DATABASE_URL" --job first --export ./export --snapshot-time 2026-01-10T03:00:00Z
# or
bunx cinder-backfill load --pg "$CINDER_DATABASE_URL" --job first --api --project my-project --max-docs-per-sec 2000
```

With `--api`, always pass `--project <your Firebase project id>`: without it the tool uses whatever project your ambient Google credentials default to, and against the wrong (or an empty) project it copies zero documents without an error.
Add `--database <id>` for a named Firestore database.
The load is resumable: run the same command with the same `--job` after a crash and it continues from its checkpoint.
It is idempotent: with `--conflict newer` (the default) a row is only replaced by a newer Firestore version, so running it again is safe.
Use `--config` with `include` / `exclude` patterns and age filters to leave out collections you do not want to move (old logs, caches).
Every loaded row is recorded in the origin ledger.

The export is a snapshot, and your app keeps writing while it runs.
Step 4 closes that gap; you do not need to stop anything here.

## 3. Verify

Compare every document in Postgres with the source, field for field, using the same canonical encoding the load used.

```sh
bunx cinder-backfill verify --pg "$CINDER_DATABASE_URL" --export ./export --ignore-newer-than snapshot --report verify.json
```

The report lists, per collection, missing, extra and mismatched documents (paths only, never data).
`--ignore-newer-than` skips documents that changed after the snapshot, which are expected to differ until step 4.
Exit code 0 means zero differences.
Do not go on until it is 0.

Against the live API, verify a sample daily during the migration; it is cheap and catches drift early:

```sh
bunx cinder-backfill verify --pg "$CINDER_DATABASE_URL" --api --project my-project --sample 0.01 --report verify-daily.json
```

## 4. Keep Postgres current

From now on every Firestore write must also reach Postgres.
There are two ways, and you can run both.

### Dual write in the app (`@cinderdb/switch`)

Set `CINDER_MODE=dual`.
Every write still goes to Firestore first and returns Firestore's result.
Then the switch reads the written documents back from Firestore and copies their final state to Postgres, so server timestamps, increments, array unions and merges end identical.
Batches, transactions, BulkWriter and recursive deletes are covered.
A mirror failure never fails the caller: it is queued in `cinder_mirror_failures` and retried with backoff.
`CINDER_MIRROR_AWAIT` decides whether a write waits for its mirror (`always`, the default, up to `CINDER_MIRROR_TIMEOUT_MS`), only for collections whose reads already come from Postgres (`auto`), or never.

Dual write only sees writes that go through your app.

### The live copy (`@cinderdb/sync`)

The live copy sees every write, from any writer: other services, Cloud Functions, the console, scripts.
Firestore emits a change event per document write through Eventarc.
A small relay (Cloud Run, `packages/sync/relay`) republishes each event to a Pub/Sub topic.
`cinder-sync consumer` pulls from a subscription on that topic and applies the events to Postgres.

Set up, per Firestore database:

1. A Pub/Sub topic, and two pull subscriptions on it: one to apply from, one to observe from.
   Give the apply subscription a long retention (7 days) and a dead-letter topic.
2. The relay as a Cloud Run service with `CINDER_RELAY_TOPIC=projects/<p>/topics/<topic>`, whose service account may only publish to that topic.
3. An Eventarc trigger for `google.cloud.firestore.document.v1.written` on the database, pointed at the relay.
4. A service account for the consumer with subscriber rights on the two subscriptions, `monitoring.viewer` for the completeness check, and `datastore.viewer` for the read-only checks.
   Put its key file where only the consumer can read it.
5. A config file (one entry per database you copy; secrets as `${ENV}` references):

```json
{
  "targets": [
    {
      "name": "main",
      "firestore": { "project": "my-project" },
      "postgres": { "urlEnv": "CINDER_DATABASE_URL" },
      "pubsub": {
        "subscription": "projects/my-project/subscriptions/cinder-apply",
        "observeSubscription": "projects/my-project/subscriptions/cinder-observe",
        "deadLetterSubscription": "projects/my-project/subscriptions/cinder-dlq"
      },
      "credentials": { "keyFile": "/etc/cinder/sync-key.json" },
      "modeFile": "/etc/cinder/main.mode",
      "rules": { "exclude": ["debugLogs"] }
    }
  ]
}
```

Start the trigger and the consumer before the backfill finishes, or before it starts: the apply subscription keeps every event until the consumer applies it, and the newer-wins rule (per path, by Firestore update time, with tombstones for deletes) makes the order irrelevant.
An event older than what Postgres already has changes nothing, so the backlog and the backfill overlap safely.

Start in `observe` (`echo observe > /etc/cinder/main.mode`): the consumer reads the observe subscription, decides what it would do and counts it, but writes nothing.
Check `GET http://127.0.0.1:7420/status`, then switch to `apply`.
`off` stops pulling; Pub/Sub keeps the backlog.

Run the checks on a timer (every 5 to 15 minutes):

```sh
bunx cinder-sync checks --config sync.json
```

- **reconcile** samples rows (random, recently changed, and the collections you list as having large documents), reads the same documents from Firestore and repairs settled differences.
- **completeness** compares Firestore's own per-minute write counts (Cloud Monitoring) with the events received, and exits non-zero when events go missing.
  It needs a real project: the emulator has no metrics (see [the emulator checks](../packages/sync/README.md#against-emulators-rehearsals-and-tests)).
- **existcheck** watches a sample of documents and catches deletes whose event never arrived.

Rows only your app wrote on Postgres are recognised through the origin ledger and are never "repaired" away.
Rows the live copy must never write (for example data you create on Postgres during the migration) go in `rules.protect` or the `cdc_protected_paths` table.

### Which to use

Use dual write if your app is the only writer and you want each write to reach Postgres before it returns.
Use the live copy if anything else writes to Firestore, or you want an independent check of completeness.
Running both is fine: they converge on the same final state, and every write that the live copy replaces is kept in `cdc_overwritten` first.

Re-run step 3 against the live API with a sample once this is running.
It should stay at zero.

## 5. Shadow reads

Before any read moves, compare.

```sh
CINDER_SHADOW_READ_RATE=0.05
```

5% of Firestore reads are also served from Postgres and compared with the Firestore result.
The caller always gets Firestore's answer.
Mismatches are logged as `[cinder-shadow]` with the path and the kind of difference.
A mismatch here is either a copy that is behind (step 4 not complete for that collection) or an API difference (step 1), and both must be fixed before that collection moves.
Raise the rate for collections with few reads.

## 6. Switch reads, collection by collection

Move reads one root collection at a time, starting with the least critical one:

```json
{ "mode": "dual", "collections": { "settings": { "read": "postgres" } } }
```

Write it to `CINDER_SWITCH_CONFIG_FILE` (re-read within a second) or call `configureSwitch` from `@cinderdb/switch/control`.
Use `"<databaseId>:<collection>"` for a named database and `"*"` for every collection.
Writes still go to Firestore first; with `CINDER_MIRROR_AWAIT=auto` a write to a switched collection waits for its copy, so the app reads its own writes.
Reads served from Postgres return real firebase-admin snapshots, so callers cannot tell the difference.
If Postgres fails, the read falls back to Firestore and is logged.
Transaction reads stay on Firestore while it is the write source of truth.

Watch your latency and error rates, then move the next collection.
When every collection reads from Postgres, Postgres carries your read load while Firestore still owns the writes.

## 7. The kill switch

At any point before step 8, one value sends everything back to Firestore:

| `CINDER_KILL_SWITCH` (or the content of `CINDER_KILL_SWITCH_FILE`) | Effect |
|---|---|
| `off` | normal |
| `reads` | every read goes back to Firestore; mirroring continues, so Postgres stays current |
| `all`, or an empty file | every read goes back to Firestore and mirroring stops |

The file is checked once a second, so `echo reads > /etc/cinder/kill` takes effect everywhere within a second without a deploy.
New listeners use Firestore; listeners that are already open keep their backend until they are re-created.
For the live copy, the mode file is its kill switch: `observe` or `off` stops all writes to Postgres.
Practice both before you need them.

## 8. Cut over writes

This is the only step that changes the source of truth.
Do it per Firestore database, at a quiet time.

1. **Every reader is on Postgres.**
   Step 6 is complete for every collection of the database, shadow reads have been clean, and `verify` (sampled) is at zero.
2. **Freeze writes for a moment.**
   Stop background writers (jobs, functions) that write to this database, or put the app into a short read-only window.
   The window only has to last until the live copy has applied the last event, usually seconds.
3. **Prove the copy is drained.**

   ```sh
   bunx cinder-sync drain-check --config sync.json --target main --stop 2026-01-10T03:05:00Z
   ```

   `--stop` is when the last writer stopped.
   It checks that Firestore reports no writes after that time, that every subscription is empty, that the newest received event covers the last write, and that nothing is held or dead-lettered.
   Exit code 0 means DRAINED.
   Without the live copy, check instead that `cinder_mirror_failures` is empty (`control.listFailures()`).
   `drain-check` reads Cloud Monitoring, so it needs a real project; for a rehearsal against the emulators, see [the emulator checks](../packages/sync/README.md#against-emulators-rehearsals-and-tests) (a full `verify --api` takes its place).
4. **Set the fence.**

   ```sh
   bunx cinder-sync authority postgres --config sync.json --target main --apply
   ```

   This records the current row version as the cutover point.
   From now on a late Firestore event can never overwrite a row your app writes on Postgres: it is refused and stored in `cdc_conflicts` for review.
5. **Switch the database to Postgres.**
   Set its mode to `postgres` (`"modeByDb": { "(default)": "postgres" }` or `CINDER_MODE=postgres`).
   `getFirestore()` now hands out the `@cinderdb/admin` Firestore for that database; reads, writes, transactions and listeners all run on Postgres.
6. **Unfreeze.**
   Turn the background writers back on, pointed at the switched app or at `@cinderdb/admin` directly.
7. **Keep the live copy running** for a while in `apply` mode.
   It now only reports: any event it receives means something still writes to Firestore, and you want to know.

Repeat for each database.

### Browser code

The switch covers server code that imports `firebase-admin`.
Browser code on the Firebase web SDK talks to Google directly, so it moves at the import level, in a front-end release, once the database it uses is in `postgres` mode.
Before that point Firestore is the source of truth, and writes from browsers on Cinder would exist only in Postgres.

1. Run `cinder` on the same Postgres, with an access rule for every collection the browser touches.
   The app's `firestore.rules` file runs as it is through `@cinderdb/rules`; check it first with `cinder-rules check` ([rules.md](rules.md)).
2. Change the imports: `firebase/app` to `@cinderdb/web/app`, `firebase/firestore` to `@cinderdb/web`, `firebase/auth` to `@cinderdb/auth/web` once Auth has moved ([packages/auth/MIGRATING.md](../packages/auth/MIGRATING.md)), and `firebase/storage` to `@cinderdb/storage/web` once the files have.
3. Keep the `initializeApp()` call and add the server URLs to its config:

   ```ts
   const app = initializeApp({
     ...firebaseConfig,
     cinder: { firestoreUrl: "wss://db.example.com/docstore/ws", authUrl: "https://auth.example.com", storageUrl: "https://api.example.com/storage" },
   });
   ```

   `getFirestore(app)`, `getAuth(app)` and `getStorage(app)` read their server from it, and `getAuth(app)` gives the app's Firestore and Storage the user's ID token.
4. Ship the release right after the cutover, and make open tabs reload.
   A tab still on the Firebase SDK keeps writing to Firestore; after the fence those writes are refused by the live copy and land in `cdc_conflicts`, which you review.

## 9. Roll back

**Before step 8**, rollback is the kill switch (step 7), or setting `mode` back to `firestore`.
Firestore never stopped being the source of truth, so nothing is lost.

**After step 8**, writes made on Postgres since the fence exist only on Postgres.
The reverse replay copies them back to Firestore:

```sh
# 1. what would be replayed (reads Firestore names and update times only)
bunx cinder-sync reverse-replay --config sync.json --target main
# 2. rehearse against the emulator
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 bunx cinder-sync reverse-replay --config sync.json --target main --apply --emulator-project demo-rehearsal
# 3. the real thing
bunx cinder-sync reverse-replay --config sync.json --target main --apply --i-am-rolling-back-live
```

It replays every row written on Postgres after the fence (sets and deletes, with every value type converted back), in version order, in atomic batches, resumably.
A Firestore document that changed after the fence (a late writer) is held, not overwritten, and listed for review; `--overwrite-newer` overrides that.
Rows the live copy never copied (protected, excluded, held) are not replayed.

Then:

1. Freeze writes again.
2. Run the replay until it reports nothing left.
3. Set the switch mode back to `dual` (Postgres follows again) or `firestore`.
4. Clear the fence: `bunx cinder-sync authority firestore --config sync.json --target main --apply`.
5. Unfreeze, and review `cdc_conflicts` and the held paths.

For Auth, keep the Firebase project until you no longer need to roll back, as [packages/auth/MIGRATING.md](../packages/auth/MIGRATING.md) describes.

## 10. Finish

Keep Firestore as it is, read-only in practice, for as long as you might roll back: a few weeks is common.
During that time keep the live copy in `apply` mode, so any forgotten writer shows up.

When you are done:

1. Stop the consumer, delete the Eventarc trigger, the relay, the subscriptions and the topic.
2. Drop the live copy's tables if you want (`CDC_DROP_SQL` in `@cinderdb/sync/schema` lists them); `docstore_docs` and the realtime tables are all your app needs.
3. Replace the switch with `@cinderdb/admin` imports at your own pace, or keep it: in `postgres` mode it costs nothing.
4. Export Firestore one last time for your archive before you delete it.

## Checklist

- [ ] App deployed with `@cinderdb/switch` in `firestore` mode, no behaviour change
- [ ] Backfill loaded; verify reports zero differences
- [ ] Dual write and/or live copy running; completeness and existcheck green for a few days
- [ ] Shadow reads clean on every collection
- [ ] Reads switched collection by collection; kill switch rehearsed
- [ ] Reverse replay rehearsed on the emulator
- [ ] Per database: freeze, drain-check DRAINED, fence, `postgres` mode, unfreeze
- [ ] Live copy watched for stray writes; Firestore kept until the rollback window closes
