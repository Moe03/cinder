# Firestore surface: aggregations, bundles, explain, partitions, vector search, TTL

This page covers the parts of the Firestore API that go beyond reads, writes and listeners.
Each section says what matches Firebase, how Cinder does it on Postgres, and where it differs.

## Aggregations: count, sum, average

`count()`, `sum(field)` and `average(field)` work in `@cinderdb/admin` (`query.aggregate({...}).get()`, `query.count().get()`) and in `@cinderdb/web` (`getAggregateFromServer`, `getCountFromServer`).
An aggregation is one SQL statement, whatever the number of documents.
The rules are Firestore's, checked against the emulator by the `agg_*` parity scenarios and the web oracle test:

- A field that is summed or averaged also filters: only documents that have the field (null included) count, and a `count()` in the same aggregation counts only those documents.
- Values that are not numbers are ignored.
- The sum of nothing is 0, the average of nothing is null.
- NaN anywhere gives NaN, `+Infinity` with `-Infinity` gives NaN, otherwise an infinity wins.
- Integers are summed exactly; doubles are summed with Kahan compensation in query order, like Firestore, so `average(0.1, 0.2)` is `0.15000000000000002`.
- At most 5 aggregations per query, and `__name__` cannot be aggregated (both `INVALID_ARGUMENT`).

Doubles are summed by a Postgres aggregate, `docstore_ksum`, which `ensureSchema` creates.
After upgrading, run `ensureSchema` once on existing databases.

On the gateway, aggregations are the `{t: "aggregate", spec, aggs}` message.
The policy judges them like a list of the same query that also orders by every aggregated field, so a field the policy hides can never be summed.
An unbounded aggregation over more than `maxCountResults` documents is refused with `resource-exhausted`, like `count`.

One difference: with `limit()` and a partly missing aggregated field, the emulator picks a plan-dependent window.
Cinder applies the existence filter first and the limit after it.

## Bundles

`firestore.bundle(id?)` in `@cinderdb/admin` builds bundles with `add(documentSnapshot)` and `add(name, querySnapshot)`, and `build()` returns the bytes.
The format is firebase-admin's exactly: length-prefixed proto3 JSON elements, metadata first, then named queries, then document metadata and documents.
The `bundle_build` parity scenario compares every element with firebase-admin's (only times, byte counts and the order of map keys differ, because Postgres does not keep the order fields were written in).
Resource names use `settings.projectId`, then `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT` or `FIREBASE_PROJECT_ID`, else `cinder`.
Set it to your Firebase project id when the real Firebase web SDK should load the bundle, because that SDK checks the project.

`loadBundle(firestore, data)` in `@cinderdb/web` accepts a string, an `ArrayBuffer` or a `ReadableStream`, and returns a `LoadBundleTask` with `onProgress`, `then` and `catch`.
The documents go into the cache and every named query is remembered with its documents.
`namedQuery(firestore, name)` returns the saved query, and `getDocsFromCache`, `getDocFromCache` and listeners answer from the bundle, offline too.
A document the client already holds from the server is kept, because it is at least as fresh as a bundle.
A bundle whose id was loaded before with a create time at least as new is skipped and reports success.
Named queries live in memory: they are not persisted to IndexedDB, so load the bundle again after a page reload.
Bundled queries with `offset()` cannot be loaded (the web SDK has no offset).

## explain()

`query.explain(options?)`, `query.explainStream(options?)` and `aggregateQuery.explain(options?)` in `@cinderdb/admin` return firebase-admin's shape: `{ metrics: { planSummary, executionStats }, snapshot }`.
`planSummary.indexesUsed` lists the Postgres indexes in the plan, described in Firestore's terms (`query_scope`, `properties` like `(n DESC, __name__ ASC)`).
With `{ analyze: true }` the statement runs under `EXPLAIN ANALYZE`, and `executionStats` gives the results returned, the duration, the documents read and the whole Postgres plan in `debugStats`.
The emulator does not implement explain, so there is no parity scenario; the shape follows the firebase-admin types.
Explain needs a direct Postgres connection; through the remote store it fails with `unimplemented`.

## getPartitions()

`collectionGroup.getPartitions(n)` splits a collection group into at most `n` ranges of document names of about equal size, and each `QueryPartition` has `startAt`, `endBefore` and `toQuery()`.
The partitions cover every document exactly once.
The emulator does not implement `PartitionQuery`, so there is no parity scenario.

## findNearest()

`query.findNearest(...)` searches the query's documents (its filters; orders, cursors and limits of the base query do not apply) for the nearest vectors, with `EUCLIDEAN`, `COSINE` or `DOT_PRODUCT`, `distanceThreshold` and `distanceResultField`.
Only vector values with as many dimensions as the query vector are candidates; plain arrays never are.
When the `pgvector` extension is installed in the database, Postgres computes the distances and returns only the nearest rows; the rows are then scored again in float64, so order and distances are exact.
Without `pgvector`, the candidate rows are read and scored in memory with the same code.
Cinder creates no vector index: Firestore's flat vector index is an exact search, and an approximate HNSW index would change results.
The `vec_*` parity scenarios cover the measures, thresholds, the positional form (which, as in firebase-admin, keeps only `limit` and `distanceMeasure`) and the errors.

## TTL policies and field overrides

A `fieldOverrides` entry with `"ttl": true` in `firestore.indexes.json` is a TTL policy.
`ttlPolicies(json)` reads them and `startTtlSweeper(store, policies, { intervalMs })` from `@cinderdb/core` deletes expired documents within one interval (default 60 seconds); `sweepExpired` runs a single pass.
As in Firestore, only a timestamp in the past expires a document, the policy covers the collection group at any depth, and the delete is an ordinary delete that listeners and triggers see.
A document rewritten between the sweep's read and its delete is kept (the delete carries the update time as a precondition).
`planDocstoreIndexes` adds the collection-group index the sweep query uses.

Ordered single-field overrides become indexes, as before.
An override with an `indexes` list now also replaces any automatic single-field index of the same field passed in `extraIndexes`, so `"indexes": []` exempts a field.
Cinder does not refuse queries that would need a missing index, so an exemption only means the index is not built.

## Gateway opt-in flags

Two `startStandaloneGateway` / `createGateway` options let browser clients do what the gateway refused before.
Both stay judged by the policy.

- `allowCollectionGroupList`: collection-group queries, counts, aggregations and listeners go to the policy, which matches them against rules with a `listGroup` hook. Off (the default), they are refused before the policy.
- `allowAnonymousWrites`: writes without a signed-in user go to the policy. Off (the default), they are refused before the policy. `@cinderdb/policy` needs its own `allowAnonymousWrites: true` too.

## Web SDK extras

- `setLogLevel("debug" | "error" | "silent")` controls what the SDK writes to the console; `debug` traces requests.
- `persistentCacheIndexManager`, `enablePersistentCacheIndexAutoCreation`, `disablePersistentCacheIndexAutoCreation`, `deleteAllPersistentCacheIndexes` and `setIndexConfiguration` are accepted and change nothing: Cinder runs cached queries in memory, which needs no index. `setIndexConfiguration` still validates its argument.

## Signing in and out on a live connection

A read, write or listener made right after the signed-in user changes belongs to the new user, as in Firebase.
`getAuth(app)` and `getFirestore(app)` wire this up with no extra calls: the auth change reaches the Firestore client at once.
From then until the gateway has confirmed who the socket speaks for, the client holds new session messages instead of sending them as the previous user.
A refreshed token for the same user is sent on the open socket (`{"t":"auth"}`) and nothing reconnects.
A different user or a sign-out starts a new session, because the gateway keeps subscriptions, write keys and replay per user.
Listeners stay registered and subscribe again, and queued writes are sent as the new user.
Writes that were already queued for the previous user wait until that user signs in again, as Firebase does.

## orderBy() with an unknown direction

In the web SDK, `orderBy(field, direction)` accepts any direction, as Firebase's web SDK does.
Firebase then never settles `getDocs` or `onSnapshot` for such a query, and its client hits an internal assertion.
Cinder rejects the query with `invalid-argument` when it runs: reads reject, and listeners get the error callback.
`@cinderdb/admin` throws from `orderBy()` itself and accepts `asc` and `desc` in any case, like firebase-admin.
