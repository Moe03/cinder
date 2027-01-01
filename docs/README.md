# Cinder documentation

Every page, grouped by what you are doing.

## Start here

- [Getting started](getting-started.md): the first server, the first live query, and using Cinder from your own app.
- [Self-hosting](self-hosting.md): the `cinder` command, the config file and every setting.
- [FAQ](faq.md).

## Moving off Firebase

- [Move a Firebase app with one command](migrate.md): `cinder migrate`, from a rehearsal on the emulators to the live cutover and rollback.
- [Moving a live app off Firestore](migration-guide.md): what happens underneath (dual write, the live copy, shadow reads, the fence) when you drive the pieces yourself.
- [Compatibility](compatibility.md): what is supported, partial, different or missing, with the test behind every supported row.
- [How Cinder compares](comparison.md) with Supabase, PocketBase, Appwrite, Aruma, Kor and Postbase.

## The services

- [Firestore beyond reads and writes](firestore-surface.md): aggregations, bundles, explain, partitions, vector search and TTL policies.
- [Security rules](rules.md): `firestore.rules` and `storage.rules` on Cinder, `cinder-rules check`, and unit-testing rules.
- [Auth](auth.md): sign-in methods, the admin API, importing Firebase users, events and blocking functions.
- [Storage](storage.md): buckets and files, browser uploads, resumable uploads, signed URLs and storage triggers.
- [Realtime Database](database.md): the official `firebase/database` SDKs, the REST API and its rules.
- [Functions](functions.md): running a Cloud Functions folder, HTTPS and callable functions, triggers and schedules.
- [The v8 (compat) API](compat.md): `firebase.firestore()`, `firebase.auth()` and `firebase.storage()`.
- [The official SDKs by endpoint](wire.md): the wire role, which serves Google's protocols so `firebase-admin`, the web SDK in Node and the Google Cloud clients connect unmodified.

## Testing

- [Local emulators and deploy](emulators.md): `cinder emulators:start` from your `firebase.json`.
- Google's own suites: [Firestore](conformance-firestore-web.md), [Auth](conformance-auth.md) and [Storage](conformance-storage.md); all results are in [compatibility](compatibility.md#googles-own-test-suites).

## Running it

- [Operating Cinder](ops.md): roles, Docker, Kubernetes, metrics, backups and the admin console.
- [Architecture](architecture.md): one table, the change feed, the gateway and the policy engine.
- [Protocol](PROTOCOL.md): the database schema, the WebSocket messages and the REST API.
