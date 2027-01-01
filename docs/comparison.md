# How Cinder compares

Several good open source projects can take the place of Firebase in an app.
They make different trade-offs, and the right one depends on what you are starting from.
This page tries to be fair to all of them; if we got something wrong about your project, please open an issue and we will fix it.

The descriptions of other projects come from their own repositories and documentation as of December 2026.
We have not benchmarked them.

## The short version

- **Starting a new app?** A full platform such as Supabase, PocketBase or Appwrite gives you more, with larger communities.
- **Have an existing Firebase app with native mobile clients?** Look at projects that test the official mobile SDKs, such as Aruma; Cinder serves the same gRPC protocol but has not tested them.
- **Have an existing JavaScript app on Firebase, and need to move it without rewriting call sites or stopping it?** That is the case Cinder was built for: the data, the users with their passwords, the files, the rules files and the functions folder move over, and the app keeps running while they do.

## Supabase

[Supabase](https://supabase.com) is a full backend platform on Postgres: a relational database with an auto-generated API, auth, storage, edge functions and realtime, hosted or self-hosted, with a large community.

- Its data model is relational tables, accessed through its own client libraries.
- Its [Firestore migration guide](https://supabase.com/docs/guides/platform/migrating-to-supabase/firestore-data) and the community `firebase-to-supabase` scripts export Firestore, Auth and Storage once and import them into tables; application code is rewritten against the Supabase API.
- Access control uses Postgres row-level security.

Choose Supabase when you want a relational model and a complete platform, and a rewrite of the data layer is acceptable.
Cinder keeps the document model and the Firebase API shape instead.

## PocketBase

[PocketBase](https://pocketbase.io) is a single-file backend on SQLite with its own API, realtime subscriptions, auth, file storage and an admin dashboard.

- It is very easy to run and a good fit for small and medium apps.
- It has its own SDKs and data model; Firebase code needs a rewrite.

Choose PocketBase for a simple, self-contained backend for a new app.

## Appwrite

[Appwrite](https://appwrite.io) is a self-hostable backend platform with databases, auth, storage, functions, messaging and realtime, and SDKs for web, mobile and server languages.

- It covers more product areas than Cinder, including native mobile SDKs.
- Its console has a Firebase migration wizard that pulls users, top-level Firestore documents and storage; nested documents, functions and permissions are left to you, and OAuth users sign in again.
- It has its own SDKs and API; Firebase code needs a rewrite.

Choose Appwrite when you want a broad platform with first-party mobile SDKs and are ready to port your code.

## Aruma

[Aruma](https://github.com/arumadev/aruma) runs the **official Firebase SDKs** against Postgres, for web, iOS, Android and Flutter, from one Go binary with a dashboard.
It is Apache 2.0 licensed.

- Using Google's own SDKs unchanged is a strong design: client code does not change at all, and native mobile apps work.
- It runs `firestore.rules` and Storage rules as they are, has anonymous sign-in and account linking, and documents its testing unusually well, including what it has not verified.
- Its documentation describes one server process with no failover, no data migration tool (copy with the Admin SDKs yourself), no `importUsers` with Firebase password hashes, and no Cloud Functions.

Choose Aruma if you have native mobile clients.
Cinder's main path replaces the SDKs at the import level (JavaScript), with a wire role that lets `firebase-admin`, the web SDK in the browser and in Node, `firebase/firestore/lite` and the Google Cloud clients connect by endpoint; native mobile SDKs speak the same gRPC protocol but are untested.
Google's own SDK test suites run against it unmodified, and the results are published test by test ([compatibility.md](compatibility.md#googles-own-test-suites)).
It focuses on the move itself and on everything around the database: the migration command, password-hash import, a functions host, and many server processes on one database.

## Kor

[Kor](https://github.com/omelas-tech/kor) implements Firestore's network protocol on Postgres, with `firestore.rules`, a functions runtime for a `firebase-functions` v2 codebase, a per-collection router between Kor and Google, and import, verify and export tools.
It describes itself as an early alpha.

- Speaking the protocol means existing server SDKs (Go, Node, Flutter) connect unchanged; its browser transport is not done yet.
- Auth and Storage are out of its scope.
- Its differential fuzzing against the Firestore emulator is a good idea we have not copied yet.

Choose Kor if protocol-level compatibility matters most to you and you are comfortable with an early project.

## Postbase

[Postbase](https://github.com/umrashrf/postbase) is a Firebase replacement on Node.js, Express, Better Auth and Postgres JSONB, with `compat/firebase/*` imports, an admin app, Realtime Database support and a template that deploys as one repository.
It is AGPL-3.0 licensed.

- It shows real sites built on it, and it is easy to clone and run.
- Its security rules are JavaScript functions per table rather than `firestore.rules`, each collection is its own table, and it has no data or password migration from Firebase.

Choose Postbase for a small self-hosted app that wants Firebase-like imports and the Realtime Database.

## What Cinder does not have

No point-in-time reads, no multi-tenancy, no SAML and no admin API for SAML and OIDC provider configs.
Doubles that are whole numbers within 2^53 come back as integers, and profile photo URLs must be public https URLs.
The full list is in [compatibility.md](compatibility.md).

## At a glance

| | Cinder | Supabase | PocketBase | Appwrite | Aruma | Kor | Postbase |
|---|---|---|---|---|---|---|---|
| Storage engine | Postgres | Postgres | SQLite | MariaDB by default | Postgres | Postgres | Postgres |
| Data model | Documents (Firestore model) | Relational | Collections and records | Its own collections model | Documents (Firestore model) | Documents (Firestore model) | Tables with JSONB documents |
| Runs existing Firebase JS code | Yes, imports change (a codemod does it); server SDKs also unchanged by endpoint | No | No | No | Yes, unchanged | Server SDKs, through the protocol | Partly, imports change |
| Firebase Realtime Database API | Yes, the official SDKs and rules | No | No | No | Yes | No | Yes |
| Native mobile Firebase apps | Not tested (the gRPC protocol is served) | No | No | No | Yes | Server SDKs only | No |
| `firestore.rules` and `storage.rules` | Run as they are | Not applicable | Not applicable | Not applicable | Run as they are | `firestore.rules` | No |
| Cloud Functions folder | Runs unchanged (HTTPS, callable, Firestore, auth, blocking, storage, schedules) | Rewrite as edge functions | No | Rewrite | No | v2 Firestore triggers and schedules | No |
| Users keep their Firebase passwords | Yes (scrypt import) | Yes (re-hash on first sign-in) | No | Password users only | No | Not in scope | No |
| Live migration (dual write, shadow reads, kill switch, rollback) | Yes, `cinder migrate` | One-time import | No | One-time import | No | Import, verify, router | No |
| Admin dashboard | Yes | Yes | Yes | Yes | Yes | Not documented | Yes |
| Licence | Apache 2.0 | Apache 2.0 | MIT | BSD-3-Clause | Apache 2.0 | Apache 2.0 | AGPL-3.0 |

Licences and features change; check each project's repository for the current state.

## Why we did not use one of them

When we started, we needed to move a large JavaScript codebase off Firestore without rewriting about 300 files that called the Firebase SDKs, and without stopping a product that customers were using.
None of the options we found then covered both the server and browser JavaScript SDKs together with a way to move live traffic gradually and back out at any point.
Some of the projects above have grown a lot since, and Aruma in particular covers ground we do not, such as tested native mobile apps.
We publish Cinder because the migration path, and the realtime and parity work behind it, may be useful to others in the same position, whichever database they end up on.
