// Throwaway local Postgres databases for tests: cinder_test_<random>, dropped afterwards.
// CINDER_TEST_PG_URL names the admin connection (default postgres://localhost:5432/postgres); only local hosts.
import pg from "pg";

export const ADMIN_URL = process.env.CINDER_TEST_PG_URL || "postgres://localhost:5432/postgres";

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
  const name = `cinder_test_${Math.random().toString(36).slice(2, 10)}`;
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
  return {
    name,
    url,
    pool,
    async drop() {
      await pool.end().catch(() => {});
      if (!/^cinder_test_[a-z0-9]+$/.test(name)) throw new Error(`refusing to drop ${name}`);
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
