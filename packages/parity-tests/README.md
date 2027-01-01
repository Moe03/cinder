# @cinderdb/parity-tests

Runs the same scenario scripts against two backends and diffs the results:

- **emulator**: real `firebase-admin` pointed at Google's Firestore emulator (project `demo-docstore`, never reaches Google, no credentials).
- **docstore**: `@cinderdb/admin` on a fresh throwaway Postgres database `docstore_parity_<random>` on a local server, dropped after the run.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Firestore are trademarks of Google LLC.
The emulator is Google's software; this package downloads it on your machine (checksum-verified) and never ships it.

Scenarios use only the `firebase-admin/firestore` API, so one script runs on both.
The emulator is the source of truth.

## Run it

Needs Java 11+, curl and a local Postgres (`CINDER_TEST_PG`, default `postgres://localhost:5432/postgres`).

```sh
cd packages/parity-tests
bun run parity              # downloads the emulator once, starts it, runs everything, stops it
```

`bun run test` (which `bun scripts/test-all.ts` runs) starts an emulator of its own on free ports, with its own pid file, runs every scenario without the benchmark, and stops it again, also when the run fails.
Set `CINDER_PARITY_EMULATOR_PORT` (and `CINDER_PARITY_EMULATOR_WS_PORT`) to pick the ports; an emulator already answering on that port is used and left running.
It never falls back to saved results and never skips: without Java the test fails and says so.

Or step by step:

```sh
./emulator.sh start         # downloads on first use, returns when 127.0.0.1:8089 answers
bun run-parity.ts           # all scenarios + latency bench, about 15 s
./emulator.sh stop
```

`CINDER_PARITY_MODULE` points the docstore backend at another module with the `firebase-admin/firestore` API (default `@cinderdb/admin`).

Useful options:

| Option | Effect |
|---|---|
| `--filter q_,tx_` | only scenarios whose id or group contains one of the words |
| `--only emulator` | run the scenarios on the emulator only (checks the scenarios themselves) |
| `--only docstore` | docstore only, compared with the saved emulator results |
| `--no-realtime` | skip `onSnapshot` scenarios |
| `--slow` | include slow scenarios (server-rejected queries, about 7 s each on the SDK) |
| `--no-bench` / `--bench-iterations N` | skip or size the latency benchmark (default 30 samples per op) |
| `--verbose` | full values in diffs |
| `--keep-db` | keep the Postgres database for inspection |
| `--require-emulator` | fail when the emulator is not reachable, instead of comparing with saved results |

Exit code: 0 when everything passes, 1 on any FAIL or SCENARIO-ERROR, 2 when there is neither an emulator nor saved emulator results to compare with.

Documents may be up to 8 MiB in cinder and 1 MiB in Firestore ([compatibility](../../docs/compatibility.md)), so `types_large_document` checks a document over 8 MiB, which both reject; a document between the two limits is the one documented difference and is not compared.

## Emulator

`./emulator.sh setup|start|stop|status|clear|logs`.

The jar version, URL and SHA-256 come from a local `firebase-tools` install when there is one, else from the version pinned in `emulator.sh` (override with `CINDER_EMULATOR_JAR`, `CINDER_EMULATOR_URL` and `CINDER_EMULATOR_SHA256`).
The jar is downloaded with resume support into `./.emulator/` and started with `java -jar` directly.
It is not kept in the shared `~/.cache/firebase/emulators`, because other firebase-tools versions on the machine delete jars they do not know from that cache.
Ports: 8089 (gRPC/REST), 9151 (websocket); override with `DOCSTORE_EMULATOR_PORT` / `DOCSTORE_EMULATOR_WS_PORT` (and `DOCSTORE_EMULATOR_HOST` for the runner).
`CINDER_EMULATOR_PIDFILE` and `CINDER_EMULATOR_LOG` move the pid and log files out of `./.emulator/`.
Needs Java 11+.

Without a running emulator the runner compares docstore against `reports/emulator-expected.json`, which every emulator run writes on your machine.
Reports are git-ignored and never published.

## Layout

| Path | What |
|---|---|
| `run-parity.ts` | runner: backends, per-scenario diff, summary table, latency, JSON report |
| `emulator.sh` | emulator lifecycle |
| `lib/backends.ts` | emulator backend; docstore backend (`createFirestore({ connectionString })` + `ensureSchema(db)`), throwaway database create/drop |
| `lib/context.ts` | the `Ctx` a scenario receives and the per-scenario timeout |
| `lib/normalize.ts` | snapshots, refs, timestamps, errors to plain JSON |
| `lib/bench.ts` | per-op latency (p50/p95) on a 200-doc seed |
| `scenarios/*.ts` | the scenarios, grouped by area; `scenarios/index.ts` lists them |
| `reports/latest.json` | last run; `reports/parity-<time>.json` per run (git-ignored) |

## Writing a scenario

```ts
{
  id: "q_example",          // unique; also the root collection name
  group: "queries",
  async run({ db, fs, col, id, rec, attempt, listen }) {
    await col().doc("a").set({ n: 1 });                     // col() = this scenario's root collection
    rec("doc", await col().doc("a").get());                  // record a value (normalised)
    await attempt("update missing", () => col().doc("x").update({ n: 1 }));  // records result or error code
    const l = listen(col().where("n", ">", 0));              // onSnapshot; await l.next() per event
  },
}
```

Use `fs.FieldValue`, `fs.FieldPath`, `fs.Timestamp`, `fs.Filter`, `fs.GeoPoint` (never import them directly), so each backend gets its own classes.
Build queries inside `attempt` (or the lazy `q(label, () => query)` helpers) because invalid queries throw while being built.
Scenarios must be deterministic: fixed ids, fixed past timestamps, await every write before the next listener step.

## Normalisation

- Timestamps within one hour of now are server-generated and become `"<recent-ts>"`; other timestamps keep `[seconds, nanos]`.
- `createTime` / `updateTime` / `writeTime` become `"<present>"`.
- Map keys are sorted; array and result order is kept (Firestore defines query order).
- Errors: gRPC / Firestore codes become `"not-found"` etc.
  Errors without a code (firebase-admin's client-side validation) become `"client-error(no code)"`, so a backend that throws a coded error where the SDK throws a plain one, or the reverse, shows as a difference.
- Error messages are recorded next to the code but not compared.
- A record label containing `[emulator-quirk]` documents a known emulator-vs-production difference and is never compared.

## Latency

`reports/latest.json` has `latency.emulator` and `latency.docstore`, each op with `n, errors, p50, p95, mean, min, max` in ms.
The emulator is an in-memory JVM process on the same machine, so its numbers are a local baseline, not production Firestore latency.
