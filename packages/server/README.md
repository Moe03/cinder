# @cinderdb/server

A standalone cinder server: the WebSocket gateway browsers use (`/docstore/ws`), the REST API trusted servers use (`/docstore/v1`) and a health check (`/healthz`), on one port over your PostgreSQL.
Run it as the `cinder` command or embed it with `createCinderServer()`.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firestore is a trademark of Google LLC.

## Quick start

1. Write your access rules (see `@cinderdb/policy`):

```ts
// cinder.config.ts
import { defineConfig } from "@cinderdb/server";
import type { Rule } from "@cinderdb/policy";

const rules: Rule[] = [
  { name: "posts", pattern: "posts/{id}", read: (r, d) => d?.published === true || d?.authorId === r.v.uid, create: (r, a) => a.authorId === r.v.uid },
];

export default defineConfig({ rules, indexesFile: "./firestore.indexes.json" });
```

2. Create the schema, then serve:

```sh
export CINDER_DATABASE_URL=postgres://app:secret@localhost:5432/app
export CINDER_AUTH_JWKS_URL=https://auth.example.com/api/auth/jwks     # @cinderdb/auth; an OIDC provider has its own URL
export CINDER_AUTH_ISSUER=https://auth.example.com
export CINDER_AUTH_AUDIENCE=my-app                                      # CINDER_AUTH_PROJECT_ID of the auth server
export CINDER_SERVER_TOKEN=$(openssl rand -hex 32)     # enables the REST API
cinder db migrate
cinder serve
```

The `cinder` command is the binary of `@cinderdb/cli`, which runs this package's server commands (`runServerCommand` from `@cinderdb/server/command`); install both.
`cinder serve --migrate` and `cinder --migrate` still work as aliases of `cinder db migrate`.
Until the packages are published, run `bunx cinder` from an app set up as in [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app), or `bun packages/cli/src/bin.ts` inside this repository.

3. Point browsers at `wss://<your host>/docstore/ws` with `@cinderdb/web`, and servers at `https://<your host>` with `@cinderdb/admin` (`CINDER_REMOTE_URL`).

Put your own TLS reverse proxy in front: the server binds to `127.0.0.1` unless you set `HOST`.

## Configuration

The config file (`--config <path>`, `CINDER_CONFIG`, or `./cinder.config.ts`) must export `rules`.
It may also export `authenticate(token, req)`, `databases`, `realtimeDatabase`, `indexesFile`, `extraIndexes`, `allowedOrigins`, `allowAnonymous` and `gateway` (limits and other gateway options).

| Variable | Meaning |
|---|---|
| `CINDER_DATABASE_URL` | Postgres for reads and writes (PgBouncer in transaction mode is fine) |
| `CINDER_LISTEN_URL` | direct Postgres connection for `LISTEN` and `--migrate` (default: `CINDER_DATABASE_URL`) |
| `CINDER_SERVER_TOKEN` | REST API key, at least 32 characters; comma-separate several to rotate; unset disables REST |
| `CINDER_AUTH_JWKS_URL` | verify browser tokens as JWTs against this JWKS, when the config has no `authenticate` |
| `CINDER_AUTH_ISSUER`, `CINDER_AUTH_AUDIENCE` | required `iss` and `aud` of those tokens; the server refuses to start without them |
| `CINDER_AUTH_ALGORITHMS` | accepted signature algorithms (default `EdDSA,ES256,RS256`) |
| `CINDER_AUTH_INSECURE_ANY_ISSUER=1` | local development only: start without issuer and audience |
| `CINDER_ALLOWED_ORIGINS` | comma list of browser origins allowed to connect (unset: any) |
| `CINDER_POOL_MAX` | pool size (default 30) |
| `HOST`, `PORT` | bind address (default `127.0.0.1`) and port (default 7101) |

Each `CINDER_*` name also reads its older `DOCSTORE_*` name.
Tokens from `@cinderdb/auth` or any OIDC provider work with the JWKS settings; a token's `exp` ends its socket session unless the client sends a fresh one.
Issuer and audience are required because a JWKS is often shared: Google's keys sign ID tokens for every Firebase project, so with only the JWKS URL anyone could mint a token for their own project with any uid.
For Firebase Auth tokens use `CINDER_AUTH_JWKS_URL=https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`, `CINDER_AUTH_ISSUER=https://securetoken.google.com/<project-id>` and `CINDER_AUTH_AUDIENCE=<project-id>`.

## Embedding

```ts
import pg from "pg";
import { createPolicy } from "@cinderdb/policy";
import { createCinderServer, migrate } from "@cinderdb/server";

const pool = new pg.Pool({ connectionString: process.env.CINDER_DATABASE_URL });
await migrate(pool);
const server = await createCinderServer({
  pool,
  listen: process.env.CINDER_LISTEN_URL!,
  serverKey: process.env.CINDER_SERVER_TOKEN,
  policy: (reader) => createPolicy({ rules, data: reader }),
  authenticate: async (token) => verify(token), // { uid, claims, expiresAt? } or null
});
await server.listen(7101);
```

`server.close()` closes sockets with 1012 so clients reconnect to another instance and resume.

## Tests

```sh
bun test
```

The end-to-end test migrates a throwaway local database, starts the server and uses it as a browser and as a REST client; it is skipped without a local Postgres.

## What does not work

- One process serves the WebSocket gateway for one database id (`realtimeDatabase`); the REST API serves all of `databases`.
- No built-in TLS, rate limiting by account, or admin UI: run it behind your own proxy.
- `--migrate` builds base indexes with plain `CREATE INDEX`, which blocks writers while it runs on a large table that lacks them; run it before traffic, or create those indexes yourself with `CONCURRENTLY`.
  Composite indexes from `indexesFile` are built concurrently.
- Rate limits and connection caps are per process, not shared across instances.
