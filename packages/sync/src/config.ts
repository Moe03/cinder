// Configuration of the live copy: one or more targets. A target is one Firestore database copied into one Postgres
// schema, with its own Pub/Sub subscriptions, credentials, mode file and rules. Targets are independent: each has
// its own ledger and tables (in its schema), its own consumer lock, and its own kill switch.
//
// Sources, first match wins:
//   1. code: loadSyncConfig({ targets: [...] }) / resolveTarget(...)
//   2. a JSON file: --config <file> or CINDER_SYNC_CONFIG=<file>
//        { "targets": [ { "name": "main", "firestore": { "project": "my-project" }, ... }, ... ] }
//   3. environment, for a single target named "default":
//        CINDER_SYNC_PROJECT                Firestore (GCP) project id (required)
//        CINDER_SYNC_DATABASE               Firestore database id (default "(default)")
//        CINDER_SYNC_PG_URL                 Postgres connection URL (required for commands that touch Postgres)
//        CINDER_SYNC_PG_SCHEMA              Postgres schema (default: public for "(default)", docstore_<id> otherwise,
//                                           the same schema @cinderdb/admin uses for that database)
//        CINDER_SYNC_SUBSCRIPTION           Pub/Sub subscription the consumer applies from (projects/<p>/subscriptions/<s>)
//        CINDER_SYNC_OBSERVE_SUBSCRIPTION second subscription on the same topic, read in observe mode (optional)
//        CINDER_SYNC_KEY_FILE               service account key JSON (Pub/Sub pull, Monitoring read, Firestore read)
//        CINDER_SYNC_TOKEN_FILE             alternative for Firestore reads: a file holding an access token
//        CINDER_SYNC_MODE_FILE            kill switch file: apply | observe | off (default: none, mode from CINDER_SYNC_MODE)
//        CINDER_SYNC_MODE                   mode when there is no mode file or it is unreadable (default off)
//        CINDER_SYNC_STATUS_PORT            consumer status port on 127.0.0.1 (default 7420; 0 = no status server)
//        CINDER_SYNC_RULES                  JSON RulesConfig ({"include":[...],"exclude":[...],"hold":[...],"protect":[...]})
//
// In a config file, every string value may reference the environment as ${NAME}, so secrets (a Postgres URL with a
// password) stay out of the file: "url": "${MAIN_PG_URL}". An unset variable is an error.
//
// Emulators (tests and rehearsals): PUBSUB_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST apply to every target.

import { readFileSync } from "node:fs";
import { schemaForDatabaseId } from "@cinderdb/core";
import type { CdcMode } from "./mode";
import { PathRules, type RulesConfig } from "./rules";

export interface SyncTargetConfig {
  /** Short unique name: letters, digits, "-" and "_". Used in logs, /status and --target. */
  name: string;
  firestore: {
    project: string;
    /** Firestore database id (default "(default)"). */
    database?: string;
  };
  postgres?: {
    /** Connection URL. Prefer urlEnv or ${NAME} in a file, so the password is not written down. */
    url?: string;
    /** Name of an environment variable that holds the URL. */
    urlEnv?: string;
    /** Schema of the docstore tables (default: the @cinderdb/admin schema of this database id). */
    schema?: string;
    /** Pool size (default 4). */
    max?: number;
  };
  pubsub?: {
    /** projects/<p>/subscriptions/<s>: the consumer applies from it. */
    subscription?: string;
    /** Optional second subscription on the same topic, consumed in observe mode (decide and count only). */
    observeSubscription?: string;
    /** Dead-letter subscription, checked by the drain check (optional). */
    deadLetterSubscription?: string;
    /** The Eventarc trigger's own push subscription, checked by the drain check (optional). */
    triggerSubscription?: string;
  };
  credentials?: {
    /** Service account key JSON. */
    keyFile?: string;
    /** File holding a Firestore access token (re-read on change), instead of keyFile for Firestore reads. */
    tokenFile?: string;
  };
  /** Kill switch file: apply | observe | off. */
  modeFile?: string;
  /** Mode when there is no mode file or it is unreadable (default off: a broken file never turns writes on). */
  defaultMode?: CdcMode;
  /** Consumer status server port on 127.0.0.1 (default 7420 + target index; 0 = none). */
  statusPort?: number;
  /** Which paths are copied, dropped, held or protected. */
  rules?: RulesConfig;
  /** Reconcile sample sizes, and the collection ids whose documents get near 1 MiB (always re-checked). */
  reconcile?: { random?: number; recent?: number; largeGroups?: string[] };
  existCheck?: { newPerRun?: number; maxWatch?: number; ratePerSec?: number; weights?: Record<string, number> };
  /** Hours of cdc_received_events kept (default 72). */
  receivedRetentionHours?: number;
}

export interface SyncConfig {
  targets: SyncTargetConfig[];
}

/** A validated target with defaults filled in. */
export interface SyncTarget {
  name: string;
  project: string;
  database: string;
  schema: string;
  pgUrl: string | undefined;
  pgMax: number;
  subscription: string | undefined;
  observeSubscription: string | undefined;
  deadLetterSubscription: string | undefined;
  triggerSubscription: string | undefined;
  keyFile: string | undefined;
  tokenFile: string | undefined;
  modeFile: string | undefined;
  defaultMode: CdcMode;
  statusPort: number;
  rules: PathRules;
  reconcile: { random: number; recent: number; largeGroups: string[] };
  existCheck: { newPerRun: number; maxWatch: number; ratePerSec: number; weights: Record<string, number> };
  receivedRetentionHours: number;
}

const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const SUB_RE = /^projects\/[^/]+\/subscriptions\/[^/]+$/;
const MODES: CdcMode[] = ["apply", "observe", "off"];

type Env = Record<string, string | undefined>;

/** Replace ${NAME} in every string of a parsed JSON value. */
export function expandEnv<T>(v: T, env: Env = process.env, where = "config"): T {
  if (typeof v === "string") {
    return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
      const x = env[name];
      if (x === undefined) throw new Error(`${where}: environment variable ${name} is not set`);
      return x;
    }) as unknown as T;
  }
  if (Array.isArray(v)) return v.map((x, i) => expandEnv(x, env, `${where}[${i}]`)) as unknown as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = typeof x === "function" ? x : expandEnv(x, env, `${where}.${k}`);
    return out as T;
  }
  return v;
}

/** Validate one target and fill in defaults. */
export function resolveTarget(t: SyncTargetConfig, index = 0, env: Env = process.env): SyncTarget {
  const where = `target ${JSON.stringify(t?.name ?? index)}`;
  if (!t || typeof t !== "object") throw new Error(`${where}: not an object`);
  if (!NAME_RE.test(t.name ?? "")) throw new Error(`${where}: name must be 1-40 letters, digits, "-" or "_"`);
  if (!t.firestore?.project) throw new Error(`${where}: firestore.project is required`);
  const database = t.firestore.database || "(default)";
  const schema = t.postgres?.schema || schemaForDatabaseId(database);
  if (!SCHEMA_RE.test(schema)) throw new Error(`${where}: unsupported Postgres schema name ${JSON.stringify(schema)}`);
  const pgUrl = t.postgres?.url || (t.postgres?.urlEnv ? env[t.postgres.urlEnv] : undefined);
  if (t.postgres?.urlEnv && !pgUrl) throw new Error(`${where}: environment variable ${t.postgres.urlEnv} (postgres.urlEnv) is not set`);
  for (const [k, s] of Object.entries(t.pubsub ?? {})) {
    if (s !== undefined && !SUB_RE.test(s)) throw new Error(`${where}: pubsub.${k} must look like projects/<project>/subscriptions/<name>`);
  }
  if (t.pubsub?.subscription && t.pubsub.subscription === t.pubsub.observeSubscription) {
    throw new Error(`${where}: the observe subscription must be a different subscription than the apply one`);
  }
  const defaultMode = t.defaultMode ?? "off";
  if (!MODES.includes(defaultMode)) throw new Error(`${where}: defaultMode must be apply, observe or off`);
  return {
    name: t.name,
    project: t.firestore.project,
    database,
    schema,
    pgUrl,
    pgMax: t.postgres?.max ?? 4,
    subscription: t.pubsub?.subscription,
    observeSubscription: t.pubsub?.observeSubscription,
    deadLetterSubscription: t.pubsub?.deadLetterSubscription,
    triggerSubscription: t.pubsub?.triggerSubscription,
    keyFile: t.credentials?.keyFile,
    tokenFile: t.credentials?.tokenFile,
    modeFile: t.modeFile,
    defaultMode,
    statusPort: t.statusPort ?? 7420 + index,
    rules: new PathRules(t.rules ?? {}),
    reconcile: { random: t.reconcile?.random ?? 300, recent: t.reconcile?.recent ?? 100, largeGroups: t.reconcile?.largeGroups ?? [] },
    existCheck: {
      newPerRun: t.existCheck?.newPerRun ?? 200,
      maxWatch: t.existCheck?.maxWatch ?? 2000,
      ratePerSec: t.existCheck?.ratePerSec ?? 20,
      weights: t.existCheck?.weights ?? {},
    },
    receivedRetentionHours: t.receivedRetentionHours ?? 72,
  };
}

/** Validate a whole configuration: unique names, and no two targets writing the same Postgres schema. */
export function resolveConfig(c: SyncConfig, env: Env = process.env): SyncTarget[] {
  if (!c || !Array.isArray(c.targets) || !c.targets.length) throw new Error("sync config: targets must be a non-empty array");
  const out = c.targets.map((t, i) => resolveTarget(t, i, env));
  const seen = new Map<string, string>();
  for (const t of out) {
    if (seen.has(`name:${t.name}`)) throw new Error(`sync config: duplicate target name ${t.name}`);
    seen.set(`name:${t.name}`, t.name);
    // Same database URL and schema = the same ledger: two targets would overwrite each other's rows.
    const key = `pg:${t.pgUrl ?? ""}|${t.schema}`;
    if (t.pgUrl && seen.has(key)) throw new Error(`sync config: targets ${seen.get(key)} and ${t.name} write the same Postgres schema ${t.schema}`);
    seen.set(key, t.name);
    for (const s of [t.subscription, t.observeSubscription]) {
      if (!s) continue;
      if (seen.has(`sub:${s}`)) throw new Error(`sync config: targets ${seen.get(`sub:${s}`)} and ${t.name} share the subscription ${s}`);
      seen.set(`sub:${s}`, t.name);
    }
    const ports = out.filter((x) => x.statusPort && x.statusPort === t.statusPort);
    if (ports.length > 1) throw new Error(`sync config: targets ${ports.map((x) => x.name).join(", ")} use the same statusPort ${t.statusPort}`);
  }
  return out;
}

/** The single-target configuration from CINDER_SYNC_* variables, or null when CINDER_SYNC_PROJECT is unset. */
export function configFromEnv(env: Env = process.env): SyncConfig | null {
  if (!env.CINDER_SYNC_PROJECT) return null;
  let rules: RulesConfig | undefined;
  if (env.CINDER_SYNC_RULES) {
    try {
      rules = JSON.parse(env.CINDER_SYNC_RULES);
    } catch (e) {
      throw new Error(`CINDER_SYNC_RULES is not valid JSON: ${(e as Error).message}`);
    }
  }
  const mode = env.CINDER_SYNC_MODE as CdcMode | undefined;
  return {
    targets: [
      {
        name: "default",
        firestore: { project: env.CINDER_SYNC_PROJECT, database: env.CINDER_SYNC_DATABASE },
        postgres: { url: env.CINDER_SYNC_PG_URL, schema: env.CINDER_SYNC_PG_SCHEMA },
        pubsub: {
          subscription: env.CINDER_SYNC_SUBSCRIPTION,
          observeSubscription: env.CINDER_SYNC_OBSERVE_SUBSCRIPTION,
          deadLetterSubscription: env.CINDER_SYNC_DLQ_SUBSCRIPTION,
          triggerSubscription: env.CINDER_SYNC_TRIGGER_SUBSCRIPTION,
        },
        credentials: { keyFile: env.CINDER_SYNC_KEY_FILE, tokenFile: env.CINDER_SYNC_TOKEN_FILE },
        modeFile: env.CINDER_SYNC_MODE_FILE,
        defaultMode: mode && MODES.includes(mode) ? mode : undefined,
        statusPort: env.CINDER_SYNC_STATUS_PORT !== undefined ? Number(env.CINDER_SYNC_STATUS_PORT) : undefined,
        rules,
      },
    ],
  };
}

/** Load and validate: an explicit file, else CINDER_SYNC_CONFIG, else the CINDER_SYNC_* variables. */
export function loadSyncConfig(o: { file?: string; config?: SyncConfig; env?: Env } = {}): SyncTarget[] {
  const env = o.env ?? process.env;
  if (o.config) return resolveConfig(o.config, env);
  const file = o.file ?? env.CINDER_SYNC_CONFIG;
  if (file) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new Error(`sync config ${file}: ${(e as Error).message}`);
    }
    return resolveConfig(expandEnv(raw as SyncConfig, env, file), env);
  }
  const fromEnv = configFromEnv(env);
  if (!fromEnv) throw new Error("no sync configuration: pass --config <file>, set CINDER_SYNC_CONFIG, or set CINDER_SYNC_PROJECT and friends");
  return resolveConfig(fromEnv, env);
}

/** Pick targets by name (all when names is empty). */
export function selectTargets(targets: SyncTarget[], names: string[]): SyncTarget[] {
  if (!names.length) return targets;
  return names.map((n) => {
    const t = targets.find((x) => x.name === n);
    if (!t) throw new Error(`unknown target ${n} (configured: ${targets.map((x) => x.name).join(", ")})`);
    return t;
  });
}

/** pg.Pool options that put the target's schema first on the search_path (nothing for public: unchanged). */
export function schemaPoolOptions(cfg: Pick<SyncTarget, "schema">): { options?: string } {
  return cfg.schema === "public" ? {} : { options: `-c search_path=${cfg.schema},public` };
}

/** Cloud Monitoring filter for one Firestore metric of this database. */
export function firestoreMetricFilter(metric: string, database: string): string {
  return `metric.type="firestore.googleapis.com/document/${metric}" AND resource.label.database_id="${database.replace(/"/g, "")}"`;
}
