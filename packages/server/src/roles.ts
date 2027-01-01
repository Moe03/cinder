// The roles one cinder process can serve, and how the cinder command builds them from the config file and env.
//
//   gateway    WebSocket gateway (/docstore/ws) and REST API (/docstore/v1), over Postgres        @cinderdb/realtime, /rest
//   wire       Google's protocols on a port of their own (CINDER_WIRE_PORT, default 7102):          @cinderdb/wire
//              Firestore gRPC and REST v1, plus the Identity Toolkit (with auth) and Firebase
//              Storage REST (with storage), so the official SDKs connect by endpoint
//   auth       Firebase-shaped auth server (/api/auth/*) and its admin RPC (/admin/v1/rpc)         @cinderdb/auth
//   storage    upload, download and metadata endpoints for browsers (/storage/*)                    @cinderdb/storage
//   functions  your functions folder: HTTPS and callable functions (/functions/*), document, auth   @cinderdb/functions
//              and storage triggers, schedules
//   ttl        deletes documents whose TTL field (firestore.indexes.json "ttl": true) has passed      @cinderdb/core
//   console    the admin console (/console)                                                         @cinderdb/console
//   database   Firebase Realtime Database (WebSocket protocol and REST, rules) on its own port      @cinderdb/database
//              (CINDER_DATABASE_PORT, default 9000)
//
// Every process also serves /healthz and, unless CINDER_METRICS=off, Prometheus metrics on /metrics.
// `--roles all` (or CINDER_ROLES=all) is gateway, auth, storage and console, plus functions when a functions module is
// configured, ttl when the indexes file declares TTL policies, wire when `wire` is in the config or
// CINDER_WIRE_PORT is set, and database when `database` is in the config or CINDER_DATABASE_PORT is set. The default is gateway only, which is what `cinder` always served. Several processes with different
// roles can share one database: run `--roles gateway` behind your WebSocket load balancer, `--roles auth,storage`
// behind another, and one `--roles functions` (or several: they coordinate through Postgres). The ttl role is safe on
// several processes too (each delete is conditional on the document being unchanged), but one is enough.

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import type { FunctionsHost } from "@cinderdb/functions/host";
import type { PolicyContext } from "@cinderdb/policy";
import { upgradeIsTrivial, upgradePending, upgradeStoredData } from "@cinderdb/core";
import { createPolicy } from "@cinderdb/policy";
import type { CinderConfig, StorageAuthorize } from "./config";
import { env } from "./env";
import { fetchToNode } from "./fetch-adapter";
import { createServerMetrics, type ServerMetrics } from "./instrument";
import { jwtAuthenticator } from "./jwt";
import { createCinderStack, jsonLogger, migrate, normaliseDatabases, type CinderStack, type Logger, type Mount, type NodeHandler } from "./server";

export const ROLES = ["gateway", "wire", "database", "auth", "storage", "functions", "ttl", "console"] as const;
export type Role = (typeof ROLES)[number];

export class ConfigError extends Error {}

/**
 * Parses a roles list ("gateway,auth", "all", "all,-ttl"). `hasFunctions` decides whether "all" includes functions,
 * `hasTtl` whether it includes ttl, `hasWire` whether it includes wire, `hasDatabase` whether it includes database.
 * A role prefixed with "-" is removed (after "all" is expanded).
 */
export function parseRoles(input: string | readonly string[] | undefined, hasFunctions: boolean, hasTtl = false, hasWire = false, hasDatabase = false): Role[] {
  const raw = (typeof input === "string" ? input.split(",") : input ?? ["gateway"]).map((r) => r.trim().toLowerCase()).filter(Boolean);
  const out = new Set<Role>();
  const removed = new Set<Role>();
  const known = (r: string): Role => {
    if (!(ROLES as readonly string[]).includes(r)) throw new ConfigError(`unknown role "${r}" (roles: ${ROLES.join(", ")}, all)`);
    return r as Role;
  };
  for (const r of raw.length ? raw : ["gateway"]) {
    if (r === "all") {
      for (const x of ROLES) if ((x !== "functions" || hasFunctions) && (x !== "ttl" || hasTtl) && (x !== "wire" || hasWire) && (x !== "database" || hasDatabase)) out.add(x);
    } else if (r.startsWith("-")) removed.add(known(r.slice(1)));
    else out.add(known(r));
  }
  for (const r of removed) out.delete(r);
  return ROLES.filter((r) => out.has(r));
}

type Env = Record<string, string | undefined>;

/** Where the functions role serves HTTPS and callable functions: /functions/{name}, as the emulator's /{project}/{region}/{name} does. */
export const FUNCTIONS_PREFIX = "/functions";

/** Serves `handler` as if it were mounted at the root: the prefix is cut from req.url. */
function stripPrefix(prefix: string, handler: NodeHandler): NodeHandler {
  return (req, res) => {
    const url = req.url ?? "/";
    req.url = url.slice(prefix.length) || "/";
    if (!req.url.startsWith("/")) req.url = "/" + req.url;
    return handler(req, res);
  };
}

export interface StartOptions {
  config: CinderConfig;
  /** Directory relative paths in the config are resolved against (the config file's folder). */
  configDir: string;
  roles: Role[];
  /** Parsed firestore.indexes.json (config.indexesFile): composite indexes for migrate, TTL policies for the ttl role. */
  indexes?: unknown;
  env?: Env;
  log?: Logger;
}

export interface RunningCinder {
  stack: CinderStack;
  roles: Role[];
  metrics: ServerMetrics | null;
  /** The functions host of the functions role (drain() waits for triggers and events to catch up), else null. */
  functions: FunctionsHost | null;
  /** One TTL sweeper per database schema of the ttl role (sweep() runs a pass now). */
  ttl: Array<{ sweep(): Promise<unknown> }>;
  /** Listens on the main port, and the wire and database roles on their own ports (`wire`, `database`: their addresses). */
  listen(port?: number, host?: string): Promise<{ port: number; url: string; wire?: { port: number; url: string }; database?: { port: number; url: string } }>;
  close(): Promise<void>;
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new ConfigError(what);
  return value;
}

function list(v: string | undefined): string[] {
  return (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

async function importFunctions(spec: CinderConfig["functions"], configDir: string): Promise<Record<string, unknown> | null> {
  if (!spec) return null;
  if (typeof spec !== "string") return spec;
  const file = isAbsolute(spec) ? spec : resolve(configDir, spec);
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
}

/** The functions module the config or CINDER_FUNCTIONS names, if any (for role resolution before start). */
export function functionsSpec(config: CinderConfig, e: Env = process.env): CinderConfig["functions"] {
  return config.functions ?? env("FUNCTIONS", e);
}

/** Whether the database role is configured (so `--roles all` includes it): `database` in the config, or CINDER_DATABASE_PORT. */
export function databaseConfigured(config: CinderConfig, e: Env = process.env): boolean {
  return config.database !== undefined || !!env("DATABASE_PORT", e);
}

/** The auth settings createAuthServer would read from process.env, read from `e` instead. */
/** Whether the wire role is configured (so `--roles all` includes it): `wire` in the config, or CINDER_WIRE_PORT. */
export function wireConfigured(config: CinderConfig, e: Env = process.env): boolean {
  return config.wire !== undefined || !!env("WIRE_PORT", e);
}

function authEnv(e: Env): { secret?: string; baseURL?: string } {
  return { ...(e.BETTER_AUTH_SECRET ? { secret: e.BETTER_AUTH_SECRET } : {}), ...(e.BETTER_AUTH_URL ? { baseURL: e.BETTER_AUTH_URL } : {}) };
}

/**
 * The database of the cinder_events outbox (auth and storage publish, functions consume):
 * CINDER_EVENTS_DATABASE_URL, else the docstore database.
 */
function eventsDatabaseUrl(e: Env, fallback: string): string {
  return env("EVENTS_DATABASE_URL", e) ?? fallback;
}

function stripStandardClaims(payload: Record<string, unknown>): Record<string, unknown> {
  const { sub, iss, aud, iat, exp, nbf, jti, ...claims } = payload;
  return claims;
}

/** `cinder db migrate --rollback-data`: the stored data back in the older release's form (docs/ops.md "Upgrading"). */
export async function rollbackData(opts: StartOptions): Promise<void> {
  const { config } = opts;
  const log = opts.log ?? jsonLogger;
  const e = opts.env ?? process.env;
  const databaseUrl = need(config.databaseUrl ?? env("DATABASE_URL", e), "CINDER_DATABASE_URL (or databaseUrl in the config) is required");
  const direct = new pg.Pool({ connectionString: config.listenUrl ?? env("LISTEN_URL", e) ?? databaseUrl, max: 2 });
  try {
    for (const schema of new Set(Object.values(normaliseDatabases(config.databases)))) {
      const r = await upgradeStoredData(direct, { schema, rollback: true, log: (m) => log("info", "rollback.data", { schema, detail: m }) });
      if (r.blockedBy) throw new Error(`schema "${schema}" was not rolled back: run cinder db migrate from this release first`);
      log("info", "rollback.data.done", { schema, scanned: r.scanned, changed: r.changed });
    }
  } finally {
    await direct.end();
  }
}

/** Creates or upgrades everything the selected roles need: docstore schema and indexes, auth tables, trigger tables. */
export async function migrateRoles(opts: StartOptions & { upgradeData?: boolean }): Promise<void> {
  const e = opts.env ?? process.env;
  const log = opts.log ?? jsonLogger;
  const { config } = opts;
  const databaseUrl = need(config.databaseUrl ?? env("DATABASE_URL", e), "CINDER_DATABASE_URL (or databaseUrl in the config) is required");
  const listenUrl = config.listenUrl ?? env("LISTEN_URL", e) ?? databaseUrl;
  const direct = new pg.Pool({ connectionString: listenUrl, max: 2 });
  try {
    await migrate(direct, { databases: config.databases, realtimeDatabase: config.realtimeDatabase, indexes: opts.indexes, extraIndexes: config.extraIndexes, log });
    if (opts.roles.includes("database")) {
      const { ensureSchema } = await import("@cinderdb/database");
      await ensureSchema(direct, config.database?.schema);
      log("info", "migrate.database");
    }
    if (opts.roles.includes("functions")) {
      const { installTriggerSchema } = await import("@cinderdb/triggers/schema");
      await installTriggerSchema(direct);
      log("info", "migrate.functions");
    }
    // Last: it needs the triggers of this release (see upgrade.ts in @cinderdb/core). Only when asked: a process of an
    // older release that is still running must not meet the new forms. A database without documents has nothing old.
    for (const schema of new Set(Object.values(normaliseDatabases(config.databases)))) {
      if (!opts.upgradeData && !(await upgradeIsTrivial(direct, schema))) {
        if (await upgradePending(direct, schema)) log("info", "migrate.data.pending", { schema, detail: "when every process runs this release, run cinder db migrate --upgrade-data" });
        continue;
      }
      const r = await upgradeStoredData(direct, { schema, recheck: opts.upgradeData, log: (m) => log("info", "migrate.data", { schema, detail: m }) });
      if (r.blockedBy) log("warn", "migrate.data.blocked", { schema, triggers: r.blockedBy });
      if (!r.skipped) log("info", "migrate.data.done", { schema, scanned: r.scanned, changed: r.changed });
    }
  } finally {
    await direct.end();
  }
  // The cinder_events outbox: auth and storage publish into it, the functions role consumes it.
  if (opts.roles.some((r) => r === "auth" || r === "storage" || r === "functions")) {
    const eventsUrl = eventsDatabaseUrl(e, listenUrl);
    const eventsPool = new pg.Pool({ connectionString: eventsUrl, max: 2 });
    try {
      const { installEventsSchema } = await import("@cinderdb/triggers/events");
      await installEventsSchema(eventsPool);
      log("info", "migrate.events");
    } finally {
      await eventsPool.end();
    }
  }
  if (opts.roles.includes("auth")) {
    const authPool = new pg.Pool({ connectionString: e.CINDER_AUTH_DATABASE_URL || databaseUrl, max: 2 });
    try {
      const { createAuthServer } = await import("@cinderdb/auth/server");
      await createAuthServer({ pool: authPool, ...authEnv(e), ...config.auth?.options }).migrate();
      log("info", "migrate.auth");
    } finally {
      await authPool.end();
    }
  }
}

/** Builds every selected role on one HTTP server. Call listen() on the result. */
export async function startCinder(opts: StartOptions): Promise<RunningCinder> {
  const e = opts.env ?? process.env;
  const log = opts.log ?? jsonLogger;
  const { config, roles } = opts;
  const has = (r: Role) => roles.includes(r);
  if (!roles.length) throw new ConfigError("no roles selected");
  if (has("gateway") && !Array.isArray(config.rules)) throw new ConfigError("the gateway role needs `rules` in the config: export default defineConfig({ rules, ... })");
  if (has("wire") && !Array.isArray(config.rules)) throw new ConfigError("the wire role needs `rules` in the config: export default defineConfig({ rules, ... })");

  const databaseUrl = need(config.databaseUrl ?? env("DATABASE_URL", e), "CINDER_DATABASE_URL (or databaseUrl in the config) is required");
  const listenUrl = config.listenUrl ?? env("LISTEN_URL", e) ?? databaseUrl;
  const pool = new pg.Pool({ connectionString: databaseUrl, max: config.poolMax ?? Number(env("POOL_MAX", e) || 30), idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
  pool.on("error", (err) => log("warn", "pg.pool_error", { error: err }));
  const closers: Array<() => Promise<void>> = [];
  const mounts: Mount[] = [];
  // The events outbox: auth and storage publish user and object events here, the functions role (in this process or
  // another one on the same database) runs auth and storage triggers from it.
  const eventsUrl = eventsDatabaseUrl(e, databaseUrl);
  let eventsPool: pg.Pool | null = null;
  const getEventsPool = (): pg.Pool => {
    if (eventsPool) return eventsPool;
    if (eventsUrl === databaseUrl) return (eventsPool = pool);
    const own = new pg.Pool({ connectionString: eventsUrl, max: Number(env("EVENTS_POOL_MAX", e) || 5) });
    own.on("error", (err) => log("warn", "pg.events_pool_error", { error: err }));
    closers.push(() => own.end());
    return (eventsPool = own);
  };
  // Blocking functions of a functions role in this process; the auth role is built first, so it asks through this.
  let functionsHostRef: FunctionsHost | null = null;
  const metricsOn = config.metrics?.enabled ?? env("METRICS", e) !== "off";
  const metrics = metricsOn ? createServerMetrics({ version: SERVER_VERSION }) : null;
  metrics?.setRoles(roles);

  try {
    // ---------------------------------------------------------------- auth
    // Development only: the wire role answers like the Firebase Auth emulator (unsigned tokens, /emulator/v1 endpoints).
    const wireEmulator = has("wire") && (config.wire?.emulatorMode ?? env("WIRE_EMULATOR_MODE", e) === "1");
    if (wireEmulator) refuseInProduction(e, "wire.emulatorMode (CINDER_WIRE_EMULATOR_MODE)");
    const emulatorStore = wireEmulator && has("auth") ? (await import("@cinderdb/wire")).createAuthEmulatorStore() : null;
    let auth: { admin: any; server: any; pool: pg.Pool; issuer: string; audience: string } | null = null;
    if (has("auth")) {
      const [{ createAuthServer, isServerCaller }, { createAuthHttpHandler }, { Auth }, { createEmailWebhookSender }] = await Promise.all([
        import("@cinderdb/auth/server"),
        import("@cinderdb/auth/http"),
        import("@cinderdb/auth/admin"),
        import("@cinderdb/auth/email-webhook"),
      ]);
      const serverKey = config.auth?.serverKey ?? (e.CINDER_AUTH_SERVER_KEY || null);
      if (serverKey && serverKey.length < 32) throw new ConfigError("CINDER_AUTH_SERVER_KEY must be at least 32 characters");
      if (!(config.auth?.options?.secret ?? e.BETTER_AUTH_SECRET)) throw new ConfigError("the auth role needs BETTER_AUTH_SECRET (32+ random characters)");
      const authUrl = e.CINDER_AUTH_DATABASE_URL || databaseUrl;
      const authPool = new pg.Pool({ connectionString: authUrl, max: Number(e.CINDER_AUTH_POOL_MAX || 10) });
      authPool.on("error", (err) => log("warn", "pg.auth_pool_error", { error: err }));
      closers.push(() => authPool.end());
      // Auth events go to the events outbox. In the auth database itself they commit with the user change (the
      // auth server's default); in another database they are published right after it.
      let onEvent: import("@cinderdb/auth/server").AuthServerConfig["onEvent"] | undefined;
      if (authUrl !== eventsUrl) {
        const { publishEvent } = await import("@cinderdb/triggers/events");
        onEvent = async (ev) => {
          await publishEvent(getEventsPool(), ev.kind, ev.subject, ev.data);
        };
      }
      // With the functions role here, its blocking functions (beforeUserCreated, beforeUserSignedIn) run in process;
      // otherwise the auth server's default applies (CINDER_FUNCTIONS_URL + CINDER_FUNCTIONS_HOOK_SECRET, else none).
      const blockingHooks = has("functions")
        ? {
            beforeCreate: (req: any) => {
              if (!functionsHostRef) throw new Error("functions role is not started");
              return functionsHostRef.blockingHooks.beforeCreate(req);
            },
            beforeSignIn: (req: any) => {
              if (!functionsHostRef) throw new Error("functions role is not started");
              return functionsHostRef.blockingHooks.beforeSignIn(req);
            },
          }
        : undefined;
      const server = createAuthServer({
        pool: authPool,
        ...authEnv(e),
        email: emulatorStore ? emulatorStore.email : emailSenders(e, createEmailWebhookSender, log),
        ...(emulatorStore ? { emulator: true } : {}),
        ...(serverKey ? { rateLimitExempt: (req: Request) => isServerCaller(req, serverKey) } : {}),
        ...(onEvent ? { onEvent } : {}),
        ...(blockingHooks ? { blockingHooks } : {}),
        // One Firebase project: ID tokens carry CINDER_PROJECT_ID as their audience (what firebase-admin's
        // verifyIdToken expects) unless the auth role names its own (CINDER_AUTH_PROJECT_ID, auth.options.projectId).
        ...(!e.CINDER_AUTH_PROJECT_ID && env("PROJECT_ID", e) ? { projectId: env("PROJECT_ID", e) } : {}),
        ...config.auth?.options,
      });
      const handler = createAuthHttpHandler({ server, serverKey, healthPath: null, log: (f) => log(f.level === "error" ? "error" : "warn", "auth.http", f) });
      const node = fetchToNode((req, info) => handler(req, info));
      const health = async () => {
        await authPool.query("select 1");
        return true;
      };
      mounts.push({ role: "auth", prefix: server.basePath, handler: node, health });
      mounts.push({ role: "auth", prefix: "/admin/v1", handler: node });
      const admin = new Auth({ pool: authPool, secret: server.options.secret, issuer: server.issuer, audience: server.audience, ...(emulatorStore ? { emulator: true } : {}) });
      auth = { admin, server, pool: authPool, issuer: server.issuer, audience: server.audience };
      if (metrics) metrics.attachPool(authPool, "auth");
    }

    // ---------------------------------------------------------------- browser token verification (gateway, storage)
    let authenticate = config.authenticate;
    if (!authenticate && (has("gateway") || has("wire") || has("storage") || has("database"))) {
      const jwksUrl = env("AUTH_JWKS_URL", e);
      if (jwksUrl) {
        const issuer = env("AUTH_ISSUER", e);
        const audience = env("AUTH_AUDIENCE", e);
        const insecureAnyIssuer = env("AUTH_INSECURE_ANY_ISSUER", e) === "1";
        if ((!issuer || !audience) && !insecureAnyIssuer) {
          throw new ConfigError(
            "CINDER_AUTH_ISSUER and CINDER_AUTH_AUDIENCE are required with CINDER_AUTH_JWKS_URL: without them a token from any " +
              "issuer that shares those keys (for example any Firebase project) is accepted. For local development only, set CINDER_AUTH_INSECURE_ANY_ISSUER=1."
          );
        }
        if (insecureAnyIssuer) refuseInProduction(e, "CINDER_AUTH_INSECURE_ANY_ISSUER");
        if (insecureAnyIssuer && (!issuer || !audience)) log("warn", "auth.insecure_any_issuer", { hint: "tokens from any issuer or audience are accepted; never use this in production" });
        const algorithms = env("AUTH_ALGORITHMS", e)?.split(",").map((a) => a.trim()).filter(Boolean);
        authenticate = jwtAuthenticator({ jwksUrl, issuer, audience, algorithms, insecureAnyIssuer });
      } else if (auth) {
        // The auth role runs in this process: verify its ID tokens directly (keys from its jwks table, revocation
        // and disabled users checked), with no HTTP round trip.
        const admin = auth.admin;
        authenticate = async (token) => {
          if (!token) return null;
          try {
            const d = await admin.verifyIdToken(token, true);
            return { uid: d.uid, claims: stripStandardClaims(d), expiresAt: d.exp * 1000 };
          } catch {
            return null;
          }
        };
      } else if (has("gateway") || has("wire")) {
        throw new ConfigError(
          "no authenticate in the config, no CINDER_AUTH_JWKS_URL and no auth role: the server cannot verify browser tokens. " +
            "Serve the auth role too (--roles gateway,auth with BETTER_AUTH_SECRET set), set CINDER_AUTH_JWKS_URL with CINDER_AUTH_ISSUER and CINDER_AUTH_AUDIENCE, or export authenticate from the config (docs/auth.md)"
        );
      }
    }

    // ---------------------------------------------------------------- storage
    let storageInfo: { storage: any; buckets: string[] } | null = null;
    // What the wire role's Firebase Storage endpoints need to go through the same handler checks as /storage.
    let storageWire: { storage: any; secret: string; maxBytes?: number; authorize: (ctx: any) => Promise<any> } | null = null;
    let functionsHost: FunctionsHost | null = null;
    const ttlSweepers: Array<{ sweep(): Promise<unknown> }> = [];
    if (has("storage")) {
      const [{ createStorage, fsAdapter, s3Adapter }, { createStorageHandler, downloadUrlSigner }, { outboxEventSink }] = await Promise.all([
        import("@cinderdb/storage"),
        import("@cinderdb/storage/server"),
        import("@cinderdb/storage/outbox"),
      ]);
      const secret = need(config.storage?.secret ?? env("STORAGE_SECRET", e), "the storage role needs CINDER_STORAGE_SECRET (32+ random characters) to sign upload tokens");
      if (secret.length < 32) throw new ConfigError("CINDER_STORAGE_SECRET must be at least 32 characters");
      const downloadSecret = createHmac("sha256", secret).update("cinder-storage-download").digest("hex");
      const basePath = config.storage?.basePath ?? "/storage";
      const publicUrl = (config.storage?.publicUrl ?? env("STORAGE_PUBLIC_URL", e) ?? env("PUBLIC_URL", e) ?? `http://localhost:${config.port ?? (e.PORT || 7101)}`).replace(/\/+$/, "");
      let adapter = config.storage?.adapter;
      if (!adapter) {
        const dir = env("STORAGE_DIR", e);
        const s3Bucket = env("STORAGE_S3_BUCKET", e);
        if (s3Bucket) {
          adapter = s3Adapter({
            bucket: s3Bucket,
            endpoint: env("STORAGE_S3_ENDPOINT", e),
            region: env("STORAGE_S3_REGION", e),
            accessKeyId: need(env("STORAGE_S3_ACCESS_KEY_ID", e), "CINDER_STORAGE_S3_ACCESS_KEY_ID is required with CINDER_STORAGE_S3_BUCKET"),
            secretAccessKey: need(env("STORAGE_S3_SECRET_ACCESS_KEY", e), "CINDER_STORAGE_S3_SECRET_ACCESS_KEY is required with CINDER_STORAGE_S3_BUCKET"),
          });
        } else if (dir) {
          adapter = fsAdapter({ root: resolve(opts.configDir, dir) });
        } else {
          throw new ConfigError("the storage role needs a backend: CINDER_STORAGE_DIR (a directory), CINDER_STORAGE_S3_BUCKET (S3-compatible), or storage.adapter in the config");
        }
      }
      const defaultBucket = config.storage?.defaultBucket ?? env("STORAGE_BUCKET", e) ?? "default";
      const storage = createStorage({
        adapter,
        defaultBucket,
        urlSigner: downloadUrlSigner({ baseUrl: publicUrl + basePath, secret: downloadSecret }),
        // Object finalize, metadata and delete events for storage triggers (a no-op until a handler consumes them).
        onEvent: outboxEventSink(getEventsPool()),
        ...config.storage?.options,
      });
      const buckets = config.storage?.buckets ?? (list(env("STORAGE_BUCKETS", e)).length ? list(env("STORAGE_BUCKETS", e)) : [defaultBucket]);
      const userAuthorize: StorageAuthorize | undefined = config.storage?.authorize;
      if (!userAuthorize) log("warn", "storage.no_authorize", { hint: "storage.authorize is not set in the config: every browser storage request is denied" });
      const verify = authenticate;
      const authorize = async (ctx: any) => {
        if (!userAuthorize) return false;
        const bearer = /^Bearer\s+(.+)$/i.exec(ctx.request.headers.get("authorization") ?? "")?.[1]?.trim();
        let user: PolicyContext | null = null;
        if (bearer && verify) user = await verify(bearer, { headers: Object.fromEntries(ctx.request.headers as any) } as any);
        return userAuthorize({ ...ctx, auth: user });
      };
      const handler = createStorageHandler({
        secret,
        downloadSecret,
        storage,
        basePath,
        maxBytes: config.storage?.maxBytes,
        authorize,
      });
      storageWire = { storage, secret, maxBytes: config.storage?.maxBytes, authorize };
      mounts.push({ role: "storage", prefix: basePath, handler: fetchToNode((req) => handler(req)) });
      storageInfo = { storage, buckets };
    }

    // ---------------------------------------------------------------- functions
    const authVerify = auth ? (t: string) => auth!.admin.verifyIdToken(t) : null;
    if (has("functions")) {
      const spec = functionsSpec(config, e);
      if (!spec) throw new ConfigError("the functions role needs a functions module: functions in the config, or CINDER_FUNCTIONS");
      const [{ FunctionsHost }, { loadFunctionsModule }] = await Promise.all([import("@cinderdb/functions/host"), import("@cinderdb/functions/load")]);
      // A path goes through the firebase-functions shim, so an unchanged Firebase functions folder loads as is.
      const mod = typeof spec === "string" ? (await loadFunctionsModule(isAbsolute(spec) ? spec : resolve(opts.configDir, spec))).module : spec;
      const host = new FunctionsHost({
        module: mod,
        pool,
        listen: listenUrl,
        eventsPool: getEventsPool(),
        port: false,
        projectId: env("PROJECT_ID", e) ?? e.GCLOUD_PROJECT ?? undefined,
        hookSecret: e.CINDER_FUNCTIONS_HOOK_SECRET || undefined,
        enableSchedules: env("TRIGGERS_SCHEDULES", e) !== "off",
        ...(authVerify ? { verifyIdToken: authVerify } : {}),
        log: (level, msg, extra) => log(level as "info" | "warn" | "error", `functions.${msg}`, extra),
      });
      await host.start();
      closers.unshift(() => host.stop());
      if (host.triggers) metrics?.attachTriggers(host.triggers);
      if (host.events) metrics?.attachEvents(host.events);
      mounts.push({ role: "functions", prefix: FUNCTIONS_PREFIX, handler: stripPrefix(FUNCTIONS_PREFIX, (req, res) => void host.handle(req, res)) });
      functionsHost = host;
      functionsHostRef = host;
    }

    // ---------------------------------------------------------------- ttl
    if (has("ttl")) {
      const { DocStore, ttlPolicies, startTtlSweeper } = await import("@cinderdb/core");
      const policies = opts.indexes ? ttlPolicies(opts.indexes as any) : [];
      if (!policies.length) throw new ConfigError('the ttl role needs TTL policies: fieldOverrides with "ttl": true in the indexesFile of the config');
      const intervalMs = Number(env("TTL_INTERVAL_MS", e) || 60_000);
      if (!Number.isFinite(intervalMs) || intervalMs < 1000) throw new ConfigError("CINDER_TTL_INTERVAL_MS must be at least 1000");
      for (const schema of new Set(Object.values(normaliseDatabases(config.databases)))) {
        const store = new DocStore(pool, { schema });
        let started = performance.now();
        const sweeper = startTtlSweeper(store, policies, {
          intervalMs,
          onSweep: (r) => {
            const seconds = (performance.now() - started) / 1000;
            metrics?.recordTtlSweep({ deleted: r.deleted, skipped: r.skipped, errors: r.errors.length, seconds });
            if (r.deleted || r.errors.length) log(r.errors.length ? "warn" : "info", "ttl.swept", { schema, deleted: r.deleted, skipped: r.skipped, errors: r.errors.length, firstError: r.errors[0] && { path: r.errors[0].path, error: String(r.errors[0].error) } });
            started = performance.now();
          },
          onError: (err) => {
            metrics?.recordTtlSweep({ deleted: 0, skipped: 0, errors: 1, seconds: (performance.now() - started) / 1000, failed: true });
            log("warn", "ttl.sweep_failed", { schema, error: err });
            started = performance.now();
          },
        });
        closers.unshift(() => sweeper.stop());
        ttlSweepers.push(sweeper);
      }
      log("info", "ttl.started", { policies: policies.map((p) => `${p.collectionGroup}.${p.fieldPath}`), intervalMs });
    }

    // ---------------------------------------------------------------- gateway (REST, feed) + console
    const keys = list(env("SERVER_TOKEN", e));
    if (keys.some((k) => k.length < 32)) throw new ConfigError("each CINDER_SERVER_TOKEN key must be at least 32 characters");
    const origins = config.allowedOrigins ?? list(env("ALLOWED_ORIGINS", e));
    const metricsToken = config.metrics?.token ?? (list(env("METRICS_TOKEN", e)).length ? list(env("METRICS_TOKEN", e)) : undefined);

    let consoleMount: { feeds: Record<string, any> } | null = null;
    if (has("console")) {
      const token = config.console?.token ?? env("CONSOLE_TOKEN", e);
      if (!token || token.length < 32) throw new ConfigError("the console role needs CINDER_CONSOLE_TOKEN (32+ random characters): it is the console's admin password");
      const { createConsoleHandler } = await import("@cinderdb/console");
      const feeds: Record<string, any> = {};
      consoleMount = { feeds };
      const handler = createConsoleHandler({
        token,
        pool,
        databases: config.databases,
        feeds,
        auth: auth ? { admin: auth.admin, pool: auth.pool } : null,
        storage: storageInfo,
        projectId: env("PROJECT_ID", e) ?? "cinder",
        metrics: metrics ? () => metrics.render() : undefined,
        roles,
        secureCookies: config.console?.secureCookies ?? env("CONSOLE_SECURE_COOKIES", e) === "1",
        onAudit: (a) => log("info", "console.audit", { id: a.id, action: a.action, actor: a.actor, ip: a.ip, target: a.target, result: a.result }),
        onError: (err) => log("error", "console.error", { error: err }),
      });
      mounts.push({ role: "console", prefix: "/console", handler: fetchToNode((req, info) => handler(req, info)) });
    }

    const stack = await createCinderStack({
      pool,
      listen: listenUrl,
      serveGateway: has("gateway"),
      serverKey: keys.length ? keys : undefined,
      databases: config.databases,
      realtimeDatabase: config.realtimeDatabase,
      allowAnonymous: config.allowAnonymous,
      gateway: { ...config.gateway, ...(origins.length ? { allowedOrigins: origins } : {}) },
      authenticate,
      policy: has("gateway") ? (reader) => createPolicy({ rules: config.rules!, data: reader }) : undefined,
      onRestRequest: (info) => {
        if (info.kind === "write" || info.status >= 400 || info.ms >= 1000) log(info.status >= 400 ? "warn" : "info", "http", { ...info });
      },
      mounts,
      metrics: metrics ?? undefined,
      metricsToken,
      log,
      onClose: async () => {
        for (const c of closers) await c().catch((err) => log("warn", "close.error", { error: err }));
        await pool.end().catch(() => {});
      },
    });
    if (consoleMount && stack.feed) consoleMount.feeds[config.realtimeDatabase ?? "(default)"] = stack.feed;

    // ---------------------------------------------------------------- wire (its own port: gRPC needs HTTP/2)
    let wire: { server: import("@cinderdb/wire").WireServer; port: number; tls: boolean } | null = null;
    if (has("wire")) try {
      const { createWireServer, createIdentityToolkitHandler, createFirebaseStorageHandler, createGcsJsonApiHandler } = await import("@cinderdb/wire");
      const adminTokens = config.wire?.adminTokens ?? list(env("WIRE_ADMIN_TOKEN", e));
      for (const t of adminTokens) {
        if (t === "owner") refuseInProduction(e, 'the wire admin token "owner"');
        if (t === "owner") log("warn", "wire.owner_token", { hint: 'the admin token "owner" (FIRESTORE_EMULATOR_HOST) lets anyone skip the rules: local development only' });
        else if (t.length < 32) throw new ConfigError("each wire admin token (CINDER_WIRE_ADMIN_TOKEN) must be at least 32 characters");
      }
      let tls = config.wire?.tls;
      const certFile = env("WIRE_TLS_CERT_FILE", e);
      const keyFile = env("WIRE_TLS_KEY_FILE", e);
      if (!tls && (certFile || keyFile)) {
        if (!certFile || !keyFile) throw new ConfigError("CINDER_WIRE_TLS_CERT_FILE and CINDER_WIRE_TLS_KEY_FILE go together");
        tls = { cert: readFileSync(resolve(opts.configDir, certFile)), key: readFileSync(resolve(opts.configDir, keyFile)) };
      }
      // Listen streams share the gateway's hub; without the gateway role the wire role runs its own change feed. Every
      // other database gets a change feed and hub of its own (its schema's feed, installed by migrate).
      const databases = normaliseDatabases(config.databases);
      const realtimeId = config.realtimeDatabase ?? "(default)";
      const ownHubs = new Map<string, import("@cinderdb/realtime").SubscriptionHub>();
      const ownHub = async (schema: string) => {
        const had = ownHubs.get(schema);
        if (had) return had;
        const { ChangeFeed, SubscriptionHub, loadCoreEngine } = await import("@cinderdb/realtime");
        const feed = new ChangeFeed({ pool, listen: listenUrl, schema, install: false, onError: (err) => log("warn", "wire.changefeed_error", { schema, error: err }) });
        await feed.start();
        const own = new SubscriptionHub({ feed, engine: await loadCoreEngine(), onError: (err: unknown) => log("warn", "wire.hub_error", { schema, error: err }) } as any);
        closers.unshift(async () => {
          own.close();
          await feed.stop();
        });
        ownHubs.set(schema, own);
        return own;
      };
      const hub = stack.hub ?? (await ownHub(databases[realtimeId]));
      const hubs: Record<string, import("@cinderdb/realtime").SubscriptionHub> = {};
      for (const [id, schema] of Object.entries(databases)) {
        if (id !== realtimeId) hubs[id] = schema === databases[realtimeId] ? hub : await ownHub(schema);
      }
      const verify = authenticate!;
      // Admin side of the Identity Toolkit (firebase-admin getAuth()) and the Cloud Storage JSON API (getStorage()):
      // the admin tokens, and Bearer owner / credential-less calls from CINDER_WIRE_ADMIN_FROM. Neither = refused.
      const adminFrom = config.wire?.adminFrom ?? list(env("WIRE_ADMIN_FROM", e));
      const adminApiTokens = adminTokens.filter((t) => t !== "owner");
      const emulatorMode = wireEmulator;
      if (emulatorMode) log("warn", "wire.emulator_mode", { hint: "emulator mode: anyone can call the admin APIs and sign in with unsigned custom tokens: local development only" });
      const adminAccess =
        adminApiTokens.length || adminFrom.length || emulatorMode ? { tokens: adminApiTokens, ownerFrom: adminFrom, ...(emulatorMode ? { emulatorMode: true } : {}) } : undefined;
      const wireProject = config.wire?.projectId ?? env("PROJECT_ID", e);
      const http: import("@cinderdb/wire").HttpHandler[] = [];
      if (auth) {
        http.push(
          createIdentityToolkitHandler({
            server: auth.server,
            admin: auth.admin,
            adminAccess,
            ...(emulatorStore ? { emulator: emulatorStore } : {}),
            ...(wireProject ? { projectId: wireProject } : {}),
            customTokenSigners: config.wire?.customTokenSigners,
            onError: (err) => log("warn", "wire.identity_error", { error: err }),
          })
        );
      }
      if (storageWire) {
        http.push(
          createGcsJsonApiHandler({
            storage: storageWire.storage,
            // Signs resumable session URIs: a key of its own, derived from the storage secret.
            secret: createHmac("sha256", storageWire.secret).update("cinder-wire-gcs").digest("hex"),
            access: adminAccess,
            urlSigners: config.wire?.urlSigners,
            maxBytes: storageWire.maxBytes,
            publicUrl: config.wire?.publicUrl ?? env("WIRE_PUBLIC_URL", e),
            onError: (err) => log("warn", "wire.gcs_error", { error: err }),
          })
        );
      }
      if (storageWire) {
        http.push(
          createFirebaseStorageHandler({
            storage: storageWire.storage,
            secret: storageWire.secret,
            maxBytes: storageWire.maxBytes,
            authorize: storageWire.authorize,
            onError: (err) => log("warn", "wire.storage_error", { error: err }),
          })
        );
      }
      const server = createWireServer({
        pool,
        databases: config.databases,
        projectId: wireProject,
        policy: createPolicy({ rules: config.rules!, data: stack.trustedReader }),
        authenticate: async (token, info) => verify(token, { headers: info.headers, socket: { remoteAddress: info.remoteAddress } } as any),
        adminTokens,
        allowAnonymous: config.allowAnonymous,
        realtime: { hub, databaseId: config.realtimeDatabase, hubs },
        allowCollectionGroupList: config.gateway?.allowCollectionGroupList,
        allowAnonymousWrites: config.gateway?.allowAnonymousWrites,
        maxQueryResults: config.gateway?.maxQueryResults,
        maxCountResults: config.gateway?.maxCountResults,
        maxFilters: config.gateway?.maxFilters,
        maxFilterValues: config.gateway?.maxFilterValues,
        http,
        tls,
        onError: (err) => log("warn", "wire.error", { error: err }),
        ...config.wire?.options,
      });
      wire = { server, port: config.wire?.port ?? Number(env("WIRE_PORT", e) || 7102), tls: !!tls };
    } catch (err) {
      await stack.close().catch(() => {});
      throw err;
    }

    // ---------------------------------------------------------------- database (Realtime Database, its own port)
    let database: { server: import("@cinderdb/database").DatabaseServer; port: number } | null = null;
    if (has("database")) try {
      const { createDatabaseServer } = await import("@cinderdb/database");
      const dc = config.database ?? {};
      const emulatorMode = dc.emulatorMode ?? env("DATABASE_EMULATOR", e) === "1";
      const namespaces = dc.namespaces ?? (list(env("DATABASE_NAMESPACES", e)).length ? list(env("DATABASE_NAMESPACES", e)) : emulatorMode ? "any" : undefined);
      if (!namespaces) throw new ConfigError("the database role needs its namespaces: database.namespaces in the config or CINDER_DATABASE_NAMESPACES (comma list)");
      if (namespaces === "any" && !emulatorMode) throw new ConfigError('database.namespaces "any" is for emulator mode only: list the namespaces you serve');
      if (emulatorMode) refuseInProduction(e, "database.emulatorMode (CINDER_DATABASE_EMULATOR)");
      if (emulatorMode) log("warn", "database.emulator_mode", { hint: 'the "owner" token skips the rules and any namespace is served: local development only' });
      const adminTokens = dc.adminTokens ?? list(env("DATABASE_ADMIN_TOKEN", e));
      for (const t of adminTokens) if (t.length < 32) throw new ConfigError("each database admin token (CINDER_DATABASE_ADMIN_TOKEN) must be at least 32 characters");
      const verify = authenticate;
      const server = createDatabaseServer({
        pool,
        listenUrl,
        schema: dc.schema,
        namespaces,
        adminTokens,
        emulatorMode,
        defaultRules: dc.defaultRules,
        ...(verify
          ? {
              authenticate: async (token: string) => {
                const r = await verify(token, { headers: {}, socket: {} } as any);
                return r ? { uid: r.uid ?? null, claims: (r as any).claims ?? {}, expiresAt: (r as any).expiresAt } : null;
              },
            }
          : {}),
        onError: (err) => log("warn", "database.error", { error: err }),
        ...dc.options,
      });
      database = { server, port: dc.port ?? Number(env("DATABASE_PORT", e) || 9000) };
    } catch (err) {
      await stack.close().catch(() => {});
      throw err;
    }

    return {
      stack,
      roles,
      metrics,
      functions: functionsHost,
      ttl: ttlSweepers,
      listen: async (port = config.port ?? Number(e.PORT || 7101), host = config.host ?? e.HOST) => {
        const main: { port: number; url: string; wire?: { port: number; url: string }; database?: { port: number; url: string } } = await stack.listen(port, host);
        if (wire) {
          const w = await wire.server.listen(wire.port, host ?? "127.0.0.1");
          const shown = w.host.includes(":") ? `[${w.host}]` : w.host;
          main.wire = { port: w.port, url: `${wire.tls ? "https" : "http"}://${shown}:${w.port}` };
        }
        if (database) {
          const d = await database.server.listen(database.port, host ?? "127.0.0.1");
          const shown = d.host.includes(":") ? `[${d.host}]` : d.host;
          main.database = { port: d.port, url: `http://${shown}:${d.port}` };
        }
        return main;
      },
      // The wire server first: its Listen streams use the gateway's hub, which the stack closes.
      close: async () => {
        if (wire) await wire.server.close().catch((err) => log("warn", "close.error", { error: err }));
        if (database) await database.server.close().catch((err) => log("warn", "close.error", { error: err }));
        await stack.close();
      },
    };
  } catch (err) {
    for (const c of closers) await c().catch(() => {});
    await pool.end().catch(() => {});
    throw err;
  }
}

/** Development-only modes trust whoever calls: a production process does not start with one. */
function refuseInProduction(e: Env, what: string): void {
  if ((e.NODE_ENV ?? process.env.NODE_ENV) === "production") throw new ConfigError(`${what} is for development only and is refused with NODE_ENV=production`);
}

const mask = (email: string) => {
  const [u, d] = email.split("@");
  return `${(u ?? "").slice(0, 2)}***@${d ?? ""}`;
};

/** Auth emails, as `cinder-auth serve` sends them: to CINDER_AUTH_EMAIL_WEBHOOK_URL, else dropped (or logged in dev). */
function emailSenders(e: Env, createSender: (cfg: { url: string; secret: string }) => (body: Record<string, string>) => Promise<void>, log: Logger) {
  const hook = e.CINDER_AUTH_EMAIL_WEBHOOK_URL;
  const devLog = e.CINDER_AUTH_DEV_LOG_EMAIL === "1";
  if (devLog) refuseInProduction(e, "CINDER_AUTH_DEV_LOG_EMAIL (it logs sign-in links and codes)");
  let post: ((body: Record<string, string>) => Promise<void>) | null = null;
  if (hook) {
    const secret = need(e.CINDER_AUTH_EMAIL_WEBHOOK_SECRET, "CINDER_AUTH_EMAIL_WEBHOOK_URL needs CINDER_AUTH_EMAIL_WEBHOOK_SECRET (32+ characters, not the server key)");
    if (e.CINDER_AUTH_SERVER_KEY && secret === e.CINDER_AUTH_SERVER_KEY) throw new ConfigError("CINDER_AUTH_EMAIL_WEBHOOK_SECRET must not be the server key");
    post = createSender({ url: hook, secret });
  }
  const send = async (body: Record<string, string>) => {
    if (post) return post(body);
    if (devLog) log("info", "email.dev", body);
    else log("warn", "email.dropped", { kind: body.kind, to: mask(body.email) });
  };
  return {
    sendSignInLink: ({ email, url }: { email: string; url: string }) => send({ kind: "sign-in-link", email, url }),
    sendOtp: ({ email, otp, type }: { email: string; otp: string; type: string }) => send({ kind: "otp", email, otp, type }),
    sendResetPassword: ({ email, url }: { email: string; url: string }) => send({ kind: "reset-password", email, url }),
    sendVerificationEmail: ({ email, url }: { email: string; url: string }) => send({ kind: "verify-email", email, url }),
    sendVerifyAndChangeEmail: ({ email, currentEmail, url }: { email: string; currentEmail: string | null; url: string }) =>
      send({ kind: "verify-and-change-email", email, url, ...(currentEmail ? { currentEmail } : {}) }),
  };
}

/** Loads a config file (default export, or `config`). Relative paths in it resolve against its folder. */
export async function loadConfig(path: string): Promise<{ config: CinderConfig; configDir: string }> {
  const mod = await import(pathToFileURL(path).href);
  const config: CinderConfig = mod.default ?? mod.config;
  if (!config || typeof config !== "object") throw new ConfigError(`${path}: export default defineConfig({ rules, ... }) (see @cinderdb/server)`);
  return { config, configDir: dirname(path) };
}

export const SERVER_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
  } catch {
    return "dev";
  }
})();
