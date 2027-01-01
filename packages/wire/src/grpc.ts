// A small gRPC server over node:http2 (cleartext h2c or TLS): length-prefixed protobuf messages, unary and streaming
// calls, deadlines (grpc-timeout), cancellation, gzip / deflate request compression and status trailers.
// It is mounted on an http2 server's "stream" event, so the same port can also serve HTTP/1.1 (see server.ts).
//
// Handlers work on proto3 JSON (see proto.ts); this layer only does framing and encoding.

import type { ServerHttp2Stream, IncomingHttpHeaders } from "node:http2";
import { gunzipSync, inflateSync } from "node:zlib";
import type protobuf from "protobufjs";
import { decodeToJson, encodeJson, type MethodInfo } from "./proto";
import { WireError, grpcStatusOf, publicMessage } from "./errors";

export interface CallContext {
  /** Lower-cased request headers (gRPC metadata). */
  headers: IncomingHttpHeaders;
  /** Aborted when the client cancels, the deadline passes or the server stops. */
  signal: AbortSignal;
  /** Remote address of the connection. */
  remoteAddress: string | undefined;
}

export type UnaryHandler = (req: any, ctx: CallContext) => Promise<any>;
/** Server streaming: emit responses with `send`; resolve when done. */
export type ServerStreamHandler = (req: any, send: (res: any) => void, ctx: CallContext) => Promise<void>;
/** Bidi streaming: iterate requests; emit with `send`; resolve when done (the stream ends with OK). */
export type BidiHandler = (reqs: AsyncIterable<any>, send: (res: any) => void, ctx: CallContext) => Promise<void>;

export type Handler =
  | { kind: "unary"; fn: UnaryHandler }
  | { kind: "server"; fn: ServerStreamHandler }
  | { kind: "bidi"; fn: BidiHandler };

export interface GrpcService {
  /** Full service name, e.g. google.firestore.v1.Firestore. */
  name: string;
  methods: Map<string, MethodInfo>;
  handlers: Record<string, Handler>;
}

export interface GrpcRouterOptions {
  /** Largest accepted message (default 32 MiB). */
  maxMessageBytes?: number;
  onError?: (err: unknown) => void;
}

const TIMEOUT_UNITS: Record<string, number> = { H: 3600_000, M: 60_000, S: 1000, m: 1, u: 0.001, n: 0.000001 };

function parseTimeout(v: string | string[] | undefined): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,8})([HMSmun])$/.exec(v);
  if (!m) return null;
  return Number(m[1]) * TIMEOUT_UNITS[m[2]];
}

/** grpc-message is percent-encoded UTF-8. */
function encodeGrpcMessage(s: string): string {
  return Buffer.from(s, "utf8")
    .toString("latin1")
    .replace(/[^\x20-\x24\x26-\x7e]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
}

function frame(payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = 0;
  out.writeUInt32BE(payload.length, 1);
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 5);
  return out;
}

/** Incoming message parser: feeds on DATA chunks, yields decoded payloads. */
class Deframer {
  private buf: Buffer = Buffer.alloc(0);
  constructor(
    private readonly maxBytes: number,
    private readonly encoding: string | undefined
  ) {}

  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Buffer[] = [];
    while (this.buf.length >= 5) {
      const compressed = this.buf[0];
      const len = this.buf.readUInt32BE(1);
      if (len > this.maxBytes) throw new WireError("resource-exhausted", `Received message larger than max (${len} vs. ${this.maxBytes})`);
      if (this.buf.length < 5 + len) break;
      let payload = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (compressed) {
        if (this.encoding === "gzip") payload = gunzipSync(payload, { maxOutputLength: this.maxBytes });
        else if (this.encoding === "deflate") payload = inflateSync(payload, { maxOutputLength: this.maxBytes });
        else throw new WireError("unimplemented", `Unsupported grpc-encoding ${this.encoding ?? "(none)"}`);
      }
      out.push(Buffer.from(payload));
    }
    return out;
  }

  get pending(): number {
    return this.buf.length;
  }
}

/** Async queue of incoming request messages for streaming calls. */
class Inbox<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void }[] = [];
  private done = false;
  private error: unknown = null;

  push(v: T) {
    const w = this.waiters.shift();
    if (w) w.resolve({ value: v, done: false });
    else this.items.push(v);
  }
  end() {
    this.done = true;
    for (const w of this.waiters.splice(0)) w.resolve({ value: undefined as any, done: true });
  }
  fail(e: unknown) {
    this.error = e;
    for (const w of this.waiters.splice(0)) w.reject(e);
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.error) return Promise.reject(this.error);
        if (this.done) return Promise.resolve({ value: undefined as any, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined as any, done: true });
      },
    };
  }
}

export interface GrpcRouter {
  /** Handles the stream when it is a gRPC call to a registered service; returns false otherwise. */
  handle(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): boolean;
  /** Ends every open call with UNAVAILABLE. */
  close(): void;
  readonly openCalls: number;
}

export function createGrpcRouter(services: GrpcService[], opts: GrpcRouterOptions = {}): GrpcRouter {
  const maxBytes = opts.maxMessageBytes ?? 32 << 20;
  const onError = opts.onError ?? ((e) => console.error("[cinder/wire grpc]", e));
  const byPath = new Map<string, { info: MethodInfo; handler: Handler }>();
  for (const s of services) {
    for (const [name, h] of Object.entries(s.handlers)) {
      const info = s.methods.get(name);
      if (!info) throw new Error(`unknown method ${s.name}/${name}`);
      byPath.set(`/${s.name}/${name}`, { info, handler: h });
    }
  }
  const open = new Set<AbortController>();

  function handle(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): boolean {
    const ct = String(headers["content-type"] ?? "");
    if (!ct.startsWith("application/grpc") || ct.startsWith("application/grpc-web")) return false;
    const path = String(headers[":path"] ?? "");
    const route = byPath.get(path);
    const ac = new AbortController();
    open.add(ac);
    let finished = false;
    let headersSent = false;
    // Declared before finish(), which an unknown method calls at once.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sendHeaders = () => {
      if (headersSent || stream.destroyed || stream.closed) return;
      headersSent = true;
      stream.respond({ ":status": 200, "content-type": "application/grpc+proto", "grpc-accept-encoding": "identity,gzip,deflate" }, { waitForTrailers: true });
    };
    const finish = (err: unknown) => {
      if (finished) return;
      finished = true;
      open.delete(ac);
      if (timer) clearTimeout(timer);
      if (stream.destroyed || stream.closed) return;
      let status = 0;
      let message = "";
      if (err) {
        status = grpcStatusOf(err);
        message = publicMessage(err);
        if (status === 13 && !(err instanceof WireError)) onError(err);
      }
      const trailers: Record<string, string> = { "grpc-status": String(status) };
      if (message) trailers["grpc-message"] = encodeGrpcMessage(message);
      if (!headersSent) {
        // Trailers-only response.
        headersSent = true;
        stream.respond({ ":status": 200, "content-type": "application/grpc+proto", ...trailers }, { endStream: true });
        return;
      }
      stream.once("wantTrailers", () => {
        try {
          stream.sendTrailers(trailers);
        } catch {}
      });
      stream.end();
    };
    if (!route) {
      finish(
        path === "/google.firestore.v1.Firestore/ExecutePipeline"
          ? // As a Standard edition Firestore database answers; clients tell the two editions apart by it.
            new WireError("failed-precondition", "Pipeline queries are only allowed on ENTERPRISE mode databases. Cinder serves the Standard edition's queries.")
          : new WireError("unimplemented", `Method not found: ${path}`)
      );
      return true;
    }
    const { info, handler } = route;
    const timeoutMs = parseTimeout(headers["grpc-timeout"]);
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        ac.abort(new WireError("deadline-exceeded", "Deadline Exceeded"));
        finish(new WireError("deadline-exceeded", "Deadline Exceeded"));
      }, Math.max(0, timeoutMs));
      timer.unref?.();
    }
    const ctx: CallContext = { headers, signal: ac.signal, remoteAddress: stream.session?.socket?.remoteAddress };
    const encoding = typeof headers["grpc-encoding"] === "string" ? headers["grpc-encoding"] : undefined;
    const deframer = new Deframer(maxBytes, encoding);
    const send = (res: any) => {
      if (finished || stream.destroyed || stream.closed) return;
      sendHeaders();
      stream.write(frame(encodeJson(info.responseType, res)));
    };
    stream.on("close", () => {
      if (!finished) {
        ac.abort(new WireError("cancelled", "Cancelled"));
        finished = true;
        open.delete(ac);
        if (timer) clearTimeout(timer);
      }
    });
    stream.on("error", () => {});

    const decode = (type: protobuf.Type, b: Buffer) => {
      try {
        return decodeToJson(type, b);
      } catch (e) {
        throw new WireError("invalid-argument", `Could not parse the request: ${(e as Error).message}`);
      }
    };

    if (info.requestStream) {
      const inbox = new Inbox<any>();
      stream.on("data", (chunk: Buffer) => {
        try {
          for (const m of deframer.push(chunk)) inbox.push(decode(info.requestType, m));
        } catch (e) {
          inbox.fail(e);
        }
      });
      stream.on("end", () => inbox.end());
      ac.signal.addEventListener("abort", () => inbox.end(), { once: true });
      const run = handler.kind === "bidi" ? handler.fn(inbox, send, ctx) : Promise.reject(new WireError("unimplemented", "client streaming is not supported"));
      run.then(
        () => finish(ac.signal.aborted ? ac.signal.reason : null),
        (e) => finish(e)
      );
      return true;
    }

    const chunks: Buffer[] = [];
    let got: Buffer | null = null;
    stream.on("data", (chunk: Buffer) => {
      try {
        const msgs = deframer.push(chunk);
        if (msgs.length) {
          if (got || msgs.length > 1) throw new WireError("invalid-argument", "expected one request message");
          got = msgs[0];
        }
      } catch (e) {
        chunks.length = 0;
        finish(e);
      }
    });
    stream.on("end", () => {
      if (finished) return;
      if (!got) {
        if (deframer.pending) return finish(new WireError("invalid-argument", "truncated request message"));
        got = Buffer.alloc(0);
      }
      let req: any;
      try {
        req = decode(info.requestType, got);
      } catch (e) {
        return finish(e);
      }
      const run =
        handler.kind === "unary"
          ? handler.fn(req, ctx).then((res) => send(res))
          : handler.kind === "server"
            ? handler.fn(req, send, ctx)
            : Promise.reject(new WireError("unimplemented", "bidi handler on a unary method"));
      run.then(
        () => finish(null),
        (e) => finish(e)
      );
    });
    return true;
  }

  return {
    handle,
    close() {
      for (const ac of [...open]) ac.abort(new WireError("unavailable", "server shutting down"));
    },
    get openCalls() {
      return open.size;
    },
  };
}
