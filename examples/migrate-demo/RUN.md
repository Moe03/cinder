# A real run

This is the unedited output of `bun run demo` on a laptop (arm64 macOS, Postgres 14, Bun 1.4, Firestore emulator from `packages/parity-tests/emulator.sh`).
Only the repository path is shortened to `<repo>`.
Each `[load ...]` tail is the load generator's running count at that moment: every request it has sent through the app, and how many failed.

```console
$ bun run demo
Cinder zero-downtime migration demo
old Firebase: Firestore emulator 127.0.0.1:8470 + Pub/Sub emulator 127.0.0.1:8472, project demo-cinder
new database: cinder_demo_75ad25af on localhost:5432 (dropped at the end)
logs:         <repo>/examples/migrate-demo/.run/2026-12-25T20-00-32

00:00.0  == 0. Start the old Firebase and an empty Postgres
00:02.3  emulators, relay and Eventarc stand-in up; database cinder_demo_75ad25af created

00:02.3  == 1. Prepare: the app runs on Firestore through the switch (mode firestore)
00:07.5  seeded 3,021 documents into Firestore (users, products, accounts, counters, orders + events, settings)
00:11.3  app mode=firestore: every read and write goes to Firestore, Postgres is not touched (mirrored 0)   [load 1,329 req, 0 failed]

00:11.3  == 2. Backfill (live copy already listening in observe mode)
00:13.4  live copy consumer up in observe mode: 4,293 change events seen, 0 written   [load 2,176 req, 0 failed]
00:13.5  export written (the emulator's export uses the same LevelDB files as gcloud firestore export)   [load 2,205 req, 0 failed]
00:13.7  cinder-backfill load: 3,298 read, 3,298 rows written in 113 ms     [load 2,298 req, 0 failed]

00:13.7  == 3. Verify the backfill against the export
00:13.9  cinder-backfill verify --export: 3,298 compared, 0 missing, 0 mismatched, 0 extra, exit 0     [load 2,377 req, 0 failed]

00:13.9  == 4. Keep Postgres current: dual write + live copy
00:13.9  switch mode=dual: every write goes to Firestore first, then its final state is copied to Postgres   [load 2,378 req, 0 failed]
00:15.0  live copy mode=apply: the backlog since the export is applied (5,040 applied, 4,009 already current), lag 416 ms   [load 2,804 req, 0 failed]
00:17.4  verify --api under load: 3,515 compared, 0 missing, 0 mismatched, 0 extra, 67 newer in Postgres   [load 3,770 req, 0 failed]
00:18.2  handover: writes paused 810 ms (in-flight drained in 10 ms, live copy lag 105 ms), live copy now observes, dual write carries every write   [load 4,096 req, 0 failed]

00:18.2  == 5. Shadow reads: every Firestore read is also served from Postgres and compared
00:27.8  shadow rate 1.0 for 8 s: 1,975 reads compared, 0 mismatches (callers always got Firestore's answer)   [load 7,906 req, 0 failed]

00:27.8  == 6. Switch reads to Postgres, one collection at a time
00:30.3  settings  reads -> Postgres   (46 reads served by Postgres in 2.5 s, 0 fallbacks)   [load 8,909 req, 0 failed]
00:32.8  products  reads -> Postgres   (258 reads served by Postgres in 2.5 s, 0 fallbacks)   [load 9,912 req, 0 failed]
00:35.3  counters  reads -> Postgres   (316 reads served by Postgres in 2.5 s, 0 fallbacks)   [load 10,916 req, 0 failed]
00:37.8  users     reads -> Postgres   (461 reads served by Postgres in 2.5 s, 0 fallbacks)   [load 11,919 req, 0 failed]
00:40.3  accounts  reads -> Postgres   (513 reads served by Postgres in 2.5 s, 0 fallbacks)   [load 12,922 req, 0 failed]
00:42.8  orders    reads -> Postgres   (647 reads served by Postgres in 2.5 s, 0 fallbacks)   [load 13,926 req, 0 failed]

00:42.8  == 7. Kill switch, back and forth
00:45.3  kill=reads: every read back on Firestore (1 Postgres reads in 2.5 s), mirroring continues (+570 docs)   [load 14,929 req, 0 failed]
00:47.8  kill=off:   reads back on Postgres (649 Postgres reads in 2.5 s)   [load 15,933 req, 0 failed]
00:50.9  kill=all:   pure Firestore: 0 Postgres reads, 0 docs mirrored in 3 s; Postgres falls behind   [load 17,139 req, 0 failed]
00:52.3  re-sync while kill=all: live copy applies its backlog (976 events), caught up, lag 724 ms   [load 17,712 req, 0 failed]
00:53.2  kill=reads with writes paused 887 ms (drained in 5 ms): mirroring back on, live copy back to observe   [load 18,070 req, 0 failed]
00:53.2  kill=off:   reads on Postgres again   [load 18,074 req, 0 failed]

00:53.2  == 8. Cut over writes
00:53.2  1. freeze: new writes wait in the app (in-flight writes drained in 0 ms); reads keep flowing   [load 18,077 req, 0 failed]
00:54.4  2. drain proof: mirror failure queue 0, dead letters 0, live copy idle (idle after 705 ms), full verify 5,139 compared, 0 missing, 0 mismatched, 0 extra => DRAINED   [load 18,557 req, 0 failed]
00:54.5  3. fence: cinder-sync authority postgres --apply (cutover version 16070)     [load 18,579 req, 0 failed]
00:54.5  4. mode=postgres, unfreeze: writes were held 1265 ms (6 writes waited, none failed)   [load 18,584 req, 0 failed]
01:02.5  running on Postgres: the live copy saw 0 Firestore events since the cutover (0 = no stray writer); 5,450 reads served by Postgres so far   [load 21,784 req, 0 failed]

01:02.5  == 9. Final verify on the new source of truth
01:02.8  ledger check on Postgres: every acknowledged write is there (counters, visits, orders, balances, transfers)   [load 21,923 req, 0 failed]
01:03.4  verify --api: 5,139 compared, 218 missing, 514 mismatched, 669 extra   [load 22,171 req, 0 failed]
01:03.5    = the 1,436 documents written on Postgres since the fence, minus 35 created and deleted again: every difference is a post-cutover write   [load 22,175 req, 0 failed]
01:03.7  reverse-replay dry run: 1183 sets and 253 deletes to replay, 0 Firestore-newer   [load 22,257 req, 0 failed]

01:03.7  == 10. Rollback rehearsal: replay Postgres writes back to Firestore, return to dual
01:06.6  reverse-replay --apply: 1183 sets and 253 deletes written to Firestore (emulator), 0 failed   [load 23,446 req, 0 failed]
01:06.7  dry run again: 0 sets, 0 deletes left (1436 already replayed)   [load 23,485 req, 0 failed]
01:07.4  verify --api after the replay: 5,590 compared, 0 missing, 0 mismatched, 0 extra   [load 23,748 req, 0 failed]
01:07.5  mode=dual, fence cleared, unfreeze: writes were held 4967 ms (6 writes waited); Firestore is the source of truth again   [load 23,775 req, 0 failed]
01:13.5  running in dual mode again, reads still from Postgres per collection   [load 26,181 req, 0 failed]

01:13.5  == 11. Stop the load and prove the end state
01:14.8  live copy idle (idle after 708 ms); full verify --api: 5,879 compared, 0 missing, 0 mismatched, 0 extra
01:14.8  ledger check: Firestore ok; Postgres ok

==============================================================================
requests during the migration  26,186 (17,900 reads, 8,286 writes, 393/s)
failed requests                0
read-your-writes misses        0
stale counter reads            0
latency                        p50 1.7 ms, p95 7.6 ms, p99 20.5 ms, max 4980 ms (the max is a write held by a freeze)
write pauses                   cutover 1265 ms, rollback 4967 ms (reads never paused)
shadow reads                   1,975 compared, 0 mismatches
switch                         8,752 docs mirrored, 9,009 reads served by Postgres, 0 fallbacks, 0 mirror failures
live copy                      28,592 events received, 6,750 applied, 0 dead letters, 0 refused by the fence
final differences              0 (5,879 documents compared)
duration                       74.8 s
result                         PASS: zero failed requests, zero data differences

requests per step:
  1 Prepare: the app runs on Firestore through the switch (m   1,309 req  0 failed  0 stale  max 95 ms
  2 Backfill (live copy already listening in observe mode)       968 req  0 failed  0 stale  max 6 ms
  3 Verify the backfill against the export                        79 req  0 failed  0 stale  max 6 ms
  4 Keep Postgres current: dual write + live copy              1,720 req  0 failed  0 stale  max 876 ms
  5 Shadow reads: every Firestore read is also served from P   3,811 req  0 failed  0 stale  max 39 ms
  6 Switch reads to Postgres, one collection at a time         6,020 req  0 failed  0 stale  max 163 ms
  7 Kill switch, back and forth                                4,149 req  0 failed  0 stale  max 890 ms
  8 Cut over writes                                            3,711 req  0 failed  0 stale  max 1265 ms
  9 Final verify on the new source of truth                      473 req  0 failed  0 stale  max 4980 ms
  10 Rollback rehearsal: replay Postgres writes back to Fire   3,924 req  0 failed  0 stale  max 36 ms
  11 Stop the load and prove the end state                         1 req  0 failed  0 stale  max 6 ms
```
