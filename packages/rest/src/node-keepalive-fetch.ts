// Node-only fetch for the docstore REST client (rest/remote-store.ts) that keeps its TLS connections open.
//
// Node's global fetch (undici) closes an idle connection after 4 s. A server that reads another region's database
// over the REST API with requests minutes apart pays a new TCP + TLS handshake on nearly every call (across an ocean,
// roughly three times the latency of a warm request).
// This transport keeps sockets alive for minutes (node:https Agent, keepAlive), can pre-open them at boot
// (`warm`), and retries a read once when a reused socket turned out to be closed by the server.
//
// Only what RemoteDocStore uses: method, headers, string body, AbortSignal; answers a standard Response.

import http from "node:http";
import https from "node:https";

export interface KeepAliveFetchOptions {
  /** Most sockets per origin (default 32). */
  maxSockets?: number;
  /** Idle sockets kept per origin (default 16). */
  maxFreeSockets?: number;
  /** An idle socket is closed after this long (default 120 s; keep it below your server's or proxy's idle timeout). */
  idleSocketMs?: number;
}

export interface KeepAliveFetch {
  (input: string | URL, init?: RequestInit): Promise<Response>;
  /** Open (or keep warm) `sockets` connections to `url`'s origin with that many concurrent requests to `url`. */
  warm(url: string, sockets: number, init?: RequestInit): Promise<{ ok: number; failed: number; ms: number }>;
  /** Sockets per origin: open in total and idle. */
  sockets(): Record<string, { open: number; idle: number }>;
  destroy(): void;
}

/** Read routes of the docstore REST API: safe to send again when a reused socket was closed under us. */
const RETRYABLE_PATH = /\/(doc|query|batchGet|count|listCollectionIds|listDocumentIds)$/;
const STALE_SOCKET_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function createKeepAliveFetch(opts: KeepAliveFetchOptions = {}): KeepAliveFetch {
  const agentOptions = {
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: opts.maxSockets ?? 32,
    maxFreeSockets: opts.maxFreeSockets ?? 16,
    // Idle sockets time out here (and are destroyed by the agent); busy ones are bounded by the caller's signal.
    timeout: opts.idleSocketMs ?? 120_000,
    // Most recently used first: the hot sockets stay hot, the extras idle out.
    scheduling: "lifo" as const,
  };
  const httpsAgent = new https.Agent(agentOptions);
  const httpAgent = new http.Agent(agentOptions);

  const once = (url: URL, init: RequestInit): Promise<{ response: Response; reused: boolean }> =>
    new Promise((resolve, reject) => {
      const isHttps = url.protocol === "https:";
      const body = init.body === undefined || init.body === null ? undefined : String(init.body);
      const headers = headerRecord(init.headers);
      if (body !== undefined && headers["content-length"] === undefined) headers["content-length"] = String(Buffer.byteLength(body));
      let reused = false;
      const req = (isHttps ? https : http).request(
        url,
        {
          method: init.method || (body === undefined ? "GET" : "POST"),
          headers,
          agent: isHttps ? httpsAgent : httpAgent,
          signal: init.signal ?? undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            const responseHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              for (const one of Array.isArray(v) ? v : [v]) responseHeaders.append(k, one);
            }
            const status = res.statusCode || 0;
            const nullBody = status === 204 || status === 304;
            resolve({
              response: new Response(nullBody ? null : new Uint8Array(Buffer.concat(chunks)), { status, statusText: res.statusMessage, headers: responseHeaders }),
              reused,
            });
          });
        }
      );
      req.on("socket", () => {
        reused = (req as any).reusedSocket === true;
      });
      req.on("error", (err: any) => {
        if (err) err.__reusedSocket = reused || (req as any).reusedSocket === true;
        reject(err);
      });
      if (body !== undefined) req.write(body);
      req.end();
    });

  const keepAliveFetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    try {
      return (await once(url, init)).response;
    } catch (err: any) {
      // The server closed an idle socket just as we reused it: nothing was processed, send the read again.
      const retryable =
        err?.__reusedSocket === true &&
        STALE_SOCKET_CODES.has(String(err?.code)) &&
        !init.signal?.aborted &&
        RETRYABLE_PATH.test(url.pathname);
      if (!retryable) throw err;
      return (await once(url, init)).response;
    }
  }) as KeepAliveFetch;

  keepAliveFetch.warm = async (url, sockets, init = {}) => {
    const startedAt = Date.now();
    const results = await Promise.allSettled(
      Array.from({ length: Math.max(1, sockets) }, () =>
        keepAliveFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(10_000) }).then((r) => r.arrayBuffer())
      )
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    return { ok, failed: results.length - ok, ms: Date.now() - startedAt };
  };

  keepAliveFetch.sockets = () => {
    const out: Record<string, { open: number; idle: number }> = {};
    for (const agent of [httpsAgent, httpAgent]) {
      const add = (map: NodeJS.ReadOnlyDict<unknown[]>, field: "open" | "idle") => {
        for (const [name, list] of Object.entries(map)) {
          const origin = name.split(":").slice(0, 2).join(":");
          out[origin] ||= { open: 0, idle: 0 };
          out[origin][field] += list?.length || 0;
        }
      };
      add(agent.sockets, "open");
      add(agent.freeSockets, "idle");
    }
    for (const v of Object.values(out)) v.open += v.idle;
    return out;
  };

  keepAliveFetch.destroy = () => {
    httpsAgent.destroy();
    httpAgent.destroy();
  };

  return keepAliveFetch;
}
