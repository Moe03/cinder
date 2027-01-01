# @cinderdb/core

The storage engine under cinder: Firestore documents, values and queries on PostgreSQL.
Every other cinder package builds on it; most apps use it through `@cinderdb/admin` or `@cinderdb/server` instead of directly.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firestore is a trademark of Google LLC.

## What is in it

- `DocStore`: get, query, count, atomic commits with transforms (`increment`, `arrayUnion`, `serverTimestamp`, ...), optimistic `ifVersion` checks, idempotency keys and `expectVersions` (commit only if documents you depended on did not change).
- `schemaSql()` / `ensureSchema()`: one table per database, soft deletes, a global version sequence.
- `ensureDocstoreIndexes()`: builds Postgres indexes from your `firestore.indexes.json`, plus `extraIndexes` (`singleFieldIndex`, `collectionGroupIndex`).
- `compileQuery`, `matches`, `compareDocs`: one query model, evaluated in SQL and in memory with the same semantics.
- Value encoding with Firestore's type order (timestamps, references, bytes, geopoints, vectors, NaN).
- `@cinderdb/core/routing`: which server owns which database id, from env.
- `@cinderdb/core/testing`: throwaway local Postgres databases for tests (`createTestDb`, `pgGate`).

The storage format and query model are described in [docs/PROTOCOL.md](../../docs/PROTOCOL.md).

## Quick start

```ts
import pg from "pg";
import { DocStore } from "@cinderdb/core";

const pool = new pg.Pool({ connectionString: process.env.CINDER_DATABASE_URL });
const store = new DocStore(pool);
await store.ensureSchema();

await store.commit([{ op: "set", path: "posts/p1", data: { title: "Hello", published: true } }]);
const docs = await store.query({ parent: "posts", where: [{ field: "published", op: "==", value: true }], orderBy: [] });
```

## Environment

Each `CINDER_*` name also reads the older `DOCSTORE_*` name as a fallback.

| Variable | Meaning |
|---|---|
| `CINDER_LOCAL_DATABASES` | comma list of database ids this server owns (unset: all) |
| `CINDER_REMOTE_<DB>_URL`, `CINDER_REMOTE_<DB>_TOKEN` | REST origin and key of the server that owns `<DB>` (`(default)` is `DEFAULT`) |
| `CINDER_REMOTE_URL` | REST origin for every database (servers without Postgres) |
| `CINDER_DATABASES` | every database id in use, for `routingEnvProblems()` |
| `CINDER_TEST_PG` | admin connection to a local Postgres for tests (default `postgres://localhost:5432/postgres`) |

## Tests

```sh
bun test
```

Tests that need Postgres create and drop their own databases on a local server and are skipped when none is reachable.
They refuse non-local hosts.

## What does not work

- PostgreSQL only (tested on 14 and newer); `standard_conforming_strings` must stay on (the default).
- Documents may be up to 8 MiB, not 1 MiB as in Firestore: a write Firestore rejects as too large is accepted.
- A query that has no matching index still runs (as a scan), where Firestore would ask you to create an index.
  Build indexes for your hot queries with `ensureDocstoreIndexes()`.
- Field path segments that contain a backtick or a dot inside a quoted segment are rejected.
- No TTL policies, no point-in-time recovery API (use Postgres backups), no multi-region replication.
