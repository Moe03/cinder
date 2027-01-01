# Realtime Database

`@cinderdb/database` is a Firebase Realtime Database server stored in PostgreSQL.
It speaks the protocols of the official SDKs, so `firebase/database`, `firebase-admin` and plain REST clients connect unmodified, the same way they reach the Firebase Database emulator.

- [What it serves](#what-it-serves)
- [Running it](#running-it)
- [Connecting the SDKs](#connecting-the-sdks)
- [Security rules](#security-rules)
- [How it stores data](#how-it-stores-data)
- [Several processes](#several-processes)
- [Known limits](#known-limits)
- [Tests and conformance](#tests-and-conformance)

## What it serves

One HTTP port serves all of these:

- The realtime protocol (version 5) over WebSocket on `/.ws`: listen and unlisten with queries, `get`, `set`, `update`, transactions (compare by hash), `onDisconnect` (`set`, `update`, `remove`, `cancel`), auth and unauth, server values, and tagged query updates.
- The long-polling fallback of the browser SDK on `/.lp` (the JSONP transport it uses when WebSockets fail), with the upgrade of a long-poll session to a WebSocket.
- The REST API on `/<path>.json`: `GET`, `PUT`, `POST` (push ids), `PATCH`, `DELETE`, `shallow`, `orderBy` with `limitToFirst`, `limitToLast`, `startAt`, `startAfter`, `endAt`, `endBefore` and `equalTo`, `format=export`, `print=pretty` and `print=silent`, `X-Firebase-ETag` and `if-match` conditional writes, and server values (`{".sv": "timestamp"}`, `{".sv": {"increment": n}}`).
- Streaming over REST (`Accept: text/event-stream`) with `put`, `patch`, `keep-alive` and `cancel` events.
- The rules endpoint `/.settings/rules.json` (`GET` and `PUT`, admin only).

Namespaces (the `<ns>` of `https://<ns>.firebaseio.com`) come from `?ns=`, else from the first label of the `Host` header, else the default namespace.
Each namespace has its own data, its own rules and its own change log.

## Running it

### With `cinder serve`

The `database` role runs it next to the other roles, on a port of its own:

```sh
export CINDER_DATABASE_PORT=9000                          # setting it also adds database to --roles all
export CINDER_DATABASE_NAMESPACES=my-app                  # the namespaces served; the first is the default
export CINDER_DATABASE_ADMIN_TOKEN=<32+ random characters> # trusted servers skip the rules with it
cinder serve --roles all                                  # or --roles gateway,database
```

User ID tokens are verified the same way as for the gateway: the auth role in the same process, `CINDER_AUTH_JWKS_URL`, or `authenticate` in the config.
In the config file the same settings live under `database` (`port`, `namespaces`, `adminTokens`, `emulatorMode`, `defaultRules`, `schema`, `options`).

For local development only, `CINDER_DATABASE_EMULATOR=1` (refused with `NODE_ENV=production`) behaves like the Firebase emulator: any namespace is served, `owner` (what firebase-admin sends to an emulator) is an admin token, the unsigned mock tokens of `connectDatabaseEmulator` are accepted, and namespaces without stored rules are open.
Never turn it on for a server other people can reach.

### As a library

```ts
import pg from "pg";
import { createDatabaseServer } from "@cinderdb/database";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const server = createDatabaseServer({
  pool,
  listenUrl: process.env.DATABASE_URL!, // a direct connection for LISTEN, not a transaction pooler
  namespaces: ["my-app"],
  authenticate: async (idToken) => verify(idToken), // { uid, claims, expiresAt } or null
  adminTokens: [process.env.DATABASE_ADMIN_TOKEN!],
});
await server.listen(9000, "0.0.0.0");
```

`handleHttp` and `handleUpgrade` mount it on an existing HTTP server instead.
`createDatabaseServer` creates its tables on start (`rtdb_meta`, `rtdb_nodes`, `rtdb_log`, `rtdb_owners`, `rtdb_ondisconnect`, in `schema` if given).

## Connecting the SDKs

Web and Node, during development:

```ts
import { connectDatabaseEmulator, getDatabase } from "firebase/database";

const db = getDatabase(app);
connectDatabaseEmulator(db, "localhost", 9000);
```

In production, put the server behind TLS on a host whose first label is the namespace (for example `my-app.db.example.com`) and set `databaseURL: "https://my-app.db.example.com"`.

firebase-admin:

```sh
export FIREBASE_DATABASE_EMULATOR_HOST=localhost:9000   # admin calls send "owner": needs emulator mode
```

For firebase-admin against a production server, give it the admin token as its access token (a credential whose `getAccessToken()` returns the token).

REST:

```sh
curl "https://my-app.db.example.com/users/ada.json?auth=$ID_TOKEN"
curl -X PATCH -d '{"age": 37}' "https://my-app.db.example.com/users/ada.json?access_token=$ADMIN_TOKEN"
```

`?auth=`, `?access_token=` and `Authorization: Bearer` are all accepted.

## Security rules

Rules are the Realtime Database rules language, set per namespace with `PUT /.settings/rules.json` (admin) or `engine.setRules(ns, text)`:

```json
{
  "rules": {
    "users": {
      "$uid": {
        ".read": "auth != null && auth.uid === $uid",
        ".write": "auth != null && auth.uid === $uid",
        ".validate": "newData.hasChildren(['name'])",
        "age": { ".validate": "newData.isNumber() && newData.val() >= 0" }
      }
    },
    "posts": { ".read": true, ".indexOn": ["author", ".value"] }
  }
}
```

- `.read` and `.write` cascade: access granted at a node holds for everything below it.
- `.validate` runs on every node a write changes and on its ancestors, and is skipped for deletes.
- Named keys win over a `$wildcard` at the same level, and wildcards are available as variables below it.
- Expressions have `auth` (`uid`, `provider`, `token`), `root`, `data`, `newData`, `now`, `$` variables and `query` (`orderByKey`, `orderByChild`, `orderByValue`, `orderByPriority`, `startAt`, `endAt`, `equalTo`, `limitToFirst`, `limitToLast`).
- Snapshot methods: `val`, `child`, `parent`, `hasChild`, `hasChildren`, `exists`, `getPriority`, `isNumber`, `isString`, `isBoolean`, and string methods: `length`, `contains`, `beginsWith`, `endsWith`, `replace`, `toLowerCase`, `toUpperCase`, `matches` with regular expressions.
- An expression that fails to evaluate (for example `auth.uid` with no auth) counts as false.
- Comments (`//` and `/* */`) are allowed in the rules text.
- `.indexOn` is required for `orderByChild` and `orderByValue` over REST, as on Firebase; over the WebSocket an unindexed query works and the SDK logs its usual warning.

When the rules change, open listens are checked again and the ones no longer allowed are revoked (the SDK's `cancel` callback fires), in every process.

Without stored rules a namespace uses `defaultRules`: locked (no access but admin) unless set to `"open"`; emulator mode defaults to open.

## How it stores data

Every leaf is a row of `rtdb_nodes` (`ns`, `path`, `value`), with paths in "C" collation so a subtree is one index range.
Priorities are rows at `<path>/.priority`.
A write takes a row lock on the namespace in `rtdb_meta`, applies its leaves, appends one entry to `rtdb_log` with the next version and notifies the other processes, in one transaction.
So writes to one namespace are serialized and versions have no gaps; writes to different namespaces do not wait on each other.
Transactions compare the hash of the current value inside that lock, so two writers on two processes never both win.

## Several processes

Any number of processes can serve the same database, like Cinder's realtime gateway:

- Each process follows the change log with one `LISTEN` connection and catch-up reads, so a listener on one process sees writes made through any other, in version order.
- A listen starts from a snapshot read at a known version, so no change between the read and the subscription is lost or seen twice.
- A write is acknowledged only after the writer's own process has applied it to its listeners, as the SDKs expect.
- `onDisconnect` operations are stored in Postgres with an owner heartbeat; when a process dies, another runs its operations once its heartbeat is stale (by default after 60 seconds).
- The log is pruned after `logRetentionMs` (default 10 minutes); a process that falls further behind resynchronizes its listens from a fresh read.

Long-poll sessions live in the process that started them: behind a load balancer, keep `/.lp` requests sticky (by client address or the `id` parameter).
WebSockets need no stickiness.

## Known limits

- Firebase's hosted features that are not part of the protocol are not served: database backups, usage metrics, the profiler and multiple database instances under one project console.
- App Check tokens are accepted and ignored.
- The `auth.token` claims are the claims your `authenticate` returns; Firebase's `firebase.identities` and `sign_in_provider` exist only if your tokens carry them.
- A WebSocket message is at most `maxMessageBytes` (default 16 MB); keys are limited to 768 bytes and depth to 32 levels, as on Firebase.

## Tests and conformance

`bun test` in `packages/database` runs the value model (ordering and hashes against the SDK's own algorithm), the query engine, the rules parser and evaluator, and end-to-end tests of the official SDK against two server instances sharing one database (cross-process listens, transactions, presence, the crash path of `onDisconnect`, long polling and its upgrade, REST and rules).

`bun packages/conformance/database/run-database.ts` runs the official suites unmodified against a Cinder server: the database tests of `firebase/firebase-js-sdk` (`packages/database` and `packages/database-compat`, Node and browser) and the database integration tests of `firebase/firebase-admin-node`.
It writes `packages/conformance/results/database.json`.
