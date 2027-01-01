// Firestore REST v1 (https://firestore.googleapis.com/v1/...) on the same FirestoreService the gRPC transport uses.
// Request and response bodies are proto3 JSON; streaming methods (batchGet, runQuery, runAggregationQuery) answer
// with a JSON array of their responses, as Google's REST API does.

import type { IncomingMessage, ServerResponse } from "node:http";
import { WireError, restErrorBody } from "./errors";
import type { FirestoreService } from "./firestore";
import { jsonToObject, lookupType, messageToJson, ProtoJsonError } from "./proto";

/** Validates a JSON request body against its proto message (unknown fields and bad values are INVALID_ARGUMENT). */
export function normalise(typeName: string, body: unknown): any {
  const t = lookupType(typeName);
  try {
    return messageToJson(t, t.fromObject(jsonToObject(t, body ?? {})));
  } catch (e) {
    if (e instanceof ProtoJsonError) throw new WireError("invalid-argument", e.message);
    throw new WireError("invalid-argument", `Invalid JSON payload received. ${(e as Error).message}`);
  }
}

const T = (n: string) => `google.firestore.v1.${n}`;

export interface RestOptions {
  /** Path prefix in front of /v1 (default ""). */
  prefix?: string;
  /** Allowed CORS origins (default any: requests carry bearer tokens, never cookies). */
  allowedOrigins?: string[];
  maxBodyBytes?: number;
}

async function readBody(req: IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > max) throw new WireError("invalid-argument", `Request payload size exceeds the limit: ${max} bytes.`);
    chunks.push(ch as Buffer);
  }
  if (!n) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new WireError("invalid-argument", "Invalid JSON payload received.");
  }
}

/** Query parameters as nested proto3 JSON (`mask.fieldPaths=a&mask.fieldPaths=b`, `currentDocument.exists=true`). */
function queryObject(url: URL, repeated: Set<string>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of url.searchParams) {
    if (k === "key" || k === "alt" || k === "$alt" || k === "prettyPrint") continue;
    const parts = k.split(".");
    let cur = out;
    for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]] ??= {};
    const leaf = parts[parts.length - 1];
    const val: unknown = v === "true" ? true : v === "false" ? false : v;
    if (repeated.has(k)) (cur[leaf] ??= []).push(v);
    else cur[leaf] = val;
  }
  return out;
}

const REPEATED = new Set(["mask.fieldPaths", "updateMask.fieldPaths", "mask.field_paths", "update_mask.field_paths"]);

export function createRestHandler(svc: FirestoreService, opts: RestOptions = {}) {
  const prefix = (opts.prefix ?? "").replace(/\/+$/, "");
  const maxBody = opts.maxBodyBytes ?? 32 << 20;
  const origins = opts.allowedOrigins;

  function cors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (!origin) return;
    if (origins && !origins.includes(origin)) return;
    // The browser build of firebase/firestore sends credentialed XHRs (withCredentials), which need the origin
    // echoed and allow-credentials. Nothing on these routes reads cookies: requests authenticate by bearer token.
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("vary", "origin");
    res.setHeader("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "access-control-allow-headers",
      String(req.headers["access-control-request-headers"] ?? "authorization, content-type, x-goog-api-client, x-firebase-gmpid, x-goog-request-params, x-firebase-appcheck")
    );
    res.setHeader("access-control-max-age", "3600");
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(s) });
    res.end(s);
  }

  /** Handles Firestore REST requests; returns false for other paths. */
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://x");
    if (!url.pathname.startsWith(prefix + "/v1/projects/") && !url.pathname.startsWith(prefix + "/v1beta1/projects/")) return false;
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return true;
    }
    try {
      const rest = decodeURIComponent(url.pathname.slice(prefix.length + (url.pathname.startsWith(prefix + "/v1beta1/") ? 9 : 4)));
      const info = { headers: req.headers as Record<string, string | string[] | undefined>, remoteAddress: req.socket.remoteAddress, transport: "rest" as const };
      const caller = await svc.caller(info);
      const q = queryObject(url, REPEATED);
      const method = req.method ?? "GET";
      // {name}:verb
      const colon = rest.lastIndexOf(":");
      const verb = colon > rest.lastIndexOf("/") ? rest.slice(colon + 1) : "";
      const resource = verb ? rest.slice(0, colon) : rest;
      if (verb) {
        if (method !== "POST") throw new WireError("not-found", `Method ${method} not allowed for :${verb}`);
        const body: any = await readBody(req, maxBody);
        const db = resource.replace(/\/documents$/, "");
        switch (verb) {
          case "batchGet": {
            const out: any[] = [];
            await svc.batchGetDocuments(caller, normalise(T("BatchGetDocumentsRequest"), { ...body, database: db }), (r) => out.push(r));
            sendJson(res, 200, out);
            return true;
          }
          case "beginTransaction":
            sendJson(res, 200, await svc.beginTransactionRpc(caller, normalise(T("BeginTransactionRequest"), { ...body, database: db })));
            return true;
          case "commit":
            sendJson(res, 200, await svc.commit(caller, normalise(T("CommitRequest"), { ...body, database: db })));
            return true;
          case "rollback":
            sendJson(res, 200, await svc.rollback(caller, normalise(T("RollbackRequest"), { ...body, database: db })));
            return true;
          case "batchWrite":
            sendJson(res, 200, await svc.batchWrite(caller, normalise(T("BatchWriteRequest"), { ...body, database: db })));
            return true;
          case "runQuery": {
            const out: any[] = [];
            await svc.runQuery(caller, normalise(T("RunQueryRequest"), { ...body, parent: resource }), (r) => out.push(r));
            sendJson(res, 200, out);
            return true;
          }
          case "runAggregationQuery": {
            const out: any[] = [];
            await svc.runAggregationQuery(caller, normalise(T("RunAggregationQueryRequest"), { ...body, parent: resource }), (r) => out.push(r));
            sendJson(res, 200, out);
            return true;
          }
          case "partitionQuery":
            sendJson(res, 200, await svc.partitionQuery(caller, normalise(T("PartitionQueryRequest"), { ...body, parent: resource })));
            return true;
          case "listCollectionIds":
            sendJson(res, 200, await svc.listCollectionIds(caller, normalise(T("ListCollectionIdsRequest"), { ...body, parent: resource })));
            return true;
          case "listen":
          case "write":
            throw new WireError("unimplemented", `${verb} is a streaming method: use gRPC`);
        }
        throw new WireError("not-found", `Unknown method :${verb}`);
      }
      const m = /^(projects\/[^/]+\/databases\/[^/]+\/documents)(?:\/(.*))?$/.exec(resource);
      if (!m) throw new WireError("not-found", `Unknown resource ${resource}`);
      const segs = m[2] ? m[2].split("/") : [];
      if (!segs.length) throw new WireError("not-found", `Unknown resource ${resource}`);
      const isDoc = segs.length % 2 === 0;
      if (isDoc) {
        const name = resource;
        if (method === "GET") {
          sendJson(res, 200, await svc.getDocument(caller, normalise(T("GetDocumentRequest"), { ...q, name })));
          return true;
        }
        if (method === "PATCH") {
          const body: any = await readBody(req, maxBody);
          sendJson(res, 200, await svc.updateDocument(caller, normalise(T("UpdateDocumentRequest"), { ...q, document: { ...body, name } })));
          return true;
        }
        if (method === "DELETE") {
          sendJson(res, 200, await svc.deleteDocument(caller, normalise(T("DeleteDocumentRequest"), { ...q, name })));
          return true;
        }
        throw new WireError("not-found", `Method ${method} not allowed on a document`);
      }
      const collectionId = segs[segs.length - 1];
      const parent = segs.length > 1 ? `${m[1]}/${segs.slice(0, -1).join("/")}` : m[1];
      if (method === "GET") {
        sendJson(res, 200, await svc.listDocuments(caller, normalise(T("ListDocumentsRequest"), { ...q, parent, collectionId })));
        return true;
      }
      if (method === "POST") {
        const body: any = await readBody(req, maxBody);
        sendJson(res, 200, await svc.createDocument(caller, normalise(T("CreateDocumentRequest"), { ...q, parent, collectionId, document: body })));
        return true;
      }
      throw new WireError("not-found", `Method ${method} not allowed on a collection`);
    } catch (e) {
      const { status, body } = restErrorBody(e);
      if (status === 500) svc.onError(e);
      if (!res.headersSent) sendJson(res, status, body);
      else res.end();
      return true;
    }
  };
}
