// The server commands of `cinder` (the binary of @cinderdb/cli, which adds `cinder migrate` for moving off Firebase):
// one server for the gateway, REST API, auth, storage, functions and the admin console, configured by a config file
// plus environment variables. See roles.ts for what each role serves.
//
//   cinder [serve] [--roles gateway,auth,...|all]   serve (the default command); "all,-ttl" is every role but ttl
//   cinder db migrate [--roles ...]                 create or upgrade the schema of the selected roles, then exit
//                                                   (`cinder serve --migrate` and `cinder --migrate` do the same).
//                                                   --upgrade-data: also rewrite what an older release stored in
//                                                   an older form, once none of its processes is left;
//                                                   --rollback-data: only turn that back (docs/ops.md "Upgrading")
//   cinder backup --out <dir> [--database <id>] [--collections a,b] [--project <id>] [--no-auth] [--storage-metadata]
//                  write every document to <dir> in Firestore's managed export format
//                  (`gcloud firestore import` and the Firestore emulator read it), plus each document's create
//                  and update time, the auth users and, with --storage-metadata, storage object metadata
//   cinder restore --from <dir> [--database <id>] [--merge] [--no-verify] [--no-auth] [--storage-metadata]
//                  load a cinder backup or a Firestore export into an empty database, then verify it
//
// Config file: --config <path>, else CINDER_CONFIG, else ./cinder.config.ts (optional for backup and restore).
// It exports `rules` for the gateway (and may export `authenticate`, `storage.authorize`, `functions`; see
// defineConfig in @cinderdb/server).
//
// Environment (DOCSTORE_* names are read as a fallback):
//   CINDER_DATABASE_URL       Postgres connection string for reads and writes (PgBouncer transaction mode is fine)
//   CINDER_LISTEN_URL         direct Postgres connection for LISTEN and migrations (default CINDER_DATABASE_URL)
//   CINDER_ROLES              roles to serve when --roles is not given (default gateway)
//   CINDER_SERVER_TOKEN       REST API key, at least 32 characters; comma-separate several to rotate. Unset = no REST
//   CINDER_AUTH_JWKS_URL      verify browser tokens as JWTs against this JWKS (when the config has no authenticate);
//                             with the auth role on and this unset, tokens are verified in-process
//   CINDER_AUTH_ISSUER        required `iss` of those tokens
//   CINDER_AUTH_AUDIENCE      required `aud` of those tokens
//   CINDER_AUTH_ALGORITHMS    comma list of accepted algorithms (default EdDSA,ES256,RS256)
//   CINDER_AUTH_INSECURE_ANY_ISSUER=1     local development only: start without issuer and audience
//   CINDER_ALLOWED_ORIGINS    comma list of browser origins allowed to connect (unset = any)
//   CINDER_POOL_MAX           pool size (default 30)
//   CINDER_METRICS=off        no /metrics; CINDER_METRICS_TOKEN = bearer token(s) /metrics requires
//   auth role:      BETTER_AUTH_SECRET, BETTER_AUTH_URL, CINDER_AUTH_* (as `cinder-auth serve`), CINDER_AUTH_DATABASE_URL
//   storage role:   CINDER_STORAGE_SECRET, CINDER_STORAGE_DIR or CINDER_STORAGE_S3_{BUCKET,ENDPOINT,REGION,ACCESS_KEY_ID,
//                   SECRET_ACCESS_KEY}, CINDER_STORAGE_BUCKET, CINDER_STORAGE_PUBLIC_URL
//   functions role: CINDER_FUNCTIONS (your functions folder or entry file, when the config has no `functions`),
//                   CINDER_FUNCTIONS_HOOK_SECRET, CINDER_TRIGGERS_SCHEDULES=off, CINDER_PROJECT_ID; HTTPS and callable
//                   functions answer on /functions/{name}
//   ttl role:       indexesFile in the config with TTL field overrides, CINDER_TTL_INTERVAL_MS (default 60000)
//   console role:   CINDER_CONSOLE_TOKEN (the admin password, 32+ characters), CINDER_CONSOLE_SECURE_COOKIES=1
//   wire role:      CINDER_WIRE_PORT (default 7102; setting it adds wire to --roles all), CINDER_WIRE_ADMIN_TOKEN
//                   (trusted server tokens, 32+ characters, comma list), CINDER_WIRE_ADMIN_FROM (addresses whose
//                   credential-less firebase-admin Auth and Storage calls are admin), CINDER_WIRE_PUBLIC_URL,
//                   CINDER_WIRE_TLS_CERT_FILE and
//                   CINDER_WIRE_TLS_KEY_FILE; official SDKs connect to it by endpoint (docs/wire.md)
//   database role:  CINDER_DATABASE_PORT (default 9000; setting it adds database to --roles all),
//                   CINDER_DATABASE_NAMESPACES (comma list), CINDER_DATABASE_ADMIN_TOKEN (32+ characters, comma list),
//                   CINDER_DATABASE_EMULATOR=1 (development only); the Realtime Database (docs/database.md)
//   HOST, PORT                bind address (default 127.0.0.1) and port (default 7101)

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import pg from "pg";
import { ttlPolicies } from "@cinderdb/core";
import { runBackup, runRestore } from "./backup/backup";
import type { CinderConfig } from "./config";
import { env } from "./env";
import { ConfigError, databaseConfigured, functionsSpec, loadConfig, migrateRoles, parseRoles, rollbackData, startCinder, wireConfigured, type RunningCinder } from "./roles";
import { jsonLogger, type Logger } from "./server";

export const SERVER_COMMANDS = ["serve", "db", "backup", "restore", "help"] as const;

/** A usage or configuration problem: printed without a stack, exit code 64 (EX_USAGE). */
class UsageError extends Error {}

export interface RunOptions {
  log?: Logger;
  /** Called once the server listens (serve only). */
  onListening?: (running: RunningCinder, url: string) => void;
  /** Resolve to stop a running server (default: SIGINT or SIGTERM). */
  stopSignal?: Promise<unknown>;
}

/** The help text: the comment block at the top of this file. */
export function serverHelp(): string {
  const src = readFileSync(new URL(import.meta.url), "utf8");
  const lines: string[] = [];
  for (const l of src.split("\n")) {
    if (!l.startsWith("//")) break;
    lines.push(l.slice(3));
  }
  return lines.join("\n") + "\n";
}

/**
 * Runs one server command (`serve`, `db migrate`, `backup`, `restore`, `help`) with `argv` as given after `cinder`.
 * Resolves to the exit code; `serve` resolves after a signal stopped the server.
 */
export async function runServerCommand(argv: string[], opts: RunOptions = {}): Promise<number> {
  try {
    return await run(argv, opts);
  } catch (e) {
    if (e instanceof UsageError || e instanceof ConfigError) {
      process.stderr.write(`cinder: ${e.message}\n`);
      return 64;
    }
    throw e;
  }
}

async function run(argv: string[], opts: RunOptions): Promise<number> {
  const log = opts.log ?? jsonLogger;
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const fail = (msg: string): never => {
    throw new UsageError(msg);
  };
  let command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "serve";
  if (!(SERVER_COMMANDS as readonly string[]).includes(command)) fail(`unknown command "${command}" (commands: serve, db migrate, backup, restore, migrate, help)`);
  if (command === "help" || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(serverHelp());
    return 0;
  }
  let migrateOnly = argv.includes("--migrate");
  if (command === "db") {
    const sub = argv[1];
    if (sub !== "migrate") fail(`unknown command "${["db", sub].filter(Boolean).join(" ")}" (did you mean \`cinder db migrate\`?)`);
    command = "serve";
    migrateOnly = true;
  }

  const explicitConfig = arg("--config") ?? process.env.CINDER_CONFIG;
  const configPath = resolve(explicitConfig ?? "cinder.config.ts");
  let config: CinderConfig = {};
  let configDir = process.cwd();
  if (command === "serve" || explicitConfig || existsSync(configPath)) {
    try {
      ({ config, configDir } = await loadConfig(configPath));
    } catch (e) {
      fail(`cannot load ${configPath}: ${(e as Error).message}`);
    }
  }

  // Storage backend for --storage-metadata: the config's storage.adapter, else CINDER_STORAGE_DIR or CINDER_STORAGE_S3_*.
  const storageBackend = async () => {
    if (!argv.includes("--storage-metadata")) return undefined;
    if (config.storage?.adapter) return config.storage.adapter as any;
    const { fsAdapter, s3Adapter } = await import("@cinderdb/storage");
    const s3Bucket = env("STORAGE_S3_BUCKET");
    if (s3Bucket) {
      return s3Adapter({
        bucket: s3Bucket,
        endpoint: env("STORAGE_S3_ENDPOINT"),
        region: env("STORAGE_S3_REGION"),
        accessKeyId: env("STORAGE_S3_ACCESS_KEY_ID") ?? fail("CINDER_STORAGE_S3_ACCESS_KEY_ID is required with CINDER_STORAGE_S3_BUCKET"),
        secretAccessKey: env("STORAGE_S3_SECRET_ACCESS_KEY") ?? fail("CINDER_STORAGE_S3_SECRET_ACCESS_KEY is required with CINDER_STORAGE_S3_BUCKET"),
      });
    }
    const dir = env("STORAGE_DIR") ?? fail("--storage-metadata needs the storage backend: CINDER_STORAGE_DIR, CINDER_STORAGE_S3_BUCKET, or storage.adapter in the config");
    return fsAdapter({ root: resolve(configDir, dir) });
  };
  const authUrl = env("AUTH_DATABASE_URL");

  if (command === "backup") {
    const out = arg("--out") ?? fail("cinder backup --out <dir> is required (an empty or new directory)");
    const databaseUrl = config.databaseUrl ?? env("DATABASE_URL") ?? fail("CINDER_DATABASE_URL is required");
    const pool = new pg.Pool({ connectionString: config.listenUrl ?? env("LISTEN_URL") ?? databaseUrl, max: 2 });
    const authPool = authUrl && !argv.includes("--no-auth") ? new pg.Pool({ connectionString: authUrl, max: 1 }) : undefined;
    try {
      const report = await runBackup({
        pool,
        out: resolve(out),
        databaseId: arg("--database"),
        schema: config.databases?.[arg("--database") ?? "(default)"],
        collectionIds: arg("--collections")?.split(",").map((s) => s.trim()).filter(Boolean),
        projectId: arg("--project"),
        auth: !argv.includes("--no-auth"),
        authPool,
        storage: await storageBackend(),
        log,
      });
      log("info", "backup.done", { ...report });
      return 0;
    } catch (e) {
      return fail(`backup failed: ${(e as Error).message}`);
    } finally {
      await Promise.allSettled([pool.end(), authPool?.end()]);
    }
  }

  if (command === "restore") {
    const from = arg("--from") ?? fail("cinder restore --from <dir> is required (a cinder backup or a Firestore export folder)");
    const databaseUrl = config.databaseUrl ?? env("DATABASE_URL") ?? fail("CINDER_DATABASE_URL is required");
    let report: Awaited<ReturnType<typeof runRestore>>;
    try {
      report = await runRestore({
        url: config.listenUrl ?? env("LISTEN_URL") ?? databaseUrl,
        from: resolve(from),
        databaseId: arg("--database"),
        schema: config.databases?.[arg("--database") ?? "(default)"],
        merge: argv.includes("--merge"),
        verify: !argv.includes("--no-verify"),
        auth: !argv.includes("--no-auth"),
        authUrl,
        storage: await storageBackend(),
        job: arg("--job") ?? `restore:${basename(resolve(from))}`,
        log,
      });
    } catch (e) {
      return fail(`restore failed: ${(e as Error).message}`);
    }
    log("info", "restore.done", { ...report });
    return report.ok ? 0 : 1;
  }

  // ---------------------------------------------------------------- serve, db migrate
  let indexes: unknown;
  let roles: ReturnType<typeof parseRoles>;
  try {
    indexes = config.indexesFile ? JSON.parse(readFileSync(resolve(dirname(configPath), config.indexesFile), "utf8")) : undefined;
  } catch (e) {
    return fail(`cannot read indexesFile ${config.indexesFile}: ${(e as Error).message}`);
  }
  const requested = arg("--roles") ?? env("ROLES") ?? (config.roles === "all" ? "all" : config.roles);
  roles = parseRoles(requested, !!functionsSpec(config), indexes ? ttlPolicies(indexes as any).length > 0 : false, wireConfigured(config), databaseConfigured(config));

  if (migrateOnly && argv.includes("--rollback-data")) {
    await rollbackData({ config, configDir, roles, indexes, log });
    return 0;
  }
  if (migrateOnly) {
    await migrateRoles({ config, configDir, roles, indexes, log, upgradeData: argv.includes("--upgrade-data") });
    log("info", "migrate.done", { roles });
    return 0;
  }

  const running = await startCinder({ config, configDir, roles, indexes, log });
  let addr: Awaited<ReturnType<RunningCinder["listen"]>>;
  try {
    addr = await running.listen();
  } catch (e) {
    await running.close().catch(() => {});
    throw e;
  }
  log("info", "serve.ready", { url: addr.url, roles, ...(addr.wire ? { wire: addr.wire.url } : {}), ...(addr.database ? { database: addr.database.url } : {}) });
  opts.onListening?.(running, addr.url);

  const sig = await (opts.stopSignal ??
    new Promise<string>((done) => {
      process.once("SIGTERM", () => done("SIGTERM"));
      process.once("SIGINT", () => done("SIGINT"));
    }));
  log("info", "shutdown", { sig: typeof sig === "string" ? sig : "stop" });
  await running.close().catch((e: unknown) => log("warn", "shutdown.error", { error: e }));
  return 0;
}
