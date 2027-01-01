/**
 * `cinder-storage serve`: the storage handler as its own HTTP server, for running storage as a separate service
 * (a container next to the database, behind a reverse proxy).
 *
 * Configured from the environment, or from a config module (`--config storage.config.ts`) whose default export is a
 * StorageServerConfig (a function returning one, or a promise of one, works too). The config module is where an
 * `authorize` callback goes: without one, client routes (/sign, /resumable, /url, metadata, list) refuse everything
 * and only signed URLs work, the mode for a server that admin code hands out URLs for.
 *
 * Environment:
 *   CINDER_STORAGE_SECRET            upload and signed URL secret, at least 32 characters (required)
 *   CINDER_STORAGE_DOWNLOAD_SECRET   secret for GET /download URLs (required for the fs and memory backends)
 *   CINDER_STORAGE_PUBLIC_URL        this server's absolute URL as clients reach it, e.g. https://files.example.com
 *   CINDER_STORAGE_BACKEND           fs (default) | s3 | bunny | memory
 *   CINDER_STORAGE_FS_ROOT           fs root directory (default ./storage-data)
 *   CINDER_S3_BUCKET, CINDER_S3_ENDPOINT, CINDER_S3_REGION, CINDER_S3_ACCESS_KEY_ID, CINDER_S3_SECRET_ACCESS_KEY,
 *   CINDER_S3_PUBLIC_BASE_URL
 *   CINDER_BUNNY_STORAGE_ZONE, CINDER_BUNNY_ACCESS_KEY, CINDER_BUNNY_ENDPOINT, CINDER_BUNNY_CDN_BASE_URL,
 *   CINDER_BUNNY_TOKEN_KEY
 *   CINDER_STORAGE_BUCKET            default bucket (Firebase's "<project>.appspot.com")
 *   CINDER_STORAGE_MAX_BYTES         largest object, default 5 GiB
 *   CINDER_STORAGE_CORS_ORIGINS      comma-separated origins, or *, allowed to call from browsers
 *   CINDER_EVENTS_DATABASE_URL       Postgres with the cinder_events outbox: object events for storage triggers
 *   PORT, HOST                       default 8080 and 0.0.0.0
 *
 * `--dev` is for local development: random secrets, an fs root at ./.cinder-storage, every client request allowed,
 * CORS for any origin, and 127.0.0.1 only.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { BunnyAdapter } from "../adapters/bunny.js";
import { FsAdapter } from "../adapters/fs.js";
import { MemoryAdapter } from "../adapters/memory.js";
import { S3Adapter } from "../adapters/s3.js";
import type { StorageAdapter } from "../adapters/types.js";
import { createStorage, type Storage } from "../admin.js";
import type { StorageEventSink } from "../events.js";
import type { StorageOptions } from "../options.js";
import { sweepUploadSessions } from "../resumable.js";
import { createStorageHandler, downloadUrlSigner, writeUrlSigner, type StorageHandlerOptions } from "../server.js";

export interface StorageServerConfig {
  port?: number;
  hostname?: string;
  /** This server's absolute URL as clients reach it (behind a proxy, the public one). Default http://<host>:<port>. */
  publicUrl?: string;
  /** Route prefix, default "/storage". */
  basePath?: string;
  secret: string;
  downloadSecret?: string;
  /** The backend. */
  adapter: StorageAdapter;
  /** Further createStorage options (buckets, private buckets, ...). `adapter`, signers and `onEvent` are set here. */
  storage?: Omit<StorageOptions, "adapter">;
  /** Further handler options; `authorize` belongs here. Default: refuse every client request (signed URLs only). */
  handler?: Partial<Omit<StorageHandlerOptions, "secret" | "storage" | "basePath">>;
  /** Object events. A database URL publishes into its cinder_events outbox (needs pg and @cinderdb/triggers). */
  events?: string | StorageEventSink;
  log?: (msg: string) => void;
}

export interface RunningStorageServer {
  url: string;
  storage: Storage;
  stop(): Promise<void>;
}

const HEALTH = "/healthz";

export async function startStorageServer(config: StorageServerConfig): Promise<RunningStorageServer> {
  const log = config.log ?? ((m: string) => console.log(`[cinder-storage] ${m}`));
  const port = config.port ?? 8080;
  const hostname = config.hostname ?? "0.0.0.0";
  const basePath = (config.basePath ?? "/storage").replace(/\/+$/, "");
  if (!config.secret || config.secret.length < 32) throw new Error("CINDER_STORAGE_SECRET must be at least 32 characters");

  let closeEvents: (() => Promise<void>) | null = null;
  let onEvent: StorageEventSink | undefined;
  if (typeof config.events === "function") onEvent = config.events;
  else if (typeof config.events === "string" && config.events) {
    const [{ default: pg }, { outboxEventSink }] = await Promise.all([import("pg" as string), import("../outbox.js")]);
    const pool = new pg.Pool({ connectionString: config.events, max: 4 });
    pool.on("error", (e: Error) => log(`events database: ${e.message}`));
    onEvent = outboxEventSink(pool);
    closeEvents = () => pool.end();
  }

  // Bun.serve with port 0 picks a port; the URL needs it, so the signers read it lazily.
  let origin = config.publicUrl?.replace(/\/+$/, "") ?? "";
  const handlerBase = () => `${origin}${basePath}`;
  const signers: Pick<StorageOptions, "writeUrlSigner" | "urlSigner"> = {
    writeUrlSigner: (req) => writeUrlSigner({ baseUrl: handlerBase(), secret: config.secret })(req),
  };
  const adapterSigns = !!config.adapter.signedUrl || !!config.adapter.publicUrl?.("x") || !!config.storage?.publicBaseUrl;
  if (config.downloadSecret) {
    if (!adapterSigns) signers.urlSigner = (key, exp, target) => downloadUrlSigner({ baseUrl: handlerBase(), secret: config.downloadSecret! })(key, exp, target);
  } else if (!adapterSigns) {
    throw new Error(`the ${config.adapter.kind} backend has no public URLs: set CINDER_STORAGE_DOWNLOAD_SECRET so this server serves downloads`);
  }
  const storage = createStorage({ ...config.storage, ...signers, adapter: config.adapter, onEvent });

  const authorize = config.handler?.authorize;
  if (!authorize) log("no authorize callback configured: client requests are refused, signed URLs work");
  const handler = createStorageHandler({
    maxBytes: 5 * 1024 * 1024 * 1024,
    ...config.handler,
    authorize: authorize ?? (async () => false),
    secret: config.secret,
    downloadSecret: config.downloadSecret,
    storage,
    basePath,
  });

  const route = async (request: Request): Promise<Response> => {
    try {
      const path = new URL(request.url).pathname;
      if (path === HEALTH && (request.method === "GET" || request.method === "HEAD")) {
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      if (!path.startsWith(`${basePath}/`)) return new Response("Not found", { status: 404 });
      return await handler(request);
    } catch (e) {
      log(`request failed: ${(e as Error)?.message ?? e}`);
      return new Response(JSON.stringify({ error: { code: "storage/unknown", message: "Internal error." } }), { status: 500, headers: { "content-type": "application/json" } });
    }
  };
  const server = await listen(route, port, hostname);
  const host = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
  if (!origin) origin = `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`;
  log(`listening on ${hostname}:${server.port}, ${config.adapter.kind} backend, routes under ${origin}${basePath}`);

  let stopped = false;
  return {
    url: origin,
    storage,
    async stop() {
      if (stopped) return;
      stopped = true;
      // Lets in-flight requests (uploads) finish, takes no new ones.
      await server.stop();
      await closeEvents?.();
    },
  };
}

interface Listening {
  port: number;
  /** Stops accepting connections and resolves when in-flight requests have finished. */
  stop(): Promise<void>;
}

/** Serves `route` with Bun.serve under Bun, node:http under Node. Request and response bodies stream either way. */
async function listen(route: (request: Request) => Promise<Response>, port: number, hostname: string): Promise<Listening> {
  const bun = (globalThis as { Bun?: any }).Bun;
  if (bun) {
    const server = bun.serve({
      port,
      hostname,
      // Session chunks and signed PUTs stream; this only bounds what Bun buffers for a body read whole.
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      idleTimeout: 120,
      fetch: route,
    });
    return { port: server.port, stop: () => server.stop(false) };
  }
  const http = await import("node:http");
  const { Readable } = await import("node:stream");
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      else if (v !== undefined) headers.set(k, v);
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const request = new Request(`http://${req.headers.host ?? `${hostname}:${port}`}${req.url ?? "/"}`, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>) : undefined,
      signal: controller.signal,
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);
    const response = await route(request);
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.appendHeader(k, v));
    if (!response.body || req.method === "HEAD") return void res.end();
    Readable.fromWeb(response.body as any).on("error", () => res.destroy()).pipe(res);
  });
  server.requestTimeout = 0; // large uploads take as long as they take; idle sockets still time out
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => resolve());
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : port,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}

function adapterFromEnv(env: Record<string, string | undefined>, dev: boolean): StorageAdapter {
  const kind = env.CINDER_STORAGE_BACKEND || "fs";
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required for the ${kind} backend`);
    return v;
  };
  switch (kind) {
    case "fs":
      return new FsAdapter({ root: resolve(env.CINDER_STORAGE_FS_ROOT || (dev ? ".cinder-storage" : "storage-data")) });
    case "memory":
      return new MemoryAdapter();
    case "s3":
      return new S3Adapter({
        bucket: need("CINDER_S3_BUCKET"),
        endpoint: env.CINDER_S3_ENDPOINT,
        region: env.CINDER_S3_REGION,
        accessKeyId: need("CINDER_S3_ACCESS_KEY_ID"),
        secretAccessKey: need("CINDER_S3_SECRET_ACCESS_KEY"),
        publicBaseUrl: env.CINDER_S3_PUBLIC_BASE_URL,
      });
    case "bunny":
      return new BunnyAdapter({
        storageZone: need("CINDER_BUNNY_STORAGE_ZONE"),
        accessKey: need("CINDER_BUNNY_ACCESS_KEY"),
        endpoint: env.CINDER_BUNNY_ENDPOINT,
        cdnBaseUrl: env.CINDER_BUNNY_CDN_BASE_URL,
        tokenKey: env.CINDER_BUNNY_TOKEN_KEY,
      });
    default:
      throw new Error(`CINDER_STORAGE_BACKEND must be fs, s3, bunny or memory, not ${JSON.stringify(kind)}`);
  }
}

async function loadConfigModule(file: string): Promise<Partial<StorageServerConfig>> {
  const mod = await import(pathToFileURL(resolve(file)).href);
  let c = mod.default ?? mod.config;
  if (typeof c === "function") c = await c();
  if (!c || typeof c !== "object") throw new Error(`${file}: the default export must be a storage server config object`);
  return c as Partial<StorageServerConfig>;
}

const USAGE = `Usage: cinder-storage serve [--config <file>] [--port <n>] [--host <addr>] [--dev]

Runs the storage handler as an HTTP server. Settings come from the environment (CINDER_STORAGE_SECRET,
CINDER_STORAGE_BACKEND, ...; see the docs) and the optional config module, whose default export may set
authorize, buckets and any handler option.

  --dev   local development: random secrets, every client request allowed, listens on 127.0.0.1 only`;

/** The `serve` subcommand. Resolves when the server has stopped (SIGTERM / SIGINT). */
export async function serveMain(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      dev: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const dev = values.dev === true;
  const fromFile = values.config ? await loadConfigModule(values.config) : {};
  const hostname = values.host ?? fromFile.hostname ?? env.HOST ?? (dev ? "127.0.0.1" : "0.0.0.0");
  if (dev && env.NODE_ENV === "production") throw new Error("--dev allows every client request and is refused with NODE_ENV=production");
  if (dev && !["127.0.0.1", "localhost", "::1"].includes(hostname)) throw new Error("--dev listens on loopback only");
  const random = () => randomBytes(32).toString("base64url");
  const secret = fromFile.secret ?? env.CINDER_STORAGE_SECRET ?? (dev ? random() : "");
  if (!secret) throw new Error("CINDER_STORAGE_SECRET is not set");
  const cors = env.CINDER_STORAGE_CORS_ORIGINS?.trim();
  const handler: StorageServerConfig["handler"] = {
    ...(cors ? { cors: { origins: cors === "*" ? ("*" as const) : cors.split(",").map((s) => s.trim()).filter(Boolean) } } : dev ? { cors: { origins: "*" as const } } : {}),
    ...(env.CINDER_STORAGE_MAX_BYTES ? { maxBytes: Number(env.CINDER_STORAGE_MAX_BYTES) } : {}),
    ...(dev ? { authorize: async () => true } : {}),
    ...fromFile.handler,
  };
  const server = await startStorageServer({
    ...fromFile,
    port: values.port ? Number(values.port) : (fromFile.port ?? (env.PORT ? Number(env.PORT) : 8080)),
    hostname,
    publicUrl: fromFile.publicUrl ?? env.CINDER_STORAGE_PUBLIC_URL,
    secret,
    downloadSecret: fromFile.downloadSecret ?? env.CINDER_STORAGE_DOWNLOAD_SECRET ?? (dev ? random() : undefined),
    adapter: fromFile.adapter ?? adapterFromEnv(env, dev),
    storage: { defaultBucket: env.CINDER_STORAGE_BUCKET, ...fromFile.storage },
    handler,
    events: fromFile.events ?? env.CINDER_EVENTS_DATABASE_URL,
  });
  // A sweep at start too: a restarted server cleans up after sessions that expired while it was down.
  void sweepUploadSessions(server.storage).catch(() => undefined);
  await new Promise<void>((done) => {
    const stop = () => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      console.log("[cinder-storage] stopping: finishing in-flight requests");
      void server.stop().then(done, done);
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
  return 0;
}
