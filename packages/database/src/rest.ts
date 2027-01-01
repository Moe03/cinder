// The Realtime Database REST API: /path.json with GET, PUT, POST, PATCH, DELETE, conditional writes (ETag / if-match),
// queries, shallow reads, print=pretty|silent, format=export, server values, and streaming (Accept:
// text/event-stream). Plus the rules endpoint, /.settings/rules.json (GET / PUT, admin only).
//
// Credentials: `?auth=<ID token or admin token>`, `?access_token=<admin token>`, or `Authorization: Bearer <token>`.
// The namespace: `?ns=`, else the first label of the Host header, else the server's default namespace.

import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveCredential, type CredentialOptions } from "./auth";
import { ANONYMOUS, parseMergeData, parseSetData, type Principal, type RtdbEngine } from "./engine";
import type { FeedSubscriber } from "./feed";
import { RtdbError, hashNode, joinPath, parsePath, plainValue, sortedExport, type Value } from "./node";
import { applyQuery, fromRest, indexToString, shallow, type QueryParams } from "./query";
import { indexesAt } from "./rules";
import { applyEntry, pushesFor } from "./connection";

export interface RestOptions extends CredentialOptions {
  engine: RtdbEngine;
  resolveNamespace: (req: IncomingMessage, url: URL) => string | null;
  /** Largest request body (default 256 MB, Firebase's REST limit). */
  maxBodyBytes?: number;
  /** Streaming keep-alive interval (default 30 s). */
  keepAliveMs?: number;
}

const PUSH_CHARS = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
let lastPushTime = 0;
const lastRand: number[] = [];

/** Firebase push ids: 8 characters of time, 12 of randomness, increasing within one millisecond. */
export function nextPushId(now = Date.now()): string {
  const dup = now === lastPushTime;
  lastPushTime = now;
  const time: string[] = [];
  let t = now;
  for (let i = 7; i >= 0; i--) {
    time[i] = PUSH_CHARS.charAt(t % 64);
    t = Math.floor(t / 64);
  }
  let id = time.join("");
  if (!dup) {
    for (let i = 0; i < 12; i++) lastRand[i] = Math.floor(Math.random() * 64);
  } else {
    let i = 11;
    for (; i >= 0 && lastRand[i] === 63; i--) lastRand[i] = 0;
    lastRand[i]++;
  }
  for (let i = 0; i < 12; i++) id += PUSH_CHARS.charAt(lastRand[i]);
  return id;
}

const NULL_ETAG = "null_etag";
const etagOf = (v: Value) => (v === null ? NULL_ETAG : hashNode(v));

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function statusOf(e: RtdbError): number {
  switch (e.code) {
    case "permission_denied":
      return 401;
    case "datastale":
      return 412;
    default:
      return 400;
  }
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new HttpError(413, "Request body is too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonBody(text: string): unknown {
  if (!text.trim()) throw new HttpError(400, "Invalid data; couldn't parse JSON object, array, or value.");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid data; couldn't parse JSON object, array, or value.");
  }
}

export function createRestHandler(o: RestOptions): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const engine = o.engine;
  const maxBody = o.maxBodyBytes ?? 256 * 1024 * 1024;

  const send = (res: ServerResponse, status: number, body: unknown, url: URL, headers: Record<string, string> = {}) => {
    const print = url.searchParams.get("print");
    if (print === "silent" && status < 300) {
      res.writeHead(204, { ...headers }).end();
      return;
    }
    const text = print === "pretty" ? JSON.stringify(body, null, 2) : JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache", ...headers }).end(text);
  };

  const principalOf = async (req: IncomingMessage, url: URL): Promise<Principal> => {
    const h = req.headers.authorization;
    const bearer = typeof h === "string" ? /^Bearer\s+(.+)$/i.exec(h.trim())?.[1] : undefined;
    const token = url.searchParams.get("auth") ?? url.searchParams.get("access_token") ?? bearer;
    if (!token) return ANONYMOUS;
    const authvar = url.searchParams.get("auth_variable_override");
    let av: unknown;
    if (authvar !== null) {
      try {
        av = JSON.parse(authvar);
      } catch {
        throw new HttpError(400, "auth_variable_override must be JSON");
      }
    }
    const c = await resolveCredential(o, token, av === null ? { noauth: true } : av !== undefined ? { authvar: av } : {});
    if (!c) throw new HttpError(401, "Could not parse auth token.");
    return c.principal;
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = decodeURIComponent(url.pathname);
    const isRules = pathname === "/.settings/rules.json" || pathname === "/.settings/rules";
    if (!isRules && !pathname.endsWith(".json")) return false;
    const override = (req.headers["x-http-method-override"] as string | undefined) ?? url.searchParams.get("x-http-method-override");
    const method = (override ?? req.method ?? "GET").toUpperCase();
    try {
      const ns = o.resolveNamespace(req, url);
      if (!ns) throw new HttpError(404, "Unknown database namespace");
      const who = await principalOf(req, url);

      if (isRules) {
        if (!who.admin) throw new HttpError(401, "Unauthorized request.");
        if (method === "GET") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(await engine.rulesText(ns));
          return true;
        }
        if (method === "PUT") {
          const text = await readBody(req, maxBody);
          await engine.setRules(ns, text);
          send(res, 200, { status: "ok" }, url);
          return true;
        }
        throw new HttpError(405, "Method not allowed");
      }

      const path = parsePath(pathname.slice(0, -".json".length));
      const accept = String(req.headers.accept ?? "");

      if (method === "GET" && accept.includes("text/event-stream")) {
        await stream(req, res, ns, who, path, url);
        return true;
      }

      if (method === "GET") {
        const q = fromRest(url.searchParams);
        if (q && !(await indexOk(ns, path, q))) {
          throw new HttpError(400, `Index not defined, add ".indexOn": "${indexToString(q.index)}", for path "/${joinPath(path)}", to the rules`);
        }
        if (!(await engine.canRead(ns, who, path, q))) throw new HttpError(401, "Permission denied");
        let v = await engine.read(ns, path);
        const headers: Record<string, string> = {};
        // if-none-match: 304 while the value is unchanged (firebase-admin Python and Go: get_if_changed).
        const ifNoneMatch = req.headers["if-none-match"];
        if (req.headers["x-firebase-etag"] === "true" || ifNoneMatch !== undefined) headers.etag = etagOf(v);
        if (ifNoneMatch !== undefined && ifNoneMatch === headers.etag) {
          res.writeHead(304, headers).end();
          return true;
        }
        if (q) v = applyQuery(v, q);
        if (url.searchParams.get("shallow") === "true") {
          if (q) throw new HttpError(400, "Mixing shallow and querying parameters is not supported");
          v = shallow(v);
        }
        send(res, 200, url.searchParams.get("format") === "export" ? sortedExport(v) : plainValue(v), url, headers);
        return true;
      }

      if (method === "PUT" || method === "DELETE" || method === "POST" || method === "PATCH") {
        const body = method === "DELETE" ? "null" : await readBody(req, maxBody);
        const ifMatch = req.headers["if-match"] as string | undefined;
        if (method === "PATCH") {
          const data = parseMergeData(parseJsonBody(body));
          await engine.write(ns, who, { kind: "merge", path, data });
          send(res, 200, await readBack(ns, path, Object.keys(data)), url);
          return true;
        }
        let target = path;
        if (method === "POST") target = [...path, nextPushId()];
        const data = parseSetData(parseJsonBody(body));
        try {
          await engine.write(ns, who, { kind: "set", path: target, data }, ifMatch !== undefined ? { hash: ifMatch === NULL_ETAG ? "" : ifMatch } : {});
        } catch (e) {
          if (e instanceof RtdbError && e.code === "datastale") {
            const cur = await engine.read(ns, target);
            send(res, 412, plainValue(cur), url, { etag: etagOf(cur) });
            return true;
          }
          throw e;
        }
        if (method === "POST") {
          send(res, 200, { name: target[target.length - 1] }, url);
          return true;
        }
        const written = method === "DELETE" ? null : await engine.read(ns, target);
        const headers: Record<string, string> = {};
        if (req.headers["x-firebase-etag"] === "true" || ifMatch !== undefined) headers.etag = etagOf(written);
        send(res, 200, plainValue(written), url, headers);
        return true;
      }
      throw new HttpError(405, "Method not allowed");
    } catch (e) {
      if (e instanceof HttpError) send(res, e.status, { error: e.message }, url);
      else if (e instanceof RtdbError) send(res, statusOf(e), { error: e.message }, url);
      else {
        engine.onError(e);
        send(res, 500, { error: "Internal server error." }, url);
      }
      return true;
    }
  };

  async function indexOk(ns: string, path: string[], q: QueryParams): Promise<boolean> {
    if (q.index.kind === "key" || q.index.kind === "priority") return true;
    return indexesAt(await engine.rules(ns), path).includes(indexToString(q.index));
  }

  /** What PATCH returns: the written children, server values resolved. */
  async function readBack(ns: string, path: string[], keys: string[]): Promise<unknown> {
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const segs = k.split("/");
      const v = await engine.read(ns, [...path, ...segs]);
      out[k] = plainValue(v);
    }
    return out;
  }

  async function stream(req: IncomingMessage, res: ServerResponse, ns: string, who: Principal, path: string[], url: URL): Promise<void> {
    const q = fromRest(url.searchParams);
    if (!(await engine.canRead(ns, who, path, q))) throw new HttpError(401, "Permission denied");
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const event = (name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    let closed = false;
    let sub: FeedSubscriber | null = null;
    let cache: Value = null;
    let view: Value = null;
    const rel = (p: string) => "/" + p.split("/").filter(Boolean).slice(path.length).join("/");
    const ka = setInterval(() => event("keep-alive", null), o.keepAliveMs ?? 30_000);
    ka.unref?.();
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(ka);
      unsubRules();
      if (sub) engine.feed.detach(ns, sub);
    };
    const unsubRules = engine.onRulesChanged((changed) => {
      if (changed !== ns || closed) return;
      engine
        .canRead(ns, who, path, q)
        .then((ok) => {
          if (!ok) {
            event("cancel", "Permission denied");
            stop();
            res.end();
          }
        })
        .catch(engine.onError);
    });
    req.on("close", stop);
    sub = await engine.feed.attachSnapshot(
      ns,
      () => engine.snapshot(ns, path),
      (value, base) => {
        if (closed) return null;
        cache = value;
        view = q ? applyQuery(value, q) : value;
        event("put", { path: "/", data: plainValue(view) });
        return {
          base,
          onEvent: (e) => {
            if (closed) return;
            if (!q) {
              for (const m of pushesFor(path, e)) {
                const d = m.a === "d" ? plainValue(m.d as Value) : Object.fromEntries(Object.entries(m.d as Record<string, Value>).map(([k, v]) => [k, plainValue(v)]));
                event(m.a === "d" ? "put" : "patch", { path: rel(m.p), data: d });
              }
              return;
            }
            cache = applyEntry(cache, path, e);
            const next = applyQuery(cache, q);
            if (JSON.stringify(next) !== JSON.stringify(view)) {
              view = next;
              event("put", { path: "/", data: plainValue(view) });
            }
          },
          onResync: () => {
            event("cancel", "resync");
            stop();
            res.end();
          },
        };
      }
    );
    if (closed && sub) engine.feed.detach(ns, sub);
  }
}
