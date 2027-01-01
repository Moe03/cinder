// A standalone cinder server: the WebSocket gateway for browsers (`/docstore/ws`), the trusted REST API for
// servers (`/docstore/v1`), and a health check (`/healthz`), on one HTTP port over one Postgres database.
//
//   const srv = await createCinderServer({ pool, listen: directUrl, policy, authenticate, serverKey });
//   await srv.listen(7101);
//
// You supply the two security decisions: `authenticate` turns a browser's token into { uid, claims } (or null),
// and `policy` decides every browser read, query and write (see @cinderdb/policy). There is no default for either.

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool } from "pg";
import { DocStore, commitWireOps, decodeData, ensureDocstoreIndexes, ensureSchema, schemaForDatabaseId, type FirestoreIndex } from "@cinderdb/core";
import {
  ChangeFeed,
  SubscriptionHub,
  createGateway,
  createPgGatewayStore,
  installChangeFeed,
  loadCoreEngine,
  type Gateway,
  type GatewayOptions,
} from "@cinderdb/realtime";
import type { GatewayAuditEvent } from "@cinderdb/realtime/gateway";
import { createDocstoreHandler, toNodeHandler, type RestRequestInfo } from "@cinderdb/rest";
import type { PolicyContext, PolicyData } from "@cinderdb/policy";
import type { ServerMetrics } from "./instrument";
import { PROMETHEUS_CONTENT_TYPE } from "./metrics";

export type Logger = (level: "debug" | "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/** Default logger: one JSON line per event on stderr. */
export const jsonLogger: Logger = (level, msg, fields = {}) => {
  const out: Record<string, unknown> = { t: new Date().toISOString(), level, msg };
  for (const [k, v] of Object.entries(fields)) out[k] = v instanceof Error ? { message: v.message, code: (v as any).code } : v;
  process.stderr.write(JSON.stringify(out) + "\n");
};

/** A node:http handler. */
export type NodeHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** Another role on the same port, answering every request under `prefix`. */
export interface Mount {
  /** Role name, for logs, /healthz and metrics (auth, storage, console, ...). */
  role: string;
  /** Path prefix ("/api/auth"). The longest matching prefix wins. */
  prefix: string;
  handler: NodeHandler;
  /** Readiness of this role, reported by /healthz (default: always ready). */
  health?: () => Promise<boolean>;
}

export interface CinderServerOptions {
  /** Pool for reads and writes (PgBouncer in transaction mode is fine). */
  pool: Pool;
  /** Direct Postgres connection string for the change feed's LISTEN (not PgBouncer transaction mode). */
  listen: string;
  /**
   * Required: the browser access policy. Usually createPolicy({ rules, data }) from @cinderdb/policy; build `data`
   * with `server.trustedReader` or your own reader.
   */
  policy?: GatewayOptions["policy"] | ((reader: PolicyData) => GatewayOptions["policy"]);
  /** Required (unless serveGateway is false): resolve a browser token to a policy context; null rejects it. */
  authenticate?(token: string | undefined, req: IncomingMessage): Promise<(PolicyContext & { expiresAt?: number }) | null>;
  /**
   * Serve the WebSocket gateway and the REST API (default true). false: an HTTP server for `mounts`, /healthz and
   * /metrics only (an auth-only or storage-only process); `policy`, `authenticate` and the change feed are not used.
   */
  serveGateway?: boolean;
  /** More roles on the same port (auth, storage, console, ...), matched by path prefix. */
  mounts?: Mount[];
  /** Serve Prometheus metrics on /metrics from this registry (see createServerMetrics). */
  metrics?: ServerMetrics;
  /** Bearer token(s) that /metrics requires. Default: none (keep /metrics on a private network). */
  metricsToken?: string | string[];
  /** Runs at the end of close() (stop trigger runners, end other pools, ...). */
  onClose?: () => Promise<void>;
  /** REST server key, or several (rotation), each at least 32 characters. Without one the REST API is not mounted. */
  serverKey?: string | string[];
  /**
   * Firestore database ids this server owns, mapped to their Postgres schema. Default { "(default)": "public" }.
   * The REST API serves all of them.
   */
  databases?: Record<string, string>;
  /** Database the WebSocket gateway serves (default "(default)"). Must be one of `databases`. */
  realtimeDatabase?: string;
  /** Allow anonymous browser sessions (uid null) that the policy then judges per request. Default true. */
  allowAnonymous?: boolean;
  /** Bind address for listen(). Default 127.0.0.1: put your own TLS reverse proxy in front. */
  host?: string;
  /** Extra gateway options (limits, heartbeat, onAudit, ...). */
  gateway?: Partial<Omit<GatewayOptions, "hub" | "store" | "authenticate" | "policy">>;
  /** Called once per REST request (paths, op counts, status, latency; never document data). */
  onRestRequest?: (info: RestRequestInfo) => void;
  log?: Logger;
}

export interface CinderStack {
  readonly http: Server;
  /** The gateway, or null when serveGateway is false. */
  readonly gateway: Gateway | null;
  readonly feed: ChangeFeed | null;
  /** The live query hub of the gateway (null without it), shared with the wire role's Listen streams. */
  readonly hub: SubscriptionHub | null;
  /** A trusted, policy-free reader of the realtime database (decoded data), for policies that look up documents. */
  readonly trustedReader: PolicyData;
  listen(port: number, host?: string): Promise<{ port: number; url: string }>;
  /** Graceful stop: closes sockets with 1012 (clients reconnect elsewhere), then the HTTP server, feed and hub. */
  close(): Promise<void>;
}

export interface CinderServer extends CinderStack {
  readonly gateway: Gateway;
  readonly feed: ChangeFeed;
}

export function normaliseDatabases(d: Record<string, string> | undefined): Record<string, string> {
  const out = d && Object.keys(d).length ? { ...d } : { "(default)": schemaForDatabaseId("(default)") };
  for (const [id, schema] of Object.entries(out)) {
    if (!id || !/^[a-z_][a-z0-9_]*$/i.test(schema)) throw new Error(`cinder server: bad schema "${schema}" for database "${id}"`);
  }
  return out;
}

export async function createCinderServer(opts: CinderServerOptions): Promise<CinderServer> {
  if (opts.serveGateway === false) throw new Error("cinder server: createCinderServer always serves the gateway; use createCinderStack");
  return (await createCinderStack(opts)) as CinderServer;
}

function bearerMatches(req: IncomingMessage, tokens: string[]): boolean {
  const got = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ""))?.[1]?.trim() ?? "";
  if (!got) return false;
  let ok = false;
  for (const t of tokens) ok = timingSafeEqualStr(got, t) || ok;
  return ok;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/**
 * The server behind createCinderServer, with the gateway optional: one HTTP port with the gateway and REST API
 * (unless serveGateway is false), the given mounts, /healthz and (with `metrics`) /metrics.
 */
export async function createCinderStack(opts: CinderServerOptions): Promise<CinderStack> {
  if (!opts.pool) throw new Error("cinder server: `pool` is required");
  const serveGateway = opts.serveGateway !== false;
  if (serveGateway) {
    if (!opts.listen) throw new Error("cinder server: `listen` (a direct Postgres connection string) is required");
    if (typeof opts.authenticate !== "function") throw new Error("cinder server: `authenticate` is required");
    if (!opts.policy) throw new Error("cinder server: `policy` is required (see @cinderdb/policy)");
  }
  await assertSafeSqlSettings(opts.pool);
  const log = opts.log ?? jsonLogger;
  const databases = normaliseDatabases(opts.databases);
  const realtimeDatabase = opts.realtimeDatabase ?? "(default)";
  const realtimeSchema = databases[realtimeDatabase];
  if (!realtimeSchema) throw new Error(`cinder server: realtimeDatabase "${realtimeDatabase}" is not in \`databases\``);
  const metrics = opts.metrics;
  const metricsTokens = opts.metricsToken === undefined ? [] : (Array.isArray(opts.metricsToken) ? opts.metricsToken : [opts.metricsToken]).filter(Boolean);

  const { pool } = opts;
  const stores = Object.fromEntries(Object.entries(databases).map(([id, schema]) => [id, new DocStore(pool, { schema })]));
  const store = stores[realtimeDatabase]!;
  const trustedReader: PolicyData = {
    async getDoc(path: string) {
      const d = await store.get(path);
      return d ? (decodeData(d.data as any) as Record<string, unknown>) : null;
    },
    // Versions let the gateway bind a write to what the policy read (see docs/PROTOCOL.md "Write checks").
    async getDocWithVersion(path: string) {
      const d = await store.get(path);
      return d ? { data: decodeData(d.data as any) as Record<string, unknown>, version: d.version } : { data: null, version: 0 };
    },
  };

  let feed: ChangeFeed | null = null;
  let hub: SubscriptionHub | null = null;
  let gateway: Gateway | null = null;
  let nodeRest: ReturnType<typeof toNodeHandler> | null = null;
  if (serveGateway) {
    const policy = typeof opts.policy === "function" ? opts.policy(trustedReader) : opts.policy!;
    const engine = await loadCoreEngine();
    feed = new ChangeFeed({
      pool,
      listen: opts.listen,
      schema: realtimeSchema,
      install: false, // run migrate() first; never raced by two processes at boot
      onError: (e) => log("warn", "changefeed.error", { error: e }),
    });
    await feed.start();
    hub = new SubscriptionHub({ feed, engine, onError: (e: unknown) => log("warn", "hub.error", { error: e }) } as any);
    const userAudit = opts.gateway?.onAudit;
    gateway = createGateway({
      ...opts.gateway,
      hub,
      databaseId: opts.realtimeDatabase ? realtimeDatabase : undefined,
      store: createPgGatewayStore({
        pool,
        engine,
        schema: realtimeSchema,
        commitWrites: async (ops, meta, expectVersions) =>
          (await commitWireOps(store, ops as any, { ...(meta ? { idempotency: meta } : {}), ...(expectVersions ? { expectVersions } : {}) })) as any,
      }),
      authenticate: (token, req) => opts.authenticate!(token, req),
      allowAnonymous: opts.allowAnonymous,
      policy,
      onError: opts.gateway?.onError ?? ((e) => log("warn", "gateway.error", { error: e })),
      ...(metrics || userAudit
        ? {
            onAudit: (e: GatewayAuditEvent) => {
              metrics?.onAudit(e);
              userAudit?.(e);
            },
          }
        : {}),
    });
    if (metrics) {
      metrics.attachGateway(gateway);
      metrics.attachFeed(feed, pool);
    }

    const restHandler = opts.serverKey
      ? createDocstoreHandler({
          serverKey: opts.serverKey,
          stores: stores as any,
          onError: (err) => log("error", "rest.internal", { error: err }),
          onRequestDone:
            metrics || opts.onRestRequest
              ? (info) => {
                  metrics?.onRest(info);
                  opts.onRestRequest?.(info);
                }
              : undefined,
        })
      : null;
    nodeRest = restHandler ? toNodeHandler(restHandler) : null;
  }
  if (metrics) metrics.attachPool(pool, "main");

  const mounts = [...(opts.mounts ?? [])].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const m of mounts) {
    if (!m.prefix.startsWith("/")) throw new Error(`cinder server: mount prefix "${m.prefix}" must start with /`);
    if (m.prefix === "/healthz" || m.prefix === "/metrics" || m.prefix.startsWith("/docstore")) throw new Error(`cinder server: mount prefix "${m.prefix}" is reserved`);
  }
  const matches = (url: string, prefix: string) => {
    const p = prefix.replace(/\/+$/, "");
    return url === p || url.startsWith(p + "/") || url.startsWith(p + "?");
  };

  let draining = false;
  let lastPg = { ok: false, ms: 0, at: 0, error: undefined as string | undefined };
  async function pgHealth() {
    if (Date.now() - lastPg.at < 2000) return lastPg;
    const t0 = performance.now();
    try {
      await Promise.race([pool.query("select 1"), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000))]);
      lastPg = { ok: true, ms: Math.round(performance.now() - t0), at: Date.now(), error: undefined };
    } catch (e) {
      lastPg = { ok: false, ms: Math.round(performance.now() - t0), at: Date.now(), error: (e as Error).message };
    }
    return lastPg;
  }

  const http = createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (url === "/healthz" || url.startsWith("/healthz?")) {
      const [pg, ...roleChecks] = await Promise.all([
        pgHealth(),
        ...mounts.map(async (m) => [m.role, m.health ? await m.health().catch(() => false) : true] as const),
      ]);
      const roles = Object.fromEntries(roleChecks as (readonly [string, boolean])[]);
      const ok = pg.ok && !draining && Object.values(roles).every(Boolean);
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(
        JSON.stringify({ ok, service: "cinder", draining, pg: { ok: pg.ok, ms: pg.ms }, ...(gateway ? { gateway: gateway.stats } : {}), ...(mounts.length ? { roles } : {}) })
      );
      return;
    }
    if (metrics && (url === "/metrics" || url.startsWith("/metrics?"))) {
      if (metricsTokens.length && !bearerMatches(req, metricsTokens)) {
        res.writeHead(401, { "content-type": "text/plain", "www-authenticate": "Bearer" }).end("unauthorized\n");
        return;
      }
      try {
        const body = await metrics.render();
        res.writeHead(200, { "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store" }).end(body);
      } catch (e) {
        log("warn", "metrics.error", { error: e });
        res.writeHead(500, { "content-type": "text/plain" }).end("metrics failed\n");
      }
      return;
    }
    if (nodeRest && url.startsWith("/docstore/v1/")) {
      await nodeRest(req as any, res);
      return;
    }
    const mount = mounts.find((m) => matches(url, m.prefix));
    if (mount) {
      const t0 = performance.now();
      if (metrics) res.once("finish", () => metrics.observeHttp(mount.role, res.statusCode, (performance.now() - t0) / 1000));
      try {
        await mount.handler(req, res);
      } catch (e) {
        log("error", "http.internal", { role: mount.role, error: e });
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "internal" }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, code: "not-found" }));
  });
  http.keepAliveTimeout = 75_000;
  http.headersTimeout = 80_000;
  http.requestTimeout = 120_000;
  gateway?.attach(http);

  return {
    http,
    gateway,
    feed,
    hub,
    trustedReader,
    async listen(port: number, host = opts.host ?? "127.0.0.1") {
      await new Promise<void>((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => resolve());
      });
      const actual = (http.address() as any).port as number;
      log("info", "listening", {
        port: actual,
        host,
        gateway: !!gateway,
        rest: !!nodeRest,
        metrics: !!metrics,
        roles: [...new Set(mounts.map((m) => m.role))],
        realtimeDatabase,
        databases: Object.keys(databases),
      });
      return { port: actual, url: `http://${host}:${actual}` };
    },
    async close() {
      draining = true;
      if (gateway) {
        // WebSockets first: an upgraded socket keeps http.close() pending forever.
        for (const ws of gateway.wss.clients) {
          try {
            ws.close(1012, "service restart");
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 300));
        await gateway.close();
      }
      http.closeAllConnections?.();
      await new Promise<void>((r) => http.close(() => r()));
      hub?.close();
      await feed?.stop().catch(() => {});
      await opts.onClose?.().catch((e) => log("warn", "close.error", { error: e }));
    },
  };
}

/** Refuses to run on a server where `standard_conforming_strings` is off (backslashes in literals would be escapes). */
async function assertSafeSqlSettings(pool: Pool): Promise<void> {
  const r = await pool.query("show standard_conforming_strings");
  if (String(r.rows[0]?.standard_conforming_strings).toLowerCase() !== "on") {
    throw new Error("cinder: standard_conforming_strings must be on (the Postgres default) for this database and role");
  }
}

export interface MigrateOptions {
  /** Database ids to schemas, as for the server. Default { "(default)": "public" }. */
  databases?: Record<string, string>;
  /** Database whose change feed is installed (default "(default)"). */
  realtimeDatabase?: string;
  /** firestore.indexes.json content (object or string) to build composite indexes from. */
  indexes?: unknown;
  /** Extra single-field / collection-group indexes (see @cinderdb/core singleFieldIndex). */
  extraIndexes?: FirestoreIndex[];
  /**
   * CREATE INDEX CONCURRENTLY (default true). Builds do not block writers, but take longer and cannot run in a
   * transaction. Use false only on an empty database.
   */
  concurrently?: boolean;
  log?: Logger;
}

/**
 * Creates or upgrades the schema, installs the change-feed triggers and builds indexes. Idempotent. Run it before
 * starting servers (and again after upgrading cinder). Needs a direct connection (advisory locks, DDL).
 *
 * Note: ensureSchema's base indexes use plain CREATE INDEX IF NOT EXISTS, which is instant on a new database but
 * blocks writers while it builds on a populated table that lacks them.
 */
export async function migrate(pool: Pool, opts: MigrateOptions = {}): Promise<void> {
  const log = opts.log ?? jsonLogger;
  await assertSafeSqlSettings(pool);
  const databases = normaliseDatabases(opts.databases);
  const realtimeSchema = databases[opts.realtimeDatabase ?? "(default)"];
  if (!realtimeSchema) throw new Error(`cinder migrate: realtimeDatabase "${opts.realtimeDatabase}" is not in \`databases\``);
  for (const schema of new Set(Object.values(databases))) {
    await ensureSchema(pool, { schema });
    log("info", "migrate.schema", { schema });
  }
  // Every database's schema gets its change feed: the gateway listens on realtimeDatabase, the wire role's Listen
  // on every database.
  for (const schema of new Set([realtimeSchema, ...Object.values(databases)])) {
    await installChangeFeed(pool, schema);
    log("info", "migrate.changefeed", { schema });
  }
  if (opts.indexes || opts.extraIndexes?.length) {
    const json = (opts.indexes ?? { indexes: [] }) as any;
    for (const schema of new Set(Object.values(databases))) {
      const r = await ensureDocstoreIndexes(pool, json, {
        schema,
        extraIndexes: opts.extraIndexes,
        concurrently: opts.concurrently !== false,
        log: (m) => log("info", "migrate.indexes", { schema, detail: m }),
      });
      log("info", "migrate.indexes.done", { schema, built: r.built.length, existing: r.existing.length, failed: r.failed.length });
    }
  }
}
