# Node example: the admin API

This script uses `@cinderdb/admin` the way you would use `firebase-admin/firestore`: writes, transforms, batches, queries, a count, a transaction and a live `onSnapshot` listener.
Everything is stored in one PostgreSQL database.

## Run it

You need [Bun](https://bun.sh) 1.4 or later and PostgreSQL 14 or later.

Start a database, for example with the compose file in [`../docker-compose.yml`](../docker-compose.yml):

```sh
docker compose -f ../docker-compose.yml up -d postgres
```

Then, from the repository root:

```sh
bun install
cd examples/node-admin
CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder bun index.ts
```

The first run creates the schema.
Each run empties the `tasks` collection first, so you can run it as often as you like.

## What to look at

- `getFirestore()` takes no credentials: the connection comes from `CINDER_DATABASE_URL`, or from `configureDocstore({ pool })` if you prefer to pass a `pg.Pool`.
- `onSnapshot` works on the server, as in `firebase-admin`.
  It is fed by the Postgres change feed described in [docs/architecture.md](../../docs/architecture.md).
- The same file would run against Cloud Firestore if you changed the import back to `firebase-admin/firestore` and initialised an app.
