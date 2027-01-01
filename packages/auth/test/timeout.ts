// Preloaded by bunfig.toml. Each test file creates and migrates its own Postgres database in beforeAll; on a loaded
// machine (other suites on the same Postgres) that can pass bun's 5 s default and fail the whole file. bunfig has no
// timeout key, so the default for tests and hooks is set here.
import { setDefaultTimeout } from "bun:test";

setDefaultTimeout(20_000);
