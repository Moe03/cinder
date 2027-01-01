# Storage conformance

Cinder runs the official Storage test suites of Firebase and Google Cloud, unmodified, against its own server.
The runner is `packages/conformance/storage/run-storage.ts` and the latest numbers are in `packages/conformance/results/storage.json`.

## What runs

| Suite | Source (pinned tag) | Tests | How it reaches Cinder |
| --- | --- | --- | --- |
| `js-sdk` | firebase/firebase-js-sdk `firebase@13.5.1`, `packages/storage/test/integration` and `test/node/stream.test.ts` | 16 | `__FIREBASE_DEFAULTS__` emulator hosts for storage and auth |
| `js-sdk-compat` | firebase/firebase-js-sdk `firebase@13.5.1`, `packages/storage-compat/test/integration` | 8 | the same |
| `admin-node` | firebase/firebase-admin-node `v14.7.0`, `test/integration/storage.spec.ts` | 4 | `FIREBASE_STORAGE_EMULATOR_HOST` |
| `gcs-system` | googleapis/nodejs-storage `v7.19.0`, `system-test` | 239 | `STORAGE_EMULATOR_HOST` |

Cinder runs as the real `cinder serve` binary with the gateway, wire, auth and storage roles.
Its config (`packages/conformance/storage/fixture/cinder.config.ts`) enforces `fixture/storage.rules` through `@cinderdb/rules` on every browser storage request.
After the suites, the runner checks that the rules were really enforced: a signed-out upload and an upload outside `public/` are refused, a signed-in upload to `public/` is accepted.

## Running it

```sh
bun packages/conformance/storage/run-storage.ts                      # every suite
bun packages/conformance/storage/run-storage.ts --suite js-sdk       # one suite
bun packages/conformance/storage/run-storage.ts --serve              # only the server, for debugging
```

It needs a local Postgres (database `cinder_conf4` is dropped and recreated) and free ports 24097 and 24098.
The checkouts live in `../cinder-conformance/<repo>` next to the repository, cloned shallow at the pinned tag and prepared once.

## Harness shims

No suite file is edited.
The runner adds only:

- `config/project.json` in the firebase-js-sdk checkout when there is none (demo project values; CI writes this file);
- `shims/loopback-only.cjs`, preloaded into the suite process, which refuses every connection that is not to a loopback address, so a test that hard-codes a production Google endpoint fails instead of calling Google;
- `shims/mocha-json-reporter.cjs`, a mocha reporter for machine-readable results;
- `MOCHA_THROW_DEPRECATION=false`, the nodejs-storage suite's own switch, because Node 22 deprecates `punycode`.

No Google credentials reach the suites.

## Known failures

Every failure the suites still report is listed with its reason in `packages/conformance/storage/known-failures.ts`, and copied next to the failure in the results file.
None of them is a Cinder bug: they hard-code production hosts, sign in through an SDK that ignores emulator hosts, or need other Google services (Pub/Sub, OAuth).
