// The two backends the parity harness compares:
//   emulator - real firebase-admin pointed at the local Firestore emulator (demo- project).
//   docstore - @cinderdb/admin on a fresh throwaway Postgres database (local only).

import pg from "pg";
import type { Firestore, FsModule } from "./types";

export const EMULATOR_HOST = process.env.DOCSTORE_EMULATOR_HOST || "127.0.0.1:8089";
export const EMULATOR_PROJECT = "demo-docstore";
export const PG_ADMIN_URL =
  process.env.CINDER_TEST_PG || process.env.DOCSTORE_TEST_PG || process.env.DOCSTORE_PG_ADMIN_URL || "postgres://localhost:5432/postgres";

function assertLocalPg(url: string) {
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`refusing non-local Postgres ${host}`);
}

export interface Backend {
  name: "emulator" | "docstore";
  db: Firestore;
  /** A second client with useBigInt. */
  exact: Firestore;
  fs: FsModule;
  /** Wipe all data (between runs). */
  reset(): Promise<void>;
  close(): Promise<void>;
  info: Record<string, unknown>;
}

function assertLocal(hostPort: string) {
  const host = hostPort.split(":")[0];
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
    throw new Error(`refusing to run against non-local emulator host ${hostPort}`);
  }
}

export async function emulatorReachable(): Promise<boolean> {
  try {
    const res = await fetch(`http://${EMULATOR_HOST}/`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function createEmulatorBackend(): Promise<Backend> {
  assertLocal(EMULATOR_HOST);
  // Never pick up real credentials; the emulator needs none.
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  process.env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
  process.env.GCLOUD_PROJECT = EMULATOR_PROJECT;
  const app = await import("firebase-admin/app");
  const fsmod = await import("firebase-admin/firestore");
  const existing = app.getApps().find((a) => a.name === "docstore-parity");
  const fbApp = existing ?? app.initializeApp({ projectId: EMULATOR_PROJECT }, "docstore-parity");
  const db = fsmod.getFirestore(fbApp);
  try {
    db.settings({ ignoreUndefinedProperties: false });
  } catch {
    // settings() can only be called once; fine on re-use.
  }
  const bigApp = app.getApps().find((a) => a.name === "docstore-parity-bigint") ?? app.initializeApp({ projectId: EMULATOR_PROJECT }, "docstore-parity-bigint");
  const exact = fsmod.getFirestore(bigApp);
  try {
    exact.settings({ useBigInt: true });
  } catch {
    // As above.
  }
  const reset = async () => {
    const url = `http://${EMULATOR_HOST}/emulator/v1/projects/${EMULATOR_PROJECT}/databases/(default)/documents`;
    const res = await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`emulator reset failed: ${res.status}`);
  };
  return {
    name: "emulator",
    db,
    exact,
    fs: {
      FieldValue: fsmod.FieldValue,
      FieldPath: fsmod.FieldPath,
      Timestamp: fsmod.Timestamp,
      Filter: fsmod.Filter,
      GeoPoint: fsmod.GeoPoint,
      AggregateField: fsmod.AggregateField,
    },
    reset,
    close: async () => {
      await Promise.allSettled([db.terminate(), exact.terminate()]);
      await Promise.allSettled([app.deleteApp(fbApp), app.deleteApp(bigApp)]);
    },
    info: { host: EMULATOR_HOST, project: EMULATOR_PROJECT },
  };
}

// ---------- docstore ----------

const SCHEMA_FALLBACK = `
create sequence if not exists docstore_version_seq;
create table if not exists docstore_docs (
  path        text primary key,
  parent      text not null,
  coll_id     text not null,
  doc_id      text not null,
  data        jsonb not null,
  version     bigint not null default nextval('docstore_version_seq'),
  deleted     boolean not null default false,
  create_time timestamptz not null default now(),
  update_time timestamptz not null default now()
);
create index if not exists docstore_docs_parent_idx  on docstore_docs (parent, doc_id) where not deleted;
create index if not exists docstore_docs_coll_idx    on docstore_docs (coll_id) where not deleted;
create index if not exists docstore_docs_version_idx on docstore_docs (version);
create index if not exists docstore_docs_data_gin    on docstore_docs using gin (data jsonb_path_ops);
`;

export async function createDatabase(): Promise<{ name: string; url: string }> {
  assertLocalPg(PG_ADMIN_URL);
  const name = `docstore_parity_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: PG_ADMIN_URL, connectionTimeoutMillis: 5000 });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const u = new URL(PG_ADMIN_URL);
  u.pathname = `/${name}`;
  return { name, url: u.toString() };
}

export async function dropDatabase(name: string): Promise<void> {
  if (!/^docstore_parity_[a-z0-9]+$/.test(name)) throw new Error(`refusing to drop ${name}`);
  const admin = new pg.Client({ connectionString: PG_ADMIN_URL, connectionTimeoutMillis: 5000 });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${name} with (force)`);
  } finally {
    await admin.end();
  }
}

/** Drop leftovers from crashed earlier runs (older than one hour is not knowable, so all of them). */
export async function dropStaleDatabases(): Promise<string[]> {
  const admin = new pg.Client({ connectionString: PG_ADMIN_URL, connectionTimeoutMillis: 5000 });
  await admin.connect();
  try {
    const r = await admin.query(`select datname from pg_database where datname like 'docstore_parity_%'`);
    const names: string[] = r.rows.map((x: any) => x.datname);
    for (const n of names) await admin.query(`drop database if exists ${n} with (force)`);
    return names;
  } finally {
    await admin.end();
  }
}

/**
 * @cinderdb/admin over the throwaway database. The adapter also accepts other factory names
 * (initializeFirestore, connect, ...) so the same harness can check other implementations of the
 * firebase-admin/firestore API: point CINDER_PARITY_MODULE at their entry module.
 */
export async function createDocstoreBackend(dbUrl: string): Promise<Backend> {
  process.env.DOCSTORE_DATABASE_URL = dbUrl;
  process.env.DOCSTORE_PG_URL = dbUrl;
  process.env.DOCSTORE_TEST_DATABASE_URL = dbUrl;

  const mod: any = await import(process.env.CINDER_PARITY_MODULE || "@cinderdb/admin");

  const opts = { connectionString: dbUrl, databaseUrl: dbUrl, url: dbUrl };
  let db: any;
  for (const f of ["createFirestore", "initializeFirestore", "initDocstore", "createDocstore", "connect"]) {
    if (typeof mod[f] === "function") {
      db = await mod[f](opts);
      break;
    }
  }
  if (!db && typeof mod.getFirestore === "function") db = await mod.getFirestore();
  if (!db) {
    throw new Error(
      `the module exports none of createFirestore/initializeFirestore/initDocstore/getFirestore (exports: ${Object.keys(mod).join(", ")})`
    );
  }

  const schemaFn =
    ["ensureSchema", "migrate", "init", "initSchema"].map((f) => (typeof mod[f] === "function" ? () => mod[f](db, opts) : null)).find(Boolean) ??
    ["ensureSchema", "migrate", "init", "initSchema"].map((f) => (typeof db[f] === "function" ? () => db[f]() : null)).find(Boolean);
  if (schemaFn) {
    await schemaFn();
  } else {
    const c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
    try {
      await c.query(SCHEMA_FALLBACK);
    } finally {
      await c.end();
    }
  }

  const exact: any = typeof mod.createFirestore === "function" ? await mod.createFirestore({ ...opts, useBigInt: true }) : db;

  const missing = ["FieldValue", "FieldPath", "Timestamp", "Filter"].filter((k) => !mod[k]);
  const reset = async () => {
    const c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
    try {
      await c.query(`truncate docstore_docs`);
    } finally {
      await c.end();
    }
  };
  return {
    name: "docstore",
    db,
    exact,
    fs: {
      FieldValue: mod.FieldValue,
      FieldPath: mod.FieldPath,
      Timestamp: mod.Timestamp,
      Filter: mod.Filter,
      GeoPoint: mod.GeoPoint,
      AggregateField: mod.AggregateField,
    },
    reset,
    close: async () => {
      if (exact !== db) await Promise.resolve(exact.terminate?.()).catch(() => {});
      for (const f of ["terminate", "close", "end"]) {
        if (typeof db[f] === "function") {
          await Promise.resolve(db[f]()).catch(() => {});
          break;
        }
      }
      for (const f of ["closeDocstore", "closeAll", "shutdown", "close"]) {
        if (typeof mod[f] === "function") {
          await Promise.resolve(mod[f]()).catch(() => {});
          break;
        }
      }
    },
    info: { database: dbUrl.replace(/\/\/[^@]*@/, "//"), missingExports: missing, schema: schemaFn ? "facade" : "contract-ddl" },
  };
}
