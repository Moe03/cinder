# Results

## Laptop run, 2026-12-25

**This is a laptop run, not a server benchmark.**
The load generator, the cinder server and Postgres all ran on the same laptop and competed for its cores, with Postgres on its out-of-the-box Homebrew settings.
Other development work was running on the machine at the same time, so treat these as a floor, not as what the software can do on a dedicated server.

### Machine

| | |
|---|---|
| Machine | MacBook Pro, Apple M3 Pro, 12 cores (6 performance, 6 efficiency), 36 GB |
| OS | macOS 15.7.2 (Darwin 24.6.0) |
| Runtime | Bun 1.4.4, one process for the server, one for the generator |
| Postgres | 14.17 (Homebrew), default config: shared_buffers 128MB, max_connections 100, fsync on, synchronous_commit on |
| Server | `src/server.ts`: core + REST + WebSocket gateway on one port, pool of 40 connections |
| Network | loopback only |

### Load test: the `reference` profile

The same traffic mix as the reference production run (see the README), for 3 minutes instead of 10, after a 60 s ramp.
Command: `PROFILE=reference DURATION=180 sh scripts/smoke.sh`.

| | Target | Achieved |
|---|---|---|
| WebSocket connections | 6,270 | 6,270 open at the end, 0 failed, 0 dropped during the run |
| Live subscriptions | ~9,100 | 9,114 (6,270 doc + 2,844 query) |
| Document reads/s (REST) | 8,450 | 8,444 |
| Document writes/s (REST) | 910 | 910 |
| Reads/s over WebSocket | 50 | 50 |

Latency in milliseconds over the 180 s measured phase:

| Operation | Calls | Errors | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| `write.commit` (2 docs, atomic) | 81,892 | 0 | 5.8 | 12.9 | 99.8 | 828 |
| `fanout.doc` (write stamp to snapshot parsed) | 256,582 | 0 | 6.8 | 16.2 | 131.9 | 846 |
| `fanout.query` | 116,506 | 0 | 9.1 | 32.5 | 179.5 | 914 |
| `sread.get` | 227,375 | 0 | 4.0 | 8.6 | 40.6 | 753 |
| `sread.query` (newest 20, indexed) | 43,344 | 0 | 2.9 | 6.9 | 68.2 | 746 |
| `sread.queryUnindexed` (range scan) | 2,281 | 0 | 23.4 | 31.0 | 109.4 | 777 |
| `sread.batchGet` (10 docs) | 38,021 | 0 | 3.0 | 7.0 | 68.0 | 749 |
| `cread` (over WebSocket) | 8,999 | 0 | 4.4 | 10.0 | 54.6 | 745 |
| `rt.connect` (open to `ready`) | 6,270 | 0 | 0.9 | 1.8 | 3.6 | 60 |
| `rt.subscribe` (open to first snapshot) | 9,114 | 0 | 2.8 | 6.7 | 10.1 | 164 |

Notes:

- Every call succeeded.
  The p99 and max columns come from a few sub-second stalls that hit every operation at once (all maxima are 0.75 to 0.9 s), which points at the shared machine (Postgres checkpoints on default settings, other work on the laptop) rather than one code path.
- During the worst stall the generator's in-flight cap (400 per operation kind) was reached for single gets: 755 of about 228,000 planned gets (0.3%) were not started and are counted under `_dropped`.
  Open-loop load means a stall shows up like this instead of silently lowering the rate.
- Fan-out latency includes the REST commit round trip and JSON parsing in a generator that is itself handling 6,270 sockets on one event loop.

### Load test: the `smoke` profile

Command: `sh scripts/smoke.sh` (1,000 connections over 500 groups, 100 doc writes/s, 1,000 doc reads/s, 60 s).

| Operation | Calls | Errors | p50 | p95 | p99 |
|---|---|---|---|---|---|
| `write.commit` | 2,999 | 0 | 4.2 | 7.1 | 9.5 |
| `fanout.doc` | 5,998 | 0 | 4.8 | 8.1 | 10.7 |
| `fanout.query` | 3,107 | 0 | 6.3 | 10.9 | 21.1 |
| `sread.get` | 8,999 | 0 | 2.0 | 3.9 | 6.0 |
| `sread.query` | 1,709 | 0 | 2.6 | 4.4 | 6.3 |
| `sread.batchGet` | 1,499 | 0 | 2.2 | 4.0 | 5.5 |
| `cread` | 1,199 | 0 | 2.2 | 5.0 | 6.3 |

1,000 of 1,000 connections and 1,513 subscriptions held, 0 closed early; 998 doc reads/s and 100 doc writes/s achieved.

### Micro-benchmarks

Command: `bun run bench` (5 s per phase, 16 concurrent callers, 10,000 seeded documents).
Store rows: latency with one caller, then throughput with 16.
Fan-out rows: one write every 20 ms, latency from just before the commit to each listener being called; ops/s there is deliveries per second.
The fan-out rows are from a later run on the same machine (`bun run bench --only fanout-...`), after identical query listeners started sharing one in-memory view (see the [realtime README](../realtime/README.md#query-listener-fan-out)).

| Benchmark | What | p50 ms | p95 ms | p99 ms | ops/s (1 caller) | callers | ops/s | p95 ms | errors |
|---|---|---|---|---|---|---|---|---|---|
| point-read | get one document by path | 0.03 | 0.09 | 0.23 | 23,789 | 16 | 71,972 | 0.38 | 0 |
| query-index | orderBy ts desc limit 20 (single-field index) | 0.17 | 0.19 | 0.21 | 5,692 | 16 | 18,247 | 1.42 | 0 |
| query-composite | status == open, ts < x, orderBy ts desc limit 20 (composite index) | 0.23 | 0.25 | 0.28 | 4,349 | 16 | 16,809 | 1.67 | 0 |
| batch-write-10 | one atomic commit of 10 sets | 0.88 | 1.09 | 1.22 | 1,103 | 16 | 5,931 | 3.99 | 0 |
| batch-write-100 | one atomic commit of 100 sets | 7.61 | 8.25 | 8.82 | 129 | 16 | 594 | 41.09 | 0 |
| txn | read-modify-write increment on 1 of 1,000 docs | 0.38 | 0.42 | 0.48 | 2,583 | 16 | 15,279 | 1.46 | 0 |
| txn-hot | the same, all callers on one doc | 0.38 | 0.70 | 0.95 | 2,339 | 16 | 3,374 | 5.20 | 0 |
| fanout-hub-1 | commit -> 1 in-process doc listener | 2.47 | 3.53 | 5.44 | - | 1 | 44 | - | 0 |
| fanout-hub-100 | commit -> 100 in-process doc listeners | 2.07 | 5.19 | 9.03 | - | 100 | 4,420 | - | 0 |
| fanout-hub-1000 | commit -> 1,000 in-process doc listeners | 1.80 | 3.86 | 23.24 | - | 1,000 | 44,400 | - | 0 |
| fanout-query-10 | commit -> 10 in-process listeners on one query | 2.96 | 4.17 | 4.83 | - | 10 | 442 | - | 0 |
| fanout-query-100 | commit -> 100 in-process listeners on one query | 3.10 | 4.16 | 5.30 | - | 100 | 4,400 | - | 0 |
| fanout-query-1000 | commit -> 1,000 in-process listeners on one query | 3.24 | 4.55 | 5.91 | - | 1,000 | 44,000 | - | 0 |
| fanout-query-distinct-100 | commit -> 100 in-process listeners, 100 different queries | 2.92 | 5.25 | 6.51 | - | 100 | 4,460 | - | 0 |
| fanout-query-distinct-1000 | commit -> 1,000 in-process listeners, 1,000 different queries | 4.65 | 7.75 | 9.02 | - | 1,000 | 44,800 | - | 0 |
| fanout-ws-100 | REST commit -> 100 WebSocket clients (doc snapshot) | 4.67 | 7.85 | 12.22 | - | 100 | 4,300 | - | 0 |
| fanout-ws-1000 | REST commit -> 1,000 WebSocket clients (doc snapshot) | 8.75 | 12.39 | 14.24 | - | 1,000 | 44,200 | - | 0 |
| fanout-wsq-100 | REST commit -> 100 WebSocket clients (query snapshot) | 3.57 | 8.11 | 23.23 | - | 100 | 4,300 | - | 0 |
| fanout-wsq-1000 | REST commit -> 1,000 WebSocket clients (query snapshot) | 10.57 | 16.12 | 24.90 | - | 1,000 | 43,200 | - | 0 |

Notes:

- Batch write ops/s are commits per second: `batch-write-10` with 16 callers is about 59,000 documents/s, `batch-write-100` about 59,400 documents/s.
- `txn-hot` checks correctness as well as speed: the counter ended at 28,632 after 28,632 committed transactions, so no update was lost under contention.
- Every fan-out benchmark delivered every write to every listener (0 missing).
- Doc listeners cost almost nothing per extra listener (p50 about 2 ms for 1 and for 1,000); most of it is the commit itself (p50 1.4 ms) plus NOTIFY.
- Query listeners are now close to doc listeners: identical queries share one view that applies each change in memory, so 1,000 listeners on one query take 3.2 ms at p50 (100 listeners took 11.1 ms before, when every listener re-ran its windowed query).
  1,000 different queries, where nothing is shared, take 4.7 ms.
- Over WebSocket, 1,000 clients receive a query snapshot in 10.6 ms at p50, about the same as a doc snapshot (8.8 ms); the time is mostly the generator parsing 1,000 messages on one event loop.

## Reproducing

```sh
bun install                      # repo root
cd packages/bench
bun run bench                    # micro-benchmarks
sh scripts/smoke.sh              # smoke profile
PROFILE=reference DURATION=180 sh scripts/smoke.sh
```

For numbers that mean something for production, run Postgres, the server and the generator on separate machines, tune Postgres for the hardware, and use `--shard` to spread the generator over several processes.
