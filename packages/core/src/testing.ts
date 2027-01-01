// Test helpers: throwaway local Postgres databases (docstore_test_<random>, dropped afterwards) and a gate
// that skips database tests cleanly when no local Postgres is running.
//
// CINDER_TEST_REQUIRE_SERVICES=1 (set by scripts/test-all.ts and scripts/with-emulators.ts) turns every such skip
// into a failure: a full test run must never pass because the service a suite needs was missing.
//
// Env: CINDER_TEST_PG (or CINDER_PG_ADMIN_URL; the DOCSTORE_* names also work), an admin connection to a LOCAL server that may create and
// drop databases. Default postgres://localhost:5432/postgres. Remote hosts are refused.
import pg from "pg";
import { cinderEnv } from "./routing";

export const TEST_PG_URL = cinderEnv().DOCSTORE_TEST_PG || cinderEnv().DOCSTORE_PG_ADMIN_URL || "postgres://localhost:5432/postgres";
const ADMIN_URL = TEST_PG_URL;

/** True when the local test Postgres accepts connections (1.5 s timeout). Never contacts a remote host. */
export async function pgAvailable(url: string = TEST_PG_URL): Promise<boolean> {
  try {
    assertLocal(url);
  } catch {
    return false;
  }
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  c.on("error", () => {});
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    await c.end().catch(() => {});
    return false;
  }
}

let probe: Promise<boolean> | null = null;
let warned = false;

/** Whether database tests can run in this process (probed once). */
export function pgReady(): Promise<boolean> {
  probe ??= pgAvailable();
  return probe;
}

type AnyFn = ((...args: any[]) => any) & { skip?: (...args: any[]) => any };

/**
 * Wraps bun:test's describe / test / hooks so a file that needs Postgres is skipped (not failed) when none is
 * running: describe and test become their `.skip` forms and hooks become no-ops.
 *
 *   import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
 *   const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
 */
export async function pgGate<T extends Record<string, AnyFn>>(fns: T): Promise<T> {
  if (await pgReady()) return fns;
  requireService(false, `a local Postgres at ${TEST_PG_URL.replace(/\/\/[^@]*@/, "//")}`, "start Postgres or set CINDER_TEST_PG");
  if (!warned) {
    warned = true;
    console.warn(`[cinder tests] no local Postgres at ${TEST_PG_URL.replace(/\/\/[^@]*@/, "//")}: database tests skipped`);
  }
  const out: Record<string, AnyFn> = {};
  for (const [k, f] of Object.entries(fns)) {
    if (/^(before|after)(All|Each)$/.test(k)) out[k] = () => {};
    else out[k] = typeof f.skip === "function" ? f.skip : f;
  }
  return out as T;
}

/** True when CINDER_TEST_REQUIRE_SERVICES=1: a suite must fail, not skip, when a service it needs is missing. */
export function servicesRequired(): boolean {
  return process.env.CINDER_TEST_REQUIRE_SERVICES === "1";
}

/**
 * For a suite that skips without a service: throws when services are required (CINDER_TEST_REQUIRE_SERVICES=1) and
 * `ok` is false, so the run fails and says what was missing. Returns `ok`.
 */
export function requireService(ok: boolean, what: string, hint = ""): boolean {
  if (!ok && servicesRequired()) throw new Error(`[cinder tests] ${what} is not reachable and CINDER_TEST_REQUIRE_SERVICES=1${hint ? ` (${hint})` : ""}`);
  return ok;
}

function assertLocal(url: string) {
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`refusing non-local Postgres ${host}`);
}

export interface TestDb {
  name: string;
  url: string;
  pool: pg.Pool;
  drop(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  assertLocal(ADMIN_URL);
  const name = `docstore_test_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 5000 });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pool = new pg.Pool({ connectionString: url, max: 10, statement_timeout: 20000 } as any);
  // drop() ends connections that are still closing. That must not fail whichever test runs next; queries still reject.
  pool.on("error", () => {});
  pool.on("connect", (c) => void c.on("error", () => {}));
  return {
    name,
    url,
    pool,
    async drop() {
      await pool.end().catch(() => {});
      if (!/^docstore_test_[a-z0-9]+$/.test(name)) throw new Error(`refusing to drop ${name}`);
      const a = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 5000 });
      await a.connect();
      try {
        await a.query(`drop database if exists ${name} with (force)`);
      } finally {
        await a.end();
      }
    },
  };
}
