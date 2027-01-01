# @cinderdb/backfill

Copy a Cloud Firestore database into Cinder on Postgres, resumably, then prove the copy is exact.
It is step 2 and 3 of a zero-downtime migration; the whole playbook is [docs/migration-guide.md](../../docs/migration-guide.md).

- **load** reads a managed Firestore export (LevelDB files, no API reads) or the live API (partitioned, rate limited) and writes `docstore_docs` with COPY.
  Resumable from per-shard checkpoints, idempotent (a row is only replaced by a newer Firestore version), with include / exclude patterns and age filters.
- **verify** compares every document (or a deterministic sample) with the source, field for field, on the same canonical encoding, and reports missing, extra and mismatched paths.
- **tail** copies what changed after the export (by `updateTime`, or by an indexed "updated at" field), including deletes, until the live copy or dual write takes over.

Nothing in this package writes to Firestore.
Every loaded row is also recorded in the origin ledger (`cdc_ledger`), which `@cinderdb/sync` reads to tell Firestore's rows from the ones your app writes on Postgres.

## Install

```sh
npm install @cinderdb/backfill firebase-admin pg
```

Not on npm yet: until the first release, the install above 404s.
Add the package from a clone of the repository as [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app) describes, and run its commands with `bunx` from your app (`bunx cinder-backfill ...`).

`firebase-admin` (12 or 13) is only used by the API source and `tail`.

## Command line

```sh
# from a managed export (gcloud firestore export gs://<bucket>, then download the folder)
cinder-backfill load     --pg "$CINDER_DATABASE_URL" --job first --export ./export
cinder-backfill verify --pg "$CINDER_DATABASE_URL" --export ./export --ignore-newer-than snapshot --report verify.json

# from the live API (GOOGLE_APPLICATION_CREDENTIALS, or FIRESTORE_EMULATOR_HOST); --project is required
cinder-backfill load     --pg "$CINDER_DATABASE_URL" --job api1 --api --project my-project --max-docs-per-sec 2000
cinder-backfill verify --pg "$CINDER_DATABASE_URL" --api --project my-project --sample 0.01

# catch up on changes after the export
cinder-backfill tail     --pg "$CINDER_DATABASE_URL" --project my-project --since 2026-01-10T03:00:00Z --config backfill.json --detect-deletes --loop 60
```

| Option | Meaning |
|---|---|
| `--pg URL` | Postgres connection URL (required) |
| `--database ID` | a named Firestore database: read it, and load into the schema `@cinderdb/admin` uses for it (`docstore_<id>`) |
| `--schema NAME` | load into this Postgres schema instead |
| `--job ID` | checkpoint name of a load; run the same job again to resume |
| `--export DIR` / `--snapshot-time ISO` | export folder, and its snapshot time when the folder does not record it |
| `--api` / `--collections a,b` / `--max-docs-per-sec N` | live API source, optionally limited to collection ids and a read rate. Without `--collections` the ids are discovered by sampling; `verify` adds every collection id already in Postgres, so a collection the sample misses is still compared |
| `--project ID` | the Firestore project for `--api` and `tail` (else `GOOGLE_CLOUD_PROJECT`, then `GCLOUD_PROJECT`). Required: there is no guessed default, because a guessed project is often another, empty database |
| `--allow-empty` | accept a source without documents. Without it, `load` fails (exit 1, the job is forgotten) and `verify` reports `ok: false` (exit 2) when the source has no documents |
| `--config FILE` | JSON filters: `{ "include": [...], "exclude": [...], "ageFilters": [...], "tail": [...] }` |
| `--concurrency 8` / `--batch 5000` | parallel shards, documents per COPY batch |
| `--conflict newer\|different` | replace a row only when the source is newer (default), or whenever it differs |
| `--defer-indexes` | drop secondary indexes during the load and rebuild them after (large first loads) |
| `--restart` | discard the job's checkpoints |
| `--no-origin-ledger` | do not record rows in `cdc_ledger` |
| `--sample 0.01` | verify a deterministic share of documents |
| `--ignore-newer-than ISO\|snapshot` | verify: rows changed after this count as "newer in target", not as differences |
| `--report FILE` | verify: write the JSON report to a file |

Collection patterns: `"logs"` matches a collection id at any depth, `"users/*/sessions"` a collection path (`*` one segment, `**` any number).
Age filters skip old documents: `{ "collections": ["logs"], "field": "createdAt", "olderThan": "2025-01-01" }` (the field may be a timestamp, epoch seconds or milliseconds, an ISO string, or `__update_time__` / `__create_time__`).
`tail` entries: `{ "collectionId": "orders", "updatedField": "updatedAt", "fieldType": "timestamp" }`.

Before reading, every command prints its source to stderr: the Firestore project and where it came from, the database, the emulator host (or the live API and its credentials) or the export folder, and the Postgres host, database and schema.

`verify` exits with 0 when there are no differences and 2 when there are, or when the source had no documents (see `problems` in the report).
Reports and logs carry paths and counts, never document data.

## Library

```ts
import { ExportSource, runLoad, runVerify, makePool } from "@cinderdb/backfill";

const pool = makePool(process.env.CINDER_DATABASE_URL!, 10);
await runLoad({ pool, source: new ExportSource("./export"), job: "first" });
const report = await runVerify({ pool, source: new ExportSource("./export") });
if (!report.ok) throw new Error(JSON.stringify(report.totals));
```

`ApiSource` takes a firebase-admin `Firestore`; `runTail` / `runTailLoop` the same.
The modules are also importable on their own (`@cinderdb/backfill/export-reader`, `/load`, `/verify`, `/filters`, `/canonical`, `/pg-util`), which do not load firebase-admin.

## Tests

```sh
cd packages/backfill
bun test src --path-ignore-patterns='**/bench.test.ts'
```

The tests start a private Firestore emulator (`BACKFILL_EMULATOR_PORT`, default 8189; the jar from `BACKFILL_EMULATOR_JAR` or the Firebase CLI cache) and use throwaway databases on a local Postgres (`CINDER_TEST_PG_URL`, default `postgres://localhost:5432/postgres`).
`bun run bench` measures load throughput.

## License

Apache-2.0.
Cinder is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.
