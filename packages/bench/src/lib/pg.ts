// Throwaway Postgres databases for benchmarks: created on a local server, dropped afterwards.

import { randomBytes } from "node:crypto";
import pg from "pg";

export const DEFAULT_ADMIN_URL = "postgres://localhost:5432/postgres";

export interface ThrowawayDb {
  name: string;
  url: string;
  drop(): Promise<void>;
}

/** Hosts a benchmark may create and drop databases on. */
export function assertLocalPostgres(url: string, allowRemote = false): void {
  const host = new URL(url).hostname;
  if (["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(host) || allowRemote) return;
  throw new Error(`refusing to benchmark against Postgres on ${host}: use a local database (or --allow-remote-pg for one you own)`);
}

export async function createThrowawayDb(adminUrl = DEFAULT_ADMIN_URL, prefix = "cinder_bench"): Promise<ThrowawayDb> {
  const name = `${prefix}_${randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return {
    name,
    url: u.toString(),
    async drop() {
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect();
      try {
        await a.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [name]);
        await a.query(`drop database if exists ${name}`);
      } finally {
        await a.end();
      }
    },
  };
}
