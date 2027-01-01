// Clients for one cinder server: the REST API for trusted servers (/docstore/v1) and the browser WebSocket
// gateway (/docstore/ws). Speaks only the documented wire protocol, so it works against any cinder deployment.

import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";

export interface TargetConfig {
  /** Base URL of the server, e.g. http://127.0.0.1:8787. */
  url: string;
  /** REST base path. Default /docstore/v1. */
  restPath?: string;
  /** WebSocket URL. Default: `url` with ws(s):// and /docstore/ws. */
  wsUrl?: string;
  /** Database id sent with REST calls and in `hello`. Default "(default)". */
  database?: string;
  /** Server key for the REST API (sent as `authorization: Bearer`). */
  serverKey?: string;
  /** Browser session token for the WebSocket `hello`. Omit to connect signed out. */
  token?: TokenProvider;
  /** Extra headers on WebSocket upgrades (for example an Origin your gateway expects). Bun and Node only. */
  wsHeaders?: Record<string, string>;
}

/**
 * Returns the session token for WebSocket connection number `conn` (or for the REST client when `conn` is -1).
 * Called once per connection, and again on every refresh tick. Return undefined to connect signed out.
 */
export type TokenProvider = (conn: number) => string | undefined | Promise<string | undefined>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Refuses to load-test anything but this machine unless `allowRemote` is set. A load test is indistinguishable
 * from an attack to the host on the other end: point it only at servers you run.
 */
export function assertSafeTarget(url: string, allowRemote: boolean): void {
  const host = new URL(url).hostname;
  if (LOOPBACK.has(host) || host.endsWith(".localhost")) return;
  if (!allowRemote) {
    throw new Error(
      `refusing to load-test ${host}: only loopback hosts are allowed by default. ` +
        `Pass --allow-remote (or allowRemote: true) only for a server you own and that is not serving real users.`
    );
  }
}

export function restBase(cfg: TargetConfig): string {
  return cfg.url.replace(/\/+$/, "") + (cfg.restPath ?? "/docstore/v1");
}

export function wsUrlOf(cfg: TargetConfig): string {
  if (cfg.wsUrl) return cfg.wsUrl;
  const u = new URL(cfg.url);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = "/docstore/ws";
  u.search = "";
  return u.toString();
}

// ------------------------------------------------------------------ token hooks

/** A fixed token. */
export const staticToken = (token: string): TokenProvider => () => token;

/**
 * Runs a shell command and uses its trimmed stdout as the token. `{conn}` in the command is replaced by the
 * connection number, so a script can hand out one test user per connection. The output is never logged.
 */
export function commandToken(command: string): TokenProvider {
  return (conn) =>
    new Promise((resolve, reject) => {
      execFile("/bin/sh", ["-c", command.replaceAll("{conn}", String(conn))], { timeout: 30_000 }, (err, stdout) => {
        if (err) reject(new Error(`token command failed (exit ${(err as any).code ?? "?"})`));
        else resolve(stdout.trim() || undefined);
      });
    });
}

/** Loads a module whose default export is a TokenProvider (for sign-in flows that need code). */
export async function moduleToken(path: string): Promise<TokenProvider> {
  const mod = await import(pathToFileURL(resolvePath(path)).href);
  const fn = mod.default ?? mod.token;
  if (typeof fn !== "function") throw new Error(`${path} must export a default function (conn: number) => token`);
  return fn as TokenProvider;
}

// ------------------------------------------------------------------ REST

export class RestClient {
  private readonly base: string;
  private readonly headers: Record<string, string>;
  private readonly database: string;

  constructor(cfg: TargetConfig) {
    this.base = restBase(cfg);
    this.database = cfg.database ?? "(default)";
    this.headers = { "content-type": "application/json" };
    if (cfg.serverKey) this.headers.authorization = `Bearer ${cfg.serverKey}`;
  }

  async post(route: string, body: Record<string, unknown>, timeoutMs = 30_000): Promise<any> {
    const r = await fetch(`${this.base}${route}`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({ database: this.database, ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j: any = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) throw new Error(`${route} ${r.status} ${j?.code ?? ""}`.trim());
    return j;
  }

  async get(path: string, timeoutMs = 30_000): Promise<any> {
    const q = `path=${encodeURIComponent(path)}&database=${encodeURIComponent(this.database)}`;
    const r = await fetch(`${this.base}/doc?${q}`, { headers: this.headers, signal: AbortSignal.timeout(timeoutMs) });
    const j: any = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) throw new Error(`/doc ${r.status} ${j?.code ?? ""}`.trim());
    return j.doc;
  }

  commit(ops: unknown[]) {
    return this.post("/commit", { ops });
  }
}

// ------------------------------------------------------------------ WebSocket

export interface SocketHandlers {
  onSnap?(m: any): void;
  onClose?(code: number): void;
}

/** One gateway connection: hello, request/response by id, subscriptions. */
export class GatewaySocket {
  ws!: WebSocket;
  ready = false;
  sessionId: string | null = null;
  private seq = 0;
  private pending = new Map<string, (m: any) => void>();

  constructor(
    private readonly url: string,
    private readonly database: string,
    private readonly headers: Record<string, string> | undefined,
    private readonly handlers: SocketHandlers = {}
  ) {}

  /** Opens and sends hello. Resolves on `ready`, rejects on error, close or timeout. */
  open(token: string | undefined, timeoutMs = 30_000): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(() => {
        settle(new Error("connect timeout"));
        try {
          this.ws.close();
        } catch {}
      }, timeoutMs);
      // Bun and Node accept a headers option on the WebSocket constructor; browsers ignore it.
      this.ws = new WebSocket(this.url, (this.headers ? { headers: this.headers } : undefined) as any);
      this.ws.onopen = () => {
        const hello: Record<string, unknown> = { t: "hello", db: this.database };
        if (token) hello.token = token;
        this.ws.send(JSON.stringify(hello));
      };
      this.ws.onmessage = (e: MessageEvent) => {
        let m: any;
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        switch (m.t) {
          case "ready":
            this.ready = true;
            this.sessionId = m.sessionId ?? null;
            settle();
            return;
          case "error":
            settle(new Error(m.code || "error"));
            return;
          case "snap":
            this.handlers.onSnap?.(m);
            return;
          case "res": {
            const cb = this.pending.get(m.id);
            if (cb) {
              this.pending.delete(m.id);
              cb(m);
            } else if (m.ok === false) {
              // A failed or broken subscription: subs have no success reply, only this.
              this.handlers.onSnap?.({ t: "subError", id: m.id, code: m.code });
            }
            return;
          }
        }
      };
      this.ws.onerror = () => settle(new Error("ws error"));
      this.ws.onclose = (e: CloseEvent) => {
        settle(new Error(`closed ${e.code}`));
        const wasReady = this.ready;
        this.ready = false;
        for (const cb of this.pending.values()) cb({ ok: false, code: "closed" });
        this.pending.clear();
        if (wasReady) this.handlers.onClose?.(e.code);
      };
    });
  }

  subDoc(id: string, path: string): void {
    this.ws.send(JSON.stringify({ t: "sub", id, kind: "doc", path }));
  }

  subQuery(id: string, spec: unknown): void {
    this.ws.send(JSON.stringify({ t: "sub", id, kind: "query", spec }));
  }

  call(msg: Record<string, unknown>, timeoutMs = 30_000): Promise<any> {
    if (!this.ready) return Promise.reject(new Error("socket not ready"));
    const id = `r${++this.seq}`;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(t);
        m.ok ? resolve(m) : reject(new Error(m.code || "error"));
      });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}
