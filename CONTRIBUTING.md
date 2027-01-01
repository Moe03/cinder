# Contributing to Cinder

Thank you for helping.
This guide covers how to set up the repository, what we expect in a pull request, and the checks your change must pass.

## Security problems

Never report a vulnerability in a public issue or pull request.
Follow [SECURITY.md](SECURITY.md) instead.

## Setup

You need [Bun](https://bun.sh) 1.4 or later and PostgreSQL 14 or later (tested with Bun 1.4.4 and PostgreSQL 14.17).
The full test run also needs Java 11 or later and the firebase CLI (`npm i -g firebase-tools`), for Google's emulators, and a headless Chromium for the console test (`bunx playwright-core install chromium-headless-shell`).

```sh
bun install
bun scripts/build-all.ts   # builds every package in dependency order
bun scripts/test-all.ts    # runs each package's tests; add package folder names to run only those
```

Tests that need Postgres create and drop their own throwaway databases on a local server (`postgres://localhost:5432/postgres` by default).
Set `PGUSER` and `PGPASSWORD`, or `DOCSTORE_PG_ADMIN_URL`, if your local server needs them.

### Emulators and skipped tests

Each package's `bun run test` starts the emulators its suites compare against (`scripts/with-emulators.ts`: Firestore, Auth, Storage, Pub/Sub, each on a free port with its own state and its own temporary folder) and stops them afterwards, also when the run fails.
Nothing needs to be started by hand, and two runs side by side do not collide.
`scripts/test-all.ts` sets `CINDER_TEST_REQUIRE_SERVICES=1`, so a suite that cannot reach Postgres, an emulator or Chromium fails and says what is missing instead of skipping, and a package whose summary reports a skipped test fails the run.

The one test that does not run by default is the Python client suite of `packages/wire` (`src/__tests__/python-client.test.ts`), which needs a Python with Google's client library.
To run it:

```sh
python3 -m venv ~/.venvs/cinder-wire
~/.venvs/cinder-wire/bin/pip install google-cloud-firestore
WIRE_PYTHON=~/.venvs/cinder-wire/bin/python bun scripts/test-all.ts wire
```

Without `WIRE_PYTHON`, `test-all` reports it as the one allowed skip.

Opt-in, because it writes about 6 GiB of temporary files: the 2 GiB resumable upload of `packages/storage` (`bun run test:big-upload` there).

To run the parity scenarios with the benchmark against the official Firestore emulator:

```sh
cd packages/parity-tests
npm install          # installs firebase-tools, which supplies the emulator version and checksum
./emulator.sh start
bun run parity
./emulator.sh stop
```

The emulators use `demo-` project ids, which never reach Google and need no credentials.
Never point tests at a real project or a production database.

## Pull requests

- Keep each pull request to one change, with a clear description of what and why.
- Add or update tests for every behaviour change.
  Bug fixes start with a test that fails without the fix.
- Keep the public API of each package stable; call out any breaking change in the description.
- Run `bun scripts/leak-scan.ts` before you push.
  It fails on anything that looks like a secret, a private host, an IP address or a personal email address.
  If a hit is an intended test value, add it to `scripts/leak-scan.allow.json` with a reason.
- CI must be green: build, tests, leak scan, secret scanning, CodeQL and dependency review.

## Licence of contributions

Cinder is licensed under the [Apache License 2.0](LICENSE).
By submitting a contribution you agree that it is licensed under the same terms, as described in section 5 of the licence.
Only submit code you wrote yourself or have the right to contribute.
Do not copy code from the Firebase SDKs, the Firestore emulator or other Google sources; work from public documentation and observed behaviour.

## Naming

Firebase and Firestore are Google trademarks.
Do not use them in package names, binary names or logos.
Describe compatibility in a sentence instead, for example "works with code written for Cloud Firestore".

## Code of conduct

Everyone taking part follows our [code of conduct](CODE_OF_CONDUCT.md).
