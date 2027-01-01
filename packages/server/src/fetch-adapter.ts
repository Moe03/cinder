// Runs a fetch-style handler ((Request) => Response, as the auth, storage and console roles are written) under
// node:http, streaming the request and response bodies (uploads are not buffered here; the handler caps them).

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { NodeHandler } from "./server";

export type FetchHandler = (req: Request, info: { ip: string | null }) => Promise<Response> | Response;

export function fetchToNode(handler: FetchHandler): NodeHandler {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      else if (v !== undefined) headers.set(k, v);
    }
    const method = req.method ?? "GET";
    const hasBody = method !== "GET" && method !== "HEAD";
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
      method,
      headers,
      signal: abort.signal,
      ...(hasBody ? { body: Readable.toWeb(req) as unknown as ReadableStream, duplex: "half" } : {}),
    } as RequestInit);
    const response = await handler(request, { ip: req.socket.remoteAddress ?? null });
    const out: Record<string, string | string[]> = {};
    response.headers.forEach((v, k) => {
      if (k !== "set-cookie") out[k] = v;
    });
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length) out["set-cookie"] = cookies;
    res.writeHead(response.status, out);
    if (!response.body || method === "HEAD") {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(value)) {
          await new Promise<void>((r) => {
            res.once("drain", () => r());
            res.once("close", () => r());
          });
        }
        if (abort.signal.aborted) break;
      }
    } finally {
      reader.releaseLock();
      res.end();
    }
  };
}
