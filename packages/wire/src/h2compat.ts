// Minimal request / response objects over a raw HTTP/2 stream, for the REST handlers when a client speaks HTTP/2
// (TLS with ALPN h2, or h2c). node's own http2 compatibility layer is not used: under Bun it suppresses the trailers
// gRPC calls on the same server need.

import type { IncomingHttpHeaders, ServerHttp2Stream } from "node:http2";
import type { IncomingMessage, ServerResponse } from "node:http";

export function h2Request(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): IncomingMessage {
  const h: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) if (!k.startsWith(":")) h[k] = v as any;
  if (headers[":authority"] && !h.host) h.host = String(headers[":authority"]);
  const req: any = stream;
  return Object.assign(Object.create(req), {
    method: String(headers[":method"] ?? "GET"),
    url: String(headers[":path"] ?? "/"),
    headers: h,
    httpVersion: "2.0",
    socket: stream.session?.socket ?? { remoteAddress: undefined },
    [Symbol.asyncIterator]: () => (stream as any)[Symbol.asyncIterator](),
    on: (ev: string, fn: (...a: any[]) => void) => (stream.on(ev, fn), req),
    once: (ev: string, fn: (...a: any[]) => void) => (stream.once(ev, fn), req),
  }) as IncomingMessage;
}

export function h2Response(stream: ServerHttp2Stream): ServerResponse {
  const headers: Record<string, string | number | string[]> = {};
  let sent = false;
  let status = 200;
  const res: any = {
    get headersSent() {
      return sent;
    },
    get statusCode() {
      return status;
    },
    set statusCode(v: number) {
      status = v;
    },
    setHeader(k: string, v: any) {
      headers[k.toLowerCase()] = v;
      return res;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    removeHeader(k: string) {
      delete headers[k.toLowerCase()];
    },
    writeHead(code: number, h?: Record<string, any>) {
      status = code;
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      flush();
      return res;
    },
    write(chunk: any) {
      flush();
      if (!stream.destroyed) stream.write(chunk);
      return true;
    },
    end(chunk?: any) {
      flush();
      if (stream.destroyed || stream.closed) return res;
      if (chunk !== undefined && chunk !== null) stream.end(chunk);
      else stream.end();
      return res;
    },
    on: (ev: string, fn: (...a: any[]) => void) => (stream.on(ev === "finish" ? "close" : ev, fn), res),
    once: (ev: string, fn: (...a: any[]) => void) => (stream.once(ev === "finish" ? "close" : ev, fn), res),
  };
  function flush() {
    if (sent || stream.destroyed || stream.closed) return;
    sent = true;
    const out: Record<string, any> = { ":status": status };
    for (const [k, v] of Object.entries(headers)) if (!["connection", "keep-alive", "transfer-encoding"].includes(k)) out[k] = v;
    stream.respond(out);
  }
  return res as ServerResponse;
}
