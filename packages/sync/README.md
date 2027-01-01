# @cinderdb/sync

The live copy from Cloud Firestore to Cinder on Postgres, for a migration without downtime.
It applies every Firestore document change to Postgres within seconds, proves nothing was lost, fences the cutover, and can replay Postgres-side writes back to Firestore if you roll back.
The whole playbook is [docs/migration-guide.md](../../docs/migration-guide.md).

```
Firestore --Eventarc--> relay (Cloud Run) --> Pub/Sub topic --> apply subscription   --> cinder-sync consumer --> Postgres
                                                           \--> observe subscription --/
```

- **consumer**: pulls change events, applies them with "newer Firestore time wins" per document (tombstones for deletes, duplicates and out-of-order events change nothing), and serves `GET /status` on 127.0.0.1.
- **checks**: reconcile (sample and compare with Firestore, repair settled differences), completeness (Firestore's own write counts against received events), existcheck (deletes whose event never arrived).
- **cutover**: `drain-check` proves the copy is complete after writers stopped; `authority postgres` sets the fence, after which a late Firestore event can never overwrite a row your app wrote on Postgres.
- **rollback**: `reverse-replay` copies every Postgres-side write since the fence back to Firestore, resumably, holding documents Firestore changed after the fence for review.
- **audit**: which Postgres rows the live copy would replace, and which only Postgres has.

Several targets run side by side: a target is one Firestore database copied into one Postgres schema, with its own subscriptions, credentials, kill switch and rules.

## Install

```sh
npm install @cinderdb/sync pg
```

Not on npm yet: until the first release, the install above 404s.
Add the package from a clone of the repository as [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app) describes, and run its commands with `bunx` from your app (`bunx cinder-sync ...`).

The relay is in `relay/` (a small Node service with a Dockerfile, no dependencies).
Deploy it to Cloud Run with `CINDER_RELAY_TOPIC=projects/<project>/topics/<topic>`, `CINDER_RELAY_SOURCE=projects/<project>/databases/<database>` and a service account that may only publish to that topic, and point an Eventarc trigger for `google.cloud.firestore.document.v1.written` on your database at it.

The relay publishes what it is sent, so only Eventarc may call it:

```sh
gcloud run deploy cinder-relay --source packages/sync/relay --no-allow-unauthenticated \
  --service-account relay-publisher@<project>.iam.gserviceaccount.com \
  --set-env-vars 'CINDER_RELAY_TOPIC=projects/<project>/topics/<topic>,CINDER_RELAY_SOURCE=projects/<project>/databases/(default)'
gcloud run services add-iam-policy-binding cinder-relay \
  --member serviceAccount:<eventarc-trigger-sa>@<project>.iam.gserviceaccount.com --role roles/run.invoker
```

Never deploy it with `--allow-unauthenticated`.
Requests whose `ce-source`, `ce-database` or `ce-type` is not a Firestore document event of `CINDER_RELAY_SOURCE`, and bodies over `CINDER_RELAY_MAX_BYTES` (default 4 MiB), get a 4xx and are never published.
The consumer checks again: an event whose document name, `ce-source` or `ce-database` names another project or database than its target goes to `cdc_dead_letters`, never into Postgres.

## Configuration

A JSON file (`--config <file>` or `CINDER_SYNC_CONFIG`); every string may reference the environment as `${NAME}`:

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
      "rules": { "exclude": ["debugLogs"], "hold": ["drafts"], "protect": ["settings/postgresOnly"] }
    },
    {
      "name": "analytics",
      "firestore": { "project": "my-project", "database": "analytics" },
      "postgres": { "urlEnv": "CINDER_DATABASE_URL" },
      "pubsub": { "subscription": "projects/my-project/subscriptions/analytics-apply" },
      "credentials": { "keyFile": "/etc/cinder/sync-key.json" },
      "modeFile": "/etc/cinder/analytics.mode"
    }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `name` | required | letters, digits, `-`, `_`; used in logs, `/status` and `--target` |
| `firestore.project`, `firestore.database` | `(default)` | the Firestore database this target copies |
| `postgres.url` / `postgres.urlEnv` | | connection URL, or the name of an environment variable holding it |
| `postgres.schema` | `public`, or `docstore_<id>` for a named database | the schema `@cinderdb/admin` uses for that database |
| `pubsub.subscription` | | apply subscription (`projects/<p>/subscriptions/<s>`) |
| `pubsub.observeSubscription` | | second subscription on the same topic, read in `observe` mode |
| `pubsub.deadLetterSubscription`, `pubsub.triggerSubscription` | | checked by `drain-check` when set |
| `credentials.keyFile` | | service account key: Pub/Sub pull, Monitoring read, Firestore read |
| `credentials.tokenFile` | | alternative for Firestore reads: a file holding an access token (re-read when it changes) |
| `modeFile` / `defaultMode` | none / `off` | the kill switch: `apply`, `observe` or `off`, re-read every 10 seconds; a missing or broken file falls back to `defaultMode` |
| `statusPort` | 7420 + index | `/status` and `/healthz` on 127.0.0.1; 0 turns it off |
| `rules.include` / `rules.exclude` | everything | collection patterns copied / never copied (same patterns as `@cinderdb/backfill`) |
| `rules.hold` | | collection patterns kept in `cdc_held` instead of being applied, for review |
| `rules.protect` | | document paths (and subtrees) the live copy never writes; also the table `cdc_protected_paths` |
| `reconcile.random`, `reconcile.recent`, `reconcile.largeGroups` | 300, 100, none | sample sizes, and collection ids with documents near 1 MiB to always re-check |
| `existCheck.newPerRun`, `maxWatch`, `ratePerSec`, `weights` | 200, 2000, 20, none | existence-check bounds |
| `receivedRetentionHours` | 72 | how long the received-event log is kept |

Without a file, one target named `default` comes from `CINDER_SYNC_PROJECT`, `CINDER_SYNC_DATABASE`, `CINDER_SYNC_PG_URL`, `CINDER_SYNC_PG_SCHEMA`, `CINDER_SYNC_SUBSCRIPTION`, `CINDER_SYNC_OBSERVE_SUBSCRIPTION`, `CINDER_SYNC_DLQ_SUBSCRIPTION`, `CINDER_SYNC_TRIGGER_SUBSCRIPTION`, `CINDER_SYNC_KEY_FILE`, `CINDER_SYNC_TOKEN_FILE`, `CINDER_SYNC_MODE_FILE`, `CINDER_SYNC_MODE`, `CINDER_SYNC_STATUS_PORT` and `CINDER_SYNC_RULES` (JSON).
`PUBSUB_EMULATOR_HOST` and `FIRESTORE_EMULATOR_HOST` switch every target to the emulators.

Two targets may not share a name, a subscription, a status port, or a Postgres schema of the same database.
Each target takes its own advisory locks in its schema, so targets never block each other.

## Commands

```sh
cinder-sync --help                                                 # the commands
cinder-sync migrate           --config sync.json                   # create the cdc_* tables (and the docstore tables if missing)
cinder-sync consumer          --config sync.json                   # every target at once, until SIGTERM
cinder-sync checks            --config sync.json                   # reconcile + completeness + existcheck, for a timer
cinder-sync reconcile | completeness | existcheck | status
cinder-sync authority [postgres|firestore] [--apply]  --target main
cinder-sync drain-check       --target main --stop <ISO> [--quiet-minutes 5]
cinder-sync reverse-replay    --target main [--apply [--i-am-rolling-back-live]] [--since-version N --fence-time ISO]
                              [--batch 500] [--rate 500] [--include-pending] [--overwrite-newer] [--no-firestore-read]
cinder-sync sweep           --target main --coll users --field updatedAt --from <ISO> --to <ISO> [--unit ms|s] [--parents-file f]
cinder-sync audit             --target main
```

Every command that needs the tables creates them on first use (idempotently), so `migrate` is optional: run it to set a database up ahead of time, for example from a deploy step.
`--target <name>` (repeatable) selects targets; commands that act on one target need exactly one.
Commands that run on several targets run them concurrently and report each failure on its own.
Exit codes: 0 ok, 1 a target failed, a check alerted or the copy is not drained, 2 usage.
Logs are JSON lines with counts and paths, never document data or secrets.

`reverse-replay` without `--apply` is a dry run that only reads Firestore names and update times.
With `--apply` it writes only to the emulator (`FIRESTORE_EMULATOR_HOST`, `--emulator-project` for its project id); writing to real Firestore also needs `--i-am-rolling-back-live`, and refuses when an emulator is set.

## Against emulators (rehearsals and tests)

`drain-check` and `completeness` read Firestore's own write counts from Cloud Monitoring, which needs a real project; the Firestore emulator has no metrics, so both report an error there.
Everything else runs against the emulators: set `FIRESTORE_EMULATOR_HOST` and `PUBSUB_EMULATOR_HOST`, and the consumer, `reconcile`, `existcheck`, `sweep`, `authority` and `reverse-replay` use them.

To prove the drain in a rehearsal, check the same things `drain-check` checks, from sources that need no Monitoring:

1. Whatever forwards the emulator's change events to the Pub/Sub emulator has forwarded everything it received (the emulator has no Eventarc; your stand-in has to count).
2. The consumer is idle: its `/status` shows no batch in flight and its received count stays still for a minute.
3. `cdc_held` and `cdc_dead_letters` are empty, and with dual write, `cinder_mirror_failures` too (`control.listFailures()` from `@cinderdb/switch/control`).
4. A full `cinder-backfill verify --api` (no `--sample`) reports 0 missing, 0 mismatched and 0 extra documents.

Step 4 compares every document, so it is a stronger proof than the counters; on a real project it costs one read per document, which is why `drain-check` exists.
For completeness in a rehearsal, `sweep` compares the documents written in a time window (listed by a numeric time field such as `updatedAt` in epoch milliseconds) with the received log.
`examples/migrate-demo` runs this whole rehearsal end to end.

## Library

```ts
import { loadSyncConfig, TargetRuntime } from "@cinderdb/sync";

const [main] = loadSyncConfig({ file: "sync.json" });
const rt = new TargetRuntime(main);
await rt.reconcile();
await rt.close();
```

Lower-level pieces are exported too: `applyEvents`, `CdcConsumer`, `decodeMessage`, `runReconcile`, `runCompleteness`, `runExistCheck`, `runDrainCheck`, `runReverseReplay`, `PathRules`, `FirestoreRest`, `PubsubRest`.

## Tables

All in the target's schema, next to `docstore_docs`:
`cdc_ledger` (the origin ledger, shared with `@cinderdb/backfill`), `cdc_authority` (the fence), `cdc_conflicts` (late Firestore events refused after the fence), `cdc_overwritten` (Postgres-side rows the copy replaced, kept before the overwrite), `cdc_held`, `cdc_protected_paths`, `cdc_dead_letters`, `cdc_received_events`, `cdc_minute_stats`, `cdc_completeness`, `cdc_exist_watch`, `cdc_exist_runs`, `cdc_reconcile_runs`, `cdc_reconcile_mismatches`, `cdc_reverse_replay`, `cdc_reverse_replay_runs`.
`CDC_DROP_SQL` drops them after the migration.

## Tests

```sh
cd packages/sync
bun test src
```

Throwaway databases on a local Postgres (`CINDER_TEST_PG_URL`, default `postgres://localhost:5432/postgres`).
The consumer tests need the Pub/Sub emulator (`gcloud beta emulators pubsub start --host-port=127.0.0.1:8085`, `PUBSUB_EMULATOR_HOST`) and the replay tests the Firestore emulator (`FIRESTORE_EMULATOR_HOST`); without them those tests are skipped.

## License

Apache-2.0.
Cinder is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.
