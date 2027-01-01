// Switch configuration: which backend serves each Firestore database and collection.
//
// Sources, later ones win:
//   1. defaults (mode firestore)
//   2. environment variables (read at every refresh, so tests and tools can change them)
//   3. CINDER_SWITCH_CONFIG_FILE: a JSON file re-read when its mtime changes (flip a collection or
//      pull the kill switch on a running server without a restart)
//   4. configureSwitch() / setSwitchOverrides() from code (a typed SwitchConfigInput: app setup, tests, an admin endpoint)
//
// Environment:
//   CINDER_MODE                 firestore (default) | dual | postgres
//   CINDER_MODE_BY_DB             JSON {"secondary":"firestore","(default)":"dual"}
//   CINDER_COLLECTIONS            JSON per root collection, keys "users" or "<databaseId>:users", or "*":
//                                   {"users":{"read":"postgres"},"debug":{"mirror":false}}
//                                   shorthand strings: "postgres" = {read:"postgres"}, "firestore" = {read:"firestore"},
//                                   "no-mirror" = {mirror:false}
//   CINDER_SHADOW_READ_RATE       0..1, share of Firestore reads that are also read from docstore and compared
//   CINDER_SHADOW_LOG_VALUES=1    mismatch log lines also carry both documents (default: paths and field names only)
//   CINDER_SHADOW_SUMMARY_MS      shadow reads log a summary line (compared, mismatches) after the first
//                                 comparison, then at most this often, and once at exit (default 60000, 0 = never)
//   CINDER_KILL_SWITCH          off (default) | reads | all
//   CINDER_KILL_SWITCH_FILE       if this file exists the kill switch is on; its content is "reads" or "all" (empty = all)
//   CINDER_MIRROR_AWAIT         always (default) | auto | never
//   CINDER_MIRROR_TIMEOUT_MS      how long a write waits for its mirror before returning (default 5000)
//   CINDER_MIRROR_RETRY_MS        retry worker interval (default 15000, 0 disables the worker)
//   CINDER_MIRROR_QUEUE_URL       Postgres URL of the cinder_mirror_failures table
//                                 (default CINDER_DATABASE_URL, then DOCSTORE_DATABASE_URL)
//   CINDER_MIRROR_FAILURE_FILE    JSONL fallback when the queue table is unreachable (default ./cinder-mirror-failures.jsonl)
//
// Kill switch semantics:
//   reads  every read goes to Firestore again; dual writes keep mirroring.
//   all    reads go to Firestore and mirroring stops (pure Firestore). Docstore then needs a re-sync.
//   A database in `postgres` mode is not affected: Firestore no longer has its writes, so falling back
//   would serve stale data. Leave a database in dual mode until the flip is final.

import * as fs from "node:fs";

export type Mode = "firestore" | "dual" | "postgres";
export type ReadSource = "firestore" | "postgres";
export type KillSwitch = "off" | "reads" | "all";
export type MirrorAwait = "always" | "auto" | "never";

export interface CollectionRule {
  /** Where reads of this collection are served from in dual mode (default firestore). */
  read?: ReadSource;
  /** false: writes to this collection are not copied to Postgres in dual mode (default true). */
  mirror?: boolean;
}

export interface SwitchConfig {
  /** Default mode of every database (env CINDER_MODE). */
  mode: Mode;
  /** Mode per Firestore databaseId, wins over `mode` (env CINDER_MODE_BY_DB). */
  modeByDb: Record<string, Mode>;
  /** Rules per root collection: "users", "<databaseId>:users" or "*" (env CINDER_COLLECTIONS). */
  collections: Record<string, CollectionRule>;
  /** 0..1, share of Firestore reads also read from Postgres and compared (env CINDER_SHADOW_READ_RATE). */
  shadowReadRate: number;
  /** Interval of the shadow read summary log line, 0 disables it (env CINDER_SHADOW_SUMMARY_MS, default 60000). */
  shadowSummaryMs: number;
  /** off | reads | all (env CINDER_KILL_SWITCH, or the file named by CINDER_KILL_SWITCH_FILE). */
  killSwitch: KillSwitch;
  /** Whether a dual write waits for its mirror (env CINDER_MIRROR_AWAIT). */
  mirrorAwait: MirrorAwait;
  /** Longest wait for a mirror before the write returns (env CINDER_MIRROR_TIMEOUT_MS, default 5000). */
  mirrorTimeoutMs: number;
  /** Retry worker interval, 0 disables it (env CINDER_MIRROR_RETRY_MS, default 15000). */
  retryIntervalMs: number;
  /** Postgres URL of the mirror failure queue (env CINDER_MIRROR_QUEUE_URL). */
  queueUrl?: string;
  /** JSONL fallback when the queue is unreachable (env CINDER_MIRROR_FAILURE_FILE). */
  failureFile: string;
}

export type SwitchConfigInput = Partial<Omit<SwitchConfig, "collections">> & {
  collections?: Record<string, CollectionRule | string>;
};

const MODES: Mode[] = ["firestore", "dual", "postgres"];

function parseMode(v: unknown, where: string): Mode | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const s = String(v).trim().toLowerCase();
  if ((MODES as string[]).includes(s)) return s as Mode;
  console.error(`[cinder-switch] ignoring invalid mode ${JSON.stringify(v)} in ${where}`);
  return undefined;
}

function parseJson(v: string | undefined, where: string): any {
  if (!v) return undefined;
  try {
    return JSON.parse(v);
  } catch (e) {
    console.error(`[cinder-switch] ignoring invalid JSON in ${where}: ${(e as Error).message}`);
    return undefined;
  }
}

function normaliseRule(v: CollectionRule | string): CollectionRule {
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "postgres") return { read: "postgres" };
    if (s === "firestore") return { read: "firestore" };
    if (s === "no-mirror" || s === "skip") return { mirror: false };
    console.error(`[cinder-switch] ignoring invalid collection rule ${JSON.stringify(v)}`);
    return {};
  }
  const out: CollectionRule = {};
  if (v.read === "postgres" || v.read === "firestore") out.read = v.read;
  if (typeof v.mirror === "boolean") out.mirror = v.mirror;
  return out;
}

function parseKill(v: unknown): KillSwitch | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim().toLowerCase();
  if (s === "" || s === "0" || s === "off" || s === "false") return "off";
  if (s === "reads") return "reads";
  if (s === "1" || s === "all" || s === "true" || s === "on") return "all";
  return "all";
}

/** Settings that name a file or a database: environment or code only, never the hot-reloaded config file. */
const NOT_FROM_FILE = ["queueUrl", "failureFile"] as const;

function applyInput(base: SwitchConfig, input: SwitchConfigInput | undefined, where: string, fromFile = false): SwitchConfig {
  if (!input || typeof input !== "object") return base;
  if (fromFile) {
    // The config file is for flipping collections and the kill switch at runtime. Whoever may edit it must not be able
    // to send the failure queue to another database or make the retry worker rename and delete an arbitrary file.
    const bad = NOT_FROM_FILE.filter((k) => (input as any)[k] !== undefined);
    if (bad.length) {
      console.error(`[cinder-switch] ignoring ${bad.join(", ")} in ${where}: set them in the environment or in code`);
      input = { ...input };
      for (const k of bad) delete (input as any)[k];
    }
  }
  const out: SwitchConfig = { ...base, modeByDb: { ...base.modeByDb }, collections: { ...base.collections } };
  const m = parseMode(input.mode, where);
  if (m) out.mode = m;
  if (input.modeByDb) {
    for (const [db, v] of Object.entries(input.modeByDb)) {
      const dm = parseMode(v, `${where} modeByDb.${db}`);
      if (dm) out.modeByDb[db] = dm;
    }
  }
  if (input.collections) {
    for (const [k, v] of Object.entries(input.collections)) out.collections[k] = normaliseRule(v);
  }
  if (input.shadowReadRate !== undefined) {
    const r = Number(input.shadowReadRate);
    if (Number.isFinite(r)) out.shadowReadRate = Math.min(1, Math.max(0, r));
  }
  if (input.shadowSummaryMs !== undefined && Number.isFinite(Number(input.shadowSummaryMs))) out.shadowSummaryMs = Math.max(0, Number(input.shadowSummaryMs));
  if (input.killSwitch !== undefined) out.killSwitch = parseKill(input.killSwitch) ?? out.killSwitch;
  if (input.mirrorAwait && ["always", "auto", "never"].includes(input.mirrorAwait)) out.mirrorAwait = input.mirrorAwait;
  if (input.mirrorTimeoutMs !== undefined && Number.isFinite(Number(input.mirrorTimeoutMs))) out.mirrorTimeoutMs = Number(input.mirrorTimeoutMs);
  if (input.retryIntervalMs !== undefined && Number.isFinite(Number(input.retryIntervalMs))) out.retryIntervalMs = Number(input.retryIntervalMs);
  if (input.queueUrl) out.queueUrl = input.queueUrl;
  if (input.failureFile) out.failureFile = input.failureFile;
  return out;
}

function fromEnv(): SwitchConfig {
  const env = process.env;
  let c: SwitchConfig = {
    mode: "firestore",
    modeByDb: {},
    collections: {},
    shadowReadRate: 0,
    shadowSummaryMs: 60000,
    killSwitch: "off",
    mirrorAwait: "always",
    mirrorTimeoutMs: 5000,
    retryIntervalMs: 15000,
    failureFile: "./cinder-mirror-failures.jsonl",
  };
  c = applyInput(
    c,
    {
      mode: env.CINDER_MODE as Mode,
      modeByDb: parseJson(env.CINDER_MODE_BY_DB, "CINDER_MODE_BY_DB"),
      collections: parseJson(env.CINDER_COLLECTIONS, "CINDER_COLLECTIONS"),
      shadowReadRate: env.CINDER_SHADOW_READ_RATE as any,
      shadowSummaryMs: env.CINDER_SHADOW_SUMMARY_MS as any,
      killSwitch: env.CINDER_KILL_SWITCH as any,
      mirrorAwait: env.CINDER_MIRROR_AWAIT as MirrorAwait,
      mirrorTimeoutMs: env.CINDER_MIRROR_TIMEOUT_MS as any,
      retryIntervalMs: env.CINDER_MIRROR_RETRY_MS as any,
      queueUrl: env.CINDER_MIRROR_QUEUE_URL || env.CINDER_DATABASE_URL || env.DOCSTORE_DATABASE_URL,
      failureFile: env.CINDER_MIRROR_FAILURE_FILE,
    },
    "environment"
  );
  return c;
}

// ---------- config file + kill switch file (polled at most once per second) ----------

let fileCache: { path: string; mtimeMs: number; input: SwitchConfigInput | undefined } | null = null;

function readConfigFile(): SwitchConfigInput | undefined {
  const p = process.env.CINDER_SWITCH_CONFIG_FILE;
  if (!p) return undefined;
  try {
    const st = fs.statSync(p);
    if (fileCache && fileCache.path === p && fileCache.mtimeMs === st.mtimeMs) return fileCache.input;
    const input = parseJson(fs.readFileSync(p, "utf8"), p);
    fileCache = { path: p, mtimeMs: st.mtimeMs, input };
    return input;
  } catch {
    fileCache = null;
    return undefined;
  }
}

function readKillFile(): KillSwitch | undefined {
  const p = process.env.CINDER_KILL_SWITCH_FILE;
  if (!p) return undefined;
  try {
    const body = fs.readFileSync(p, "utf8");
    const k = parseKill(body);
    return k === "off" ? "all" : k; // an existing file always means on; empty content = all
  } catch {
    return undefined;
  }
}

let overrides: SwitchConfigInput | undefined;
let current: SwitchConfig | null = null;
let currentAt = 0;
const REFRESH_MS = 1000;

/** The effective configuration (cached for one second). */
export function getConfig(): SwitchConfig {
  const now = Date.now();
  if (current && now - currentAt < REFRESH_MS) return current;
  let c = fromEnv();
  c = applyInput(c, readConfigFile(), process.env.CINDER_SWITCH_CONFIG_FILE || "config file", true);
  c = applyInput(c, overrides, "setSwitchOverrides");
  const killFile = readKillFile();
  if (killFile) c.killSwitch = killFile;
  current = c;
  currentAt = now;
  return c;
}

/** Replace the code-level overrides (pass undefined to clear). Takes effect immediately. */
export function setSwitchOverrides(input: SwitchConfigInput | undefined): void {
  overrides = input;
  refreshConfig();
}

/** Drop the one-second cache (tests, after changing env or files). */
export function refreshConfig(): void {
  current = null;
  currentAt = 0;
}

// ---------- decisions ----------

export function rootCollection(docOrCollectionPath: string): string {
  const s = docOrCollectionPath.replace(/^\/+/, "");
  const i = s.indexOf("/");
  return i === -1 ? s : s.slice(0, i);
}

/** Mode a database was configured with, ignoring the kill switch. */
export function configuredMode(databaseId: string, c: SwitchConfig = getConfig()): Mode {
  return c.modeByDb[databaseId] ?? c.mode;
}

/** Effective mode of a database right now (kill switch `all` turns dual into firestore). */
export function modeFor(databaseId: string, c: SwitchConfig = getConfig()): Mode {
  const m = configuredMode(databaseId, c);
  if (m === "dual" && c.killSwitch === "all") return "firestore";
  return m;
}

export function ruleFor(databaseId: string, collectionId: string, c: SwitchConfig = getConfig()): CollectionRule {
  return c.collections[`${databaseId}:${collectionId}`] ?? c.collections[collectionId] ?? c.collections["*"] ?? {};
}

/** Where a read of this collection is served from. `collectionKey` is the root collection (or the group id). */
export function readSourceFor(databaseId: string, collectionKey: string, c: SwitchConfig = getConfig()): ReadSource {
  const m = modeFor(databaseId, c);
  if (m === "postgres") return "postgres";
  if (m === "firestore") return "firestore";
  if (c.killSwitch !== "off") return "firestore";
  return ruleFor(databaseId, collectionKey, c).read ?? "firestore";
}

/** Whether writes to this document path are mirrored to docstore. */
export function mirrorEnabledFor(databaseId: string, docPath: string, c: SwitchConfig = getConfig()): boolean {
  if (modeFor(databaseId, c) !== "dual") return false;
  return ruleFor(databaseId, rootCollection(docPath), c).mirror !== false;
}

/** True when any database is configured for something other than plain Firestore. */
export function anyNonFirestore(c: SwitchConfig = getConfig()): boolean {
  if (c.mode !== "firestore") return true;
  if (Object.values(c.modeByDb).some((m) => m !== "firestore")) return true;
  return !!process.env.CINDER_SWITCH_CONFIG_FILE;
}
