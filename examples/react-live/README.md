# React example: a live guestbook

A page that lists the latest 20 messages with `useCollection` and adds new ones with `addDoc`.
Open it in two windows: a message sent in one appears in the other straight away.

It shows the whole browser path:

- [`app.tsx`](app.tsx): browser code written against `@cinderdb/web` and `@cinderdb/react`, with the same calls you would make with `firebase/firestore` and `react-firebase-hooks/firestore`.
- [`policy.ts`](policy.ts): who may read and write, as TypeScript rules for `@cinderdb/policy`.
- [`cinder.config.ts`](cinder.config.ts): the config for `cinder`, which runs the WebSocket gateway on `/docstore/ws` and checks every request against those rules.
- [`server.ts`](server.ts): a small static server for the page.

## Run it

You need [Bun](https://bun.sh) 1.4 or later and PostgreSQL 14 or later.

```sh
# from the repository root
bun install
docker compose -f examples/docker-compose.yml up -d postgres
cd examples/react-live
export CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder

bun run migrate     # creates the schema and the change feed, then exits
bun run serve       # cinder on http://127.0.0.1:7101
```

In a second terminal, from `examples/react-live`:

```sh
bun run start       # the page on http://localhost:3000
```

Then open <http://localhost:3000>.
Set `PORT` to serve the page on another port, and `GATEWAY_URL` if the server is not on `ws://localhost:7101/docstore/ws`.
`bun run migrate` and `bun run serve` run `packages/cli/src/bin.ts` (`cinder db migrate`, `cinder serve`), which is the `cinder` command before the packages are published.

Or start the database, the server and the page together with `docker compose -f examples/docker-compose.yml up`.

## Not for production as is

There is no sign-in.
Each browser makes up a random guest id, and the `authenticate` function in `cinder.config.ts` trusts it, so that the example runs without an auth server.
The rules then only let each guest add messages under their own id.

In a real app, leave `authenticate` out of the config and set `CINDER_AUTH_JWKS_URL`, `CINDER_AUTH_ISSUER` and `CINDER_AUTH_AUDIENCE`, so the server verifies real ID tokens (see [docs/auth.md](../../docs/auth.md)); the browser then sends the signed-in user's token instead of a guest id.
The policy engine refuses every browser write from a session without a uid, which is why the example needs some identity at all.
Set `CINDER_ALLOWED_ORIGINS` to your page's origin, so other sites cannot open sockets to your server.

The page server bundles the app on start, which is fine for a demo; build your app with your usual bundler instead.
