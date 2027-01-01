// Test helpers: a private Firestore emulator (project demo-backfill) and throwaway Postgres databases.
// Synthetic data only; nothing here can reach Google (demo- project ids never leave the emulator).

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";

export const PROJECT = "demo-backfill";
export const EMU_HOST = "127.0.0.1";
export const EMU_PORT = Number(process.env.BACKFILL_EMULATOR_PORT ?? 8189);
export const EMU = `${EMU_HOST}:${EMU_PORT}`;
export const PG_ADMIN_URL = process.env.CINDER_TEST_PG_URL ?? process.env.BACKFILL_PG_URL ?? "postgres://localhost:5432/postgres";

// Must be set before firebase-admin creates a Firestore instance.
process.env.FIRESTORE_EMULATOR_HOST = EMU;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const HERE = import.meta.dir ?? __dirname;

function findJar(): string {
  if (process.env.BACKFILL_EMULATOR_JAR) return process.env.BACKFILL_EMULATOR_JAR;
  const dirs = [resolve(HERE, "../../test/.emulator"), join(homedir(), ".cache/firebase/emulators")];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    const jars = readdirSync(d).filter((f) => /^cloud-firestore-emulator-v[\d.]+\.jar$/.test(f)).sort();
    if (jars.length) return join(d, jars[jars.length - 1]);
  }
  throw new Error("Firestore emulator jar not found: run `npx -y firebase-tools@latest setup:emulators:firestore` or set BACKFILL_EMULATOR_JAR");
}

async function emulatorUp(): Promise<boolean> {
  try {
    const r = await fetch(`http://${EMU}/`, { signal: AbortSignal.timeout(1500) });
    return r.ok || r.status < 500;
  } catch {
    return false;
  }
}

/** Starts the emulator in the background if it is not running (bounded wait, ~50 s). */
export async function ensureEmulator(): Promise<void> {
  if (await emulatorUp()) return;
  const jar = findJar();
  const env = { ...process.env };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.GOOGLE_CLOUD_PROJECT;
  delete env.GCLOUD_PROJECT;
  const child = spawn(
    "java",
    ["-Duser.language=en", "-jar", jar, "--host", EMU_HOST, "--port", String(EMU_PORT), "--websocket_port", String(EMU_PORT + 1000), "--project_id", PROJECT, "--single_project_mode", "true"],
    { detached: true, stdio: "ignore", env }
  );
  child.unref();
  for (let i = 0; i < 100; i++) {
    if (await emulatorUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Firestore emulator did not start within 50 s");
}

export async function clearEmulator(): Promise<void> {
  const r = await fetch(`http://${EMU}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  if (!r.ok) throw new Error(`clear emulator: ${r.status}`);
}

/** Runs the emulator's export (same LevelDB/EntityProto format as a managed export). Returns the export folder. */
export async function exportEmulator(): Promise<string> {
  const base = mkdtempSync(join(process.env.BACKFILL_TMP ?? tmpdir(), "backfill-export-"));
  const r = await fetch(`http://${EMU}/emulator/v1/projects/${PROJECT}:export`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ database: `projects/${PROJECT}/databases/(default)`, export_directory: base }),
  });
  if (!r.ok) throw new Error(`export failed: ${r.status} ${await r.text()}`);
  const sub = readdirSync(base).filter((f) => f.startsWith("firestore_export"));
  if (sub.length !== 1) throw new Error(`unexpected export layout in ${base}`);
  return join(base, sub[0]);
}

export async function getDb(name = `t${Date.now()}`) {
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = initializeApp({ projectId: PROJECT }, `backfill-${name}-${Math.random().toString(36).slice(2)}`);
  const db = getFirestore(app);
  db.settings({ useBigInt: true });
  return db;
}

export interface TempDb {
  name: string;
  url: string;
  pool: pg.Pool;
  drop(): Promise<void>;
}

export async function createTempDb(): Promise<TempDb> {
  const name = `cinder_backfill_test_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: PG_ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = PG_ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  const pool = new pg.Pool({ connectionString: url, max: 12 });
  return {
    name,
    url,
    pool,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: PG_ADMIN_URL });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

export function scratchDir(): string {
  const d = join(process.env.BACKFILL_TMP ?? tmpdir(), "backfill-tests");
  mkdirSync(d, { recursive: true });
  return d;
}
