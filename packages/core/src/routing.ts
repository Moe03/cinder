// Which server owns which Firestore database id, from env. Shared by @cinderdb/admin (servers with
// Postgres), @cinderdb/rest's RemoteDocStore (servers without) and edge workers.
//
// One server owns one or more database ids in its own Postgres and reaches the others over the owner's
// cinder REST API. Example with two servers:
//   server A  owns "(default)"
//   server B  owns "eu-data" and reads "(default)" from server A
//
// Env (each CINDER_* name also reads its older DOCSTORE_* name as a fallback):
//   CINDER_LOCAL_DATABASES            comma list of database ids served from this server's own Postgres.
//                                     Unset or empty = every database is local (single-server setup).
//   CINDER_REMOTE_<DB>_URL            cinder REST origin of the server that owns <DB>, where <DB> is the
//                                     database id in env form: "(default)" -> DEFAULT, "eu-data" -> EU_DATA.
//   CINDER_REMOTE_<DB>_TOKEN          server key for that origin (default CINDER_SERVER_TOKEN).
//   CINDER_REMOTE_URL                 generic origin for every database (servers without Postgres, e.g. serverless);
//                                     a per-database URL wins over it.
//   CINDER_DATABASES                  comma list of every database id you use (default "(default)"), for
//                                     routingEnvProblems().
//
// Workers-safe: no node:* imports.

export type Env = Record<string, string | undefined>;

/**
 * The environment with CINDER_* names applied over the older DOCSTORE_* names: CINDER_X wins, DOCSTORE_X is
 * still read when CINDER_X is unset or empty. Code reads the DOCSTORE_* keys of the result.
 */
export function cinderEnv(env: Env = (typeof process !== "undefined" && (process as any).env) || {}): Env {
  const out: Env = { ...env };
  for (const [k, v] of Object.entries(env)) if (k.startsWith("CINDER_") && v !== undefined && v !== "") out["DOCSTORE_" + k.slice("CINDER_".length)] = v;
  return out;
}

const defaultEnv = (): Env => cinderEnv();

/** Database id in env-name form: "(default)" -> "DEFAULT", "eu-data" -> "EU_DATA". */
export function databaseEnvSuffix(databaseId: string): string {
  if (!databaseId || databaseId === "(default)") return "DEFAULT";
  return databaseId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** DOCSTORE_LOCAL_DATABASES as a set, or null when unset/empty (every database is local). */
export function localDatabasesFromEnv(env: Env = defaultEnv()): Set<string> | null {
  env = cinderEnv(env);
  const raw = String(env.DOCSTORE_LOCAL_DATABASES ?? "").trim();
  if (!raw) return null;
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

/** True when this server serves `databaseId` from its own Postgres. */
export function isLocalDatabase(databaseId: string, env: Env = defaultEnv()): boolean {
  env = cinderEnv(env);
  const local = localDatabasesFromEnv(env);
  return !local || local.has(databaseId || "(default)");
}

export interface RemoteTarget {
  url: string;
  serverKey: string;
  basePath?: string;
}

/**
 * Where a database lives when it is not local.
 * `generic`: also accept DOCSTORE_REMOTE_URL (servers without any Postgres). Default true.
 */
export function remoteTargetFromEnv(databaseId: string, env: Env = defaultEnv(), opts: { generic?: boolean } = {}): RemoteTarget | null {
  env = cinderEnv(env);
  const sfx = databaseEnvSuffix(databaseId);
  const perDb = env[`DOCSTORE_REMOTE_${sfx}_URL`];
  const url = perDb || (opts.generic === false ? undefined : env.DOCSTORE_REMOTE_URL);
  if (!url) return null;
  return {
    url,
    serverKey: (perDb && env[`DOCSTORE_REMOTE_${sfx}_TOKEN`]) || env.DOCSTORE_SERVER_TOKEN || "",
    basePath: env.DOCSTORE_REMOTE_BASE_PATH || undefined,
  };
}

/** Every database id in use: DOCSTORE_DATABASES (comma list), default just "(default)". */
export function knownDatabasesFromEnv(env: Env = defaultEnv()): string[] {
  env = cinderEnv(env);
  const ids = String(env.DOCSTORE_DATABASES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length ? [...new Set(ids)] : ["(default)"];
}

/**
 * Misconfigurations of the routing env, as readable problems (empty = fine). For server boot checks:
 * - with DOCSTORE_LOCAL_DATABASES, every known database that is not local needs DOCSTORE_REMOTE_<DB>_URL;
 * - a local database must not also have a remote URL (which one wins would be a guess);
 * - per-database remote URLs must be https (or a loopback http address).
 */
export function routingEnvProblems(env: Env = defaultEnv(), databases: readonly string[] = knownDatabasesFromEnv(env)): string[] {
  env = cinderEnv(env);
  const problems: string[] = [];
  const local = localDatabasesFromEnv(env);
  for (const id of databases) {
    const key = `CINDER_REMOTE_${databaseEnvSuffix(id)}_URL`;
    const url = env[`DOCSTORE_REMOTE_${databaseEnvSuffix(id)}_URL`];
    if (local && !local.has(id) && !url) problems.push(`${id} is not in CINDER_LOCAL_DATABASES and ${key} is not set`);
    if (url && isLocalDatabase(id, env) && local) problems.push(`${id} is local (CINDER_LOCAL_DATABASES) but ${key} is set too`);
    if (url && !/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(url)) problems.push(`${key} must be https`);
  }
  return problems;
}
