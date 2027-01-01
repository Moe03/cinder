// cinder.migrate.json: what is being migrated and where to. Written by `cinder migrate init`, edited by hand after.
// It never holds a secret: Postgres URLs come from environment variables named here, storage credentials from the
// same CINDER_S3_* / CINDER_BUNNY_* variables the storage CLI reads.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type MigrateMode = "rehearsal" | "live";

export interface MigrateConfig {
  version: 1;
  /**
   * rehearsal: the source is the Firebase emulator suite (hosts below); nothing ever reaches Google.
   * live: the source is a real Firebase project; every step that needs Google prints the exact gcloud / firebase
   * commands for you to run, and reads only what those commands produced (plus read-only Firestore checks).
   */
  mode: MigrateMode;
  /** Firebase project id. */
  project: string;
  /** Firestore database id (default "(default)"). */
  database: string;
  /** Project files, relative to this config file. Missing ones are skipped by the steps that use them. */
  files: {
    firebaseJson?: string;
    firestoreRules?: string;
    firestoreIndexes?: string;
    storageRules?: string;
    functions?: string;
  };
  /** Emulator hosts (rehearsal only). */
  emulators?: { firestore: string; auth: string; storage: string };
  postgres: {
    /** Environment variable that holds the Cinder Postgres URL. */
    urlEnv: string;
    /** Environment variable of the auth database URL (default: the same database). */
    authUrlEnv?: string;
    /**
     * `--rehearsal` on a live config: environment variable of a scratch Postgres database for the rehearsal
     * (default CINDER_REHEARSAL_DATABASE_URL; never the live one).
     */
    rehearsalUrlEnv?: string;
  };
  auth: {
    /** A `firebase auth:export --format=json` file (live). Rehearsal reads the Auth emulator itself. */
    exportFile?: string;
    /**
     * The project's password hash parameters: the Identity Toolkit admin config JSON (signIn.hashConfig), a JSON
     * object with signerKey / saltSeparator / rounds / memCost, or the console's text block.
     */
    hashConfigFile?: string;
  };
  storage: {
    /** Buckets to copy (default: <project>.appspot.com). */
    buckets: string[];
    /** Destination: "fs:<dir>" (relative to this file), "s3" or "bunny" (credentials from the environment). */
    to: string;
    /** Base URL that serves the destination's objects publicly (needed for URL checks and rewriting with fs). */
    publicBaseUrl?: string;
  };
  /** The Cinder server URLs your app will use: they go into initializeApp by the codemod. */
  urls: { firestoreUrl?: string; authUrl?: string; storageUrl?: string };
  codemod: {
    /** Folders or files to convert, relative to this file (default: the whole app folder). */
    paths: string[];
    admin: "switch" | "direct";
    envPrefix?: string;
  };
  /** Live mode: where the generated gcloud commands put things. */
  gcp: {
    region: string;
    /** Location of the Firestore database (nam5, eur3, or a region): Eventarc triggers for it must live there. */
    firestoreLocation: string;
    /** gs:// bucket for the managed Firestore export. */
    exportBucket: string;
    /** Cloud Run service name of the change relay. */
    relayService: string;
    /** Pub/Sub topic id of the change feed. */
    topic: string;
  };
}

export const CONFIG_FILE = "cinder.migrate.json";
export const WORK_DIR = ".cinder";

export function defaultConfig(project: string, mode: MigrateMode): MigrateConfig {
  return {
    version: 1,
    mode,
    project,
    database: "(default)",
    files: {},
    postgres: { urlEnv: "CINDER_DATABASE_URL" },
    auth: {},
    storage: { buckets: [`${project}.appspot.com`], to: `fs:${WORK_DIR}/storage-data` },
    urls: {},
    codemod: { paths: ["."], admin: "switch" },
    gcp: { region: "us-central1", firestoreLocation: "nam5", exportBucket: `gs://${project}-cinder-export`, relayService: "cinder-relay", topic: "cinder-firestore-events" },
  };
}

const HOST_RE = /^[A-Za-z0-9.-]+:\d{1,5}$|^\[[0-9a-fA-F:]+\]:\d{1,5}$/;
const PROJECT_RE = /^[a-z][a-z0-9-]{4,62}[a-z0-9]$/;

/** Throws with every problem at once. `rehearsal`: validate for a rehearsal run (emulator hosts required). */
export function validateConfig(c: MigrateConfig, file = CONFIG_FILE, rehearsal = c?.mode === "rehearsal"): MigrateConfig {
  const problems: string[] = [];
  if (!c || typeof c !== "object") throw new Error(`${file}: not a JSON object`);
  if (c.version !== 1) problems.push(`version must be 1`);
  if (c.mode !== "rehearsal" && c.mode !== "live") problems.push(`mode must be "rehearsal" or "live"`);
  if (!c.project || !PROJECT_RE.test(c.project)) problems.push(`project must be a Firebase project id (got ${JSON.stringify(c.project)})`);
  if (!c.database) problems.push(`database is required ("(default)" for the default database)`);
  if (!c.postgres?.urlEnv || !/^[A-Z_][A-Z0-9_]*$/.test(c.postgres.urlEnv)) problems.push(`postgres.urlEnv must name an environment variable`);
  for (const k of ["authUrlEnv", "rehearsalUrlEnv"] as const) {
    if (c.postgres?.[k] && !/^[A-Z_][A-Z0-9_]*$/.test(c.postgres[k]!)) problems.push(`postgres.${k} must name an environment variable`);
  }
  if (rehearsal) {
    for (const k of ["firestore", "auth", "storage"] as const) {
      const h = c.emulators?.[k];
      if (!h || !HOST_RE.test(h)) problems.push(`emulators.${k} must be host:port in rehearsal mode`);
    }
  }
  if (!Array.isArray(c.storage?.buckets)) problems.push(`storage.buckets must be a list`);
  if (!c.storage?.to || !(c.storage.to.startsWith("fs:") || c.storage.to === "s3" || c.storage.to === "bunny")) problems.push(`storage.to must be fs:<dir>, s3 or bunny`);
  if (!Array.isArray(c.codemod?.paths)) problems.push(`codemod.paths must be a list`);
  if (c.codemod && c.codemod.admin !== "switch" && c.codemod.admin !== "direct") problems.push(`codemod.admin must be switch or direct`);
  if (problems.length) throw new Error(`${file}:\n  ${problems.join("\n  ")}`);
  return c;
}

export function loadConfig(file: string, rehearsal?: boolean): MigrateConfig {
  if (!existsSync(file)) throw new Error(`${file} not found: run \`cinder migrate init\` first (or pass --config)`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  const d = defaultConfig((raw as MigrateConfig)?.project ?? "", (raw as MigrateConfig)?.mode ?? "live");
  const c = raw as MigrateConfig;
  // Fill in sections added in later versions of this file.
  const merged: MigrateConfig = {
    ...d,
    ...c,
    files: { ...d.files, ...c.files },
    postgres: { ...d.postgres, ...c.postgres },
    auth: { ...d.auth, ...c.auth },
    storage: { ...d.storage, ...c.storage },
    urls: { ...d.urls, ...c.urls },
    codemod: { ...d.codemod, ...c.codemod },
    gcp: { ...d.gcp, ...c.gcp },
  };
  return validateConfig(merged, file, rehearsal ?? merged.mode === "rehearsal");
}

/**
 * The config a rehearsal of a live migration runs with: mode rehearsal, storage into the rehearsal folder (never
 * the live destination), no public base URL. The emulator hosts come from the config.
 */
export function rehearsalOf(c: MigrateConfig): MigrateConfig {
  return {
    ...c,
    mode: "rehearsal",
    storage: { ...c.storage, to: `fs:${WORK_DIR}/rehearsal/storage-data`, publicBaseUrl: undefined },
  };
}

export function saveConfig(file: string, c: MigrateConfig): void {
  validateConfig(c, file);
  writeFileSync(file + ".tmp", JSON.stringify(c, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

/** A path from the config, made absolute against the config file's folder. */
export function fromConfig(configFile: string, p: string): string {
  return isAbsolute(p) ? p : resolve(dirname(configFile), p);
}

export function workDir(configFile: string, rehearsalOverride = false): string {
  const base = join(dirname(resolve(configFile)), WORK_DIR);
  return rehearsalOverride ? join(base, "rehearsal") : base;
}
