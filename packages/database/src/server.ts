// A Realtime Database server: the WebSocket protocol on /.ws, its long-polling fallback on /.lp (session.ts) and the
// REST API, on one HTTP port, like the Firebase Database emulator. Point the SDKs at it as at the emulator:
//
//   connectDatabaseEmulator(db, host, port)            firebase (web, Node)
//   FIREBASE_DATABASE_EMULATOR_HOST=host:port          firebase-admin
//   databaseURL: "https://<ns>.<your domain>"          either, in production behind TLS
//
// Several server processes can share one Postgres database: writes are serialized per namespace in Postgres, every
// process follows the change log (feed.ts), and onDisconnect operations of a crashed process are run by the others.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Pool } from "pg";
import { WebSocketServer, type WebSocket } from "ws";
import type { AuthResult } from "./auth";
import { RtdbConnection } from "./connection";
import { RtdbEngine, type EngineOptions } from "./engine";
import { OnDisconnectStore } from "./ondisconnect";
import { createRestHandler } from "./rest";
import { LongPoll, Session, type Transport } from "./session";

export interface DatabaseServerOptions {
  pool: Pool;
  /** Connection string for the change feed's LISTEN connection (direct, not PgBouncer transaction mode). */
  listenUrl: string;
  schema?: string;
  /**
   * Namespaces served (the `<ns>` of `https://<ns>.firebaseio.com`). "any" accepts every namespace a client names
   * (emulator style). The first entry is the default for requests that name none.
   */
  namespaces: string[] | "any";
  /** Namespace for requests that name none when `namespaces` is "any" (default "default"). */
  defaultNamespace?: string;
  /** Verifies end-user ID tokens (the rules' `auth`). */
  authenticate?: (token: string) => Promise<AuthResult | null>;
  /** Bearer tokens of trusted servers (rules skipped). At least 32 characters each. */
  adminTokens?: string[];
  /**
   * Development only: accepts `owner` (what firebase-admin sends to an emulator) as admin and the unsigned
   * mockUserToken tokens of connectDatabaseEmulator, and makes the default rules open. Refused when NODE_ENV is
   * production.
   */
  emulatorMode?: boolean;
  /** Rules for a namespace without stored rules (default "locked", or "open" in emulatorMode). */
  defaultRules?: EngineOptions["defaultRules"];
  /** Browser origins allowed to open WebSockets and call REST (default any). */
  allowedOrigins?: string[];
  /** Largest incoming WebSocket message (default 16 MB). */
  maxMessageBytes?: number;
  /** Change log retention (default 10 minutes). */
  logRetentionMs?: number;
  /** onDisconnect heartbeat (default 10 s): a process silent for 6 intervals is dead and others run its operations. */
  onDisconnectHeartbeatMs?: number;
  onError?: (e: unknown) => void;
}

export interface DatabaseServer {
  readonly engine: RtdbEngine;
  /** This process's onDisconnect operations (its owner id, reap()). */
  readonly onDisconnect: OnDisconnectStore;
  /** Serves REST requests; returns false when the request is not for this server (mount your own routes after). */
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Accepts a WebSocket upgrade on /.ws; returns false for other paths. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  start(): Promise<void>;
  /** Starts (if needed) and listens on its own HTTP server. */
  listen(port: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
  readonly connections: number;
}

const NS_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;

export function createDatabaseServer(opts: DatabaseServerOptions): DatabaseServer {
  for (const t of opts.adminTokens ?? []) {
    if (t === "owner") throw new Error('cinder database: "owner" is not a secret; use emulatorMode for local development');
    if (typeof t !== "string" || t.length < 32) throw new Error("cinder database: admin tokens must be at least 32 characters");
  }
  if (opts.emulatorMode && process.env.NODE_ENV === "production") {
    throw new Error('cinder database: emulatorMode accepts "owner" and unsigned tokens and is refused with NODE_ENV=production');
  }
  if (opts.namespaces !== "any" && (!Array.isArray(opts.namespaces) || !opts.namespaces.length)) {
    throw new Error('cinder database: namespaces must list at least one namespace, or be "any"');
  }
  const onError = opts.onError ?? ((e: unknown) => console.error("[cinder/database]", e));
  const engine = new RtdbEngine({
    pool: opts.pool,
    listenUrl: opts.listenUrl,
    schema: opts.schema,
    defaultRules: opts.defaultRules ?? (opts.emulatorMode ? "open" : "locked"),
    logRetentionMs: opts.logRetentionMs,
    onError,
  });
  const onDisconnect = new OnDisconnectStore({ engine, heartbeatMs: opts.onDisconnectHeartbeatMs });
  const creds = { authenticate: opts.authenticate, adminTokens: opts.adminTokens, emulatorMode: opts.emulatorMode };
  const allowed = opts.namespaces === "any" ? null : new Set(opts.namespaces);
  const defaultNs = opts.namespaces === "any" ? opts.defaultNamespace ?? "default" : opts.namespaces[0];

  const resolveNamespace = (req: IncomingMessage, url: URL): string | null => {
    let ns = url.searchParams.get("ns");
    if (!ns) {
      const host = String(req.headers.host ?? "").split(":")[0];
      const label = host.split(".")[0];
      if (host.includes(".") && !/^\d+$/.test(label) && (!allowed || allowed.has(label))) ns = label;
    }
    ns ??= defaultNs;
    if (!NS_RE.test(ns)) return null;
    if (allowed && !allowed.has(ns)) return null;
    return ns;
  };

  const originOk = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    return !opts.allowedOrigins || !origin || opts.allowedOrigins.includes(origin);
  };

  const rest = createRestHandler({ ...creds, engine, resolveNamespace });
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxMessageBytes ?? 16 * 1024 * 1024 });
  const conns = new Set<RtdbConnection>();
  let started: Promise<void> | null = null;
  let httpServer: Server | null = null;
  let closing = false;

  const start = () => {
    started ??= (async () => {
      await engine.start();
      await onDisconnect.start();
    })();
    return started;
  };

  const sessions = new Map<string, Session>();
  const polls = new Map<string, LongPoll>();

  const newSession = (primary: Transport, req: IncomingMessage, ns: string): Session => {
    const session = new Session(primary, (s) => {
      sessions.delete(s.conn.id);
      conns.delete(s.conn);
      if (s.primary instanceof LongPoll) polls.delete(s.primary.id);
      void s.conn.closedByPeer();
    });
    const conn = new RtdbConnection({
      ...creds,
      engine,
      ns,
      host: String(req.headers.host ?? "localhost"),
      onDisconnect,
      send: (m) => session.out(m),
      close: () => session.end(),
    });
    session.conn = conn;
    sessions.set(conn.id, session);
    conns.add(conn);
    return session;
  };

  const accept = (ws: WebSocket, req: IncomingMessage, ns: string, upgradeOf: string | null) => {
    const t: Transport = {
      send: (m) => {
        if (ws.readyState === ws.OPEN) ws.send(m);
      },
      close: () => ws.close(1001),
    };
    let session: Session;
    let secondary = false;
    if (upgradeOf) {
      // A WebSocket upgrading a long-poll session (Connection.startUpgrade_ sends its id as `s`).
      const s = sessions.get(upgradeOf);
      if (!s || s.conn.ns !== ns || !(s.primary instanceof LongPoll)) {
        t.send(JSON.stringify({ t: "c", d: { t: "r", d: String(req.headers.host ?? "localhost") } }));
        ws.close(1000);
        return;
      }
      session = s;
      secondary = true;
      session.attachSecondary(t);
    } else session = newSession(t, req, ns);
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      if (secondary) session.fromSecondary(t, data.toString());
      else session.fromPrimary(data.toString());
    });
    ws.on("close", () => session.transportClosed(t));
    ws.on("error", () => {});
    // Dead peers: a protocol ping every 30 s; no pong by the next one closes the socket (and runs onDisconnect).
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      try {
        ws.ping();
      } catch {}
    }, 30_000);
    ping.unref?.();
    ws.on("close", () => clearInterval(ping));
  };

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const lp of polls.values()) if (lp.idle(now)) lp.finish();
  }, 10_000);
  reaper.unref?.();

  /** GET /.lp: long polling (session.ts). */
  const handleLongPoll = (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const q = url.searchParams;
    const notFound = () => res.writeHead(404, { "content-type": "application/javascript" }).end("");
    if (q.get("start") === "t") {
      const ns = resolveNamespace(req, url);
      const cb = q.get("cb") ?? "";
      if (!ns || closing) return notFound();
      if (!/^\d{1,12}$/.test(cb)) return res.writeHead(400).end();
      const lp = new LongPoll(cb);
      const session = newSession(lp, req, ns);
      lp.session = session;
      polls.set(lp.id, lp);
      return lp.start(res);
    }
    const lp = polls.get(q.get("id") ?? "");
    if (!lp || lp.pw !== q.get("pw") || lp.ended) return notFound();
    if (q.get("dframe") === "t") return lp.disconnectFrame(req, res);
    lp.poll(req, res, q);
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/.ws") return false;
    const upgradeOf = url.searchParams.get("s");
    const ns = resolveNamespace(req, url);
    if (!ns || !originOk(req) || closing) {
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      return true;
    }
    start()
      .then(() => wss.handleUpgrade(req, socket, head, (ws) => accept(ws, req, ns, upgradeOf)))
      .catch((e) => {
        onError(e);
        socket.destroy();
      });
    return true;
  };

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (!originOk(req)) {
      res.writeHead(403).end();
      return true;
    }
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, PUT, POST, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, x-firebase-etag, if-match, if-none-match, x-http-method-override",
        "access-control-max-age": "3600",
      }).end();
      return true;
    }
    await start();
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/.lp" && req.method === "GET") {
      handleLongPoll(req, res, url);
      return true;
    }
    return rest(req, res);
  };

  return {
    engine,
    onDisconnect,
    handleHttp,
    handleUpgrade,
    start,
    get connections() {
      return conns.size;
    },
    async listen(port, host = "127.0.0.1") {
      await start();
      httpServer = createServer((req, res) => {
        handleHttp(req, res)
          .then((handled) => {
            if (handled) return;
            const path = (req.url ?? "/").split("?")[0];
            if (path === "/" && (req.method === "GET" || req.method === "HEAD")) res.writeHead(200, { "content-type": "text/plain" }).end("Ok\n");
            else res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not Found" }));
          })
          .catch((e) => {
            onError(e);
            if (!res.headersSent) res.writeHead(500).end();
          });
      });
      httpServer.on("upgrade", (req, socket, head) => {
        if (!handleUpgrade(req, socket, head)) socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      });
      httpServer.keepAliveTimeout = 75_000;
      await new Promise<void>((resolve, reject) => {
        httpServer!.once("error", reject);
        httpServer!.listen(port, host, () => resolve());
      });
      return { port: (httpServer.address() as any).port, host };
    },
    async close() {
      closing = true;
      clearInterval(reaper);
      for (const c of [...conns]) c.shutdown();
      for (const ws of wss.clients) ws.terminate();
      for (const c of [...conns]) await c.closedByPeer();
      conns.clear();
      wss.close();
      if (httpServer) {
        httpServer.closeAllConnections?.();
        await new Promise<void>((r) => httpServer!.close(() => r()));
      }
      if (started) {
        await started.catch(() => {});
        await onDisconnect.stop();
        await engine.stop();
      }
    },
  };
}
