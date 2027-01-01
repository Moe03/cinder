# Move a Firebase app to Cinder with one command

`cinder migrate` takes a Firebase project to Cinder in one guided, resumable flow: Firestore data with every subcollection, users with their passwords, Storage files, indexes, security rules and your app's imports.
Rehearse the whole thing against the Firebase emulators first, then run it for real.
Every step can be run again: after a crash, a Ctrl-C or a fix, it continues where it was and never duplicates anything.
Rollback is one command until you finish.

This page is the guided path.
[migration-guide.md](migration-guide.md) explains what happens underneath (dual write, the live copy, shadow reads, the fence) for when you want to drive the pieces yourself.

## What you need

- Postgres 14 or newer for Cinder, and its URL in `CINDER_DATABASE_URL`.
- For the rehearsal: the Firebase CLI with Java (for the emulators) and a second, scratch Postgres database in `CINDER_REHEARSAL_DATABASE_URL`.
- For the live migration: `gcloud` and `firebase`, signed in as someone who can administer the project.
  `cinder migrate` never runs them: it prints the exact commands with your project's names filled in, you run them (or hand them to whoever owns the project), and the next step reads what they produced.
- Bun 1.4 or Node 20.19 or newer.

Until the packages are on npm, run the CLI from a clone of this repository: `bun <repo>/packages/cli/src/migrate-bin.ts <command>` (below it is written as `cinder migrate`; `bun install` once in the clone first).
The rehearsal moves whatever the emulators hold: start them with `--import <dir>` from an emulator export of test data, or write some data through your app or the Emulator UI before `run --rehearsal`.

## In five commands

```sh
cd my-firebase-app                  # the folder with firebase.json and .firebaserc
cinder migrate init                 # writes cinder.migrate.json and .cinder/
firebase emulators:start --only firestore,auth,storage   # in another terminal; add --import <dir> for a seed export
cinder migrate run --rehearsal      # the whole flow against the emulators, through cutover
cinder migrate rollback --rehearsal # and back, to prove you can
```

Then the real one:

```sh
cinder migrate run                  # step by step; stops where it needs you, and says what to do
cinder migrate cutover --drained    # when the live copy is drained
cinder migrate finish
```

`cinder migrate status` shows where you are at any time.

## init

`cinder migrate init` reads `firebase.json`, `.firebaserc`, the rules and index files they name, the functions source and the emulator ports, and writes `cinder.migrate.json`:

```json
{
  "version": 1,
  "mode": "live",
  "project": "my-project",
  "database": "(default)",
  "files": { "firestoreRules": "firestore.rules", "firestoreIndexes": "firestore.indexes.json", "storageRules": "storage.rules", "functions": "functions" },
  "emulators": { "firestore": "127.0.0.1:8080", "auth": "127.0.0.1:9099", "storage": "127.0.0.1:9199" },
  "postgres": { "urlEnv": "CINDER_DATABASE_URL" },
  "auth": {},
  "storage": { "buckets": ["my-project.appspot.com"], "to": "fs:.cinder/storage-data" },
  "urls": {},
  "codemod": { "paths": ["."], "admin": "switch" },
  "gcp": { "region": "us-central1", "firestoreLocation": "nam5", "exportBucket": "gs://my-project-cinder-export", "relayService": "cinder-relay", "topic": "cinder-firestore-events" }
}
```

Edit it before you go on:

- `storage.to`: where files go.
  `fs:<folder>` for a local folder, `s3` (an S3-compatible bucket: R2, MinIO, AWS) or `bunny`, with credentials in the same `CINDER_S3_*` / `CINDER_BUNNY_*` environment variables the storage CLI reads ([storage](../packages/storage/README.md)).
  Credentials never go into this file.
- `storage.buckets`: every bucket to copy.
- `storage.publicBaseUrl`: the URL that serves the destination's objects, so `verify` can fetch the files your documents link to.
- `urls`: your Cinder server URLs (`firestoreUrl`, `authUrl`, `storageUrl`).
  The codemod writes them into `initializeApp`; without them it writes `process.env.CINDER_FIRESTORE_URL` and friends.
- `codemod.paths`: the folders with your app code, and `codemod.envPrefix` (for example `NEXT_PUBLIC_`).
- `gcp`: the region for Cloud Run and the bucket, and `firestoreLocation`, the location of your Firestore database (Eventarc triggers must live there).

`.cinder/` holds the state, the export, the user file and the hash parameters.
It is created with a `.gitignore` of `*`: never commit it.

## The steps

`cinder migrate run` runs them in this order, skipping the ones already done.
Each one also runs on its own (`cinder migrate backfill`), and `--dry-run` on any of them reads and reports without writing anything, not even the state file.

| Step | Rehearsal | Live |
|---|---|---|
| `doctor` | Postgres, the three emulators, the files, the app code | Postgres, `gcloud` and `firebase` on the PATH, the files, the app code |
| `plan` | readiness report in `.cinder/plan.md`: collections and counts, indexes, rules, objects per bucket, every unsupported call with file and line | the same, without reading Google |
| `provision` | Cinder's tables (documents, backfill, live copy, auth) | the same, plus the Google Cloud commands for the export bucket, Pub/Sub, the relay and Eventarc, and `.cinder/sync.json` for the live copy |
| `export` | asks the emulator for an export | prints the `gcloud firestore export` and download commands; then `cinder migrate export --dir <folder>` |
| `backfill` | loads the export into Postgres | the same |
| `livecopy` | reads the emulator again and copies what changed since the export | prints how to run the live copy (`cinder-sync consumer`) and its checks |
| `auth` | reads the users from the Auth emulator | prints `firebase auth:export` and the call that fetches the hash parameters; then `cinder migrate auth --users <file> --hash-config <file>` |
| `storage` | copies every object from the Storage emulator | copies from Cloud Storage with your Application Default Credentials (read-only) |
| `indexes` | Postgres indexes from `firestore.indexes.json` | the same |
| `rules` | checks and compiles `firestore.rules` and `storage.rules` with `@cinderdb/rules` | the same |
| `codemod` | rewrites the imports (with `--rehearsal` on a live config: reports only) | rewrites the imports |
| `verify` | every document, user, password hash, object and stored file URL against the emulators | documents against the export (`--api` also reads Firestore itself), users against the export file, objects against the bucket |
| `cutover` | final catch-up, the fence, verify after the fence | after your write freeze and drain check: the fence |

A rehearsal runs through `cutover`.
A live `run` stops after `verify`: cutover is a decision, made on its own with `cinder migrate cutover --drained`.
`rollback` and `finish` are never part of `run`.

When a step needs you, it prints what to do and exits with code 3; run it again when you are done.
When a step fails, it says why and exits with code 1; fix it and run `cinder migrate run` again.
Exit code 2 is a usage error.

### Users and passwords

Firebase hashes passwords with its own scrypt variant.
`auth` imports every user with the hash and salt as they are, and writes the project's hash parameters to `.cinder/auth/scrypt.env` as `FIREBASE_SCRYPT_*`.
Give those variables to the Cinder auth server: it verifies the old hash at the first sign-in and stores a new one, so nobody has to reset a password.

The hash parameters are in the Firebase console (Authentication, Users, the menu, Password hash parameters) or come from the Identity Toolkit config call `auth` prints; both shapes are accepted, and so is a plain JSON object.
The signer key is a secret, and the user export holds every password hash: `.cinder/` keeps both at mode 0600, and `finish` reminds you to delete them.
MFA enrollments are not exported by Firebase, so they are lost; those users sign in with their password and enroll again.

In a rehearsal, users created through the emulator's sign-up have no real hash (the emulator stores the password in a fake one).
`auth` gives them a real Firebase scrypt hash of that password, so the rehearsal tests the same path as production.

### Files and the URLs in your documents

`storage` copies every object with its name, content type, cache control and custom metadata, checks MD5 or CRC32C after download, and keeps a checkpoint per bucket in `.cinder/storage/`, so a large bucket resumes where it stopped.
Objects that were public on Google stay public.

Apps store download URLs in documents.
`verify` finds every Google storage URL in the migrated documents and checks that its object was copied; with `storage.publicBaseUrl` it also fetches the Cinder URL it maps to.
The documents keep the Google URLs until you decide: `cinder migrate finish --rewrite-urls` rewrites them to Cinder URLs.
Until then, Cinder's storage client and `ref(storage, url)` understand the old URLs.

### Security rules

`rules` loads `@cinderdb/rules` from your app (or next to the CLI), checks both rules files and compiles them.
It lists every construct Cinder cannot run with file, line and column, and fails if there is one.
On success it writes `.cinder/cinder.config.rules.ts`, a server config that serves your `firestore.rules` as the Cinder policy.
Without `@cinderdb/rules` the step is skipped with a message saying so, and the rest of the flow goes on; write the policy by hand ([the config file](self-hosting.md#the-config-file)) until you add the package.

### The codemod

`codemod` rewrites `firebase/*`, `firebase-admin/*` and `firebase-functions/*` imports to the Cinder packages and adds your Cinder URLs to `initializeApp`; [packages/codemod](../packages/codemod/README.md) has the full table.
It refuses to edit a git work tree with uncommitted changes (`--force` overrides), so its edits are one reviewable diff; `cinder migrate codemod --dry-run` shows that diff first.
What it cannot convert stays on Firebase, so the app still builds, and is listed with file and line, the same list `plan` prints.

Server code moves to `@cinderdb/switch` while the migration runs, so each database can go from Firestore to Postgres and back by configuration.
The switch reads `.cinder/switch.json` when you start your server with `CINDER_SWITCH_CONFIG_FILE=.cinder/switch.json`; `cutover` and `rollback` flip it, and a running server picks the change up without a restart.
After `finish`, `cinder migrate codemod --admin direct` moves that code straight onto `@cinderdb/admin` and `@cinderdb/auth/admin`.

### Cutover

The fence is the moment Postgres becomes the owner of every write.
In a live migration, before `cinder migrate cutover --drained`:

1. Freeze writes to Firestore: stop the background writers (jobs, functions) and put the app into a short read-only window.
2. Run `bunx cinder-sync drain-check --config .cinder/sync.json --target main --stop <when the last writer stopped>` until it exits 0 (DRAINED).

`cutover` then records the fence in Postgres and switches the database to `postgres` mode.
A rehearsal does the same with a final catch-up in place of the drain check, and verifies again after the fence: if anything differs, it puts the authority back on Firestore and fails.

### Rollback

`cinder migrate rollback` copies every write made on Postgres since the fence back to Firestore (sets and deletes), resumably, then gives the writes back to Firestore and switches the database back.
A document Firestore changed after the fence is held, not overwritten, and listed for you to review.
Run `cinder migrate rollback --dry-run` first: it reads only Firestore's update times.
Against live Firestore the rollback writes only with `--i-am-rolling-back-live`.
After a rollback, `cinder migrate run` takes you forward again: the live copy, verify and cutover run again from where Firestore is now.

### finish

`finish` prints the commands that remove what the migration created on Google Cloud (the trigger, the relay, the topic and subscriptions, the service accounts, the export bucket), and the next steps.
It does not delete your Firebase project or its data.

## Rehearsing a live config

`cinder migrate run --rehearsal` on a config in `live` mode runs the whole flow against the emulators without touching the live migration:
its state is in `.cinder/rehearsal/`, its database is `CINDER_REHEARSAL_DATABASE_URL` (it refuses to run when that is the live one), its files go to `.cinder/rehearsal/storage-data`, and the codemod only reports.
`--to-emulator-rehearsal` is the same flag.

To rehearse with your own data, export it to the emulators first (`firebase emulators:export` from a seeded emulator, or a managed export imported with `--import`).

## Resuming

The state file `.cinder/state.json` records each step before it starts and after it ends.
A run that was killed leaves its step marked running; the next run says it was interrupted and runs it again.
That is always safe: the backfill resumes from its checkpoint and only replaces a row with a newer version, the user import updates users it already has, the storage copy skips objects that are already there, indexes that exist are left alone, and the fence is set once.
Two runs at the same time are refused.

`--redo <step>` runs a finished step again; `--until <step>` stops after it.

## What it does not do

- It never creates, changes or deletes anything on Google Cloud: those are printed commands.
- The emulator has no change feed, so a rehearsal's catch-up copies new and changed documents but not documents deleted after the export; a live migration's live copy carries deletes too.
- MFA enrollments are lost (Firebase does not export them).
- The Realtime Database has a server in Cinder ([database.md](database.md)), but `cinder migrate` does not copy its data; the codemod leaves `firebase/database` imports as they are.
- Analytics, Messaging, Remote Config and other Firebase products have no Cinder replacement; the codemod leaves their imports and lists them.
- One database per migration: for several Firestore databases, use one config per database (`--config`).
