# @cinderdb/bench

Load tester and micro-benchmarks for cinder.

- `cinder-load` drives a cinder server the way a busy app does: thousands of WebSocket clients holding live subscriptions, plus server reads and writes over REST, at fixed rates.
- `bun run bench` measures the engine's hot paths on a local Postgres: point reads, indexed queries, batch writes, transactions and listener fan-out.
- `bun run smoke` starts a throwaway database and a local server, runs a one-minute load test against it and tears everything down.

Numbers from a laptop are in [RESULTS.md](./RESULTS.md).

## Where it comes from

The load generator is a cleaned-up port of the harness used to qualify cinder's first production deployment before it took real traffic.
That run held 6,272 WebSocket connections, 9,112 live subscriptions, 8,346 document reads/s and 899 document writes/s for ten minutes on one 16-core server, with the generator on a separate machine.
The `reference` profile reproduces that traffic mix.
Application-specific parts of the original (chat turns, webhooks, edge config fetches, its sign-in flow) are not included; the token hook below replaces the sign-in.

## Quick start

Needs Bun 1.4 or newer and a local Postgres 14 or newer.

```sh
bun install                         # at the repo root
cd packages/bench
bun run smoke                       # one-minute smoke test against a local throwaway database
bun run bench                       # micro-benchmarks, prints a Markdown table
```

No local Postgres? Start one in Docker (it listens on 127.0.0.1 only):

```sh
docker compose -f packages/bench/docker-compose.yml up -d
export CINDER_BENCH_ADMIN_URL=postgres://postgres:bench@127.0.0.1:55432/postgres
bun run smoke && bun run bench
```

Both commands create a database named `cinder_bench_<random>` through the admin URL and drop it when they finish.
They refuse a Postgres host other than this machine unless you pass `--allow-remote-pg`.

## Load testing your own server

```sh
export CINDER_SERVER_KEY=...                       # the REST server key of your deployment
bunx cinder-load seed --url http://127.0.0.1:8787
bunx cinder-load run    --url http://127.0.0.1:8787 --profile smoke --token-module ./my-token.ts --out result.json
bunx cinder-load cleanup --url http://127.0.0.1:8787
```

`seed` writes the synthetic data set (2,000 group documents with 5 messages each under `bench_groups`, configurable with `--collection` and `--groups`).
`cleanup` deletes exactly those paths.

By default only loopback hosts are accepted.
To test a server on another machine, pass `--allow-remote`, and only for a server you own that is not serving real users: a load test looks like an attack to whoever runs the other end.

### Workload

| Part | What it does | Measured as |
|---|---|---|
| `rt` | Opens `--connections` WebSockets over `--ramp` seconds. Each subscribes to one group document; a `--query-share` of them also subscribe to the group's newest 10 messages. | `rt.connect`, `rt.subscribe` (connect start to first snapshot), `fanout.doc` and `fanout.query` (write stamp to snapshot parsed) |
| `write` | REST commits of 2 documents each, atomic: update a group (with an `increment` transform) and set one of its messages. | `write.commit` |
| `sread` | REST reads, split by documents read: 57% newest-20 list queries on an indexed field, 3% range queries no index covers, 25% batchGets of 10, 15% single gets. | `sread.*` |
| `cread` | Reads over the WebSockets: a get or a 5-message query. | `cread` |

Rates are open loop: calls start on schedule whatever the latency, so an overloaded server shows up as rising latency and as `_dropped` starts (the client caps in-flight calls per kind with `--max-inflight`, default 400), never as a quietly slower client.

Fan-out latency compares the writer's clock with the subscriber's.
Run both in one process (the default) or on machines with synchronized clocks.

### Profiles

| Profile | Connections | Query subs | Writes (docs/s) | Reads (docs/s) | WS reads/s | Ramp | Duration |
|---|---|---|---|---|---|---|---|
| `smoke` | 1,000 (500 groups) | 50% | 100 | 1,000 | 20 | 10 s | 60 s |
| `reference` | 6,270 | 45% | 910 | 8,450 | 50 | 60 s | 600 s |

`--scale 0.5` halves connections and rates; every value can be overridden (`--connections`, `--query-share`, `--ramp`, `--duration`, `--write-rate`, `--read-rate`, `--client-read-rate`, `--parts rt,write`).

A single generator process tops out somewhere in the low thousands of connections per core.
For bigger runs, start several with `--shard 0/4`, `--shard 1/4`, ... (each takes its share of connections and rates) and combine their output with `cinder-load merge r-*.json`.

### Auth: the token hook

The WebSocket `hello` carries a session token; how you get one depends on your auth setup, so the tester asks you for it:

- `--token-env NAME` uses one fixed token from an environment variable for every connection.
- `--token-cmd "<shell command>"` runs a command per connection and uses its stdout; `{conn}` is replaced by the connection number, so a script can hand out one test user per connection.
- `--token-module ./file.ts` imports a module whose default export is `(conn: number) => string | undefined | Promise<...>`, for sign-in flows that need code.

With none of them, clients connect signed out and your policy decides what they may read.
The REST key comes from `CINDER_SERVER_KEY` or `--server-key-file`.
Neither the key nor any token is ever printed or written to the result file.
If your gateway checks the `Origin` header, add `--header "Origin: https://your-app.example"`.

### Programmatic use

```ts
import { PROFILES, runLoad, seed } from "@cinderdb/bench";

const target = { url: "http://127.0.0.1:8787", serverKey: process.env.CINDER_SERVER_KEY, token: async (conn) => signInTestUser(conn) };
await seed(target);
const result = await runLoad({ ...PROFILES.smoke, target, onTick: console.log });
console.log(result.ops["fanout.doc"]);
```

## Micro-benchmarks

`bun run bench` (`bun src/micro.ts --markdown`) creates a fresh throwaway database per group of benchmarks.
Store benchmarks run first one call at a time (latency) and then with `--concurrency` callers (throughput), each for `--seconds`.

| Name | Measures |
|---|---|
| `point-read` | `DocStore.get` of a random document out of `--docs` (10,000) |
| `query-index` | Newest 20 of a collection, ordered by a field with a single-field index |
| `query-composite` | Equality plus range plus order, served by a composite index |
| `batch-write-10`, `batch-write-100` | One atomic commit of 10 or 100 sets |
| `txn` | Read-modify-write transaction on 1 of 1,000 documents |
| `txn-hot` | The same on one document for every caller; also checks no update was lost |
| `fanout-hub-1/100/1000` | Commit to a document until N in-process listeners are called (change feed, NOTIFY, hub) |
| `fanout-query-100` | The same with 100 query listeners on the document's collection |
| `fanout-ws-100/1000` | REST commit until N WebSocket clients parse the snapshot: the full server path |

Options: `--seconds 5`, `--concurrency 16`, `--docs 10000`, `--only point-read,txn`, `--out micro.json`, `--admin-url postgres://...`.

## The bench server

`bun src/server.ts --throwaway` (or `--database-url ...`) runs core, the REST API and the WebSocket gateway on one port (`8787`), with the indexes the load test's queries need.
It exists for benchmarking only: its browser policy allows every read and write, and it accepts any token as a user id.
It binds 127.0.0.1, writes its generated server key to `--key-file` (mode 600) and serves `/healthz` and `/stats`.

## License

Apache-2.0.
Cinder is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.
