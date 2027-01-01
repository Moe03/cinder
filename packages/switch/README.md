# @cinderdb/switch

A stand-in for `firebase-admin` imports that moves a running app from Cloud Firestore to Cinder (Postgres) without touching call sites.
It is the part of a Cinder migration that runs inside your app: dual writes, shadow reads, per-collection read switching and a kill switch.
The step-by-step playbook is [docs/migration-guide.md](../../docs/migration-guide.md).

Everything is forwarded to the real SDK except the functions that hand out a Firestore or Auth instance.
Those pick the backend from configuration.

| Specifier | Switch entry |
|---|---|
| `firebase-admin` | `src/index.ts` (namespace: default export plus the same named exports) |
| `firebase-admin/app` | `src/app.ts` |
| `firebase-admin/firestore` | `src/firestore.ts` |
| `firebase-admin/auth` | `src/auth.ts` |
| `firebase-admin/storage`, `/messaging`, ... | not aliased, stay the real SDK |

Operational controls (overrides, retry, stats, failure queue) are in `@cinderdb/switch/control`, which is not part of the firebase-admin API.

## Install

```sh
npm install @cinderdb/switch @cinderdb/admin firebase-admin pg
# and @cinderdb/auth if you move Auth too
```

Not on npm yet: until the first release, the install above 404s.
Add the package from a clone of the repository as [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app) describes, and run its commands with `bunx` from your app.

`firebase-admin` (12 or 13) stays a dependency of your app: the switch forwards to it.

## Modes

`CINDER_MODE`, optionally per Firestore database with `CINDER_MODE_BY_DB='{"analytics":"firestore"}'`:

- `firestore` (default): a pure pass-through.
  It returns the same instances, installs no hooks and never loads Cinder.
  `src/__tests__/firestore-mode.test.ts` checks this.
- `dual`: Firestore stays the source of truth.
  Every write runs on Firestore first.
  Then the final state of each written document is read back from Firestore and copied to Postgres, so resolved `serverTimestamp`, `increment`, `arrayUnion` and merges end identical.
  This covers set, update, create, delete, add, batches, transactions, BulkWriter and recursiveDelete, because all of them commit through `WriteBatch._commit`.
  A version record per document (a row in the Postgres table `cinder_mirror_versions` next to `docstore_docs`, holding the Firestore updateTime) stops an older state from overwriting a newer one, across processes too.
  The records are not documents: `listCollections()`, queries, collection group queries, `verify`, exports and realtime feeds never see them.
  Earlier versions kept them as documents in a `_cinder_mirror` collection; the first mirror into a database moves them into the table, and `control.migrateMirrorVersions(databaseId)` does it for a database that is already cut over.
  The mirror needs a direct Postgres connection for this (a remote `@cinderdb/admin` docstore cannot mirror).
  One process serves one Firebase project: a second project in a switched mode is refused with an error instead of being mixed into the first project's Postgres databases and failure queue.
  Mirror failures never fail the caller.
  They go to the Postgres table `cinder_mirror_failures` and are retried with backoff.
  If that table is unreachable, they go to a JSONL file and are imported later.
- `postgres`: the `@cinderdb/admin` Firestore is handed out.
  The real `FieldValue` / `FieldPath` / `Filter` / `AggregateField` that the switch exports are converted for it.
  Values read back are the Cinder ones, and `instanceof` still works with the classes the switch exports: `snap.get("at") instanceof Timestamp` holds, as do `GeoPoint`, `DocumentReference`, `CollectionReference`, `Query`, the snapshot classes, `WriteBatch`, `Transaction` and `Firestore`.
  Real `Timestamp` and `GeoPoint` values also pass `instanceof` against the `@cinderdb/admin` classes.

`CINDER_AUTH_MODE=cinder` routes `admin.auth()`, `app.auth()` and `getAuth()` to `@cinderdb/auth/admin` (or the module in `CINDER_AUTH_MODULE`, or a provider registered with `control.setAuthProvider`).
Any other value keeps Firebase Auth.
See [packages/auth/MIGRATING.md](../auth/MIGRATING.md) for moving users.

### Settings

| Env | Meaning |
|---|---|
| `CINDER_DATABASE_URL` | Postgres for Cinder (read by `@cinderdb/admin`; `DOCSTORE_DATABASE_URL` also works) |
| `CINDER_COLLECTIONS` | JSON per root collection (or `db:collection`, or `*`): `{"users":{"read":"postgres"},"debug":"no-mirror"}` |
| `CINDER_SHADOW_READ_RATE` | 0..1, share of Firestore reads that are also read from Postgres and compared (mismatches logged as `[cinder-shadow]`) |
| `CINDER_SHADOW_LOG_VALUES=1` | mismatch lines also carry the documents of both sides. Off by default: a mismatch logs the paths and the names of the differing fields only, never values |
| `CINDER_SHADOW_SUMMARY_MS` | shadow reads log a `[cinder-shadow] {"msg":"summary","compared":...,"mismatches":...}` line after the first comparison, then at most this often, and once at exit. Default 60000, 0 = never |
| `CINDER_KILL_SWITCH` / `CINDER_KILL_SWITCH_FILE` | `reads`: all reads back to Firestore, mirroring continues. `all` (or an empty file): reads back to Firestore and mirroring stops. No effect on a database in `postgres` mode. |
| `CINDER_SWITCH_CONFIG_FILE` | JSON with the same keys (`mode`, `modeByDb`, `collections`, `shadowReadRate`, `killSwitch`, ...), re-read when it changes (at most once a second). `queueUrl` and `failureFile` are ignored there: set them in the environment or in code |
| `CINDER_MIRROR_AWAIT` | `always` (default): a write returns after its mirror, up to `CINDER_MIRROR_TIMEOUT_MS` (5000). `auto`: waits only for collections whose reads come from Postgres. `never`: does not wait. |
| `CINDER_MIRROR_RETRY_MS` | retry worker interval, default 15000, 0 = off |
| `CINDER_MIRROR_QUEUE_URL` | Postgres for `cinder_mirror_failures` (default `CINDER_DATABASE_URL`) |
| `CINDER_MIRROR_FAILURE_FILE` | JSONL fallback (default `./cinder-mirror-failures.jsonl`), created with mode 0600; a symlink or other non-regular file is refused, and a file without failure entries is never deleted |
| `CINDER_AUTH_MODE` / `CINDER_AUTH_MODULE` | `cinder` routes Auth to `@cinderdb/auth/admin` (or this module) |
| `CINDER_ADMIN_MODULE` | module that provides the Postgres Firestore (default `@cinderdb/admin`) |
| `CINDER_SWITCH_ADMIN_DIR` | folder of the real `firebase-admin` package, when the resolvers cannot find it |
| `CINDER_SWITCH_DISABLE=1` | makes `@cinderdb/switch/register` and `@cinderdb/switch/bun-preload` no-ops |

The same settings can be set in code, which wins over the environment:

```ts
import { configureSwitch } from "@cinderdb/switch/control";

configureSwitch({ mode: "dual", collections: { users: { read: "postgres" } }, shadowReadRate: 0.05 });
```

The counters (mirrored documents, failures, retries, shadow reads compared and mismatched, routed reads) are in `getSwitchStats()` from `@cinderdb/switch/control`, for a status endpoint or a metrics exporter.
`flushMirrors()` and `flushShadowReads()` wait for the background work, for example before a graceful shutdown.

Switched reads (`read: postgres` in dual mode) cover `doc.get()`, `getAll`, `query.get()`, `count()` / `aggregate()` and `onSnapshot`.
The results are real firebase-admin snapshots: real refs (with the caller's converter), real Timestamps, and `instanceof` checks pass.
If Postgres fails, the read falls back to Firestore and is logged.
Transaction reads stay on Firestore while it is the write source of truth.
Listeners keep the backend they started on, so a kill switch moves new listeners only.

### Instances kept across a mode change

Apps keep `const db = getFirestore()` from startup and references at module level, so objects from before a runtime mode change stay in use after it.
The switch routes each operation by the current mode of its database, whatever mode the object was made in:

- A real firebase-admin instance or reference from `firestore` or `dual` mode, used after its database moved to `postgres`, reads and writes on Postgres.
  `set`, `update`, `create`, `delete`, `add`, batches, `BulkWriter` and `runTransaction` run on `@cinderdb/admin`, as do `recursiveDelete`, `listCollections`, `listDocuments` and `stream()`; nothing reaches Firestore.
- An `@cinderdb/admin` instance or reference handed out in `postgres` mode, used after a rollback to `dual` or `firestore`, writes through firebase-admin again, so Firestore stays the source of truth and dual mode mirrors the write.
  Its transactions run on Firestore too; its plain reads keep coming from Postgres, which dual mode keeps current.
- A reference of one SDK passed to the other (`batch.set(oldRef, data)`, `transaction.get(oldRef)`, `getAll(oldRef)`) is rebound by path, with its converter.

A listener started before the change keeps the backend it started on; restart listeners after a cutover.

## Wiring (no call-site edits)

The switch reaches the real SDK only in `src/real/*.ts`, through the specifiers `firebase-admin-real`, `firebase-admin-real/app`, `firebase-admin-real/firestore` and `firebase-admin-real/auth`.
Every resolver maps those to the installed `firebase-admin/lib/...`.
If a resolver maps them back to the switch, the switch notices and loads the package by absolute path (`src/lib/real-path.ts`, reported in `control.realSdkPathFallbacks`).

### Bun

Use the preload (Bun ignores runtime `onResolve` plugins for bare package specifiers, so it hooks `require` and replaces the firebase-admin entry files with `onLoad`):

```sh
bun --preload @cinderdb/switch/bun-preload src/main.ts
```

or in `bunfig.toml`:

```toml
preload = ["@cinderdb/switch/bun-preload"]
```

The real SDK is found through `src/real/tsconfig.json` (Bun uses the nearest tsconfig per file).
It tries the package's own `node_modules`, then the app's `node_modules`.

Alternative without the preload: `paths` in the app tsconfig.
Bun applies the nearest tsconfig per file, so every folder whose files import firebase-admin needs these entries.

```json
"paths": {
  "firebase-admin": ["./node_modules/@cinderdb/switch/src/index.ts"],
  "firebase-admin/app": ["./node_modules/@cinderdb/switch/src/app.ts"],
  "firebase-admin/firestore": ["./node_modules/@cinderdb/switch/src/firestore.ts"],
  "firebase-admin/auth": ["./node_modules/@cinderdb/switch/src/auth.ts"]
}
```

With `bun --tsconfig-override <file>`, that one file replaces every tsconfig.
It must keep the app's own paths and also map the real SDK:

```json
"firebase-admin-real": ["./node_modules/firebase-admin/lib/default-namespace"],
"firebase-admin-real/app": ["./node_modules/firebase-admin/lib/app/index"],
"firebase-admin-real/firestore": ["./node_modules/firebase-admin/lib/firestore/index"],
"firebase-admin-real/auth": ["./node_modules/firebase-admin/lib/auth/index"]
```

Keep type checking on the real types: do not put these aliases in the tsconfig that `tsc` uses.

### Next.js (turbopack and webpack)

`@cinderdb/switch/next` returns both alias maps, computed from where the switch and `firebase-admin` are installed:

```js
const { switchAliases } = require("@cinderdb/switch/next");
const aliases = switchAliases(__dirname);
module.exports = {
  turbopack: { resolveAlias: aliases.turbopack },
  webpack(config, { isServer }) {
    if (isServer) Object.assign((config.resolve.alias ||= {}), aliases.webpack);
    return config;
  },
};
```

The turbopack map uses project-relative paths, for example:

```js
{
  "firebase-admin": "./node_modules/@cinderdb/switch/src/index.ts",
  "firebase-admin/app": "./node_modules/@cinderdb/switch/src/app.ts",
  "firebase-admin/firestore": "./node_modules/@cinderdb/switch/src/firestore.ts",
  "firebase-admin/auth": "./node_modules/@cinderdb/switch/src/auth.ts",
  "firebase-admin-real": "./node_modules/firebase-admin/lib/index.js",
  "firebase-admin-real/app": "./node_modules/firebase-admin/lib/app/index.js",
  "firebase-admin-real/firestore": "./node_modules/firebase-admin/lib/firestore/index.js",
  "firebase-admin-real/auth": "./node_modules/firebase-admin/lib/auth/index.js",
}
```

### Node, ts-node, tsx

```sh
node -r @cinderdb/switch/register dist/main.js
NODE_OPTIONS="--require @cinderdb/switch/register" node dist/main.js
```

`register` wraps `Module._resolveFilename`, which covers `require` on every Node version.
On Node 22.15+ / 23.5+ it also uses `module.registerHooks`, which covers ESM `import`.
Under Bun or a TypeScript loader it loads the switch from `src`, otherwise from the built `dist`.

## Tests

```sh
cd packages/switch
./src/__tests__/emulator.sh start      # private Firestore emulator on 127.0.0.1:8389, project demo-switch
bun test src
```

The emulator script uses `CINDER_FIRESTORE_EMULATOR_JAR`, or the jar the Firebase CLI downloads to `~/.cache/firebase/emulators`.
Postgres: a local server (`CINDER_TEST_PG_URL`, default `postgres://localhost:5432/postgres`), throwaway `cinder_test_<random>` databases, dropped afterwards.

## Known limits

- `new Firestore(settings)` built directly from the class is handled like a kept instance: it mirrors in dual mode and is routed to Postgres in postgres mode (the hooks are on the prototypes).
- Cinder keeps its own `createTime` / `updateTime`; mirrored documents match field for field, not by metadata.
- `listDocuments()` / `listCollections()` and transaction reads always use Firestore in dual mode.
- `onSnapshot` on a switched collection uses Cinder realtime (`@cinderdb/realtime`); `includeMetadataChanges` is not emulated.
- Values read from a database in postgres mode are `@cinderdb/admin` classes (Timestamp, GeoPoint, references, snapshots).
  They have the same methods, and `instanceof` the classes the switch exports holds for them.

## License

Apache-2.0.
Cinder is not affiliated with, endorsed by or sponsored by Google.
Firebase and Cloud Firestore are trademarks of Google LLC.
