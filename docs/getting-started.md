# Getting started

This guide takes you from an empty machine to a server script and a browser page that both read and write the same live data, with `cinder` between the browser and Postgres.
It takes about ten minutes.

## What you need

- [Bun](https://bun.sh) 1.4 or later (tested with 1.4.4).
  The built packages also run on Node 20.19 or later (tested on Node 22), but until they are published, running from source is easiest with Bun.
- PostgreSQL 14 or later (tested with 14.17).
  No extensions are needed.
- Optional: Docker, if you want the bundled `docker-compose.yml` to start Postgres for you.

## 1. Get the code

The packages are not published to npm yet, so you run them from the repository (to use them from an app of your own, see [below](#using-cinder-from-your-own-app)):

```sh
git clone https://github.com/Moe03/cinder.git cinder
cd cinder
bun install
```

`bun install` may say it blocked two postinstall scripts (`protobufjs` and `@firebase/util`); nothing in Cinder needs them.

## 2. Start Postgres

Create a database on a Postgres you already run, and tell Cinder where it is:

```sh
createdb cinder
export CINDER_DATABASE_URL=postgres://localhost:5432/cinder
```

Or, with Docker, start the bundled Postgres instead:

```sh
docker compose -f examples/docker-compose.yml up -d postgres
export CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder
```

Every Cinder setting is a `CINDER_*` environment variable.

Cinder stores everything in one schema of that database (`public` by default).
It creates its own table, indexes and SQL functions; it does not touch other tables.

## 3. Use it from the server

`@cinderdb/admin` has the shape of `firebase-admin/firestore`.
If you already have server code written for Firestore, the only change is the import.

```ts
import { FieldValue, ensureSchema, getFirestore } from "@cinderdb/admin";

const db = getFirestore();
await ensureSchema(db);

const tasks = db.collection("tasks");
await tasks.doc("docs").set({ title: "Write the docs", done: false, votes: 0 });
await tasks.doc("docs").update({ votes: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });

const snap = await tasks.where("done", "==", false).orderBy("title").limit(10).get();
for (const doc of snap.docs) console.log(doc.id, doc.data());
```

`ensureSchema()` is idempotent; call it at startup or from a deploy step.

Run the full tour in [`examples/node-admin`](../examples/node-admin):

```sh
cd examples/node-admin
bun index.ts
```

It prints the output of a live listener, a few queries, a count and a transaction.

### Passing a pool instead of an environment variable

```ts
import pg from "pg";
import { configureDocstore, getFirestore } from "@cinderdb/admin";

configureDocstore({ pool: new pg.Pool({ connectionString: process.env.MY_DATABASE_URL, max: 20 }) });
const db = getFirestore();
```

### Server-side listeners

`onSnapshot` works on the server, as in `firebase-admin`.
The first listener in a process opens one dedicated `LISTEN` connection to Postgres and shares it with every later listener.
That connection must go straight to Postgres, not through a PgBouncer pool in transaction mode.
See [architecture.md](architecture.md#the-change-feed) for how changes are delivered.

## 4. Use it from the browser

Browsers never talk to Postgres.
They connect over a WebSocket to `cinder` (from `@cinderdb/server`), which checks every read, query and write against your **policy** (from `@cinderdb/policy`).
The same process also serves the REST API for servers without database access, when you set `CINDER_SERVER_TOKEN`, and a health check on `/healthz`.

[`examples/react-live`](../examples/react-live) is a complete, small setup: a guestbook page with a live query.
Its [`cinder.config.ts`](../examples/react-live/cinder.config.ts) holds the rules and the server settings.

```sh
cd examples/react-live
bun run migrate     # cinder db migrate: creates the schema and the change feed, then exits
bun run serve       # cinder serve: listens on http://127.0.0.1:7101
```

In a second terminal, serve the page:

```sh
cd examples/react-live
bun run start
```

Open <http://localhost:3000> in two windows and post a message in one: it appears in both.

Until the packages are published, `bun run migrate` and `bun run serve` run `packages/cli/src/bin.ts`, which is the `cinder` command (`cinder db migrate`, `cinder serve [--config file]`).
The server reads its config from `--config`, else `CINDER_CONFIG`, else `./cinder.config.ts`, and binds to `127.0.0.1` unless you set `HOST`.
Run `cinder db migrate` once per deploy, before the servers start; [self-hosting.md](self-hosting.md) lists every setting.

The browser code reads like code written for `firebase/firestore` and `react-firebase-hooks`:

```tsx
import { addDoc, collection, configureDocstoreWeb, getFirestore, limit, orderBy, query, serverTimestamp } from "@cinderdb/web";
import { useCollection } from "@cinderdb/react";

configureDocstoreWeb({ url: "ws://localhost:7101/docstore/ws" });

const db = getFirestore();
const recent = query(collection(db, "messages"), orderBy("createdAt", "desc"), limit(20));

function Messages() {
  const [snap, loading, error] = useCollection(recent);
  // ...
}

await addDoc(collection(db, "messages"), { uid: myUid, text: "Hello", createdAt: serverTimestamp() });
```

`configureDocstoreWeb()` is the one call Firebase code does not have: it tells the client where the server is.

An app that already has a `firebase.ts` with `initializeApp()` can keep it and change only the imports.
`@cinderdb/web/app` takes the place of `firebase/app`, and the server URLs go into the config under `cinder`:

```ts
import { initializeApp } from "@cinderdb/web/app";
import { getFirestore } from "@cinderdb/web";
import { getAuth } from "@cinderdb/auth/web";
import { getStorage } from "@cinderdb/storage/web";

const app = initializeApp({
  ...firebaseConfig,
  cinder: {
    firestoreUrl: "ws://localhost:7101/docstore/ws",
    authUrl: "http://localhost:7201",
    storageUrl: "http://localhost:3000/storage",
  },
});
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);
```

`getFirestore(app)`, `getAuth(app)` and `getStorage(app)` then need no configure call, and the signed-in user's ID token reaches Firestore and Storage without extra wiring.
Each URL is optional, and the Firebase fields (`apiKey`, `projectId`, ...) are not used, except `storageBucket` as the default bucket.
Without an app, `getFirestore()` uses the default app and `configureDocstoreWeb()`; each app name keeps its own cache and session.
On the server, `@cinderdb/admin`'s `getFirestore()` needs no `initializeApp()`; it takes its connection from `CINDER_DATABASE_URL`.

### Rules

An existing `firestore.rules` file runs as it is through `@cinderdb/rules` ([rules.md](rules.md)).
You can also write each rule as a TypeScript function, which is what the guestbook example does:

```ts
// cinder.config.ts
import type { Rule } from "@cinderdb/policy";

const messages: Rule = {
  name: "messages",
  pattern: "messages/{messageId}",
  read: () => true,
  list: () => true,
  create: (r, after) => after.uid === r.v.uid && typeof after.text === "string" && after.text.length <= 280,
};

export default { rules: [messages] };
```

The server builds the policy from `rules` with `createPolicy()` and gives it a trusted reader, so rules can look up other documents.

A path no rule matches is denied, a missing hook denies, and a thrown error denies.
Browser writes also need a signed-in user: the policy engine refuses every write from a session without a uid.
The [architecture guide](architecture.md#the-policy-engine) covers `list` rules, hidden fields and secret fields.

### Signing in

The guestbook example trusts a random guest id that each browser makes up, through an `authenticate` function in its config, so that it runs without an auth server.
Do not copy that part.
In a real app, leave `authenticate` out and point the server at your token issuer:

```sh
export CINDER_AUTH_JWKS_URL=https://auth.example.com/api/auth/jwks
export CINDER_AUTH_ISSUER=https://auth.example.com
export CINDER_AUTH_AUDIENCE=my-app
export CINDER_ALLOWED_ORIGINS=https://app.example.com
```

The server then verifies each browser's ID token (from `@cinderdb/auth` or any OIDC provider) and passes `{ uid, claims }` to your policy.
A refreshed token is sent on the open socket, so the connection stays up when the token renews.
See [auth.md](auth.md).

## Using Cinder from your own app

Until the first npm release, your app uses the packages from a clone of this repository.
`bun add file:../cinder/packages/admin` does not work: the packages depend on each other with `workspace:*`, which only a workspace can resolve.
Make your app a Bun workspace root that includes the clone's packages instead.

1. Clone and build Cinder next to your app:

   ```sh
   git clone https://github.com/Moe03/cinder.git ../cinder
   cd ../cinder
   bun install
   bun scripts/build-all.ts    # builds dist/ for Node and the cinder-* commands
   cd -
   ```

2. In your app's `package.json`, list the clone's packages as workspaces and depend on the ones you use:

   ```json
   {
     "workspaces": ["../cinder/packages/*"],
     "dependencies": {
       "@cinderdb/admin": "workspace:*",
       "@cinderdb/server": "workspace:*",
       "@cinderdb/web": "workspace:*",
       "@cinderdb/react": "workspace:*"
     }
   }
   ```

3. Run `bun install` in your app.
   Imports such as `@cinderdb/admin` now resolve, under Bun from the TypeScript sources and under Node from the built `dist/`.
   The commands are linked too: `bunx cinder --config cinder.config.ts`.

If your app uses `@cinderdb/react`, give it React 19, the version the clone installs for its own tests, so the bundle holds one copy of React (two copies fail with "Invalid hook call").

Keep that clone for your app only.
`bun install` in your app rewrites the clone's `packages/*/node_modules` links, so run `bun install` in your app again after you pull or reinstall inside the clone.
After the first release, `npm install @cinderdb/admin @cinderdb/server` (and so on) replaces all of this, and the commands become plain `npx cinder`, `npx cinder-backfill` and so on.

## 5. Next steps

- Already on Firestore? Read [the migration guide](migration-guide.md) before anything else.
- Read [compatibility.md](compatibility.md) to see whether every API you use is covered.
- Create the indexes your queries need: see [architecture.md](architecture.md#indexes).
- Run it on a server: [self-hosting.md](self-hosting.md).
