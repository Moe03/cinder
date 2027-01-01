# Examples

| Example | What it shows |
|---|---|
| [`node-admin`](node-admin) | The server API (`@cinderdb/admin`): writes, transforms, batches, queries, count, a transaction and a live listener |
| [`react-live`](react-live) | A React guestbook with a live query (`@cinderdb/web`, `@cinderdb/react`), on `cinder` with an access policy |
| [`migrate-demo`](migrate-demo) | A `firebase-admin` app moved from the Firestore emulator to Postgres under load, through every step of the [migration guide](../docs/migration-guide.md) |
| [`docker-compose.yml`](docker-compose.yml) | PostgreSQL, `cinder` and the guestbook page, for local development |

The first two run from this repository with Bun:

```sh
bun install                                            # at the repository root
docker compose -f examples/docker-compose.yml up -d postgres
export CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder

(cd examples/node-admin && bun index.ts)

cd examples/react-live
bun run migrate && bun run serve                       # cinder on :7101
bun run start                                          # in a second terminal; then open http://localhost:3000
```

Or run the database, the server and the guestbook together:

```sh
docker compose -f examples/docker-compose.yml up
```
