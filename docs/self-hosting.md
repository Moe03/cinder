# Self-hosting

A Cinder deployment is PostgreSQL plus `cinder`, a standalone process from `@cinderdb/server`.
Your own server code uses the libraries (`@cinderdb/admin` and friends) and talks to Postgres directly.
This page covers what a production setup needs.

## The smallest setup

```
browsers ──WebSocket──> cinder ──> PostgreSQL <── your server code
                        (gateway, REST,                   (@cinderdb/admin)
                         /healthz)
```

[`examples/docker-compose.yml`](../examples/docker-compose.yml) runs exactly that for local development: Postgres 17, `cinder` with the guestbook's config, and the guestbook page from [`examples/react-live`](../examples/react-live).

```sh
docker compose -f examples/docker-compose.yml up
```

This compose file has not been tested as a whole yet.

## The cinder command

```sh
cinder db migrate [--config file]           # create or upgrade the schema, change feed and indexes, then exit
cinder serve [--config file]                # serve (the default when no command is given)
```

`cinder` is the binary of `@cinderdb/cli`; its server commands (`serve`, `db migrate`, `backup`, `restore`) come from `@cinderdb/server`, and `cinder migrate` moves a Firebase project over ([migrate.md](migrate.md)).
`cinder serve --migrate` and `cinder --migrate` still work and do the same as `cinder db migrate`.
Until the packages are published, the command is `bunx cinder` from an app set up as in [getting started](getting-started.md#using-cinder-from-your-own-app), or `bun packages/cli/src/bin.ts` inside this repository.

One process serves, on one port:

- the WebSocket gateway for browsers on `/docstore/ws`, with your policy in front of every request;
- the REST API for trusted servers on `/docstore/v1` (only when `CINDER_SERVER_TOKEN` is set);
- a health check on `/healthz`, which answers 503 while the process drains or Postgres is unreachable.

### The config file

The config file is `--config <path>`, else `CINDER_CONFIG`, else `./cinder.config.ts`.
It must export your `rules`; the server has no default policy, so a config without rules does not start.

```ts
// cinder.config.ts
import { defineConfig } from "@cinderdb/server";
import { singleFieldIndex } from "@cinderdb/core";
import { rules } from "./rules";

export default defineConfig({
  rules,
  indexesFile: "./firestore.indexes.json",                         // composite indexes, built by --migrate
  extraIndexes: [singleFieldIndex("posts", "createdAt", "DESCENDING")], // single-field indexes your queries need
  gateway: { maxQueryResults: 5_000 },                              // limits, onAudit, clientKey, ...
});
```

It may also set `authenticate(token, req)` (instead of the JWKS settings below), `databases`, `realtimeDatabase`, `allowedOrigins`, `allowAnonymous`, `poolMax`, `port` and `host`.

### Environment

| Variable | Meaning |
|---|---|
| `CINDER_DATABASE_URL` | Postgres for reads and writes (PgBouncer in transaction mode is fine) |
| `CINDER_LISTEN_URL` | direct Postgres connection for `LISTEN` and `--migrate` (default: `CINDER_DATABASE_URL`) |
| `CINDER_SERVER_TOKEN` | REST API key, at least 32 characters; comma-separate several to rotate; unset disables REST |
| `CINDER_AUTH_JWKS_URL` | verify browser ID tokens as JWTs against this JWKS, when the config has no `authenticate` |
| `CINDER_AUTH_ISSUER`, `CINDER_AUTH_AUDIENCE` | expected `iss` and `aud` of those tokens |
| `CINDER_ALLOWED_ORIGINS` | comma-separated browser origins allowed to connect (unset: any) |
| `CINDER_POOL_MAX` | pool size (default 30) |
| `CINDER_LEGACY_INTEGERS=1` | round integers beyond 2^53 as releases before exact 64-bit integers did; only while such a release still runs next to this one ([ops.md](ops.md), "Upgrading") |
| `CINDER_CONFIG` | path of the config file |
| `HOST`, `PORT` | bind address (default `127.0.0.1`) and port (default 7101) |

Without `authenticate` in the config and without `CINDER_AUTH_JWKS_URL`, the server refuses to start.

### Security limits

The gateway enforces limits per socket and per client, all configurable under `gateway` in the config:

- at most 10,000 documents per query result or listener (`maxQueryResults`), 100 filters per query and 30 values per `in` filter;
- 500 subscriptions, 32 requests in flight and 500 messages per second per socket, and 500 operations per write;
- 64 sockets per client address (`maxConnectionsPerClient`; behind a proxy, set `clientKey` so it sees the real address);
- upgrades from origins outside `allowedOrigins` are refused with 403.

Tokens stay checked for the life of a socket.
The browser client sends a refreshed token on the open socket (`{"t":"auth"}`), a session whose token expired is closed after a grace period (default 60 s), and every 5 minutes the server verifies the stored token again and re-checks every live subscription against the policy, so revoked tokens and changed claims take effect.
[PROTOCOL.md](PROTOCOL.md#token-refresh) has the details.

## PostgreSQL

- **Version.** PostgreSQL 14 or later, with no extensions.
- **Schema.** Cinder creates its objects in one schema per database id (`public` for `(default)`): the `docstore_docs` table, a version sequence, a small idempotency table for browser writes, SQL helper functions, and the change-feed triggers (installed by the first change feed that starts).
  Run `cinder db migrate` (or `ensureSchema()` and `installChangeFeed()` from your own code) from a deploy step, before the servers start; it is idempotent and serialised with an advisory lock.
- **Indexes.** `--migrate` builds the indexes from `indexesFile` and `extraIndexes` with `ensureDocstoreIndexes()`, which uses `CREATE INDEX CONCURRENTLY`, one index at a time, so it is safe on a live database.
  The same call applies planner statistics and autovacuum settings suited to one large table.
  The base indexes from `ensureSchema()` use a plain `CREATE INDEX`, which is instant on a new database but blocks writers on a large table that lacks them.
- **Autovacuum.** Every collection is in one table, so the default autovacuum thresholds (20% dead rows) are far too lax for it.
  `ensureDocstoreIndexes()` tightens them on that table; if you skip it, apply the settings from `docstoreTableTuningSql()` yourself.
- **Backups.** Everything Cinder knows is in that schema.
  Any Postgres backup method works: `pg_dump` for small databases, continuous archiving (for example pgBackRest or WAL-G) for anything that matters.
  Test a restore.

### Connections

Each process needs two kinds of connection:

| Connection | Used for | Can go through PgBouncer? |
|---|---|---|
| A pool (`pg.Pool`) | Reads, writes, transactions, listener snapshots | Yes, in transaction mode |
| One dedicated client per process | `LISTEN` for the change feed | **No.** It must be a direct connection, or a PgBouncer pool in session mode |

`LISTEN` does not survive transaction-mode pooling.
If the listen connection drops, the feed reconnects and catches up from its last position, so nothing is lost, but every change waits for the reconnect.

Size the pool for your write concurrency.
Server transactions hold row locks until they commit, so long transactions hold connections.

## Your server processes

A `cinder` process runs one change feed (one `LISTEN` connection, catch-up reads in version order), one subscription hub shared by every live query in the process, the gateway with your policy and `authenticate`, and the REST API.

Your own server code needs none of that.
It uses `@cinderdb/admin` with a pool, and starts a change feed of its own only when it first calls `onSnapshot`.
To embed the gateway in your own HTTP server instead, use `createCinderServer()` from `@cinderdb/server`, or the parts from `@cinderdb/realtime` (see their READMEs).

### Several processes

Any number of processes can share one database.
Each one runs its own change feed and sees every change, in order, with the same guarantees.
There is no leader and nothing to coordinate.

Browser sessions resume on the process they reconnect to only if that process still holds the session.
Behind a load balancer, either use sticky routing for `/docstore/ws` or accept that a reconnect to another process gives the client fresh initial snapshots (correct, just more traffic).
Rate limits and connection caps are per process, not shared across processes.

### Rolling deploys

On `SIGTERM`, `cinder` starts answering 503 on `/healthz`, closes sockets with code 1012 so clients reconnect elsewhere, and exits.
The gateway keeps a disconnected session alive for 60 seconds, and clients reconnect with backoff, so restarting processes one at a time is invisible to users apart from a brief pause in live updates.
Keep at least one process serving while another restarts, and run `cinder db migrate` before the first new process starts.

### TLS and proxies

`cinder` has no TLS of its own and binds to `127.0.0.1` unless you set `HOST`.
Terminate TLS in front of it (Caddy, nginx, a cloud load balancer) and forward WebSocket upgrades on `/docstore/ws`.
Allow long-lived connections: set idle timeouts above the gateway's heartbeat interval (15 seconds).
Keep `/docstore/v1` (the REST API) off the public internet, or at least behind your proxy's own access rules.

## Sizing

What we have measured, on our own hardware and workload:

- In the load test of our production setup on 2026-12-09, one 16-core server held 6,272 WebSocket connections, 9,112 live subscriptions, 8,346 reads/s and 899 writes/s for ten minutes, with no errors other than the sign-in rate limits we expected.
- An 8-core server handled five times our normal production load and failed at ten times.
- A laptop rerun of the same traffic mix, with everything on one machine, is in [packages/bench/RESULTS.md](../packages/bench/RESULTS.md).

Your numbers will differ with document size, query shapes and index count.
[`@cinderdb/bench`](../packages/bench) has the load generator and micro-benchmarks; run a load test that looks like your traffic before you cut over.

The main cost to watch is **index count**.
Every index is on the same table, so each one adds work to every write in every collection.
Audit them regularly with `ensureDocstoreIndexes(pool, json, { dryRun: true })` and Postgres's `pg_stat_user_indexes`.

## Auth and storage

- The auth server (`@cinderdb/auth`) is a separate small HTTP service, or a handler you mount in your app.
  It needs its own tables (`cinder-auth migrate`), which can live in the same database.
  Behind a proxy, set `CINDER_AUTH_TRUST_PROXY=1` (and `CINDER_AUTH_TRUSTED_PROXIES` if the proxy is on another machine), so its rate limits see the real client address.
- Document triggers and schedules (`@cinderdb/triggers`) run in a process of their own, next to the database; several can run at once.
  See [auth.md](auth.md).
- Storage (`@cinderdb/storage`) keeps files in a directory, an S3-compatible service or Bunny, and its handler mounts in your app.
  See [storage.md](storage.md).

## Security checklist

- Your policy is the only thing between browsers and your data.
  Write tests for it, including tests that a stranger cannot read or write each collection.
- Verify real ID tokens: set `CINDER_AUTH_JWKS_URL`, `CINDER_AUTH_ISSUER` and `CINDER_AUTH_AUDIENCE`, or write an `authenticate` that verifies them.
  The guestbook example trusts a made-up guest id; do not ship that.
- Set `CINDER_ALLOWED_ORIGINS` to your app's origins.
- Treat `CINDER_SERVER_TOKEN` like a database password: it reads and writes everything, with no policy.
- Keep Postgres off the public internet.
  Browsers never need it.
- Keep secrets (database URLs, `CINDER_SERVER_TOKEN`, `BETTER_AUTH_SECRET`, `CINDER_AUTH_EMAIL_WEBHOOK_SECRET`, storage keys, upload secrets) in your secret manager, not in the repository.
- Report vulnerabilities privately, as described in [SECURITY.md](../SECURITY.md).
