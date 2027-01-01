# Conformance: the Firebase JS SDK Firestore suite

Cinder runs the Firestore integration tests of the official Firebase JS SDK (`firebase/firebase-js-sdk`, `packages/firestore`), unmodified, against a Cinder wire server.
The suite runs in its own emulator mode (`FIRESTORE_TARGET_BACKEND=emulator`, `FIRESTORE_EMULATOR_PORT`, `FIRESTORE_EMULATOR_PROJECT_ID`), so the SDK talks to Cinder exactly the way it talks to the Firestore emulator.

## Targets

| Target | What runs | Transport |
| --- | --- | --- |
| `browser` | `test/integration` in headless Chromium, the full `firebase/firestore` SDK (memory and IndexedDB persistence) | WebChannel |
| `node` | `test/integration` in Node, the full SDK | gRPC |
| `lite` | `test/lite` in Node, `firebase/firestore/lite` | REST |

## Running it

```sh
bun packages/conformance/firestore-web/run-firestore-web.ts --target all
```

Options: `--target browser|node|lite|all`, `--files test/integration/api/query.test.ts,...`, `--grep <test name pattern>`, `--port 21080`, `--keep-db`.
The SDK checkout lives outside the repo in `$CINDER_CONFORMANCE_DIR` (default `../cinder-conformance`), a shallow clone pinned to the release tag `firebase@13.5.1`; the runner clones, installs and builds it when it is missing.
It needs a local Postgres (`CINDER_TEST_PG`, default `postgres://localhost:5432/postgres`) and recreates the database `cinder_conf1` for every run.
The result is written to `packages/conformance/results/firestore-web.json`: the tag, totals, and every failing test with its error.

## How Cinder is configured

The runner starts Cinder in-process the way the Firestore emulator runs without a rules file: every request is allowed, signed in or not, and a commit is judged as a whole (`checkWrites`), so a transaction may write one document twice.
The suite's named databases (`db1`, `db2`) are served from their own schemas, each with its own change feed, so Listen works on them too (`realtime.hubs`).
`localhost` may resolve to `::1`, so the runner forwards `[::1]:port` to the one server, which keeps a WebChannel session's requests on one server.

## Harness shims

None of these change a test.

- `config/project.json`, the file the SDK's CI writes from a secret: in emulator mode only its presence matters.
- Node's engine check is skipped on install and build (the repo asks for Node 24; the suite runs on Node 22).
