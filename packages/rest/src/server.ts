// cinder HTTP API for trusted server callers (edge workers, internal services, serverless functions).
//
//   GET  /docstore/v1/doc?path=<docPath>&database=<db>
//   POST /docstore/v1/query     { database?, spec: QuerySpec } | { database?, parent?, structuredQuery }
//   POST /docstore/v1/commit    { database?, ops: WriteOp[], returnDocs?: boolean }
//   POST /docstore/v1/batchGet  { database?, paths: string[] }
//   POST /docstore/v1/count     { database?, spec: QuerySpec }              (store.count needed)
//   POST /docstore/v1/listCollectionIds { database?, path: "" | docPath }   (store.listCollectionIds needed)
//   POST /docstore/v1/listDocumentIds   { database?, path: collectionPath } (store.listDocumentIds needed)
//
// Commit ops may carry `precondition: { exists?, lastUpdateTime?: {seconds, nanos} }` (update, delete)
// and `ifVersion: <n>` (any op; 0 = the document must not exist), passed through to the store.
// When the store returns them, /commit also answers `results` and `commitTime` (core DocStore does).
//
// Auth: every request carries `x-docstore-key: <shared server key>` or `authorization: Bearer <key>`
// (constant-time compared).
// Responses: `{ ok: true, ... }` or `{ ok: false, code, message }` with an HTTP status that
// matches the Firestore error code. Documents use the cinder value encoding (see WireDoc).
//
// `createDocstoreHandler` is framework-agnostic (`(Request) => Promise<Response>`, works on Bun,
// Node 20.19+, Deno and Workers). `toNodeHandler` adapts it to Node `http` / Express.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { DocRecord, DocStoreLike, DocstoreErrorCode, QuerySpec, WireDoc, WriteOp, WritePrecondition } from "./types";
import { DocstoreError } from "./types";
import { formatRfc3339, toTs } from "./firestore-json";
import { structuredQueryToSpec } from "./structured-query";

export const DOCSTORE_KEY_HEADER = "x-docstore-key";
export const DEFAULT_DATABASE = "(default)";
const MAX_BODY_BYTES = 32 * 1024 * 1024; // fits one MAX_DOCUMENT_BYTES document with wire-encoding overhead
const MAX_OPS = 500;
const MAX_BATCH_GET = 1000;

export type StoreResolver = Record<string, DocStoreLike> | ((database: string) => DocStoreLike | null | undefined);

export interface DocstoreHandlerOptions {
  /**
   * Shared server key, or several (accept old and new while you rotate); requests without one of them get 401.
   * Each must be at least 32 characters.
   */
  serverKey: string | readonly string[];
  /** Map of database id ("(default)", "eu-data") to store, or a resolver function. */
  stores: StoreResolver;
  /** Path prefix, default "/docstore/v1". */
  basePath?: string;
  /** Called for unexpected (internal) errors. Default: console.error. */
  onError?: (err: unknown, req: Request) => void;
  /**
   * Called once per handled request (after auth, routing and the store call) with what it did: route, read or write,
   * database, outcome and, for commits, op counts and document paths. Never carries document data or the key.
   */
  onRequestDone?: (info: RestRequestInfo) => void;
  /**
   * Optional: the tenant a document path belongs to, for request logs (e.g. `(p) => p.split("/")[0] === "orgs" ?
   * p.split("/")[1] : null`). Results land in `RestRequestInfo.tenants`.
   */
  tenantOfPath?: (path: string) => string | null | undefined;
}

/** What one REST request did, for request logs. Paths only: no document data, filter values or keys. */
export interface RestRequestInfo {
  /** Route below the base path ("/doc", "/commit", ...), or "?" when unknown. */
  route: string;
  method: string;
  /** "write" for /commit, "read" for every other route. */
  kind: "read" | "write";
  /** Database id from the request, when it got that far. */
  database?: string;
  status: number;
  /** Error code of a failed request (Firestore code, "unauthenticated" for a bad key). */
  code?: string;
  ms: number;
  /** /commit: op counts by kind ({ set: 2, delete: 1 }). */
  ops?: Record<string, number>;
  /** /commit and /doc: document paths (first REQUEST_INFO_MAX_PATHS). /query, /count: the parent collection. */
  paths?: string[];
  /** Number of paths in the request when more than `paths` holds. */
  pathCount?: number;
  /** Tenants of the request's paths, from the `tenantOfPath` option (first REQUEST_INFO_MAX_PATHS). */
  tenants?: string[];
  /**
   * Caller IP: first X-Forwarded-For entry. Only trustworthy when the server listens behind your own
   * reverse proxy that sets this header; a direct caller can put anything there.
   */
  ip?: string;
}

export const REQUEST_INFO_MAX_PATHS = 5;

/** Distinct tenants of a set of document paths, per `tenantOf` (at most `max`). */
export function tenantsOfPaths(
  paths: readonly string[],
  tenantOf: (path: string) => string | null | undefined,
  max = REQUEST_INFO_MAX_PATHS
): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const t = tenantOf(p);
    if (typeof t === "string" && t) out.add(t);
    if (out.size >= max) break;
  }
  return [...out];
}

function describePaths(info: RestRequestInfo, paths: readonly string[], tenantOf?: (path: string) => string | null | undefined) {
  info.paths = paths.slice(0, REQUEST_INFO_MAX_PATHS);
  if (paths.length > REQUEST_INFO_MAX_PATHS) info.pathCount = paths.length;
  if (tenantOf) {
    const t = tenantsOfPaths(paths, tenantOf);
    if (t.length) info.tenants = t;
  }
}

const STATUS: Record<DocstoreErrorCode, number> = {
  "invalid-argument": 400,
  "failed-precondition": 400,
  unauthenticated: 401,
  "permission-denied": 403,
  "not-found": 404,
  "already-exists": 409,
  "resource-exhausted": 429,
  internal: 500,
  aborted: 409,
  "out-of-range": 400,
  unimplemented: 501,
  unavailable: 503,
  "deadline-exceeded": 504,
};

const KNOWN_CODES = new Set(Object.keys(STATUS));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function fail(code: DocstoreErrorCode, message: string): Response {
  return json({ ok: false, code, message }, STATUS[code]);
}

const encoder = new TextEncoder();

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(s)));
}

/** Constant-time string comparison (hashing first so length differences do not leak). */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function toWireDoc(d: DocRecord): WireDoc {
  return {
    path: d.path,
    data: d.data,
    version: d.version,
    createTime: formatRfc3339(toTs(d.createTime)),
    updateTime: formatRfc3339(toTs(d.updateTime)),
  };
}

/** Same rule as the gateway: even number of non-empty segments, no "." or ".." segments. */
function validDocPath(p: unknown): p is string {
  if (typeof p !== "string" || p === "" || p.startsWith("/") || p.endsWith("/")) return false;
  const segs = p.split("/");
  return segs.length % 2 === 0 && segs.every((s) => s !== "" && s !== "." && s !== "..");
}

function bad(message: string): never {
  throw new DocstoreError("invalid-argument", message);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function validateOps(ops: unknown): WriteOp[] {
  if (!Array.isArray(ops) || ops.length === 0) bad("ops must be a non-empty array");
  if (ops.length > MAX_OPS) bad(`At most ${MAX_OPS} ops per commit`);
  return ops.map((op: any, i) => {
    if (!isPlainObject(op)) bad(`ops[${i}] must be an object`);
    if (!validDocPath(op.path)) bad(`ops[${i}].path is not a document path: ${JSON.stringify(op.path)}`);
    const extra = opExtras(op, i);
    switch (op.op) {
      case "delete":
        return { op: "delete", path: op.path, ...extra };
      case "set":
        if (!isPlainObject(op.data)) bad(`ops[${i}].data must be an object`);
        if (op.merge !== undefined && op.merge !== true && !(Array.isArray(op.merge) && op.merge.every((m: unknown) => typeof m === "string" && m))) {
          bad(`ops[${i}].merge must be true or a list of field paths`);
        }
        if (extra.precondition) bad(`ops[${i}].precondition is only allowed on update and delete`);
        return op.merge === undefined
          ? { op: "set", path: op.path, data: op.data, ...extra }
          : { op: "set", path: op.path, data: op.data, merge: op.merge, ...extra };
      case "update":
      case "create":
        if (!isPlainObject(op.data)) bad(`ops[${i}].data must be an object`);
        if (op.op === "create" && extra.precondition) bad(`ops[${i}].precondition is only allowed on update and delete`);
        return { op: op.op, path: op.path, data: op.data, ...extra };
    }
    bad(`ops[${i}].op must be set, update, delete or create`);
  });
}

/** Optional per-op fields: `precondition` (update/delete) and `ifVersion` (optimistic check). */
function opExtras(op: any, i: number): { precondition?: WritePrecondition; ifVersion?: number } {
  const out: { precondition?: WritePrecondition; ifVersion?: number } = {};
  if (op.ifVersion !== undefined && op.ifVersion !== null) {
    if (!Number.isInteger(op.ifVersion) || op.ifVersion < 0) bad(`ops[${i}].ifVersion must be a non-negative integer`);
    out.ifVersion = op.ifVersion;
  }
  if (op.precondition !== undefined && op.precondition !== null) {
    const p = op.precondition;
    if (!isPlainObject(p)) bad(`ops[${i}].precondition must be an object`);
    const pre: WritePrecondition = {};
    if (p.exists !== undefined) {
      if (typeof p.exists !== "boolean") bad(`ops[${i}].precondition.exists must be a boolean`);
      pre.exists = p.exists;
    }
    if (p.lastUpdateTime !== undefined) {
      const t = p.lastUpdateTime as any;
      if (!isPlainObject(t) || !Number.isInteger(t.seconds) || !Number.isInteger(t.nanos ?? t.nanoseconds)) {
        bad(`ops[${i}].precondition.lastUpdateTime must be {seconds, nanos}`);
      }
      pre.lastUpdateTime = { seconds: Number(t.seconds), nanos: Number(t.nanos ?? t.nanoseconds) };
    }
    out.precondition = pre;
  }
  return out;
}

function validateSpec(spec: unknown): QuerySpec {
  if (!isPlainObject(spec)) bad("spec must be an object");
  const s = spec as any;
  if (typeof s.parent !== "string") bad("spec.parent must be a string");
  if (!Array.isArray(s.where)) bad("spec.where must be an array");
  if (!Array.isArray(s.orderBy)) bad("spec.orderBy must be an array");
  for (const k of ["limit", "limitToLast", "offset"]) {
    if (s[k] !== undefined && (!Number.isInteger(s[k]) || s[k] < 0)) bad(`spec.${k} must be a non-negative integer`);
  }
  return s as QuerySpec;
}

function resolveStore(stores: StoreResolver, database: unknown): DocStoreLike {
  const db = database === undefined || database === null || database === "" ? DEFAULT_DATABASE : database;
  if (typeof db !== "string") bad("database must be a string");
  const store = typeof stores === "function" ? stores(db) : Object.prototype.hasOwnProperty.call(stores, db) ? stores[db] : undefined;
  if (!store) throw new DocstoreError("not-found", `Unknown database ${db}`);
  return store;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY_BYTES) throw new DocstoreError("resource-exhausted", "Request body too large");
  // Read with a cap: a chunked body has no content-length to check up front.
  let text = "";
  if (req.body) {
    const reader = req.body.getReader();
    const dec = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new DocstoreError("resource-exhausted", "Request body too large");
      }
      text += dec.decode(value, { stream: true });
    }
    text += dec.decode();
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    bad("Body must be JSON");
  }
  if (!isPlainObject(body)) bad("Body must be a JSON object");
  return body;
}

function errorCode(err: unknown): DocstoreErrorCode | null {
  const code = (err as any)?.code;
  return typeof code === "string" && KNOWN_CODES.has(code) ? (code as DocstoreErrorCode) : null;
}

export function createDocstoreHandler(opts: DocstoreHandlerOptions): (req: Request) => Promise<Response> {
  const serverKeys = typeof opts.serverKey === "string" ? [opts.serverKey] : Array.isArray(opts.serverKey) ? [...opts.serverKey] : [];
  if (!serverKeys.length || serverKeys.some((k) => typeof k !== "string" || k.length < 32)) {
    throw new Error("docstore REST: serverKey must be a string (or a list of strings) of at least 32 characters");
  }
  const base = (opts.basePath ?? "/docstore/v1").replace(/\/+$/, "");
  const onError = opts.onError ?? ((err) => console.error("[docstore/rest] internal error", err));

  const onRequestDone = opts.onRequestDone;

  return async function handle(req: Request): Promise<Response> {
    if (!onRequestDone) return serve(req, null);
    const t0 = performance.now();
    const info: RestRequestInfo = { route: "?", method: req.method, kind: "read", status: 0, ms: 0 };
    const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (fwd && fwd.length <= 64) info.ip = fwd;
    let res: Response | undefined;
    try {
      res = await serve(req, info);
      return res;
    } finally {
      info.status = res?.status ?? 500;
      info.ms = Math.round(performance.now() - t0);
      try {
        onRequestDone(info);
      } catch {
        /* a logging hook never fails a request */
      }
    }
  };

  async function serve(req: Request, info: RestRequestInfo | null): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith(base + "/")) return fail("not-found", "Unknown route");
    const route = url.pathname.slice(base.length);
    if (info) {
      info.route = route;
      if (route === "/commit") info.kind = "write";
    }
    const failed = (code: DocstoreErrorCode, message: string) => {
      if (info) info.code = code;
      return fail(code, message);
    };
    const pick = (database: unknown) => {
      if (info && (database === undefined || database === null || typeof database === "string")) info.database = database || DEFAULT_DATABASE;
      return resolveStore(opts.stores, database);
    };

    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1]?.trim();
    const key = req.headers.get(DOCSTORE_KEY_HEADER) ?? bearer ?? "";
    // Every key is compared (no early exit), so timing does not tell which key matched.
    const matches = key ? await Promise.all(serverKeys.map((k) => timingSafeEqualStrings(key, k))) : [];
    if (!matches.some(Boolean)) {
      return failed("unauthenticated", "Missing or invalid docstore key");
    }

    try {
      if (route === "/doc") {
        if (req.method !== "GET") return failed("invalid-argument", "Use GET");
        const path = url.searchParams.get("path");
        if (!validDocPath(path)) bad(`Not a document path: ${JSON.stringify(path)}`);
        if (info) describePaths(info, [path], opts.tenantOfPath);
        const store = pick(url.searchParams.get("database"));
        const doc = await store.get(path);
        return json({ ok: true, doc: doc ? toWireDoc(doc) : null });
      }
      if (!["/query", "/commit", "/batchGet", "/count", "/listCollectionIds", "/listDocumentIds"].includes(route)) {
        return failed("not-found", "Unknown route");
      }
      if (req.method !== "POST") return failed("invalid-argument", "Use POST");
      if (route === "/query") {
        const body = await readJson(req);
        const store = pick(body.database);
        let spec: QuerySpec;
        if (body.structuredQuery !== undefined) {
          if (body.spec !== undefined) bad("Send either spec or structuredQuery, not both");
          spec = structuredQueryToSpec(body.parent, body.structuredQuery);
        } else {
          spec = validateSpec(body.spec);
        }
        if (info) describePaths(info, [spec.parent], opts.tenantOfPath);
        const docs = await store.query(spec);
        return json({ ok: true, docs: docs.map(toWireDoc) });
      }
      if (route === "/commit") {
        const body = await readJson(req);
        const store = pick(body.database);
        const ops = validateOps(body.ops);
        if (info) {
          info.ops = {};
          for (const o of ops) info.ops[o.op] = (info.ops[o.op] ?? 0) + 1;
          describePaths(info, ops.map((o) => o.path), opts.tenantOfPath);
        }
        const result = (await store.commit(ops)) as { version: number | string; results?: unknown[]; commitTime?: unknown };
        const { version } = result;
        const extra: Record<string, unknown> = {};
        if (Array.isArray(result.results)) extra.results = result.results;
        if (result.commitTime) extra.commitTime = result.commitTime;
        if (body.returnDocs === true) {
          const paths = ops.map((o) => o.path);
          const docs = await store.getAll(paths);
          return json({ ok: true, version, ...extra, docs: docs.map((d) => (d ? toWireDoc(d) : null)) });
        }
        return json({ ok: true, version, ...extra });
      }
      if (route === "/count") {
        const body = await readJson(req);
        const store = pick(body.database);
        if (typeof store.count !== "function") return failed("not-found", "count is not supported by this store");
        const spec = validateSpec(body.spec);
        if (info) describePaths(info, [spec.parent], opts.tenantOfPath);
        const count = await store.count(spec);
        return json({ ok: true, count });
      }
      if (route === "/listCollectionIds" || route === "/listDocumentIds") {
        const body = await readJson(req);
        const store = pick(body.database);
        const path = body.path ?? "";
        if (typeof path !== "string" || path.startsWith("/") || path.endsWith("/")) bad("path must be a string without leading or trailing slash");
        const segs = path === "" ? [] : path.split("/");
        if (segs.some((x) => x === "")) bad("path has an empty segment");
        if (info && path) describePaths(info, [path], opts.tenantOfPath);
        if (route === "/listCollectionIds") {
          if (segs.length % 2 !== 0) bad("path must be '' or a document path");
          if (typeof store.listCollectionIds !== "function") return failed("not-found", "listCollectionIds is not supported by this store");
          return json({ ok: true, ids: await store.listCollectionIds(path) });
        }
        if (segs.length % 2 !== 1) bad("path must be a collection path");
        if (typeof store.listDocumentIds !== "function") return failed("not-found", "listDocumentIds is not supported by this store");
        return json({ ok: true, ids: await store.listDocumentIds(path) });
      }
      if (route === "/batchGet") {
        const body = await readJson(req);
        const store = pick(body.database);
        const paths = body.paths;
        if (!Array.isArray(paths)) bad("paths must be an array");
        if (paths.length > MAX_BATCH_GET) bad(`At most ${MAX_BATCH_GET} paths per batchGet`);
        paths.forEach((p, i) => {
          if (!validDocPath(p)) bad(`paths[${i}] is not a document path: ${JSON.stringify(p)}`);
        });
        if (info) describePaths(info, paths as string[], opts.tenantOfPath);
        const docs = paths.length ? await store.getAll(paths as string[]) : [];
        return json({ ok: true, docs: docs.map((d) => (d ? toWireDoc(d) : null)) });
      }
      return failed("not-found", "Unknown route");
    } catch (err) {
      const code = errorCode(err);
      if (code && code !== "internal") return failed(code, String((err as Error).message || code));
      onError(err, req);
      return failed("internal", "Internal error");
    }
  }
}

/** Checks at startup that a store (for example workstream A's core DocStore) has the methods the server needs. */
export function asDocStoreLike(store: unknown): DocStoreLike {
  for (const m of ["get", "getAll", "query", "commit"]) {
    if (typeof (store as any)?.[m] !== "function") {
      throw new Error(`docstore REST: store is missing ${m}(); adapt it to DocStoreLike (rest/types.ts)`);
    }
  }
  return store as DocStoreLike;
}

/**
 * Node `http` / Express adapter. Works as `app.use(toNodeHandler(handler))` (calls `next()` for
 * paths outside the base path) or `http.createServer(toNodeHandler(handler))`.
 * If an Express body parser already consumed the body, `req.body` is re-serialised.
 */
export function toNodeHandler(
  handler: (req: Request) => Promise<Response>,
  opts: { basePath?: string } = {}
) {
  const base = (opts.basePath ?? "/docstore/v1").replace(/\/+$/, "");
  return async function nodeHandler(req: IncomingMessage & { body?: unknown; originalUrl?: string }, res: ServerResponse, next?: (err?: unknown) => void) {
    try {
      const rawUrl = req.originalUrl ?? req.url ?? "/";
      if (next && !rawUrl.startsWith(base + "/")) return next();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v !== undefined) headers.set(k, v);
      }
      let body: string | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (req.body !== undefined && typeof req.body !== "string" && !(req.body instanceof Uint8Array)) {
          body = JSON.stringify(req.body);
        } else if (typeof req.body === "string") {
          body = req.body;
        } else {
          const chunks: Uint8Array[] = [];
          let size = 0;
          for await (const chunk of req as AsyncIterable<Uint8Array>) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              res.writeHead(429, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, code: "resource-exhausted", message: "Request body too large" }));
              return;
            }
            chunks.push(chunk);
          }
          const all = new Uint8Array(size);
          let off = 0;
          for (const c of chunks) {
            all.set(c, off);
            off += c.length;
          }
          body = new TextDecoder().decode(all);
        }
        headers.delete("content-length");
      }
      const host = headers.get("host") || "localhost";
      const response = await handler(new Request(`http://${host}${rawUrl}`, { method: req.method, headers, body }));
      const out: Record<string, string> = {};
      response.headers.forEach((v, k) => (out[k] = v));
      res.writeHead(response.status, out);
      res.end(await response.text());
    } catch (err) {
      if (next) return next(err);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "internal", message: "Internal error" }));
    }
  };
}
