// onRequest and onCall: the HTTP side shared by the v1 and v2 APIs.
//
// Callable protocol (as firebase-functions and @firebase/functions speak it):
//   request:  POST, Content-Type: application/json, body {"data": <encoded>}, optional "Authorization: Bearer <ID token>"
//   success:  200 {"result": <encoded>}
//   error:    the code's HTTP status, {"error": {"status": "PERMISSION_DENIED", "message": "...", "details": ...}}
//   streaming (v2, "Accept: text/event-stream"): 200 and server-sent events, `data: {"message": <chunk>}` for each
//             response.sendChunk(), then `data: {"result": ...}` or `data: {"error": {...}}`, with ": ping" comments
//             every heartbeatSeconds (default 30) while the handler is quiet, as firebase-functions does
// A thrown HttpsError is sent as is; any other error is logged and sent as INTERNAL with the message "INTERNAL",
// so internals never leak to clients. App Check headers are accepted and ignored.

import type { IncomingMessage, ServerResponse } from "node:http";
import { verifyToken, type DecodedToken } from "./auth-context";
import type { CallableFunctionDefinition, CorsOption, HttpsFunctionDefinition } from "./definitions";
import { HttpsError } from "./errors";
import { adapt, BodyError, type Request, type Response } from "./express";
import { error as logError, warn as logWarn } from "./logger";
import { decode, encode } from "./serializer";

/** Cloud Functions' request size limit (32 MiB for 2nd gen). */
export const BODY_LIMIT = 32 * 1024 * 1024;

export interface AuthData {
  uid: string;
  token: DecodedToken;
  rawToken: string;
}

/** v2 CallableRequest. */
export interface CallableRequest<T = any> {
  data: T;
  auth?: AuthData;
  /** App Check is not verified on Cinder; always undefined. */
  app?: undefined;
  instanceIdToken?: string;
  rawRequest: Request;
  /** Whether the client asked for a streamed response (`httpsCallable(...).stream()`, v2 only). */
  acceptsStreaming: boolean;
}

/** v2 CallableResponse: the handler's second argument. */
export interface CallableResponse<T = unknown> {
  /** Sends one chunk to a streaming client; resolves false (and sends nothing) when the client does not stream or left. */
  sendChunk(chunk: T): Promise<boolean>;
  /** Aborted when the client disconnects. */
  signal: AbortSignal;
}

const DEFAULT_HEARTBEAT_SECONDS = 30;
const encodeSSE = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;

function originAllowed(cors: CorsOption, origin: string): boolean {
  if (cors === true) return true;
  if (cors === false) return false;
  const list = Array.isArray(cors) ? cors : [cors];
  return list.some((o) => (typeof o === "string" ? o === origin || o === "*" : o.test(origin)));
}

/** Applies CORS headers. Returns true when the request was a preflight and has been answered. */
export function applyCors(req: Request, res: Response, cors: CorsOption, methods: string): boolean {
  const origin = req.get("origin");
  if (cors !== false) res.vary("Origin");
  const allowed = !!origin && cors !== false && originAllowed(cors, origin);
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", cors === "*" ? "*" : origin!);
    if (cors !== "*") res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  if (req.method === "OPTIONS" && cors !== false) {
    if (allowed) {
      res.setHeader("Access-Control-Allow-Methods", methods);
      const h = req.get("access-control-request-headers");
      if (h) {
        res.setHeader("Access-Control-Allow-Headers", h);
        res.vary("Access-Control-Request-Headers");
      }
      res.setHeader("Access-Control-Max-Age", "3600");
    }
    res.statusCode = 204;
    res.setHeader("Content-Length", "0");
    res.end();
    return true;
  }
  return false;
}

function withTimeout<T>(p: Promise<T>, seconds: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      timer = setTimeout(() => rej(onTimeout()), seconds * 1000);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

interface HttpsOpts {
  cors: CorsOption;
  timeoutSeconds: number;
  /** Callables: seconds between ": ping" comments on a quiet stream (null or 0: none). Default 30. */
  heartbeatSeconds?: number | null;
}

/** The returned function takes node:http req/res; `basePath` (the URL part naming the function) is cut from req.url. */
export function makeHttpsFunction(opts: HttpsOpts, handler: (req: Request, res: Response) => unknown): HttpsFunctionDefinition {
  const fn = (async (rawReq: IncomingMessage, rawRes: ServerResponse, basePath?: string) => {
    let req: Request, res: Response;
    try {
      ({ req, res } = await adapt(rawReq, rawRes, { basePath, bodyLimit: BODY_LIMIT }));
    } catch (e) {
      const status = e instanceof BodyError ? e.status : 400;
      rawRes.statusCode = status;
      rawRes.setHeader("Content-Type", "text/plain; charset=utf-8");
      rawRes.end(e instanceof Error ? e.message : "bad request");
      return;
    }
    if (applyCors(req, res, opts.cors, "GET,HEAD,PUT,PATCH,POST,DELETE")) return;
    const finished = new Promise<void>((resolve) => {
      res.once("finish", resolve);
      res.once("close", resolve);
    });
    try {
      await withTimeout(
        Promise.resolve().then(() => handler(req, res)).then(() => (res.writableEnded ? undefined : finished)),
        opts.timeoutSeconds,
        () => new Error(`function timed out after ${opts.timeoutSeconds}s`)
      );
    } catch (e) {
      logError("Function execution failed", { error: e instanceof Error ? e.stack ?? e.message : String(e), path: req.originalUrl });
      if (!res.headersSent) {
        const timedOut = e instanceof Error && /timed out/.test(e.message);
        res.statusCode = timedOut ? 408 : 500;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(timedOut ? "Function execution took too long" : "Internal Server Error");
      } else if (!res.writableEnded) res.end();
    }
  }) as unknown as HttpsFunctionDefinition;
  fn.__docstoreTrigger = "https";
  fn.cors = opts.cors;
  fn.timeoutSeconds = opts.timeoutSeconds;
  fn.handler = handler;
  return fn;
}

function sendError(res: Response, err: HttpsError) {
  const body = JSON.stringify({ error: err.toJSON() });
  res.statusCode = err.httpErrorCode.status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body);
}

const BEARER = /^Bearer (.*)$/;

/** Parses and checks a callable request; returns the decoded data and auth, or throws HttpsError. */
async function readCallable(req: Request): Promise<{ data: unknown; auth?: AuthData; instanceIdToken?: string }> {
  const ct = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  const body = req.body;
  const valid =
    req.method === "POST" &&
    ct === "application/json" &&
    body !== null &&
    typeof body === "object" &&
    !Buffer.isBuffer(body) &&
    !Array.isArray(body) &&
    "data" in body &&
    Object.keys(body).every((k) => k === "data");
  if (!valid) {
    logWarn("Invalid callable request", { method: req.method, contentType: ct || null });
    throw new HttpsError("invalid-argument", "Bad Request");
  }
  let auth: AuthData | undefined;
  const header = req.get("authorization");
  if (header) {
    const m = BEARER.exec(header);
    if (!m) throw new HttpsError("unauthenticated", "Unauthenticated");
    try {
      const token = await verifyToken(m[1]!);
      auth = { uid: token.uid, token, rawToken: m[1]! };
    } catch (e) {
      logWarn("Failed to validate auth token.", { error: (e as Error)?.message ?? String(e) });
      throw new HttpsError("unauthenticated", "Unauthenticated");
    }
  }
  const instanceIdToken = req.get("firebase-instance-id-token") || undefined;
  return { data: decode((body as { data: unknown }).data), auth, instanceIdToken };
}

export function makeCallableFunction(
  opts: HttpsOpts,
  runV2: (request: CallableRequest, response: CallableResponse) => unknown,
  version: "v1" | "v2" = "v2"
): CallableFunctionDefinition {
  const fn = (async (rawReq: IncomingMessage, rawRes: ServerResponse, basePath?: string) => {
    let req: Request, res: Response;
    try {
      ({ req, res } = await adapt(rawReq, rawRes, { basePath, bodyLimit: BODY_LIMIT }));
    } catch (e) {
      const status = e instanceof BodyError ? e.status : 400;
      const err = new HttpsError(status === 413 ? "resource-exhausted" : "invalid-argument", "Bad Request");
      rawRes.statusCode = err.httpErrorCode.status;
      rawRes.setHeader("Content-Type", "application/json; charset=utf-8");
      rawRes.end(JSON.stringify({ error: err.toJSON() }));
      return;
    }
    if (applyCors(req, res, opts.cors, "POST")) return;
    const sse = version === "v2" && req.get("accept") === "text/event-stream";
    const abort = new AbortController();
    let heartbeat: ReturnType<typeof setTimeout> | null = null;
    const heartbeatSeconds = opts.heartbeatSeconds === undefined ? DEFAULT_HEARTBEAT_SECONDS : opts.heartbeatSeconds;
    const stopHeartbeat = () => {
      if (heartbeat) clearTimeout(heartbeat);
      heartbeat = null;
    };
    const scheduleHeartbeat = () => {
      stopHeartbeat();
      if (!sse || !heartbeatSeconds || heartbeatSeconds <= 0 || abort.signal.aborted) return;
      heartbeat = setTimeout(() => {
        if (abort.signal.aborted) return;
        res.write(": ping\n\n");
        scheduleHeartbeat();
      }, heartbeatSeconds * 1000);
      heartbeat.unref?.();
    };
    rawRes.on("close", () => {
      stopHeartbeat();
      if (!rawRes.writableFinished) abort.abort();
    });
    const startStream = () => {
      if (res.headersSent) return;
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.flushHeaders?.();
    };
    try {
      const { data, auth, instanceIdToken } = await readCallable(req);
      if (sse) {
        startStream();
        scheduleHeartbeat();
      } else if (version === "v1" && req.get("accept") === "text/event-stream") {
        throw new HttpsError("invalid-argument", "Unsupported Accept header 'text/event-stream'");
      }
      const response: CallableResponse = {
        sendChunk(chunk: unknown): Promise<boolean> {
          if (!sse || abort.signal.aborted) return Promise.resolve(false);
          return new Promise<boolean>((resolve, reject) => {
            const wrote = res.write(encodeSSE({ message: encode(chunk) }), (err) => (err ? reject(err) : resolve(true)));
            if (wrote) scheduleHeartbeat();
          });
        },
        signal: abort.signal,
      };
      const request: CallableRequest = { data, auth, app: undefined, instanceIdToken, rawRequest: req, acceptsStreaming: sse };
      const result = await withTimeout(
        Promise.resolve().then(() => runV2(request, response)),
        opts.timeoutSeconds,
        () => new HttpsError("deadline-exceeded", "deadline-exceeded")
      );
      stopHeartbeat();
      if (abort.signal.aborted) return void res.end();
      if (sse) {
        res.write(encodeSSE({ result: encode(result) }));
        res.end();
        return;
      }
      const text = JSON.stringify({ result: encode(result) });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", Buffer.byteLength(text));
      res.end(text);
    } catch (e) {
      stopHeartbeat();
      if (abort.signal.aborted) return void res.end();
      let err: HttpsError;
      if (e instanceof HttpsError) err = e;
      else {
        logError("Unhandled error", { error: e instanceof Error ? e.stack ?? e.message : String(e) });
        err = new HttpsError("internal", "INTERNAL");
      }
      if (sse) {
        startStream();
        res.write(encodeSSE({ error: err.toJSON() }));
        res.end();
        return;
      }
      sendError(res, err);
    }
  }) as unknown as CallableFunctionDefinition;
  fn.__docstoreTrigger = "callable";
  fn.cors = opts.cors;
  fn.timeoutSeconds = opts.timeoutSeconds;
  // firebase-functions-test style direct runs: no stream unless a response is passed.
  fn.run = (request: any, response?: CallableResponse) => runV2(request, response ?? { sendChunk: async () => false, signal: new AbortController().signal });
  return fn;
}
