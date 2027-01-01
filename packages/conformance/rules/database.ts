// The Postgres database Cinder's dev stack uses in the conformance runs (conformance agent n=5: cinder_conf5).
import pg from "pg";

export const DATABASE_URL = process.env.CINDER_CONF_DATABASE_URL || "postgres://localhost:5432/cinder_conf5";

/** Creates the database when it does not exist. */
export async function ensureDatabase(url = DATABASE_URL): Promise<void> {
  const u = new URL(url);
  const name = u.pathname.slice(1);
  u.pathname = "/postgres";
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    const r = await c.query("select 1 from pg_database where datname = $1", [name]);
    if (!r.rowCount) await c.query(`create database "${name.replace(/"/g, '""')}"`);
  } finally {
    await c.end();
  }
}
