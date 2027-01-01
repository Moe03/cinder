// The console's HTTP handler: the single-page app under {basePath}/ and its JSON API under {basePath}/api/.
// Fetch-style ((Request) => Response), so it mounts in `cinder serve` (the console role), Bun.serve or any
// fetch-based framework.

import type { Pool } from "pg";
import { schemaForDatabaseId } from "@cinderdb/core";
import { uiAssets } from "./assets";
import type { ConsoleAuditEvent } from "./audit";
import { ApiError, DataApi } from "./data";
import { OpsApi } from "./ops";
import { Sessions } from "./session";
import { StorageApi, type StorageSource } from "./storage";
import { UsersApi, type UsersSource } from "./users";

export interface ConsoleOptions {
  /** Admin token(s) that sign in (32+ characters each). The first one also keys the session cookies. */
  token: string | string[];
  /** Pool of the docstore database. */
  pool: Pool;
  /** Database ids to Postgres schemas (default { "(default)": "public" }). */
  databases?: Record<string, string>;
  /** Users page, over @cinderdb/auth. Omit to hide it. */
  auth?: UsersSource | null;
  /** Storage page, over @cinderdb/storage. Omit to hide it. */
  storage?: StorageSource | null;
  /** Database of the cinder_events outbox of the functions host (default `pool`), for event dead letters. */
  eventsPool?: Pool;
  /** Prometheus text of this process (for the overview's live numbers). */
  metrics?: () => Promise<string>;
  /** Roles the process serves, shown in the header. */
  roles?: string[];
  /** Project id for reference values (default "cinder"). */
  projectId?: string;
  /** Route prefix (default /console). */
  basePath?: string;
  /** Secure cookies (turn on behind HTTPS). */
  secureCookies?: boolean;
  /**
   * Called with every audited admin action (dead-letter replay requests), after its row in cinder_console_audit
   * committed. `cinder serve` logs these as `console.audit`.
   */
  onAudit?: (event: ConsoleAuditEvent) => void;
  /** Unused; accepted so a server can hand its change feeds over (the live view reads Postgres directly). */
  feeds?: Record<string, unknown>;
  onError?: (err: unknown) => void;
}

/** The numeric id at the end of a path ("/functions/dead-letters/12"). */
function idParam(path: string): number {
  const id = Number(path.slice(path.lastIndexOf("/") + 1));
  if (!Number.isSafeInteger(id) || id < 1) throw new ApiError(400, "invalid-argument", "bad id");
  return id;
}

export type ConsoleHandler = (req: Request, info?: { ip?: string | null }) => Promise<Response>;

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function securityHeaders(): Record<string, string> {
  return {
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  };
}

async function body(req: Request): Promise<any> {
  const text = await req.text();
  if (text.length > 16 * 1024 * 1024) throw new ApiError(413, "invalid-argument", "body too large");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid-argument", "body must be JSON");
  }
}

export function createConsoleHandler(opts: ConsoleOptions): ConsoleHandler {
  const base = (opts.basePath ?? "/console").replace(/\/+$/, "");
  const sessions = new Sessions(Array.isArray(opts.token) ? opts.token : [opts.token], !!opts.secureCookies);
  const databases = opts.databases && Object.keys(opts.databases).length ? opts.databases : { "(default)": schemaForDatabaseId("(default)") };
  const projectId = opts.projectId ?? "cinder";
  const data = new DataApi(opts.pool, databases, projectId);
  const schemaOf = (db: string) => {
    const s = databases[db || "(default)"];
    if (!s) throw new ApiError(404, "not-found", `unknown database "${db}"`);
    return s;
  };
  const ops = new OpsApi(opts.pool, data, schemaOf, opts.metrics, opts.eventsPool ?? opts.pool);
  const users = opts.auth ? new UsersApi(opts.auth) : null;
  const storage = opts.storage ? new StorageApi(opts.storage) : null;
  const assets = uiAssets(base);
  const onError = opts.onError ?? ((e) => console.error("[cinder console]", e));

  async function api(req: Request, path: string, url: URL, ip: string): Promise<Response> {
    const method = req.method;
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const db = q("db") || "(default)";

    if (path === "/login" && method === "POST") {
      if (!sessions.allowed(ip)) return json({ ok: false, code: "resource-exhausted", message: "Too many failed sign-ins. Try again in a few minutes." }, 429);
      const b = await body(req);
      const token = sessions.match(b.token, ip);
      if (token === null) {
        await new Promise((r) => setTimeout(r, 250));
        return json({ ok: false, code: "unauthenticated", message: "That admin token is not right." }, 401);
      }
      return json({ ok: true }, 200, { "set-cookie": sessions.issue(base, token) });
    }
    if (path === "/logout" && method === "POST") return json({ ok: true }, 200, { "set-cookie": sessions.clear(base) });

    const session = sessions.session(req.headers.get("cookie"));
    const authed = session !== null;
    if (path === "/session") {
      return json({
        authenticated: authed,
        ...(authed
          ? {
              projectId,
              roles: opts.roles ?? [],
              databases: Object.keys(databases),
              features: { users: !!users, storage: !!storage, metrics: !!opts.metrics },
              buckets: storage?.buckets() ?? [],
            }
          : {}),
      });
    }
    if (!authed) return json({ ok: false, code: "unauthenticated", message: "Sign in first." }, 401);

    // Overview and ops views
    if (path === "/overview" && method === "GET") return json(await ops.overview(db, users ? () => users.count() : null));
    if (path === "/live" && method === "GET") return ops.liveStream(db, q("prefix"), req.signal);
    if (path === "/migration" && method === "GET") return json(await ops.migration(db, q("refresh") === "1"));
    if (path === "/functions" && method === "GET") return json(await ops.functions(db));
    // Replay: every console session is an admin session (one of the admin tokens signed it in); the request also
    // needs the CSRF header, like every state change. Each request is audited in the same transaction.
    if ((path === "/functions/dead-letters/replay" || path === "/functions/event-dead-letters/replay") && method === "POST") {
      const source = path.startsWith("/functions/dead-letters") ? "trigger" : "event";
      const who = { actor: `admin-token-${session!.token}/${session!.id.slice(0, 8)}`, ip };
      const { audit, ...out } = await ops.requestReplay(source, db, await body(req), who);
      try {
        opts.onAudit?.(audit);
      } catch (e) {
        onError(e);
      }
      return json(out);
    }
    if (path.startsWith("/functions/dead-letters/") && method === "GET") return json(await ops.deadLetter(db, idParam(path)));
    if (path.startsWith("/functions/event-dead-letters/") && method === "GET") return json(await ops.eventDeadLetter(idParam(path)));
    if (path === "/metrics" && method === "GET") {
      if (!opts.metrics) throw new ApiError(404, "not-found", "metrics are off");
      return new Response(await opts.metrics(), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }

    // Data
    if (path === "/collections" && method === "GET") return json({ ids: await data.collectionIds(db, q("parent")) });
    if (path === "/documents" && method === "GET") return json(await data.listDocuments(db, q("collection"), Number(q("pageSize") || 50), q("after") || null));
    if (path === "/document" && method === "GET") return json(await data.getDocument(db, q("path")));
    if (path === "/document" && method === "PUT") {
      const b = await body(req);
      return json({ doc: await data.saveDocument(db, b.path, b.fields, b.ifVersion) });
    }
    if (path === "/document" && method === "POST") {
      const b = await body(req);
      return json({ doc: await data.createDocument(db, b.collection, b.id, b.fields) });
    }
    if (path === "/document" && method === "DELETE") return json(await data.deleteDocument(db, q("path"), q("recursive") === "1"));
    if (path === "/collection" && method === "DELETE") return json(await data.deleteCollection(db, q("path")));
    if (path === "/query" && method === "POST") return json(await data.query(db, await body(req)));

    // Users
    if (path === "/users" || path.startsWith("/users/")) {
      if (!users) throw new ApiError(404, "not-found", "the auth role is not on in this process");
      const rest = path.slice("/users".length).split("/").filter(Boolean).map(decodeURIComponent);
      if (!rest.length && method === "GET") return json(await users.list(q("q"), Number(q("pageSize") || 50), q("after") || null));
      if (!rest.length && method === "POST") return json({ user: await users.create(await body(req)) });
      const [uid, action] = rest;
      if (rest.length === 1 && method === "GET") return json({ user: await users.get(uid) });
      if (rest.length === 1 && method === "PATCH") return json({ user: await users.update(uid, await body(req)) });
      if (rest.length === 1 && method === "DELETE") {
        await users.delete(uid);
        return json({ ok: true });
      }
      if (action === "revoke" && method === "POST") {
        await users.revoke(uid);
        return json({ ok: true });
      }
    }

    // Storage
    if (path.startsWith("/storage/")) {
      if (!storage) throw new ApiError(404, "not-found", "the storage role is not on in this process");
      const bucket = q("bucket");
      if (path === "/storage/list" && method === "GET") return json(await storage.list(bucket, q("prefix"), q("pageToken") || undefined, Number(q("pageSize") || 200)));
      if (path === "/storage/object" && method === "GET") return json(await storage.metadata(bucket, q("path")));
      if (path === "/storage/object" && method === "DELETE") {
        await storage.delete(bucket, q("path"));
        return json({ ok: true });
      }
      if (path === "/storage/download" && method === "GET") return storage.download(bucket, q("path"), q("inline") === "1");
      if (path === "/storage/upload" && method === "PUT") return json(await storage.upload(bucket, q("path"), req));
    }
    throw new ApiError(404, "not-found", `no route ${method} ${path}`);
  }

  return async function handle(req, info) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === base) return new Response(null, { status: 308, headers: { location: base + "/" } });
    if (!path.startsWith(base + "/")) return json({ ok: false, code: "not-found" }, 404);
    const sub = path.slice(base.length);
    if (sub.startsWith("/api/")) {
      // CSRF: state changes need the console's own header (forces a CORS preflight cross-site) and, when the browser
      // sends one, a same-origin Origin.
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (req.headers.get("x-cinder-console") !== "1") return json({ ok: false, code: "permission-denied", message: "missing x-cinder-console header" }, 403);
        const origin = req.headers.get("origin");
        if (origin && origin !== url.origin && new URL(origin).host !== req.headers.get("host")) {
          return json({ ok: false, code: "permission-denied", message: "cross-origin request refused" }, 403);
        }
      }
      try {
        return await api(req, sub.slice(4), url, info?.ip ?? "unknown");
      } catch (e) {
        if (e instanceof ApiError) return json({ ok: false, code: e.code, message: e.message }, e.status);
        onError(e);
        return json({ ok: false, code: "internal", message: "internal error (see the server log)" }, 500);
      }
    }
    return assets(sub, securityHeaders());
  };
}
