# @cinderdb/cli

The `cinder` command.
`cinder migrate` is one guided, resumable migration from a Firebase project to Cinder.
`cinder serve`, `cinder db migrate`, `cinder backup` and `cinder restore` run the server from `@cinderdb/server` (an optional peer dependency) in the same process.
The guide is [docs/migrate.md](../../docs/migrate.md).

```sh
cinder migrate init                 # cinder.migrate.json from firebase.json and .firebaserc
cinder migrate run --rehearsal      # the whole flow against the Firebase emulators, through cutover
cinder migrate rollback --rehearsal
cinder migrate run                  # the live migration, step by step
cinder migrate status
```

Steps: `doctor`, `plan`, `provision`, `export`, `backfill`, `livecopy`, `auth`, `storage`, `indexes`, `rules`, `codemod`, `verify`, `cutover`, then `rollback` or `finish`.
Each one runs on its own too, `--dry-run` works on all of them, and a killed run continues where it stopped.

It drives the Cinder libraries rather than repeating them: `@cinderdb/backfill` (load, verify), `@cinderdb/sync` (the fence, reverse replay), `@cinderdb/auth` (user import with password hashes), `@cinderdb/storage` (bucket copy, URL checks), `@cinderdb/core` (indexes), `@cinderdb/codemod`, and `@cinderdb/rules` (the rules step runs `cinder-rules check` and fails on any error).
It never runs anything against a Google project on its own: the Google Cloud and Firebase CLI commands a live migration needs are printed for you to run.

`@cinderdb/server` has no binary of its own, so installing both packages globally gives one `cinder`.
`cinder db migrate` creates the server's schema; the older `cinder serve --migrate` and `cinder --migrate` still work.

Until the packages are published, run it from a clone: `bun packages/cli/src/bin.ts <command>`.

## Tests

`bun test test` runs the unit tests, a live-mode test that checks nothing reaches Google, and the end-to-end rehearsal: a sample app and the Firebase emulators (Firestore 18780, Auth 19799, Storage 19798) seeded with nested subcollections, 1,000 users with passwords and 500 objects, taken through the flow with the CLI killed at every step, then sign-in with the old passwords, a stored file URL, and rollback.
They need Postgres (`CINDER_TEST_PG`, default `postgres://localhost:5432`); the end-to-end test also needs the Firebase CLI and Java, and is skipped with a message without them.
`test/serve-events.test.ts` runs `cinder db migrate` and `cinder serve` with the auth, storage and functions roles: a real sign-up fires `auth.user().onCreate` and `beforeUserCreated`, a real upload fires `onObjectFinalized`.
`test/serve-wire.test.ts` runs `cinder serve --roles all` with the wire role: unmodified `firebase-admin` and `firebase` web SDK clients write, listen, sign up and upload through it under the config's rules.
