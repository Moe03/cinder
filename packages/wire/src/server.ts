// One port, every Google wire protocol cinder speaks, like the Firebase emulators:
//   - gRPC (HTTP/2, cleartext h2c with prior knowledge or TLS): google.firestore.v1.Firestore, for firebase (Node),
//     firebase-admin, and the Python, Go, Java, .NET, PHP and Ruby clients and the native mobile SDKs.
//   - HTTP/1.1 and HTTP/2 REST: Firestore REST v1 (/v1/projects/...), plus whatever extra HTTP handlers you mount
//     (the Identity Toolkit and Storage handlers in this package).
//
// Point the SDKs at it the way they reach the emulator: FIRESTORE_EMULATOR_HOST=host:port for firebase-admin and the
// Google Cloud clients, connectFirestoreEmulator(db, host, port) for the web SDK, or a custom host in production.

import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttp2Server, type Http2Server, type ServerHttp2Stream } from "node:http2";
import { createServer as createTlsServer, type Server as TlsServer, type TlsOptions } from "node:tls";
import { FirestoreService, type Caller, type FirestoreServiceOptions } from "./firestore";
import { createGrpcRouter, type GrpcRouter, type GrpcService, type Handler } from "./grpc";
import { serviceMethods } from "./proto";
import { createRestHandler, type RestOptions } from "./rest";
import { createWebChannelHandler, type WebChannelOptions } from "./webchannel";
import { listenStream, writeStream } from "./listen";
import { WireError } from "./errors";
import { h2Request, h2Response } from "./h2compat";

export type HttpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean> | boolean;

export interface WireServerOptions extends FirestoreServiceOptions {
  rest?: RestOptions;
  /** WebChannel (the browser build of firebase/firestore); `false` turns it off. */
  webchannel?: WebChannelOptions | false;
  /** Extra HTTP handlers (Identity Toolkit, Storage, ...), tried in order before the 404. */
  http?: HttpHandler[];
  /** TLS: serve h2 and HTTP/1.1 over TLS (ALPN) instead of cleartext. */
  tls?: TlsOptions;
  maxMessageBytes?: number;
}

export interface WireServer {
  readonly firestore: FirestoreService;
  readonly grpc: GrpcRouter;
  /** HTTP/1.1-style handler for mounting the REST side in your own server. */
  handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void>;
  listen(port: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

/** The gRPC Firestore service bound to a FirestoreService. */
export function firestoreGrpcService(svc: FirestoreService): GrpcService {
  const info = (ctx: { headers: Record<string, any>; remoteAddress?: string }) => ({ headers: ctx.headers, remoteAddress: ctx.remoteAddress, transport: "grpc" as const });
  const unary = (fn: (c: Caller, req: any) => Promise<any>): Handler => ({ kind: "unary", fn: async (req, ctx) => fn(await svc.caller(info(ctx)), req) });
  const server = (fn: (c: Caller, req: any, send: (r: any) => void) => Promise<void>): Handler => ({
    kind: "server",
    fn: async (req, send, ctx) => fn(await svc.caller(info(ctx)), req, send),
  });
  return {
    name: "google.firestore.v1.Firestore",
    methods: serviceMethods("google.firestore.v1.Firestore"),
    handlers: {
      GetDocument: unary((c, r) => svc.getDocument(c, r)),
      ListDocuments: unary((c, r) => svc.listDocuments(c, r)),
      UpdateDocument: unary((c, r) => svc.updateDocument(c, r)),
      DeleteDocument: unary((c, r) => svc.deleteDocument(c, r)),
      CreateDocument: unary((c, r) => svc.createDocument(c, r)),
      BatchGetDocuments: server((c, r, s) => svc.batchGetDocuments(c, r, s)),
      BeginTransaction: unary((c, r) => svc.beginTransactionRpc(c, r)),
      Commit: unary((c, r) => svc.commit(c, r)),
      Rollback: unary((c, r) => svc.rollback(c, r)),
      RunQuery: server((c, r, s) => svc.runQuery(c, r, s)),
      RunAggregationQuery: server((c, r, s) => svc.runAggregationQuery(c, r, s)),
      PartitionQuery: unary((c, r) => svc.partitionQuery(c, r)),
      ListCollectionIds: unary((c, r) => svc.listCollectionIds(c, r)),
      BatchWrite: unary((c, r) => svc.batchWrite(c, r)),
      Write: { kind: "bidi", fn: async (reqs, send, ctx) => writeStream(svc, await svc.caller(info(ctx)), reqs, send) },
      Listen: { kind: "bidi", fn: async (reqs, send, ctx) => listenStream(svc, await svc.caller(info(ctx)), reqs, send, ctx.signal) },
    },
  };
}

export function createWireServer(opts: WireServerOptions): WireServer {
  const svc = new FirestoreService(opts);
  const grpc = createGrpcRouter([firestoreGrpcService(svc)], { maxMessageBytes: opts.maxMessageBytes, onError: (e) => svc.onError(e) });
  const rest = createRestHandler(svc, opts.rest);
  const webchannel = opts.webchannel === false ? null : createWebChannelHandler(svc, opts.webchannel ?? {});
  const extra = opts.http ?? [];

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/" && (req.method === "GET" || req.method === "HEAD")) {
        // The emulators answer "Ok" here; tools probe it to see whether the server is up.
        res.writeHead(200, { "content-type": "text/plain" }).end("Ok\n");
        return;
      }
      if (await rest(req, res)) return;
      if (webchannel && (await webchannel(req, res))) return;
      for (const h of extra) if (await h(req, res)) return;
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 404, message: "Not Found", status: "NOT_FOUND" } }));
    } catch (e) {
      svc.onError(e);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 500, message: "internal error", status: "INTERNAL" } }));
      else res.end();
    }
  }

  const onStream = (h2: Http2Server) => {
    h2.on("stream", (raw, headers) => {
      const stream = raw as ServerHttp2Stream;
      stream.on("error", () => {});
      if (grpc.handle(stream, headers)) return;
      // REST over HTTP/2.
      void handleHttp(h2Request(stream, headers), h2Response(stream));
    });
  };

  let netServer: NetServer | null = null;
  let tlsServer: TlsServer | null = null;
  const sockets = new Set<Socket>();
  const h1 = createHttpServer((req, res) => void handleHttp(req, res));
  h1.keepAliveTimeout = 75_000;
  const h2 = createHttp2Server({ maxSessionMemory: 64 });
  onStream(h2);

  return {
    firestore: svc,
    grpc,
    handleHttp,
    async listen(port: number, host = "127.0.0.1") {
      if (opts.tls) {
        // TLS: ALPN picks HTTP/2 (gRPC, REST) or HTTP/1.1 (REST).
        tlsServer = createTlsServer({ ...opts.tls, ALPNProtocols: ["h2", "http/1.1"] }, (sock) => {
          sockets.add(sock);
          sock.on("close", () => sockets.delete(sock));
          sock.on("error", () => {});
          if (sock.alpnProtocol === "h2") h2.emit("connection", sock);
          else h1.emit("connection", sock);
        });
        await new Promise<void>((resolve, reject) => {
          tlsServer!.once("error", reject);
          tlsServer!.listen(port, host, () => resolve());
        });
        return { port: (tlsServer.address() as any).port, host };
      }
      // Cleartext: HTTP/2 with prior knowledge (every gRPC client in plaintext mode) or HTTP/1.1, told apart by the
      // HTTP/2 connection preface.
      netServer = createNetServer((sock) => {
        sockets.add(sock);
        sock.on("close", () => sockets.delete(sock));
        sock.on("error", () => {});
        let buf = Buffer.alloc(0);
        const onData = (d: Buffer) => {
          buf = Buffer.concat([buf, d]);
          const preface = "PRI * HTTP/2.0";
          const head = buf.toString("latin1", 0, Math.min(buf.length, preface.length));
          if (buf.length < preface.length && preface.startsWith(head)) return;
          sock.off("data", onData);
          sock.pause();
          sock.unshift(buf);
          if (head === preface) h2.emit("connection", sock);
          else h1.emit("connection", sock);
          sock.resume();
        };
        sock.on("data", onData);
      });
      await new Promise<void>((resolve, reject) => {
        (netServer as any).once("error", reject);
        netServer!.listen(port, host, () => resolve());
      });
      return { port: (netServer.address() as any).port, host };
    },
    async close() {
      grpc.close();
      webchannel?.close();
      await svc.close();
      await new Promise((r) => setTimeout(r, 20));
      for (const s of sockets) s.destroy();
      await Promise.all([
        netServer ? new Promise<void>((r) => netServer!.close(() => r())) : Promise.resolve(),
        tlsServer ? new Promise<void>((r) => tlsServer!.close(() => r())) : Promise.resolve(),
      ]);
    },
  };
}

export { WireError };
