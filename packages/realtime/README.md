# @cinderdb/realtime

Live updates for cinder: a change feed on Postgres, a subscription hub that keeps queries up to date, server-side `onSnapshot` for `@cinderdb/admin`, and the WebSocket gateway browsers connect to.
Most apps run the gateway through `@cinderdb/server`; use this package directly to mount it on your own HTTP server.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firestore is a trademark of Google LLC.

## Quick start

```ts
import { createServer } from "node:http";
import pg from "pg";
import { commitWireOps, DocStore } from "@cinderdb/core";
import { createPolicy } from "@cinderdb/policy";
import { ChangeFeed, SubscriptionHub, createGateway, createPgGatewayStore, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";

const pool = new pg.Pool({ connectionString: process.env.CINDER_DATABASE_URL });
await installChangeFeed(pool); // once, at deploy time
const store = new DocStore(pool);
const engine = await loadCoreEngine();
const feed = new ChangeFeed({ pool, listen: process.env.CINDER_LISTEN_URL!, install: false });
await feed.start();

const gateway = createGateway({
  hub: new SubscriptionHub({ feed, engine }),
  store: createPgGatewayStore({ pool, engine, commitWrites: (ops, meta, expectVersions) => commitWireOps(store, ops, { idempotency: meta, expectVersions }) }),
  policy: createPolicy({ rules, data: trustedReader }), // required
  authenticate: async (token) => verifyYourIdToken(token), // { uid, claims, expiresAt? } or null
});
const server = createServer();
gateway.attach(server); // handles upgrades on /docstore/ws only
server.listen(7101, "127.0.0.1");
```

The wire protocol is in [docs/PROTOCOL.md](../../docs/PROTOCOL.md#wire-protocol).

## Gateway behaviour

- `policy` is required; there is no default that allows anything.
- Sessions survive a dropped socket for 60 s, and a reconnect resumes every subscription without a new initial snapshot.
- Tokens are re-checked: the client sends a refreshed token with `{"t":"auth"}`, a session whose token expired is closed with 4401 after `authGraceMs` (default 60 s), and every `reauthIntervalMs` (default 5 min) the token is verified again (revocation) and every live subscription is re-checked against the policy.
- Write batches are judged as a whole (`checkWrites`), and a commit fails and is re-checked if a document the policy read changed in between.
- Limits, all configurable: 500 subscriptions and 32 requests in flight per socket (more are refused, not queued past `maxQueuedPerConnection`), 10,000 documents per result and an offset of at most 10,000 (`maxQueryResults`), a `count` without a limit of at most 100,000 (`maxCountResults`), 100 filters and 30 values per `in` filter, 500 messages per second per socket, 64 sockets per client address, 500 ops per write.
- A filter is composite only with `op` `and` or `or` and a `filters` list, and then has no `field`; any other mix is refused.
- `allowedOrigins` refuses upgrades from other browser origins.
  Never authenticate from cookies unless you set it.
- Behind a reverse proxy, set `trustedProxies` (or `CINDER_TRUSTED_PROXIES`, IPs or CIDRs) so the per-client socket cap sees the real client: the client is the right-most `X-Forwarded-For` hop that is not one of your proxies.
  Without it `X-Forwarded-For` is ignored, and the gateway warns once when every socket comes from loopback.
  `clientKey(req)` replaces the whole rule.
- On resume, every subscription is re-checked against the policy before anything buffered while the socket was away is replayed; a sub that is no longer allowed is not resumed.

## Query listener fan-out

Listeners with an identical query share one live view, so a change is evaluated once per distinct query, not once per listener.
A view applies each change in memory with core's `matches()` and `compareDocs()`, the same semantics as the SQL: filters, cursors, ordering, `limit`, `limitToLast` and `offset` included.
It holds an exact prefix of the ordered result with extra rows past the window, so a document leaving the window is replaced from memory.
A document that ranks past the held rows is beyond the window and is ignored; only when removals leave fewer held rows than the window needs does the view re-run its query.
Policy redaction and `select` stay per listener.
In the bench (`fanout-query-*`), 1,000 listeners on one query take about 3 ms per change and 1,000 different queries about 4 ms, against 2 ms for a commit with doc listeners.

## Tests

```sh
bun test
```

Tests use a local Postgres (`CINDER_TEST_PG`) and are skipped without one.

## What does not work

- A windowed query (`limit`, `limitToLast`, `offset`) re-runs its SQL when documents leaving the window empty the extra rows it holds past the window (`windowBuffer`, default the limit, at least 20), and when `offset + limit` is over 5,000 it re-runs on every change in its collection.
  Re-runs are throttled to one per `debounceMs` (default 100 ms), so a listener can skip intermediate states during heavy churn at the window edge.
- One gateway process serves one database id (its change feed follows one schema).
- The change feed uses `LISTEN`, so it needs a direct Postgres connection, not PgBouncer in transaction mode.
- Rules that depend on other documents are re-checked for live subscriptions periodically and when the caller's claims change, not the moment the other document changes.
