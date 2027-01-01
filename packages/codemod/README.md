# @cinderdb/codemod

Moves an app's imports from Firebase to Cinder.
It rewrites `firebase/*`, `firebase-admin/*` and `firebase-functions/*` imports to the matching `@cinderdb/*` modules, adds your Cinder server URLs to `initializeApp`, and lists every call Cinder cannot serve, with file and line.
It is one step of `cinder migrate` ([docs/migrate.md](../../docs/migrate.md)), and it also runs on its own.

```sh
cinder-codemod                    # dry run: a diff of every file it would change, plus the report
cinder-codemod --write            # change the files
cinder-codemod --write --admin direct   # after the migration: firebase-admin code onto the Cinder packages
```

Until the packages are published, run it as `bun packages/codemod/src/cli.ts --root <your app>` from a clone of this repository.

## What it changes

| Firebase module | Cinder module |
|---|---|
| `firebase/app` | `@cinderdb/web/app` |
| `firebase/firestore`, `firebase/firestore/lite` | `@cinderdb/web`, `@cinderdb/web/lite` |
| `firebase/auth` | `@cinderdb/auth/web` |
| `firebase/storage` | `@cinderdb/storage/web` |
| `firebase/compat/*`, `firebase` (v8) | `@cinderdb/compat/*`, once that package is installed |
| `firebase/functions` | `@cinderdb/functions/web`, once that package is installed |
| `firebase-admin`, `/app`, `/firestore`, `/auth` | `@cinderdb/switch`, `/app`, `/firestore`, `/auth` (`--admin switch`, the default) |
| `firebase-admin/firestore`, `/auth` | `@cinderdb/admin`, `@cinderdb/auth/admin` (`--admin direct`) |
| `firebase-admin/storage` | `@cinderdb/storage/firebase-admin` |
| `firebase-functions/v2/firestore`, `/v2/scheduler` | `@cinderdb/triggers` |
| `firebase-functions`, `/v2/https`, `/v2/identity`, `/v2/storage` | `@cinderdb/functions`, once that package is installed |

The full table, including the modules Cinder has no replacement for (analytics, messaging, Realtime Database, remote config and others), is in [src/map.ts](src/map.ts).

`--admin switch` keeps the real `firebase-admin` underneath, so the switch can move each database between Firestore, dual write and Postgres and back: use it while the migration is running.
`--admin direct` is for after `cinder migrate finish`, when rollback is no longer needed; it also moves code that an earlier run pointed at `@cinderdb/switch`.

## How it decides

Every name you import is looked up in the exports of the Cinder module that is actually installed, read with the TypeScript compiler (types and values), so the report follows the Cinder version you have.

- An import whose names all exist gets its module specifier replaced; nothing else in the line changes.
- A mixed import is split: the names Cinder has move to the Cinder module, the rest stay on Firebase, so the file still compiles while `firebase` is installed.
  Every use of a name that stays is reported with its line.
- A namespace import (`import * as fs from "firebase/firestore"`) moves only when every member the file uses exists.
- A module with no Cinder replacement, or whose replacement is not installed, is left as it is and reported, with each call site.
- Calls that compile but behave differently (for example `connectFirestoreEmulator`, a no-op in Cinder) are reported as warnings.
- Side-effect imports, `export ... from`, `require()`, `import()` and `import x = require()` are handled too.

`initializeApp(config)` from `firebase/app` becomes `initializeApp({ ...config, cinder: { firestoreUrl, authUrl, storageUrl } })`.
Pass the URLs with `--firestore-url`, `--auth-url` and `--storage-url`; without them the block reads `process.env.CINDER_FIRESTORE_URL` and friends, with the prefix from `--env-prefix` (for example `NEXT_PUBLIC_`).
A call that already has a `cinder` block is left alone, and `firebase-admin`'s `initializeApp` is never touched.

Running it twice changes nothing the second time.
Formatting and comments outside the edited spans stay byte for byte as they were.

## From code

```ts
import { runCodemod, formatReport } from "@cinderdb/codemod";

const report = await runCodemod({ root: ".", write: true, urls: { firestoreUrl: "wss://db.example.com/docstore/ws" } });
console.log(formatReport(report));
// report.unsupported: [{ file, line, column, kind, module, name, message }, ...]
```

`transformSource(code, fileName, options)` transforms one file in memory.

## Exit codes

`0` when nothing stays on Firebase, `1` when the report lists unsupported imports or calls, `2` on a usage error.
