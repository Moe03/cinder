# Architecture

Cinder is a set of libraries plus one standalone server, not a hosted service.
Your server code links the engine and talks to Postgres directly.
Browsers talk to a WebSocket gateway, which `cinder` (from `@cinderdb/server`) runs for you, or which you mount in your own HTTP server.

```
 server code                         browsers
 (@cinderdb/admin)                   (@cinderdb/web, @cinderdb/react)
       |                                     |
       |  SQL                                |  WebSocket (/docstore/ws)
       |                                     v
       |                           +--------------------+
       |                           |  cinder:  |
       |                           |  gateway + policy  |
       |                           +--------------------+
       |                                     |
       v                                     v
 +-----------------------------------------------------+
 |  @cinderdb/core: queries, writes, transactions      |
 +-----------------------------------------------------+
       |                                     ^
       v                                     |  LISTEN + catch-up reads
 +-----------------------------------------------------+
 |  PostgreSQL: docstore_docs table, indexes,          |
 |  version sequence, change-feed triggers             |
 +-----------------------------------------------------+
```

There is no extra database server between your backend and Postgres.
Any number of server processes can share one database: each one runs its own change feed.

## One table

Every document of every collection is one row of one table, `docstore_docs`:

| Column | Meaning |
|---|---|
| `path` | Full document path, the primary key (`users/alice/posts/p1`) |
| `parent` | Path of the collection that holds it (`users/alice/posts`) |
| `coll_id`, `doc_id` | Last two segments, for collection-group queries and ordering by id |
| `data` | The document as `jsonb` |
| `version` | Taken from one sequence on every write; drives the change feed |
| `deleted` | Deletes leave a tombstone, so listeners and the feed can see them |
| `create_time`, `update_time` | Firestore's `createTime` and `updateTime` |

A Firestore "database id" maps to a Postgres schema: `(default)` is `public`, and `eu-data` becomes `docstore_eu_data`.
You can also give each database id its own connection.

### Values

Strings, numbers, booleans, null, arrays and maps are stored as plain JSON.
Firestore-only types are small tagged objects, for example a timestamp is `{"__t":"ts","s":1767225600,"n":0}`.
References, bytes, geo points, vectors, `NaN` and infinities have their own tags.
Strings with a NUL character and map keys that would collide with a tag are escaped reversibly, because `jsonb` cannot hold U+0000.

### Ordering and comparisons

Firestore has one total order across types: null, then booleans, then numbers, then timestamps, strings, bytes, references, geo points, arrays, vectors and maps.
Postgres does not.
Cinder adds a SQL function, `docstore_key(value)`, that turns any stored value into bytes whose plain bytewise order is exactly Firestore's order, and whose equality is exactly Firestore's equality (so `1 == 1.0`, and `NaN` equals itself as it does in Firestore).

Every range filter, `in`, `orderBy` and cursor compiles to comparisons on `docstore_key(...)`.
The same rules are implemented again in TypeScript for in-memory matching, and the two are tested against each other and against Google's emulator.

### Queries

`@cinderdb/core` compiles a query spec (parent, filters, orderings, cursors, limits, `select`) to one SQL statement.
Supported:

- all ten operators (`==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not-in`, `array-contains`, `array-contains-any`);
- nested `and` / `or` filters;
- multiple `orderBy`, with Firestore's implicit ordering rules (inequality fields first, then document id);
- `startAt`, `startAfter`, `endAt`, `endBefore`, `limit`, `limitToLast`, `offset`;
- collection groups and `select` projections;
- `count()`, `sum()` and `average()` aggregations (sum and average on the server only, for now).

Firestore rejects a query that has no matching index.
Cinder never does: a query without a good index still runs, just slower.

### Indexes

`ensureSchema()` creates the base indexes: by parent, by collection id, by version, and a GIN index on `data` that serves equality filters on any field.

A GIN index cannot return rows in order, so queries that sort, range over a field, or filter a large collection on a common value need btree indexes.
You declare them in Firestore's own `firestore.indexes.json` format and let Cinder build them:

```ts
import { readFileSync } from "node:fs";
import { ensureDocstoreIndexes, singleFieldIndex as one } from "@cinderdb/core";

await ensureDocstoreIndexes(pool, readFileSync("firestore.indexes.json", "utf8"), {
  // Firestore indexes every field automatically; Cinder needs the hot ones listed.
  extraIndexes: [one("posts", "createdAt", "DESCENDING"), one("users", "email")],
});
```

Each entry becomes an expression index on `(parent, docstore_key(field), doc_id)`, filtered to its collection.
Builds use `CREATE INDEX CONCURRENTLY`, so they do not block writes, and an interrupted build is repaired on the next run.

One cost to keep in mind: every index lives on the same table, so every write pays for every index.
Run `ensureDocstoreIndexes(..., { dryRun: true })` from time to time and drop indexes your queries no longer use.

### Writes and transforms

A write is one SQL statement.
The new document is computed inside Postgres by `docstore_apply(old, ops, now)`, so `increment`, `arrayUnion`, `arrayRemove`, `serverTimestamp` and field deletes are atomic even outside a transaction.
Batches run in one Postgres transaction.

### Transactions

Server transactions behave like the Firestore server SDKs: pessimistic, with row locks.

- Reads take `select ... for update` locks.
- Reading a document that does not exist inserts a locked placeholder, so a concurrent create of the same document waits.
- Writes are buffered and applied at commit, and reads must come before writes, as in Firestore.
- A read waits two seconds for another transaction's lock, and longer on each retry, up to eight seconds.
  The wait starts again each time the lock changes hands, so transactions that queue for one busy document keep their place.
- A read that waited in vain, or in a circle, gives up the locks of its transaction and goes on without them.
  The commit then locks everything the transaction read and fails with `aborted` if any of it changed, and the transaction is run again.
  So two transactions that each wait until the other has read the same document both succeed, as in Firestore, where readers share the lock.
  The difference left is the wait: Firestore lets the second one read at once.
- Serialization failures, deadlocks and such failed commits are retried, five attempts by default.
- A server transaction left unused for a minute is rolled back, and so are those open when the server stops.
  A commit that is already running is finished first, so it takes effect as a whole or not at all.
- `transactionLockWaitMs` (wire server) and `lockWaitMs` (`runTransaction` in `@cinderdb/core`) change the two seconds; 0 waits for ever.

Browser transactions are optimistic: the client records the version of each document it read, and the commit fails if any of them changed, after which `runTransaction` retries.

## The change feed

Live listeners and the gateway consume one ordered stream of committed changes per process.
Getting this stream exactly right is most of the work in a realtime system, so here is how it works.

### Versions

A `BEFORE` trigger gives every written row the next value of a sequence, `version`.
A reader that has seen everything up to version N asks for rows with `version > N`, tombstones included, in version order.

### The gap problem

Sequence values are handed out at write time, but transactions commit in any order.
Transaction A can take version 5, transaction B take version 6 and commit first.
A reader that sees 6 and moves its position to 6 would skip 5 forever.

Waiting a few milliseconds before trusting a version only makes the problem rarer.
Checking transaction ids in flight (`pg_snapshot_xip`) stalls on any long transaction in the database, including unrelated ones.

Cinder computes an exact **safe watermark** instead:

1. Before a transaction takes its first version, the trigger reads the sequence's current value L and takes a *shared, transaction-scoped advisory lock* keyed on L.
   The lock is visible in `pg_locks` at once and disappears at commit or rollback.
   Shared advisory locks never block other writers.
2. The feed reads the sequence's value L0, then the smallest lock key K still held, and sets `safe = min(L0, K - 1)`.
3. It then reads, in a new snapshot, the rows with `lastSeen < version <= safe`.

Any version at or below `safe` either is visible in that read or will never exist, so the position can move to `safe` without skipping anything.
Only transactions that actually wrote documents can hold the watermark back.

### Wake-ups, and the lock that slowed every write

An `AFTER` trigger sends `pg_notify` so the feed does not have to poll.
Notifications are only a wake-up: the feed also catches up after every reconnect of its `LISTEN` connection and on a two-second safety poll, so a lost notification delays a change but never loses it.

Our first version notified from every write.
Under load that capped the whole database at a few hundred commits per second: Postgres takes one database-wide lock at commit for any transaction that ran `NOTIFY`, and holds it through the WAL flush, so notifying writers commit one at a time.

The fix: the trigger only notifies when it wins a non-blocking advisory lock (`pg_try_advisory_xact_lock`), so at most one notifying transaction is in flight.
A writer that skips the notify already holds its watermark lock, so the fetch woken by the other writer's commit either sees its row or sees it still in flight and tries again.

### Listener snapshots

A new listener needs a first result and then exactly the changes after it, with no duplicate and no gap.
The feed runs the listener's initial query in a `REPEATABLE READ` transaction between two feed batches, and records which versions above the watermark that snapshot already contains.
Later events with those versions are skipped.

### Subscriptions

The `SubscriptionHub` turns the stream into Firestore-shaped snapshots:

- document listeners are keyed by path;
- query listeners without a window (no limit, offset or cursor) are kept up to date in memory with the same matching rules as the SQL;
- windowed queries (`limit(20)`, for example) re-run their SQL, at most once per `debounceMs` (100 ms by default), when a relevant row changes, and diff the result;
- changes are ordered as Firestore orders them: removed, then added, then modified, with `oldIndex` and `newIndex`.

## The WebSocket gateway

`createGateway()` from `@cinderdb/realtime` serves browsers on `/docstore/ws`.
`cinder` runs it for you; to embed it, attach it to your own HTTP server and give it a store, a hub, a policy and an `authenticate` function.
The policy is required: there is no default that allows anything.

- **Hello first.** The first message carries an optional token.
  `authenticate(token)` turns it into `{ uid, claims }`.
  No token gives an anonymous session (`uid: null`); a rejected token closes the socket with code 4401.
- **Tokens stay checked.** The client sends a refreshed token on the open socket (`{"t":"auth"}`) without reconnecting.
  A session whose token expired is closed after a grace period, and every few minutes the gateway verifies the token again and re-checks every live subscription against the policy.
- **Every request is checked.** Get, query, count, write and subscribe all go through the policy before anything is read or written.
  Every document sent is passed through the policy's redaction first, so hidden fields never leave the server.
- **Sessions survive a dropped socket.** Subscriptions keep running for a while after a disconnect, and their snapshots are buffered.
  A client that reconnects with the same session id and its last version per subscription gets only what it missed, without new initial snapshots.
  If too much was missed, it re-subscribes and gets fresh snapshots.
- **Writes are idempotent.** Each client write carries a key; a resend after a reconnect returns the original result instead of applying twice.
  Writes from one client commit in the order they were sent.
- **Backpressure and limits.** Outgoing messages queue while the socket buffer is full; past a hard limit the socket is closed and the client resyncs.
  There are limits on subscriptions, in-flight requests, messages per second, operations per write and message size per socket, on result size, filters and `in` values per query, and on sockets per client address; `allowedOrigins` refuses other browser origins.
- **Heartbeats.** Protocol pings detect dead sockets on the server; application pings let browsers detect half-open links after sleep or a network change.

### The browser client

`@cinderdb/web` keeps a document cache and a query-result cache, overlays pending writes on both (latency compensation, as in the Firebase SDK), and shares one server subscription between listeners of the same query.
Writes made offline wait in a queue and are sent in order when the connection returns.
With `persistentLocalCache()`, the cache and the queue are stored in IndexedDB and survive a reload.

## The policy engine

`@cinderdb/policy` decides what each browser session may read and write.
It replaces Firestore security rules, but it is not an interpreter for the `firestore.rules` language: rules are TypeScript functions.

```ts
const posts: Rule = {
  name: "posts",
  pattern: "posts/{postId}",
  read: (r, doc) => !!doc && (doc.published === true || doc.authorId === r.v.uid),
  list: async (r) => await someConstraintAllows(r.spec, "published", (v) => v === true),
  create: (r, after) => !!r.v.uid && after.authorId === r.v.uid,
  update: (r, before, after, w) => before.authorId === r.v.uid && !w.changed.has("authorId"),
  delete: (r, before) => before.authorId === r.v.uid,
};
```

- **Deny by default.** A path that no pattern matches, a missing hook, malformed input and any thrown error all deny.
- **`list` judges the query, not the results**, as Firestore rules do.
  The helpers `someConstraintAllows` and `eqConstraints` let a rule prove that a query can only return allowed documents, for example because it filters on `authorId == uid`.
  Collection-group queries from browsers are denied.
- **Writes see before and after.** `create`, `update` and `delete` receive the stored document and the result of the write, plus the set of changed top-level keys.
- **Hidden and secret fields.** `hidden()` strips fields from what a caller reads and refuses writes to them.
  `writeOnly()` hides fields that the caller may still write, such as an API key.
  `secretFields` cannot be used in browser filters or orderings at all, so they cannot be guessed one comparison at a time.
- **Trusted lookups.** Rules can read other documents through `r.L.get(path)`, a memoised server-side reader, the equivalent of `get()` in Firestore rules.
- **Writes need a user.** Every browser write from a session without a uid is denied before any rule runs.

See [`packages/policy/examples/blog-policy.ts`](../packages/policy/examples/blog-policy.ts) for a complete example, and [PROTOCOL.md](PROTOCOL.md#wire-protocol) for every message.

## Server code that cannot reach Postgres

Some runtimes, such as serverless functions on another network, cannot hold a Postgres connection.
For them, `@cinderdb/rest` serves an HTTP API next to the database (`cinder` mounts it when `CINDER_SERVER_TOKEN` is set), and `@cinderdb/admin` can be pointed at it (`CINDER_REMOTE_URL` and `CINDER_SERVER_TOKEN`) instead of at Postgres.
The calls in your code stay the same.

## Triggers

`@cinderdb/triggers` runs Firestore-style document triggers (created, updated, deleted, written) and scheduled functions from the same change feed, in a long-lived process of your own.
Delivery is at least once and in commit order per handler, with a durable cursor per handler, retries with backoff and a dead-letter table, so handlers should be idempotent, as with Cloud Functions.
Several runner processes can share the work: a lease gives each handler to one process at a time.
See [the package README](../packages/triggers/README.md).
