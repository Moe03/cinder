# FAQ

## Is Cinder a Firestore server?

Both, depending on how you connect.
Cinder's own JavaScript packages have the same API shape as the Firebase SDKs, backed by PostgreSQL: your code changes its imports, not its calls.
The wire role of `cinder serve` also speaks Google's protocols (Firestore gRPC and REST v1, the Identity Toolkit and Firebase Storage REST), so the official SDKs connect by endpoint, the way they reach the emulators; see [wire.md](wire.md).

## Can I use it from iOS, Android, Flutter, Python or Go?

Partly.
Through the wire role, the Google Cloud client libraries connect with `FIRESTORE_EMULATOR_HOST` or a custom endpoint; the Python client is tested, Go and Java are not.
Native iOS, Android and Flutter SDKs speak the same gRPC protocol, but none of them is tested yet, so treat them as unverified.
Cinder's own packages are JavaScript and TypeScript, on the server (Node 20.19 or later, or Bun 1.4 or later; tested on Node 22) and in the browser.
If you need tested native mobile support today, see the projects in [comparison.md](comparison.md).

## Can I keep my `firestore.rules` file?

Yes.
`@cinderdb/rules` runs `firestore.rules` and `storage.rules` as they are, with the semantics of Firebase's rules engine, checked case by case against the Firebase emulators.
`cinder-rules check` (and the rules step of `cinder migrate`) reports anything a file uses that Cinder cannot run, such as conditions on an upload's MD5 hash, before you switch.
You can also write rules as TypeScript functions with `@cinderdb/policy`, next to or instead of a rules file; see [rules.md](rules.md).

## Do I have to change my data model?

No.
Paths, collections, subcollections, document ids, field types and query semantics stay the same.
`firestore.indexes.json` is read in its own format.

## Is it production ready?

It has run a production product since we moved that product off Firestore, under real traffic.
The public packages are new, though: version 0.1, not yet published to npm (see [getting started](getting-started.md#using-cinder-from-your-own-app) for using them from your app today), with the public API still settling.
Read [compatibility.md](compatibility.md), run the [parity tests](../packages/parity-tests), and try it on a copy of your data first.

## How fast is it?

In the load test of our production setup on 2026-12-09, one 16-core server held 6,272 connections, 9,112 live subscriptions, 8,346 reads per second and 899 writes per second for ten minutes.
A laptop rerun of the same mix is in [packages/bench/RESULTS.md](../packages/bench/RESULTS.md).
Most single-document reads and writes are one SQL statement.
Write throughput depends mostly on how many indexes you have, since they all live on one table.
See [self-hosting.md](self-hosting.md#sizing).

## Can listeners miss a change?

They are designed not to, and this is the part we tested hardest.
The change feed reads by version with an exact watermark, so a transaction that commits late is never skipped, and notifications are only a wake-up, so a lost one only delays delivery.
[architecture.md](architecture.md#the-change-feed) explains the mechanism.

## Can I run several server processes on one database?

Yes.
Each process runs its own change feed; there is no leader.
Browser sessions resume fastest when a client reconnects to the same process, but reconnecting elsewhere is also correct.

## Do Cloud Functions work?

Yes: `@cinderdb/functions` loads an existing `functions/` folder unchanged and runs HTTPS, callable, Firestore, auth, blocking (`beforeUserCreated`, `beforeUserSignedIn`), storage and scheduled functions, v1 and v2.
`cinder serve --roles functions` hosts them next to the other roles.
Pub/Sub, Cloud Tasks, Realtime Database, Remote Config, Analytics and Eventarc triggers are not supported; see [functions.md](functions.md).

## Can I query the data with SQL?

Yes, it is a normal Postgres table: `select data from docstore_docs where parent = 'users' and data->>'country' = 'NZ'`.
Read freely.
Write through the Cinder APIs, though, so that versions, transforms and the change feed stay consistent.

## How do I move an existing app?

Run `cinder migrate init` in its folder and follow [migrate.md](migrate.md): it rehearses the whole move on the Firebase emulators, then copies data, users with their passwords, files, indexes and rules, rewrites the imports, and switches traffic with dual writes and shadow reads, with rollback at every step.
[migration-guide.md](migration-guide.md) explains what happens underneath if you would rather drive the pieces yourself.

## Does it cost anything?

The software is free under the Apache License 2.0.
You pay for the Postgres server and whatever hosts your app.

## Who makes it?

Cinder is built by [Convocore](https://convocore.ai), which moved its own product off Firestore with it.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.

## Why is it called Cinder?

It carries your documents from one side to the other, and keeps running while it does.
