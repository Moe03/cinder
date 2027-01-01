// Throwaway Postgres databases for the sync tests. Local servers only: CINDER_TEST_PG_URL (default
// postgres://localhost:5432/postgres) must point at localhost, so a test can never touch a shared database.

import { randomBytes } from "node:crypto";
import pg from "pg";

export const ADMIN_URL = process.env.CINDER_TEST_PG_URL ?? "postgres://localhost:5432/postgres";

function assertLocal(url: string) {
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(host)) {
    throw new Error(`CINDER_TEST_PG_URL must point at a local Postgres (got host ${host})`);
  }
}

export interface TestDb {
  name: string;
  url: string;
  drop(): Promise<void>;
}

export async function createTestDb(prefix = "cinder_sync_test"): Promise<TestDb> {
  assertLocal(ADMIN_URL);
  const name = `${prefix}_${randomBytes(4).toString("hex")}`;
  const a = new pg.Client({ connectionString: ADMIN_URL });
  await a.connect();
  try {
    await a.query(`create database ${name}`);
  } finally {
    await a.end();
  }
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  return {
    name,
    url,
    async drop() {
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      try {
        await c.query(`drop database if exists ${name} with (force)`);
      } finally {
        await c.end();
      }
    },
  };
}
