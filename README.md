# Cinder

Cinder is an open source, self-hosted replacement for Firebase on PostgreSQL, and a toolkit for moving a live Firebase app onto it without downtime.
It covers Firestore (with realtime listeners and an offline browser cache), the Realtime Database, Auth, Storage, Cloud Functions, security rules and an admin console, with the same JavaScript APIs your app already calls.

Your code keeps its shape: `getFirestore()`, `collection()`, `where()`, `onSnapshot()`, `runTransaction()`, `signInWithPopup()`, `uploadBytesResumable()`, `onCall()` and the rest.
Only the package they come from changes, and `cinder-codemod` changes that for you.

> Cinder is an independent open source project built by [Convocore](https://convocore.ai).
> It is not affiliated with, endorsed by or sponsored by Google.
> Firebase and Cloud Firestore are trademarks of Google LLC.

**Status: 0.1, pre-release.** The packages are not on npm yet: run them from this repository, or from a clone next to your app (see [Using it from your own app](#using-it-from-your-own-app)).

## What you get

- **Firestore on Postgres**: reads, writes, queries with every operator, transactions, aggregations (count, sum, average), data bundles, vector search, TTL policies and `firestore.indexes.json`, checked against Google's Firestore emulator by 62 parity scenarios.
- **Realtime and offline in the browser**: live queries over a WebSocket gateway, latency compensation, an IndexedDB cache and a queue of pending writes, compared with the real Firebase SDK in tests.
- **Realtime Database**: the official `firebase/database` and `firebase-admin` SDKs and the REST API on Postgres, with Realtime Database rules ([docs/database.md](docs/database.md)).
- **Your rules files, as they are**: `firestore.rules` and `storage.rules` run on Cinder, diffed case by case against the Firebase emulators; `cinder-rules check` tells you before you switch if anything cannot run.
- **Auth**: email and password, email link, anonymous, Google, GitHub, any OIDC provider, phone (bring your own SMS sender), TOTP and SMS second factors, account linking, session cookies, and bulk admin with Firebase scrypt import, so users keep their passwords.
- **Storage**: resumable chunked uploads with pause, resume and cancel, generations and preconditions, signed URLs, on local disk, S3-compatible services or Bunny.
- **Cloud Functions**: your existing `functions/` folder runs unchanged: HTTPS, callable, Firestore, auth, blocking, storage and scheduled functions, v1 and v2.
- **The v8 API too**: `firebase.firestore()`, `firebase.auth()` and `firebase.storage()` through `@cinderdb/compat`, sharing one instance with the modular API so an app can move screen by screen.
- **The official SDKs by endpoint**: the wire role serves Firestore gRPC, WebChannel and REST v1, the Identity Toolkit, Firebase Storage REST and the Cloud Storage JSON API, so `firebase-admin` (Firestore, Auth and Storage), the `firebase` web SDK in the browser (with live listeners and offline persistence) and in Node, `firebase/firestore/lite` and the Google Cloud client libraries connect unmodified, the way they reach the emulators, under the same rules ([docs/wire.md](docs/wire.md)).
  Anonymous, phone, Google (ID token) and two-factor sign-in work through `firebase/auth`'s own API.
- **One server, one command**: `cinder serve --roles all` runs the gateway, REST API, auth, storage, functions, TTL sweeper and the admin console on one port (and the wire role on a second one), with Prometheus metrics; a Dockerfile, a compose stack and a Helm chart are in [`deploy/`](deploy), all **untested** so far: the image has never been built with Docker.
- **Your emulator tests**: `cinder emulators:exec "npm test"` reads your `firebase.json` and serves Firestore, Auth, Storage, Functions and the Realtime Database, so suites written with `@firebase/rules-unit-testing` run unchanged ([docs/emulators.md](docs/emulators.md)).
- **The move itself**: `cinder migrate` takes a Firebase project to Cinder in one resumable flow (data, users with passwords, files, indexes, rules, imports), rehearsed end to end on the emulators, with verify, cutover and rollback.

![The admin console's data browser](docs/images/console-data.png)

## Why Cinder

Several projects replace Firebase; [docs/comparison.md](docs/comparison.md) compares them in detail and tries to be fair.
In short:

- **Supabase** is a larger, relational platform; moving to it means exporting your data into tables once and rewriting the data layer against its API.
  Cinder keeps the document model and the Firebase APIs, and moves the data while the app keeps running.
- **Aruma** runs Google's official SDKs, including native mobile ones, which Cinder serves over the same gRPC protocol but has not tested.
  It documents one server process, no data migration tool and no Firebase password import; Cinder runs many server processes on one database, imports users with their scrypt hashes, and moves live traffic with dual writes, shadow reads and a kill switch.
- **Kor** speaks Firestore's wire protocol for server SDKs and calls itself an early alpha; Auth and Storage are out of its scope.
- **Postbase** offers Firebase-like imports on Postgres for new apps, with per-table JavaScript rules rather than `firestore.rules`, and no migration from Firebase.

Cinder's own limits are just as real: its complete path replaces the SDKs at the import level, for JavaScript and TypeScript apps.
The wire role lets the official SDKs connect by endpoint, including the browser build of `firebase/firestore`, but native iOS, Android and Flutter apps are untested, and `firebase-admin`'s `verifyIdToken` cannot check a real server's tokens (use `@cinderdb/auth/admin`).
There are no point-in-time reads, no multi-tenancy and no SAML.
Cinder does not replace all of Firebase: Cloud Messaging, In-App Messaging, Installations, Remote Config, A/B Testing, App Check, Analytics, Crashlytics, Performance Monitoring, Hosting, App Hosting, Data Connect, AI Logic, ML, Extensions, App Distribution, Test Lab and Dynamic Links have no counterpart here ([the full list of limits](docs/compatibility.md#what-cinder-does-not-replace)).

It was built to move our own product off Firestore: about 192 server files and 124 browser files using the Firebase SDKs.
It has served that product's production traffic since the cutover, and before it, on 2026-12-09, a load test of the production setup on one 16-core server held 6,272 WebSocket connections, 9,112 live subscriptions, 8,346 reads and 899 writes per second for 10 minutes.
A rerun of the same traffic mix on a laptop is in [packages/bench/RESULTS.md](packages/bench/RESULTS.md).

![Migration status in the console](docs/images/console-migration.png)

## Quick start

You need [Bun](https://bun.sh) 1.4 or later and PostgreSQL 14 or later (tested with Bun 1.4.4 and PostgreSQL 14.17).

```sh
git clone https://github.com/Moe03/cinder.git
cd cinder
bun install
createdb cinder
export CINDER_DATABASE_URL=postgres://localhost:5432/cinder
```

Or start everything (Postgres, Cinder with every role and a React guestbook) with Docker: `docker compose -f deploy/compose.yml up --build`.
This path is **untested**: the image has never been built with Docker, so expect to fix something, and please open an issue if you do.

Use it on the server as you would use `firebase-admin/firestore` (save this as `try.ts` at the repository root and run `bun try.ts`):

```ts
import { FieldValue, ensureSchema, getFirestore } from "@cinderdb/admin";

const db = getFirestore();
await ensureSchema(db); // creates the table, indexes and SQL helpers; safe on every start

await db.collection("tasks").doc("docs").set({ title: "Write the docs", done: false, votes: 0 });
await db.collection("tasks").doc("docs").update({ votes: FieldValue.increment(1) });

const open = await db.collection("tasks").where("done", "==", false).orderBy("title").get();
console.log(open.docs.map((d) => d.data()));
```

Browsers do not talk to Postgres: they connect to `cinder`, which checks every request against your rules.
Put the rules in a `cinder.config.ts` at the repository root (a `firestore.rules` file works too, through [`@cinderdb/rules`](docs/rules.md)):

```ts
import type { Rule } from "@cinderdb/policy";

const messages: Rule = {
  name: "messages",
  pattern: "messages/{messageId}",
  read: () => true,
  list: () => true,
  create: (r, after) => after.uid === r.v.uid && typeof after.text === "string",
};

export default { rules: [messages] };
```

The server has to verify who each browser is, so serve the auth role next to the gateway (or point it at your own token issuer, see [docs/auth.md](docs/auth.md)), then create the schema and serve:

```sh
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)    # signs the auth role's tokens; keep it stable
bun packages/cli/src/bin.ts db migrate --roles gateway,auth --config cinder.config.ts
bun packages/cli/src/bin.ts serve --roles gateway,auth --config cinder.config.ts   # http://127.0.0.1:7101
```

Once the packages are published this is the `cinder` command (`cinder db migrate`, `cinder serve --roles all`); see [docs/self-hosting.md](docs/self-hosting.md) and [docs/ops.md](docs/ops.md).

In the browser, an existing `firebase.ts` keeps its shape: import `initializeApp` from `@cinderdb/web/app` instead of `firebase/app`, and add the server URLs:

```ts
import { initializeApp } from "@cinderdb/web/app";
import { getFirestore } from "@cinderdb/web";
import { getAuth } from "@cinderdb/auth/web";

const app = initializeApp({ ...firebaseConfig, cinder: { firestoreUrl: "ws://127.0.0.1:7101/docstore/ws", authUrl: "http://127.0.0.1:7101" } });
export const db = getFirestore(app);
export const auth = getAuth(app); // its ID token reaches this app's Firestore, Storage and Functions without extra wiring
```

Moving an existing Firebase app instead?
Start with `cinder migrate init` in its folder; [docs/migrate.md](docs/migrate.md) is the guided path, from a rehearsal on the emulators to the live cutover.

Runnable examples live in [`examples/`](examples):

- [`node-admin`](examples/node-admin): the server API, from writes to transactions and a live listener.
- [`react-live`](examples/react-live): a React guestbook with a live query, on `cinder` with an access policy.
- [`migrate-demo`](examples/migrate-demo): a `firebase-admin` app moved off the Firestore emulator under load, step by step.

![Users in the console](docs/images/console-users.png)

### Using it from your own app

Until the packages are on npm, `bun add file:../cinder/packages/admin` does not work, because the packages depend on each other with `workspace:*`.
Instead, clone this repository next to your app, build it once, and make your app a workspace root that includes its packages:

```sh
git clone https://github.com/Moe03/cinder.git ../cinder
(cd ../cinder && bun install && bun scripts/build-all.ts)
```

```json
{
  "workspaces": ["../cinder/packages/*"],
  "dependencies": { "@cinderdb/admin": "workspace:*", "@cinderdb/server": "workspace:*", "@cinderdb/cli": "workspace:*" }
}
```

Then run `bun install` in your app.
The [getting started guide](docs/getting-started.md#using-cinder-from-your-own-app) has the details.

## What is in the box

| Package | What it does |
|---|---|
| [`@cinderdb/core`](packages/core) | The document engine: paths, value encoding, queries, aggregations, transactions, indexes and TTL on one Postgres table |
| [`@cinderdb/admin`](packages/admin) | Server API shaped like `firebase-admin/firestore`, including `onSnapshot`, bundles, `explain()` and `getPartitions()` |
| [`@cinderdb/realtime`](packages/realtime) | Change feed, live queries and the WebSocket gateway for browsers |
| [`@cinderdb/web`](packages/web) | Browser API shaped like the modular `firebase/firestore` SDK, with an IndexedDB cache, a pending-write queue and `initializeApp()` (`@cinderdb/web/app`) |
| [`@cinderdb/compat`](packages/compat) | The namespaced v8 API (`firebase/compat/*`) for Firestore, Auth and Storage |
| [`@cinderdb/react`](packages/react) | Hooks shaped like `react-firebase-hooks/firestore` |
| [`@cinderdb/rules`](packages/rules) | Runs `firestore.rules` and `storage.rules`; `cinder-rules check`; a `@firebase/rules-unit-testing`-shaped helper |
| [`@cinderdb/policy`](packages/policy) | Deny-by-default access rules written in TypeScript, the engine the gateway calls |
| [`@cinderdb/auth`](packages/auth) | Auth server and clients shaped like Firebase Auth, on Better Auth and Postgres, with password-hash import |
| [`@cinderdb/storage`](packages/storage) | Object storage shaped like Cloud Storage and `firebase/storage`, on S3-compatible storage, Bunny or the local disk |
| [`@cinderdb/functions`](packages/functions) | Runs a Cloud Functions folder unchanged, and `httpsCallable` for the browser |
| [`@cinderdb/triggers`](packages/triggers) | Document triggers, schedules and the events outbox behind the functions host |
| [`@cinderdb/rest`](packages/rest) | HTTP API and a remote client, for servers that cannot reach Postgres directly |
| [`@cinderdb/database`](packages/database) | A Realtime Database server: the `firebase/database` protocol, the REST API and its rules |
| [`@cinderdb/wire`](docs/wire.md) | Google's own protocols (Firestore gRPC and REST v1, Identity Toolkit, Firebase Storage REST), so the official SDKs connect by endpoint |
| [`@cinderdb/server`](packages/server) | The server behind `cinder serve`: every role on one port, metrics, backup and restore |
| `@cinderdb/console` | The admin console the server serves on `/console` ([docs/ops.md](docs/ops.md)) |
| [`@cinderdb/cli`](packages/cli) | The `cinder` command: `cinder migrate` off Firebase, and the server commands |
| [`@cinderdb/codemod`](packages/codemod) | Rewrites Firebase imports to Cinder and reports what it could not convert, with file and line |
| [`@cinderdb/switch`](packages/switch) | Points existing `firebase-admin` imports at Cinder: dual write, shadow reads, per-collection switching and a kill switch |
| [`@cinderdb/backfill`](packages/backfill) | Loads a Firestore export or the live API into Postgres, then verifies the copy |
| [`@cinderdb/sync`](packages/sync) | Keeps Postgres in step with Firestore during a migration, and can replay changes back |
| [`parity-tests`](packages/parity-tests) | Runs the same scripts against Google's Firestore emulator and against Cinder, and diffs the results |
| [`@cinderdb/bench`](packages/bench) | Load tester and micro-benchmarks |

## Compatibility at a glance

| Area | State |
|---|---|
| Firestore reads, writes, queries, transactions, FieldValue, listeners | Supported; matches the emulator in the parity tests |
| Aggregations, bundles, vector search, TTL policies | Supported (server and browser) |
| `explain()`, `getPartitions()` | Partial; Postgres-backed, no emulator to compare with |
| Offline in the browser | IndexedDB cache and a queue of pending writes |
| `firestore.rules`, `storage.rules` | Run as they are; storage rules cannot see an upload's hashes |
| Auth | Most sign-in methods and the admin API; second factors on every sign-in; no multi-tenancy, SAML or provider config API; photo URLs must be public https |
| Realtime Database | Official SDKs, REST and rules; no triggers or data import |
| Storage | Supported, including resumable uploads; no object versioning |
| Cloud Functions | HTTPS, callable (streaming too), Firestore, auth, blocking, storage and scheduled; no Pub/Sub, Tasks or Realtime Database triggers |
| v8 namespaced API | Firestore, Auth and Storage |
| Official SDKs by endpoint (wire role) | `firebase-admin` (Firestore, Auth, Storage), the web SDK in the browser and in Node and `firebase/firestore/lite` match the emulators; the Python and Go clients are tested; native mobile SDKs are untested; no point-in-time reads |
| Document size | Up to 8 MiB (Firestore allows 1 MiB) |

The full list, with the test behind every supported row, is in [docs/compatibility.md](docs/compatibility.md).

## Documentation

The [documentation index](docs/README.md) lists every page.
The main ones:

- [Getting started](docs/getting-started.md) and [self-hosting](docs/self-hosting.md)
- [Move a Firebase app with `cinder migrate`](docs/migrate.md), and [what happens underneath](docs/migration-guide.md)
- [Compatibility](docs/compatibility.md) and [how Cinder compares](docs/comparison.md)
- [Security rules](docs/rules.md), [Auth](docs/auth.md), [Storage](docs/storage.md), [Functions](docs/functions.md)
- [Firestore beyond reads and writes](docs/firestore-surface.md), [the v8 API](docs/compat.md) and [the official SDKs by endpoint](docs/wire.md)
- [Operating Cinder](docs/ops.md): roles, Docker, Kubernetes, metrics, backups and the console
- [Architecture](docs/architecture.md), [protocol](docs/PROTOCOL.md) and the [FAQ](docs/faq.md)

## Checking our claims

Every compatibility claim is meant to be testable.
`bun scripts/test-all.ts` runs every package's tests, including the [parity tests](packages/parity-tests), which start their own Firestore emulator, run the same scenario scripts on it and on Cinder, and report every difference.
The rules, storage, compat and wire packages have their own differential suites against the Firebase emulators.
Google's own SDK test suites run against Cinder too, unmodified (`packages/conformance`): for example 1175 of 1185 Firestore tests of the Firebase web SDK in the browser, 297 of 303 Auth tests and 1183 of 1183 Realtime Database tests that run against an emulator pass.
[docs/compatibility.md](docs/compatibility.md#googles-own-test-suites) has every suite, with what fails and why.
The emulator is not identical to production Firestore, so treat a passing run as strong evidence, not proof.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md).
Please report security problems privately, as described in [SECURITY.md](SECURITY.md), and not in public issues.

## License

[Apache License 2.0](LICENSE).
