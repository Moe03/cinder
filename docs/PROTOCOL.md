# Cinder protocol

This page describes what Cinder stores in Postgres and what its two network interfaces speak.
You only need it to write your own client, debug traffic, or read the code; the packages handle all of it for you.

- [Database schema](#database-schema)
- [Value encoding](#value-encoding)
- [Query model](#query-model)
- [Wire protocol](#wire-protocol) (browser to the WebSocket gateway)
- [REST API](#rest-api) (trusted server to server)

## Database schema

Each Firestore database id lives in its own Postgres schema: `(default)` uses `public`, any other id uses `docstore_<id>` with non-alphanumeric characters replaced by `_` (for example `eu-data` becomes `docstore_eu_data`).
All documents of one database share one table.

```sql
create sequence if not exists docstore_version_seq;

create table if not exists docstore_docs (
  path        text collate "C" primary key,  -- 'posts/p1/comments/c1' (no leading slash)
  parent      text not null,                 -- 'posts/p1/comments'
  coll_id     text not null,                 -- 'comments'
  doc_id      text not null,                 -- 'c1' (its sort key, see below)
  data        jsonb not null,                -- encoded fields, see "Value encoding"
  version     bigint not null default nextval('docstore_version_seq'),
  deleted     boolean not null default false,
  create_time timestamptz not null default now(),
  update_time timestamptz not null default now()
);
```

The real DDL (`schemaSql()` in `@cinderdb/core`) adds the base indexes, the `docstore_key()` ordering function used by expression indexes, and `docstore_write_keys` for write de-duplication.
Composite indexes are generated from a `firestore.indexes.json` file by `ensureDocstoreIndexes()`.

Rules every writer follows:

- Every insert, update and delete sets `version = nextval(...)` and `update_time = docstore_commit_ts()`, raised to 1 microsecond past the row's previous `update_time` when that is not earlier.
  `docstore_commit_ts()` is the transaction's commit time: the clock at its first write (not `now()`, the transaction start), shared by all its writes and its `serverTimestamp` values.
  Its first call takes a shared advisory lock keyed by that clock in milliseconds, which the change feed reads to give snapshots a read time that every later change is newer than.
  A writer that sets `update_time` any other way is not covered by that read time.
- A delete is soft: `deleted = true`, `data = '{}'`. A deleted row is reused when the document is created again.
- `doc_id` holds the id's sort key, which is the id itself except in two cases: a numeric id `__id<n>__` is U+0001 U+0001 and n + 2^63 as 16 hex digits, so that numeric ids sort first and by number, and an id that starts with U+0001 has U+0002 inserted after it.
  `path` and `parent` hold the ids as written.
- Version 1 is reserved for rows loaded from a Firestore export; a fresh schema never hands it out.

The change feed (`installChangeFeed()` in `@cinderdb/realtime`) adds triggers that keep a commit watermark and send `pg_notify('docstore_changes', ...)` hints.
A notification is only a hint: listeners always read rows by version below the safe watermark, so a change that commits late is never skipped.

## Value encoding

Plain JSON types are stored as they are: string, number, boolean, null, arrays and maps.
Firestore types are tagged objects so they round-trip exactly:

| Firestore type | Stored JSON |
|---|---|
| Timestamp | `{"__t":"ts","s":<seconds>,"n":<nanoseconds>}` (microsecond precision, like Firestore) |
| Integer beyond 2^53 - 1 | `{"__t":"int","v":"<decimal>"}`; a plain number at or past 2^53 is a double |
| DocumentReference | `{"__t":"ref","p":"<path>"}`, with `"k":1` when the path has a numeric id |
| Bytes | `{"__t":"bytes","b":"<base64>"}` |
| GeoPoint | `{"__t":"geo","lat":<n>,"lng":<n>}` |
| VectorValue | `{"__t":"vec","v":[...numbers]}` |
| NaN, Infinity, -Infinity, -0 | `{"__t":"num","v":"NaN"}` and so on |

Map keys that could be confused with a tag are escaped: a key that is `__t` or `__fv`, contains U+0000 or starts with U+0001 is stored as U+0001 followed by the key, with U+0001 written as U+0001 U+0001 and U+0000 as U+0001 U+0002.
So a stored object with a `__t` key is always a tag, and a user map can never be read as one.
A wire key that starts with U+0001 but is not an exact escape is rejected, so a client cannot write a field whose decoded name differs from the one the policy checked.

Ordering follows Firestore's type order: null < boolean < number < timestamp < string < bytes < reference < geopoint < array < vector < map.
Strings compare by UTF-8 bytes, as in Firestore.

## Query model

```ts
type FieldFilter = {
  field: string;
  op: "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains" | "array-contains-any";
  value: unknown; // stored encoding
};
type CompositeFilter = { op: "and" | "or"; filters: Filter[] };
type Filter = FieldFilter | CompositeFilter;
type QuerySpec = {
  parent: string;            // collection path, or "" with allDescendants for a collection group
  collectionId?: string;     // collection group id
  allDescendants?: boolean;  // collection group
  where: Filter[];           // implicit AND
  orderBy: { field: string; dir: "asc" | "desc" }[];
  limit?: number;
  limitToLast?: number;
  offset?: number;
  startAt?: unknown[];
  startAfter?: unknown[];
  endAt?: unknown[];
  endBefore?: unknown[];
  select?: string[];
};
```

`field` may be `__name__` (document path ordering, Firestore semantics).
Field paths are dotted; a segment that contains `.`, a backtick or a backslash is wrapped in backticks, with backtick and backslash escaped by a backslash (Firestore's canonical form, for example `` `dot.key`.inner ``).
`@cinderdb/core` exports `compileQuery(spec)` (SQL), `matches(spec, path, data)` and `compareDocs(spec)` (in memory), which agree with each other; live queries use the in-memory forms.

## Wire protocol

JSON messages over one WebSocket at `wss://<host>/docstore/ws` (`@cinderdb/realtime` gateway, `@cinderdb/web` client).

### Session

The first message must be `hello`:

```json
{ "t": "hello", "token": "<id token>", "db": "(default)", "sessionId": "<from an earlier ready>", "resume": { "<subId>": <lastVersion> }, "int64": true }
```

- `token` is passed to your `authenticate` hook. No token gives an anonymous session (uid null) unless the gateway was started with `allowAnonymous: false`; a token that is present but rejected closes the socket with 4401.
- `db`, `sessionId` and `resume` are optional.
- `int64: true` says the client reads the `int` tag; without it the gateway sends integers beyond 2^53 rounded, as plain numbers.

The server answers `{"t":"ready","sessionId":"...","uid":"<uid>|null","resumed":["<subId>", ...]}`.
Subscriptions listed in `resumed` continue without a new initial snapshot: the server replays every snapshot with `version > resume[subId]`.
Any other subscription must be sent again and gets a fresh initial snapshot.
Sessions are kept for 60 seconds after a socket drops.

App-level heartbeat: the client may send `{"t":"ping","ts":<n>}` and gets `{"t":"pong","ts":<n>}`.

### Token refresh

The session keeps the token it was opened with and that token's expiry (`expiresAt` from your `authenticate`, else its `exp` claim).

- The client sends a new token for the same user on the open socket: `{"t":"auth","id":"<id>","token":"<id token>"}`.
  The answer is `{"t":"auth","id","ok":true,"uid","expiresAt"?}`, or `{"t":"auth","id","ok":false,"code":"failed-precondition"}` when the token belongs to another user (open a new connection for them).
  A token `authenticate` rejects closes the socket with 4401.
- When the stored token expires the server sends `{"t":"reauth"}`; a client that does not send a fresh token within the grace period (default 60 s) is closed with 4401, reconnects with a fresh token and resumes its session.
- Every few minutes (default 5) the server verifies the stored token again, so a revoked token ends the session with 4401, and re-checks every live subscription against the policy.
  A subscription that is no longer allowed ends with a failure `res` carrying its id; the same happens at once when a refreshed token changes the caller's claims, and on resume.

Close codes: 4401 unauthenticated or token expired, 4408 no `hello` in time, 4409 session taken over by a newer socket, 1008 message rate or connection limit, 1012 service restart, 1013 slow consumer (the session is dropped; reconnect and resubscribe).
An upgrade from an origin outside the server's `allowedOrigins` is refused with HTTP 403, and one past the per-client connection cap with 429.

### Requests

Each request carries a client-chosen `id` that the reply repeats.

- `{"t":"get","id","path"}`
- `{"t":"query","id","spec":QuerySpec}`
- `{"t":"count","id","spec":QuerySpec}`
- `{"t":"write","id","key":"<unique per mutation>","ops":[WriteOp, ...]}`
- `{"t":"sub","id","kind":"doc","path"}` or `{"t":"sub","id","kind":"query","spec":QuerySpec}`
- `{"t":"unsub","id"}`

`WriteOp` is one of:

```json
{ "op": "set", "path": "...", "data": { }, "merge": true }
{ "op": "set", "path": "...", "data": { }, "merge": ["a", "b.c"] }
{ "op": "update", "path": "...", "data": { "a.b": 1 } }
{ "op": "create", "path": "...", "data": { } }
{ "op": "delete", "path": "..." }
```

Transforms appear inside `data` as `{"__fv":"delete"|"serverTimestamp"|"increment"|"arrayUnion"|"arrayRemove","v":...}`.
All ops of one `write` commit atomically (this is also how `writeBatch` works), and writes from one connection commit in the order sent.

Write de-duplication: the gateway passes `key` to the store with a scope of `uid:<uid>` (signed in) or `session:<sessionId>`.
Core records the key in the same transaction as the writes, so a resent write with the same key returns the original result instead of applying twice, across reconnects and gateway processes.
Keys are kept for 10 minutes; a failed write leaves no key.

Every `get`, `query`, `count`, `sub` and `write` goes through the policy (`read`, `list` or `write` access), and every document sent goes through the policy's `redact()`.

Write checks:

- A `write` is checked as one batch (`checkWrites` in `@cinderdb/policy`): ops on the same document are folded, so the rule compares the stored document with the final result, as Firestore rules do.
  With a policy that only checks op by op, a batch that touches one document twice is refused with `invalid-argument`.
- The check reports the version of every document it read; the commit fails if any of them changed meanwhile, and the gateway checks again (up to three times) on the new state.

Limits (server defaults, configurable): a result of at most 10,000 documents (a larger `limit` is `invalid-argument`, a larger unlimited result is `resource-exhausted`), 100 field filters per query, 30 values per `in` / `not-in` / `array-contains-any`, 500 ops per `write`, 500 subscriptions and 32 requests in flight per socket (more are refused with `resource-exhausted` once 128 are waiting), 500 messages per second per socket.

### Replies and events

- `get`: `{"t":"res","id","ok":true,"doc":WireDoc|null}`
- `query`: `{"t":"res","id","ok":true,"docs":[WireDoc, ...],"version":<n>}`
- `count`: `{"t":"res","id","ok":true,"count":<n>}`
- `write`: `{"t":"res","id","ok":true,"version":<n>}`
- failure: `{"t":"res","id","ok":false,"code":"<code>","message":"..."}`
- snapshot: `{"t":"snap","id","version":<n>,"initial":true|false,"changes":[{"type":"added"|"modified"|"removed","doc":WireDoc,"oldIndex":<n>,"newIndex":<n>}]}`; document subscriptions also carry `"doc":WireDoc|null` with the full current state.

A snapshot's `version` is the subscription's resume cursor: the snapshot reflects every change up to that position of the change feed, and each later snapshot of the subscription has a higher `version`.
It is not the highest document version in the snapshot: a query snapshot can already show a write that committed ahead of a lower version still in flight, and that lower version arrives in a later snapshot.
A `sub` has no success reply: its first `snap` is the acknowledgement.
A failed or later broken subscription gets a failure `res` with the subscription id and is removed.

`WireDoc` is `{"path","data","version","createTime","updateTime"}` with `data` in the stored encoding and the two times as timestamp tags.
Error codes are Firestore's `FirestoreError.code` strings (`permission-denied`, `not-found`, `already-exists`, `failed-precondition`, `invalid-argument`, `resource-exhausted`, `aborted`, `unavailable`, `internal`, ...), so existing `catch` blocks keep working.

## REST API

For trusted servers only (`@cinderdb/rest` `createDocstoreHandler`, client `RemoteDocStore`).
There is no policy on this path: every request must carry a server key as `x-docstore-key: <key>` or `authorization: Bearer <key>` (at least 32 characters, compared in constant time).
The server may accept several keys at once, so keys can be rotated without downtime.
Keep it on a private network or behind your own TLS proxy.

| Request | Body | Answer |
|---|---|---|
| `GET /docstore/v1/doc?path=<docPath>&database=<db>` | | `{ ok, doc }` |
| `POST /docstore/v1/query` | `{ database?, spec }` or `{ database?, parent?, structuredQuery }` | `{ ok, docs }` |
| `POST /docstore/v1/count` | `{ database?, spec }` | `{ ok, count }` |
| `POST /docstore/v1/commit` | `{ database?, ops: WriteOp[], returnDocs? }` | `{ ok, version, results?, commitTime?, docs? }` |
| `POST /docstore/v1/batchGet` | `{ database?, paths }` | `{ ok, docs }` (in order, null for missing) |
| `POST /docstore/v1/listCollectionIds` | `{ database?, path }` | `{ ok, ids }` |
| `POST /docstore/v1/listDocumentIds` | `{ database?, path }` | `{ ok, ids }` |

`structuredQuery` is the body of Firestore's REST `runQuery`, translated to a `QuerySpec`.
Commit ops may carry `precondition: { exists?, lastUpdateTime? }` (update, delete) and `ifVersion: <n>` (any op; 0 means the document must not exist).
Document paths have an even number of non-empty segments; `.` and `..` segments are refused.
Bodies are limited to 32 MiB, chunked or not.
Errors are `{ ok: false, code, message }` with an HTTP status that matches the code (400, 401, 403, 404, 409, 429, 500, 501, 503, 504).
Unexpected errors are reported as `internal` without details.
