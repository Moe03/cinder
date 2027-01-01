# Zero-downtime migration demo

This demo moves a running Firebase app from Cloud Firestore to Postgres while a load generator keeps reading and writing through it.
It walks every step of [docs/migration-guide.md](../../docs/migration-guide.md) on one machine and proves two things at the end: zero failed requests, and zero differences between the two databases.

"The old Firebase" is Google's Firestore emulator and the Pub/Sub emulator, never a real Google project.
The new database is a throwaway Postgres database that the demo creates and drops again.

## Run it

```sh
bun install                      # once, at the repository root
cd examples/migrate-demo
bun run demo                     # or: bun run.ts
```

A run takes about 80 seconds and exits 0 only on a pass.
[RUN.md](RUN.md) is the transcript of a real run.

### Prerequisites

- Bun 1.4 or newer (tested with 1.4.4).
- Java 11 or newer, for the Firestore emulator.
  The first run downloads the emulator jar through `packages/parity-tests/emulator.sh setup` (checksum verified, kept in `packages/parity-tests/.emulator/`).
- The Google Cloud CLI with the Pub/Sub emulator: `gcloud components install beta pubsub-emulator`.
  No Google account or project is used; the demo removes Google credentials from every process it starts.
- A local Postgres (14 or newer) where your user may run `CREATE DATABASE`.
  The demo connects to `postgres://localhost:5432/postgres`, creates `cinder_demo_<random>`, and drops it at the end.
  It never touches any other database.

### Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `DEMO_PG_URL` | `postgres://localhost:5432/postgres` | Database to connect to for `CREATE DATABASE` and `DROP DATABASE` |
| `DEMO_PORT_BASE` | `8470` | First of 8 local ports (emulators, relay, app, load generator, sync status) |
| `LOAD_RPS` | `400` | Target requests per second from the load generator |
| `LOAD_WORKERS` | `16` | Concurrent requests (readers and writers are separate workers) |
| `DEMO_KEEP=1` | off | Keep the Postgres database after the run |
| `DEMO_HOLD=1` | off | After a failure, leave everything running for inspection; Ctrl-C cleans up |
| `DEMO_OVERLAP=1` | off | Keep the live copy applying next to dual write for the whole run (see "Known issues") |
| `DEMO_BASELINE_S=N` | off | Run the app on Firestore only for N seconds under load, then stop: tells emulator behaviour from migration behaviour |

Logs, the switch files, verify reports and the export land in `.run/<timestamp>/` (gitignored).

## What runs

| Piece | File | Role |
| --- | --- | --- |
| The app | [app/server.ts](app/server.ts) | Ordinary firebase-admin code: users, products, orders with an `events` subcollection, transactional transfers between accounts, counters, settings. Started with `bun --preload @cinderdb/switch/bun-preload`, so every call goes through the switch. |
| Seed data | [app/data.ts](app/data.ts) | About 3,000 documents using every value type: timestamps, geo points, references, nested maps, arrays, bytes, nulls, server timestamps. |
| The traffic | [load/generator.ts](load/generator.ts) | 15 kinds of reads and writes at 400 requests per second for the whole run. It keeps a ledger of every acknowledged write and checks read-your-writes and counter staleness on the fly. |
| The live copy | [infra/eventarc.ts](infra/eventarc.ts) | The emulator sends Firestore change events to this local Eventarc stand-in, which hands them to the real relay (`packages/sync/relay`), which publishes to the Pub/Sub emulator, where `cinder-sync consumer` picks them up. |
| The script | [run.ts](run.ts) | Walks the guide, prints the timeline, and checks the result. |

## The steps

| Step | Guide section | What the demo does and checks |
| --- | --- | --- |
| 0 | | Start the emulators, the relay and the Eventarc stand-in; create the Postgres database. |
| 1 | Prepare | Seed Firestore, start the app in mode `firestore` and start the load. |
| 2 | Backfill | Start the live copy in `observe`, take an emulator export (same LevelDB format as `gcloud firestore export`), `cinder-backfill load --export`. |
| 3 | Verify | `cinder-backfill verify --export`: every document of the export compared. |
| 4 | Keep Postgres current | Switch mode `dual`, live copy `apply` to catch up the backlog since the export, `verify --api` under load, then hand over to dual write alone (live copy back to `observe`, with writes paused for under a second). |
| 5 | Shadow reads | `shadowReadRate: 1` for 8 seconds; prints compared reads and mismatches. |
| 6 | Switch reads | Reads move to Postgres one collection at a time: settings, products, counters, users, accounts, orders. |
| 7 | Kill switch | `reads`, off, `all` (pure Firestore, mirroring stops), re-sync through the live copy, `reads`, off. |
| 8 | Cut over writes | Freeze writes in the app, drain proof (no mirror failures, no dead letters, live copy idle, full verify 0 differences), `cinder-sync authority postgres --apply` (the fence), mode `postgres`, unfreeze. Then 8 seconds on Postgres, checking that Firestore receives no stray writes. |
| 9 | Final verify | Every acknowledged write in the load generator's ledger is on Postgres. Every difference `verify --api` reports is accounted for by a write made on Postgres after the fence. |
| 10 | Rollback rehearsal | `cinder-sync reverse-replay --apply` copies those writes back to Firestore, a second dry run finds nothing left, verify 0 differences, mode `dual`, `authority firestore`, unfreeze. |
| 11 | End | Stop the load, verify both databases in full, check the ledger against both, print the summary. |

Reads are never paused.
Writes are paused twice, at the cutover and at the rollback, for about 2 and 5 seconds; the paused requests wait in the app and then succeed, which is what the `max` latency in the summary shows.

## Expected output

The tail of a passing run (numbers vary a little from run to run):

```
==============================================================================
requests during the migration  27,272 (18,627 reads, 8,645 writes, 389/s)
failed requests                0
read-your-writes misses        0
stale counter reads            0
latency                        p50 1.8 ms, p95 7 ms, p99 16.5 ms, max 4750 ms (the max is a write held by a freeze)
write pauses                   cutover 1983 ms, rollback 4749 ms (reads never paused)
shadow reads                   1,734 compared, 0 mismatches
switch                         9,093 docs mirrored, 5,242 reads served by Postgres, 0 fallbacks, 0 mirror failures
live copy                      29,676 events received, 21,950 applied, 0 dead letters, 0 refused by the fence
final differences              0 (6,010 documents compared)
duration                       77.8 s
result                         PASS: zero failed requests, zero data differences
```

## Known issues and emulator differences

These are deliberate choices in the demo; each one is explained here so nobody copies the demo without knowing why.

- **One `Firestore` instance from startup.**
  The app keeps `const firestore = getFirestore()` from startup, as most apps do, and never calls `getFirestore()` again.
  The switch routes each call by the database's current mode, so that instance writes and reads on Postgres after the cutover and on Firestore again after the rollback.
- **The app's write gate.**
  The cutover and the rollback need "no write is in flight" for a moment.
  The app has a small gate for that (`POST /admin/freeze` and `/admin/unfreeze`): new writes wait, in-flight writes finish, and pending mirrors are flushed.
  A production app gets the same effect from a maintenance flag, a queue, or a short window of retries.
- **The drain proof.**
  `cinder-sync drain-check` and `completeness` read Cloud Monitoring and need a real project, so they cannot run against emulators.
  The demo proves the drain directly instead: the Eventarc stand-in forwarded everything it received, the consumer is idle, the mirror failure queue and dead letters are empty, and a full `verify --api` finds 0 differences.
- **Dual write and the live copy at the same time.**
  The demo lets dual write carry every write on its own once the live copy has caught up, and uses the live copy only to catch up (after the backfill, and after `kill=all`).
  With `DEMO_OVERLAP=1` both stay on together for the whole run, as the guide allows.
  Each side then skips a state the other has already passed: the live copy treats the versions the switch mirrored (`cinder_mirror_versions`) as its baseline, and the mirror skips documents the live copy applied from a newer event (`cdc_ledger`).
  The reverse replay's own change events are recognised and skipped, so none of them is refused by the fence.
  An overlap run had 0 failed requests, 0 stale counter reads, 0 refused by the fence and 0 final differences.
- **Delete events.**
  The emulator's change events carry a `ce-time` with whole seconds only; for a delete that can be earlier than the document's last update.
  The Eventarc stand-in sets such a delete's time to just after the old document's update time.
  Real Firestore events carry microseconds.
- **Export start time.**
  The emulator's export can miss writes committed just before the start time it records.
  The demo hands the backfill a snapshot time 2 seconds before the export began; an earlier time is always safe, because the live copy re-applies the overlap and the newer version wins.
- **Transaction lock order.**
  The emulator does not resolve two transactions that lock the same documents in opposite order; both wait until its lock timeout.
  The transfer handler locks accounts in a fixed order and retries `ABORTED`, which is good practice on production Firestore too.
