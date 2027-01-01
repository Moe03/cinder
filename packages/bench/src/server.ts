#!/usr/bin/env bun
// A local cinder server for benchmarks: core engine, REST API and WebSocket gateway on one port.
//
//   bun src/server.ts --database-url postgres://localhost:5432/mydb [--port 8787] [--key-file .bench-key]
//   bun src/server.ts --throwaway [--admin-url postgres://localhost:5432/postgres]   (creates and drops its own db)
//
// It is a benchmark fixture, not a production server: the browser policy allows every read and write, and any
// non-empty token is accepted as a user id. It binds 127.0.0.1 and refuses a non-local Postgres by default.
// The REST server key comes from CINDER_SERVER_KEY or is generated and written to --key-file (mode 600).

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import pg from "pg";
import { DocStore, commitWireOps, ensureDocstoreIndexes, singleFieldIndex } from "@cinderdb/core";
import { ChangeFeed, SubscriptionHub, createGateway, createPgGatewayStore, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";
import { asDocStoreLike, createDocstoreHandler, toNodeHandler } from "@cinderdb/rest/server";
import { Args } from "./lib/args";
import { DEFAULT_ADMIN_URL, assertLocalPostgres, createThrowawayDb, type ThrowawayDb } from "./lib/pg";

/** Indexes the load test's queries need (Firestore keeps these automatically; cinder builds them explicitly). */
export function benchIndexes(collection = "bench_groups") {
  return [singleFieldIndex(collection, "ts", "DESCENDING"), singleFieldIndex("messages", "lt", "DESCENDING")];
}

export interface BenchServerOptions {
  databaseUrl: string;
  port?: number;
  host?: string;
  serverKey?: string;
  poolSize?: number;
  collection?: string;
  log?: (msg: string) => void;
}

export interface BenchServer {
  url: string;
  port: number;
  serverKey: string;
  stats(): Record<string, unknown>;
  close(): Promise<void>;
}

export async function startBenchServer(opts: BenchServerOptions): Promise<BenchServer> {
  const log = opts.log ?? (() => {});
  const pool = new pg.Pool({ connectionString: opts.databaseUrl, max: opts.poolSize ?? 40 });
  pool.on("error", (e) => log(`pool error: ${e.message}`));
  const store = new DocStore(pool);
  await store.ensureSchema();
  await installChangeFeed(pool);
  await ensureDocstoreIndexes(pool, {}, { concurrently: false, extraIndexes: benchIndexes(opts.collection), log });

  const engine = await loadCoreEngine();
  const feed = new ChangeFeed({ pool, listen: opts.databaseUrl, onError: (e) => log(`feed: ${String(e)}`) });
  await feed.start();
  const hub = new SubscriptionHub({ feed, engine, onError: (e) => log(`hub: ${String(e)}`) });

  const serverKey = opts.serverKey ?? randomBytes(32).toString("hex");
  const handler = createDocstoreHandler({ serverKey, stores: { "(default)": asDocStoreLike(store) }, onError: (e) => log(`rest: ${String(e)}`) });
  const node = toNodeHandler(handler);
  const gateway = createGateway({
    hub,
    store: createPgGatewayStore({ pool, engine, commitWrites: (ops, meta) => commitWireOps(store, ops as any, meta as any) as any }),
    // Benchmark fixture: any non-empty token is a user id, signed-out clients are allowed, every access is allowed.
    authenticate: async (token) => (token ? { uid: token.slice(0, 128), claims: {} } : null),
    allowAnonymous: true,
    policy: { check: async () => true },
    maxSubsPerConnection: 500,
    // Every generator socket comes from one address (loopback), so the per-address cap would refuse all but 64.
    maxConnectionsPerClient: 1_000_000,
    onError: (e) => log(`gateway: ${String(e)}`),
  });

  const server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/stats") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(gateway.stats));
      return;
    }
    if (req.url?.startsWith("/docstore/v1/")) return void node(req, res);
    res.writeHead(404).end();
  });
  server.keepAliveTimeout = 65_000;
  gateway.attach(server);
  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((r) => server.listen(opts.port ?? 8787, host, () => r()));
  const port = (server.address() as any).port as number;
  return {
    url: `http://${host}:${port}`,
    port,
    serverKey,
    stats: () => ({ ...gateway.stats, poolTotal: pool.totalCount, poolIdle: pool.idleCount, poolWaiting: pool.waitingCount }),
    async close() {
      await gateway.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      hub.close();
      await feed.stop();
      await pool.end();
    },
  };
}

if (import.meta.main) {
  const a = new Args();
  let db: ThrowawayDb | null = null;
  let databaseUrl = a.str("database-url") ?? process.env.CINDER_DATABASE_URL;
  const allowRemotePg = a.flag("allow-remote-pg");
  if (a.flag("throwaway")) {
    const admin = a.str("admin-url", DEFAULT_ADMIN_URL);
    assertLocalPostgres(admin, allowRemotePg);
    db = await createThrowawayDb(admin);
    databaseUrl = db.url;
  }
  if (!databaseUrl) throw new Error("--database-url, CINDER_DATABASE_URL or --throwaway is required");
  assertLocalPostgres(databaseUrl, allowRemotePg);

  const keyFile = a.str("key-file");
  const srv = await startBenchServer({
    databaseUrl,
    port: a.num("port", 8787),
    serverKey: process.env.CINDER_SERVER_KEY,
    poolSize: a.num("pool", 40),
    collection: a.str("collection"),
    log: (m) => console.error(`[bench-server] ${m}`),
  });
  if (keyFile) fs.writeFileSync(keyFile, srv.serverKey, { mode: 0o600 });
  console.log(JSON.stringify({ listening: srv.url, database: db ? db.name : "(given)", keyFile: keyFile ?? null }));

  const statsEvery = a.num("stats-every", 0);
  const timer = statsEvery > 0 ? setInterval(() => console.log(JSON.stringify({ stats: srv.stats() })), statsEvery * 1000) : null;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (timer) clearInterval(timer);
    await srv.close().catch(() => {});
    if (db) await db.drop().catch((e) => console.error(`drop failed: ${e?.message}`));
    if (keyFile) fs.rmSync(keyFile, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
