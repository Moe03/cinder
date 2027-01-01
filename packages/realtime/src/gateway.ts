// WebSocket gateway for browser clients (docs/PROTOCOL.md "Wire protocol").
//
// - Mount on an existing HTTP server: createGateway(opts).attach(server) handles upgrades on
//   `/docstore/ws` only and leaves other upgrade paths alone. startStandaloneGateway() runs
//   its own HTTP server (tests, local dev).
// - Auth: the first message must be `hello`; `authenticate(token)` is pluggable. No token =
//   anonymous session (uid null, policy decides per request); a rejected token closes with 4401.
//   `ready` carries `uid` (null when anonymous).
// - Every get / query / count / aggregate / write / sub goes through policy.check (read, list, write). There is no
//   default policy: createGateway() throws unless you pass one (see @cinderdb/policy).
// - Two kinds of request are refused by the gateway itself unless opted in, and then still judged by the policy:
//   collection-group queries (`allowCollectionGroupList`) and writes from signed-out sessions (`allowAnonymousWrites`).
// - Sessions survive a dropped socket for `sessionTtlMs`: subscriptions keep running and
//   their snapshots are buffered; a `hello` carrying the same `sessionId` and a `resume` map
//   `{subId: lastVersion}` replays what the client missed (version > lastVersion) and the
//   subscriptions continue without a new initial snapshot. Unknown or expired sessions get
//   `resumed: []` and the client re-subscribes (full initial snapshots).
// - Re-authentication: a session keeps its token and its expiry (`expiresAt` from authenticate, else the `exp`
//   claim). The client refreshes with {"t":"auth","token"}; a session whose token expired more than `authGraceMs`
//   ago is closed with 4401 (the client reconnects with a fresh token and resumes). Every `reauthIntervalMs` the
//   stored token is checked again (revocation) and every live subscription is re-checked against the policy.
// - Heartbeats: protocol pings every `heartbeatMs` (dead sockets are terminated) plus
//   app-level {"t":"ping"} -> {"t":"pong"} for browsers.
// - Backpressure: outgoing messages queue while the socket buffer is above `softBufferBytes`;
//   past `hardBufferBytes` the socket is closed with 1013 and the session dropped (the client
//   reconnects and resyncs). Per-connection limits on subscriptions and in-flight requests.

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { WebSocketServer, WebSocket } from "ws";
import type { Access, PolicyContext } from "@cinderdb/policy";
import { DOC_COLUMNS, engineForSchema, projectData, rowToRawDoc, runCount, runQuery, toWire } from "./engine";
import { realtimeNames } from "./changefeed";
import type { DocChange, QuerySpec, RealtimeEngine, WireDoc } from "./types";
import { DocstoreError } from "./types";
import { clientKeyFor, isLoopback } from "./client-ip";
import type { SubscriptionHub } from "./subscriptions";
import { queryBoundsError } from "./query-bounds";

export type WriteOp = (
  | { op: "set"; path: string; data: Record<string, unknown>; merge?: true | string[] }
  | { op: "update"; path: string; data: Record<string, unknown> }
  | { op: "delete"; path: string }
  | { op: "create"; path: string; data: Record<string, unknown> }
) & {
  /** Optimistic transaction check: version read by the client (0 = missing); mismatch aborts the commit. */
  ifVersion?: number;
};

/** Idempotency key of a client write: repeated (scope, key) pairs return the original result. */
export interface WriteMeta {
  key: string;
  /** uid when signed in, else "session:<id>". */
  scope: string;
}

/** What authenticate() returns: a policy context, optionally with the token's expiry (epoch ms). */
export type AuthResult = PolicyContext & { expiresAt?: number };

export interface GatewayStore {
  get(path: string): Promise<WireDoc | null>;
  query(spec: QuerySpec): Promise<{ docs: WireDoc[]; version: number }>;
  count(spec: QuerySpec): Promise<number>;
  /**
   * Optional: count / sum / average in one statement (core's compileAggregate). `total` is the number of documents
   * aggregated (after the field-existence filter sum and average imply), used for the gateway's count cap.
   * Without it the gateway answers `aggregate` requests that only count, and refuses sum / average.
   */
  aggregate?(spec: QuerySpec, aggs: AggregateSpec[]): Promise<{ result: Record<string, number | bigint | null>; total: number }>;
  /**
   * Applies all ops atomically (transform sentinels inside data). Throws errors with a Firestore `code`.
   * With `meta`, a repeated key must not be applied again (core records keys durably, see docs/PROTOCOL.md).
   */
  write(ops: WriteOp[], meta?: WriteMeta, expectVersions?: Record<string, number>): Promise<{ version: number }>;
}

/** One aggregation of an `aggregate` request (same shape as core's AggregateSpec). */
export interface AggregateSpec {
  alias: string;
  op: "count" | "sum" | "avg";
  field?: string;
}

export interface PolicyLike {
  check(ctx: PolicyContext, access: Access, pathOrSpec: string | QuerySpec, data?: unknown): Promise<boolean>;
  /**
   * Returns `data` (stored encoding) without the fields `ctx` must not see. The gateway calls it on
   * every document it sends (get, query, both listener kinds, and therefore the resume replay),
   * before any `select` projection. A throw fails the request or ends the subscription; data is
   * never sent unredacted. Policies built with @cinderdb/policy's createPolicy() always have it; a custom
   * policy without it hides nothing.
   */
  redact?(path: string, data: Record<string, unknown>, ctx: PolicyContext): Promise<Record<string, unknown>>;
  /**
   * Optional batch check (createPolicy() has it): ops on one document are judged together, and `reads` is filled
   * with the version of every document the check looked at. The gateway then commits only if none of those changed
   * (and re-checks on conflict). Without it, the gateway checks op by op and refuses two ops on one path.
   */
  checkWrites?(ctx: PolicyContext, ops: readonly WriteOp[], opts?: { reads?: Map<string, number> }): Promise<boolean>;
}

/**
 * Store backed by Postgres for reads and by core's DocStore for writes.
 * `commitWrites` is the atomic wire-op commit (DocStore.commitWireOps in @cinderdb/core).
 */
export function createPgGatewayStore(opts: {
  pool: Pool;
  engine: RealtimeEngine;
  commitWrites: (ops: WriteOp[], meta?: WriteMeta, expectVersions?: Record<string, number>) => Promise<{ version: number }>;
  /** Docstore schema to read (default public, the "(default)" database). Must match the hub's feed. */
  schema?: string;
}): GatewayStore {
  const { pool } = opts;
  const engine = engineForSchema(opts.engine, opts.schema);
  const table = realtimeNames(opts.schema).docs;
  return {
    async get(path) {
      const r = await pool.query(`select ${DOC_COLUMNS} from ${table} where path = $1 and not deleted`, [path]);
      return r.rows.length ? toWire(rowToRawDoc(r.rows[0])) : null;
    },
    async query(spec) {
      const c = await pool.connect();
      try {
        await c.query("begin isolation level repeatable read read only");
        const docs = await runQuery(engine, c, spec);
        const v = await c.query(`select coalesce(max(version), 0) as v from ${table}`);
        await c.query("commit");
        return { docs: docs.filter((d) => !d.deleted).map((d) => toWire(d, spec.select)), version: Number(v.rows[0].v) };
      } catch (e) {
        await c.query("rollback").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
    async count(spec) {
      return runCount(engine, pool, spec);
    },
    ...(engine.compileAggregate
      ? {
          async aggregate(spec: QuerySpec, aggs: AggregateSpec[]) {
            const c = engine.compileAggregate!(spec, aggs, { schema: opts.schema });
            const r = await pool.query(c.sql, c.params);
            return { result: c.decode(r.rows[0]), total: c.total(r.rows[0]) };
          },
        }
      : {}),
    write: (ops, meta, expectVersions) => opts.commitWrites(ops, meta, expectVersions),
  };
}

export interface GatewayOptions {
  hub: SubscriptionHub;
  store: GatewayStore;
  /**
   * Resolve a session token to a policy context; null means unauthenticated. Return `expiresAt` (epoch ms) for
   * tokens that expire; otherwise a numeric `exp` claim (seconds) is used. Never authenticate from cookies in `req`
   * unless `allowedOrigins` is set: any web page can open a socket to the gateway.
   */
  authenticate(token: string | undefined, req: IncomingMessage): Promise<AuthResult | null>;
  /**
   * A `hello` without a token (signed out) gets an anonymous session `{ uid: null, claims: {} }`
   * and the policy decides per request, as Firestore does. Default true. A token that is
   * present but rejected still closes with 4401.
   */
  allowAnonymous?: boolean;
  /**
   * Let browsers run collection-group queries (query, count, aggregate and listeners on `collectionGroup(...)`).
   * Default false: the gateway refuses them with permission-denied before asking the policy. When true, the policy
   * decides like any other `list` (with @cinderdb/policy, a rule needs a `listGroup` hook; see its README).
   */
  allowCollectionGroupList?: boolean;
  /**
   * Let signed-out sessions (uid null) write. Default false: the gateway refuses their writes with permission-denied
   * before asking the policy. When true, the policy decides (with @cinderdb/policy, also pass
   * `allowAnonymousWrites: true` to createPolicy, whose rules then see `r.v.uid === null`).
   */
  allowAnonymousWrites?: boolean;
  /**
   * Required. Decides every browser read, query and write; deny by default is your job.
   * Build one with createPolicy({ rules, data }) from @cinderdb/policy.
   */
  policy: PolicyLike;
  path?: string;
  maxSubsPerConnection?: number;
  maxInflightPerConnection?: number;
  maxOpsPerWrite?: number;
  maxMessageBytes?: number;
  heartbeatMs?: number;
  /**
   * Skip the protocol ping to a socket the client sent a message on within the last `heartbeatMs` (browser clients
   * send their own app-level ping): that traffic already proves the socket alive. Fewer frames per idle socket for
   * the TLS terminator to encrypt; a silent socket is still pinged and terminated as before. Default false.
   */
  skipPingWhenActive?: boolean;
  helloTimeoutMs?: number;
  sessionTtlMs?: number;
  maxParkedMessages?: number;
  /**
   * Firestore database id this gateway serves (its store and hub follow that database's schema). When set, a
   * `hello` naming another database is refused (4400) instead of being answered from the wrong schema. Unset:
   * the `db` field of `hello` is not checked (historical behaviour).
   */
  databaseId?: string;
  /**
   * Replay window kept per connected session (entries and bytes): snapshots sent on a link that
   * dies with them in flight are replayed on resume from here. A sub whose missed snapshots fell
   * out of the window is not resumed (the client re-subscribes and gets a fresh initial snapshot).
   */
  replayMaxEntries?: number;
  replayMaxBytes?: number;
  softBufferBytes?: number;
  hardBufferBytes?: number;
  onError?: (err: unknown) => void;
  /** Configuration warnings (default console.warn), e.g. every socket arriving from loopback without trustedProxies. */
  onWarning?: (message: string) => void;
  /**
   * Security audit hook: every permission-denied answer, every rejected token and every write (committed or failed),
   * with the session's uid and the request that opened the socket. Called synchronously after the outcome is known;
   * must not throw or block (a throw is swallowed). Never receives document data.
   */
  onAudit?: (event: GatewayAuditEvent) => void;
  /** How long after its token expired a session may stay open without sending a new one (default 60 s). */
  authGraceMs?: number;
  /** Re-run authenticate on the stored token and re-check live subscriptions this often (default 5 min; 0 = off). */
  reauthIntervalMs?: number;
  /**
   * Origins allowed to open a socket (exact `scheme://host[:port]`), or a predicate. Upgrades from other origins are
   * refused with 403; a request without an Origin header (not a browser) is allowed. Default: any origin.
   */
  allowedOrigins?: string[] | ((origin: string | undefined, req: IncomingMessage) => boolean);
  /** Open sockets per client (default 64). Clients are told apart by `clientKey`. */
  maxConnectionsPerClient?: number;
  /**
   * Who a socket belongs to, for the per-client cap. Default: the client address, through `trustedProxies`.
   * Return null to refuse the upgrade.
   */
  clientKey?: (req: IncomingMessage) => string | null;
  /**
   * Your own reverse proxies (IPs or CIDRs; default env CINDER_TRUSTED_PROXIES). When set, the client address is
   * the right-most X-Forwarded-For hop that is not one of them (loopback always counts as a proxy then), so one
   * proxy address is not one client for the socket cap. Unset: the socket address, X-Forwarded-For ignored.
   */
  trustedProxies?: string[];
  /** Requests waiting for an in-flight slot before new ones are refused with resource-exhausted (default 4 x maxInflight). */
  maxQueuedPerConnection?: number;
  /** Largest result a query, count window or listener may return (default 10,000 documents), and the largest offset; larger is refused. */
  maxQueryResults?: number;
  /** Largest `count` of a query without a limit (default 100,000); larger is refused with resource-exhausted. */
  maxCountResults?: number;
  /** Filters per query, counting every field filter in composite filters (default 100). */
  maxFilters?: number;
  /** Values in one in / not-in / array-contains-any filter (default 30). */
  maxFilterValues?: number;
  /** Messages per second per socket, averaged over a 2 s burst window (default 500); past it the socket is closed with 1008. */
  maxMessagesPerSecond?: number;
}

export interface GatewayAuditEvent {
  kind: "denied" | "write" | "write_failed" | "unauthenticated";
  /** read / list / write for denials; "write" for writes. */
  access?: Access | "write";
  uid: string | null;
  sessionId?: string;
  /** Document path, or the collection of a query. */
  paths: string[];
  ops?: Array<{ op: string; path: string }>;
  code?: string;
  req: IncomingMessage;
}

type Json = Record<string, unknown>;

interface Sub {
  id: string;
  /** What the sub was authorized for, re-checked when the session's context changes and periodically. */
  access?: Access;
  target?: string | QuerySpec;
  unsub: () => void;
  /** Snapshots are redacted asynchronously; this chain keeps them in order. */
  chain: Promise<void>;
}

/** A value with every "int" tag as a rounded number, for clients built before the tag. Copies only what changes. */
export function roundIntegers(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    v.forEach((x, i) => {
      const y = roundIntegers(x);
      if (y !== x) (out ??= [...v])[i] = y;
    });
    return out ?? v;
  }
  const o = v as Record<string, unknown>;
  if (typeof o.__t === "string") return o.__t === "int" ? Number(o.v) : v;
  let out: Record<string, unknown> | null = null;
  for (const k of Object.keys(o)) {
    const y = roundIntegers(o[k]);
    if (y !== o[k]) (out ??= { ...o })[k] = y;
  }
  return out ?? v;
}

interface Session {
  id: string;
  /** The client reads the "int" tag (`int64: true` in its hello). Others get those integers as rounded numbers. */
  int64: boolean;
  ctx: PolicyContext;
  /** Token the session was authenticated with (re-checked for revocation), undefined when anonymous. */
  token?: string;
  /** Token expiry, epoch ms (Infinity when it does not expire). */
  expiresAt: number;
  authTimer: ReturnType<typeof setTimeout> | null;
  reauthTimer: ReturnType<typeof setTimeout> | null;
  subs: Map<string, Sub>;
  conn: Conn | null;
  /** Non-snapshot replies produced while no socket is attached. */
  parked: { msg: Json }[];
  /** The connection whose resume is re-checking this session's subs (a later hello takes over). */
  resuming?: Conn | null;
  /**
   * Every snapshot sent or produced for this session, oldest first, bounded (see replayMax*).
   * A frame written to a socket that then dies is lost without the server knowing, so resume
   * replays from here (version > the client's resume version), not only what was produced
   * while parked.
   */
  log: { subId: string; version: number; str: string }[];
  logBytes: number;
  /** Per sub: highest version dropped from `log`; a resume below it cannot be replayed. */
  trimmed: Map<string, number>;
  parkTimer: ReturnType<typeof setTimeout> | null;
  dead: boolean;
  /** Writes from one client commit in the order they were sent. */
  writeChain: Promise<unknown>;
  /** Recent write keys of this session (in-flight and settled), for de-duplicating resends. */
  writeKeys: Map<string, { at: number; run: Promise<{ version: number }> }>;
}

const WRITE_KEY_TTL_MS = 10 * 60 * 1000;

/** JSON with sorted keys (claims comparison). */
function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(",")}}`;
}
const MAX_WRITE_KEYS = 2000;

function rememberWriteKey(s: Session, key: string, run: Promise<{ version: number }>) {
  const now = Date.now();
  s.writeKeys.set(key, { at: now, run });
  // Failed writes may be retried with the same key.
  run.catch(() => {
    if (s.writeKeys.get(key)?.run === run) s.writeKeys.delete(key);
  });
  if (s.writeKeys.size > MAX_WRITE_KEYS) {
    for (const [k, v] of s.writeKeys) {
      if (s.writeKeys.size <= MAX_WRITE_KEYS && now - v.at < WRITE_KEY_TTL_MS) break;
      s.writeKeys.delete(k);
    }
  }
}

interface Conn {
  ws: WebSocket;
  req: IncomingMessage;
  session: Session | null;
  alive: boolean;
  /** Last time a message arrived from the client (ms). */
  lastRecvAt: number;
  inflight: number;
  waiting: (() => void)[];
  outQueue: string[];
  outBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  closing: boolean;
  /** Messages received while hello is still being authenticated. */
  pre: Json[] | null;
  clientKey: string;
  /** Token bucket for the per-socket message rate. */
  tokens: number;
  tokensAt: number;
}

const READ_ONLY_CODES = new Set([
  "unimplemented",
  "permission-denied",
  "not-found",
  "already-exists",
  "failed-precondition",
  "invalid-argument",
  "resource-exhausted",
  "unauthenticated",
  "unavailable",
  "aborted",
  "out-of-range",
  "deadline-exceeded",
  "cancelled",
  "internal",
]);

function errCode(e: unknown): string {
  const c = (e as any)?.code;
  return typeof c === "string" && READ_ONLY_CODES.has(c) ? c : "internal";
}

function isDocPath(p: unknown): p is string {
  if (typeof p !== "string" || !p || p.startsWith("/") || p.endsWith("/")) return false;
  const parts = p.split("/");
  return parts.length % 2 === 0 && parts.every((s) => s.length > 0 && s !== "." && s !== "..");
}

function validSpec(s: any): s is QuerySpec {
  if (!s || typeof s !== "object") return false;
  if (typeof s.parent !== "string") return false;
  if (s.allDescendants ? typeof s.collectionId !== "string" : !s.parent || s.parent.split("/").length % 2 !== 1) return false;
  if (s.where != null && !Array.isArray(s.where)) return false;
  if (s.orderBy != null && !Array.isArray(s.orderBy)) return false;
  for (const k of ["limit", "limitToLast", "offset"]) if (s[k] != null && !(Number.isInteger(s[k]) && s[k] >= 0)) return false;
  return true;
}

/** Token expiry from authenticate's result: expiresAt (ms), else an `exp` claim (s), else never. */
function expiryOf(ctx: AuthResult): number {
  if (typeof ctx.expiresAt === "number" && Number.isFinite(ctx.expiresAt)) return ctx.expiresAt;
  const exp = (ctx.claims as { exp?: unknown } | undefined)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : Infinity;
}

/** The context policies see: without the gateway-only expiresAt. */
function policyCtx(ctx: AuthResult): PolicyContext {
  const { expiresAt: _e, ...rest } = ctx;
  return rest;
}

function normSpec(s: QuerySpec): QuerySpec {
  return { ...s, where: s.where ?? [], orderBy: s.orderBy ?? [] };
}

function rawToString(raw: unknown): string {
  if (Array.isArray(raw)) return raw.map(rawToString).join("");
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw));
  return String(raw);
}

export interface Gateway {
  readonly wss: WebSocketServer;
  attach(server: Server): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): Promise<void>;
  readonly stats: { connections: number; sessions: number; parkedSessions: number; subs: number };
}

export function createGateway(opts: GatewayOptions): Gateway {
  const policy = opts.policy;
  if (!policy || typeof policy.check !== "function") {
    throw new Error("cinder gateway: a `policy` with a check() method is required (see @cinderdb/policy createPolicy)");
  }
  const path = opts.path ?? "/docstore/ws";
  const maxSubs = opts.maxSubsPerConnection ?? 500;
  const maxInflight = opts.maxInflightPerConnection ?? 32;
  const maxOps = opts.maxOpsPerWrite ?? 500;
  const heartbeatMs = opts.heartbeatMs ?? 15000;
  const helloTimeoutMs = opts.helloTimeoutMs ?? 10000;
  const sessionTtlMs = opts.sessionTtlMs ?? 60000;
  const maxParked = opts.maxParkedMessages ?? 5000;
  const allowAnonymous = opts.allowAnonymous ?? true;
  const replayMaxEntries = opts.replayMaxEntries ?? 512;
  const replayMaxBytes = opts.replayMaxBytes ?? 512 << 10;
  const soft = opts.softBufferBytes ?? 1 << 20;
  const hard = opts.hardBufferBytes ?? 64 << 20; // several MAX_DOCUMENT_BYTES snapshots in flight
  const onError = opts.onError ?? ((e) => console.error("[docstore/gateway]", e));
  const authGraceMs = opts.authGraceMs ?? 60_000;
  const reauthIntervalMs = opts.reauthIntervalMs ?? 300_000;
  const maxConnsPerClient = opts.maxConnectionsPerClient ?? 64;
  const defaultKey = clientKeyFor(opts.trustedProxies);
  const clientKeyOf = opts.clientKey ?? defaultKey.key;
  // Without trusted proxies, a gateway behind a proxy sees every browser at the proxy's address and the
  // per-client cap becomes global: say so once when everything so far came from one loopback address.
  let loopbackOnly = 0;
  let proxyWarned = !!opts.clientKey || defaultKey.trusting;
  const noteAddress = (req: IncomingMessage) => {
    if (proxyWarned) return;
    if (!isLoopback(req.socket?.remoteAddress)) {
      proxyWarned = true;
      return;
    }
    if (++loopbackOnly >= Math.max(2, Math.ceil(maxConnsPerClient / 2))) {
      proxyWarned = true;
      (opts.onWarning ?? ((m: string) => console.warn(m)))(
        `[cinder/gateway] ${loopbackOnly} WebSocket connections, all from loopback: if this gateway runs behind a reverse proxy, ` +
          `set trustedProxies (or CINDER_TRUSTED_PROXIES) so the ${maxConnsPerClient}-socket cap applies per client, not to everyone`
      );
    }
  };
  const maxQueued = opts.maxQueuedPerConnection ?? maxInflight * 4;
  const maxResults = opts.maxQueryResults ?? 10_000;
  const maxCount = opts.maxCountResults ?? 100_000;
  const maxFilters = opts.maxFilters ?? 100;
  const maxFilterValues = opts.maxFilterValues ?? 30;
  const msgRate = opts.maxMessagesPerSecond ?? 500;
  const connsPerClient = new Map<string, number>();
  const checkSpec = (raw: unknown): { spec?: QuerySpec; error?: string } => {
    if (!validSpec(raw)) return { error: "invalid query" };
    const bounds = queryBoundsError(raw, { maxFilters, maxFilterValues, maxResults });
    if (bounds) return { error: bounds };
    return { spec: normSpec(raw) };
  };
  const checkAggs = (raw: unknown): { aggs?: AggregateSpec[]; error?: string } => {
    if (!Array.isArray(raw) || raw.length === 0) return { error: "aggs must be a non-empty array" };
    if (raw.length > 5) return { error: `The maximum number of aggregations allowed in an aggregation query is 5. Received: ${raw.length}` };
    const out: AggregateSpec[] = [];
    for (const a of raw) {
      if (!a || typeof a !== "object" || typeof a.alias !== "string" || !a.alias || a.alias.length > 1500) return { error: "invalid aggregation" };
      if (a.op === "count") out.push({ alias: a.alias, op: "count" });
      else if ((a.op === "sum" || a.op === "avg") && typeof a.field === "string" && a.field && a.field.length <= 1500) {
        out.push({ alias: a.alias, op: a.op, field: a.field });
      } else return { error: "invalid aggregation" };
    }
    return { aggs: out };
  };
  const tooMany = () => new DocstoreError("resource-exhausted" as any, `the query matches more than ${maxResults} documents; add a limit or a narrower filter`);
  const audit = (e: GatewayAuditEvent) => {
    if (!opts.onAudit) return;
    try {
      opts.onAudit(e);
    } catch {}
  };
  const specPath = (spec: unknown): string => {
    const sp = spec as { parent?: unknown; collectionId?: unknown; allDescendants?: unknown } | null;
    const parts = [sp?.parent, sp?.collectionId].filter((x) => typeof x === "string" && x);
    return (parts.join("/") || "?") + (sp?.allDescendants ? " (group)" : "");
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxMessageBytes ?? 32 << 20 }); // a write carrying one MAX_DOCUMENT_BYTES document
  const sessions = new Map<string, Session>();
  const conns = new Set<Conn>();
  const attached: Server[] = [];

  const skipPingWhenActive = opts.skipPingWhenActive ?? false;
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const c of conns) {
      if (skipPingWhenActive && now - c.lastRecvAt < heartbeatMs) {
        c.alive = true;
        continue;
      }
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {}
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  // ---------- outgoing ----------
  function rawSend(c: Conn, msg: Json): void {
    rawSendStr(c, JSON.stringify(msg));
  }

  function rawSendStr(c: Conn, str: string): void {
    if (c.closing || c.ws.readyState !== WebSocket.OPEN) return;
    if (c.outQueue.length || c.ws.bufferedAmount > soft) {
      c.outQueue.push(str);
      c.outBytes += str.length;
      if (c.outBytes + c.ws.bufferedAmount > hard) {
        c.closing = true;
        if (c.session) destroySession(c.session);
        c.ws.close(1013, "backpressure");
        return;
      }
      scheduleFlush(c);
      return;
    }
    c.ws.send(str);
  }

  function scheduleFlush(c: Conn): void {
    if (c.flushTimer) return;
    c.flushTimer = setTimeout(() => {
      c.flushTimer = null;
      while (c.outQueue.length && c.ws.bufferedAmount <= soft && c.ws.readyState === WebSocket.OPEN) {
        const s = c.outQueue.shift()!;
        c.outBytes -= s.length;
        c.ws.send(s);
      }
      if (c.outQueue.length) scheduleFlush(c);
    }, 10);
  }

  /**
   * Sends to the session's socket, or buffers while the session is parked. Snapshots (`meta`
   * with subId) always go to the replay log too.
   */
  function sessionSend(s: Session, msg: Json, meta?: { subId?: string; version?: number; initial?: boolean }): void {
    if (s.dead) return;
    if (meta?.subId != null) {
      const str = JSON.stringify(msg);
      s.log.push({ subId: meta.subId, version: Number(meta.version ?? 0), str });
      s.logBytes += str.length;
      if (s.conn) {
        rawSendStr(s.conn, str);
        trimLog(s, replayMaxEntries, replayMaxBytes);
      } else if (s.log.length + s.parked.length > maxParked) destroySession(s);
      return;
    }
    if (s.conn) {
      rawSend(s.conn, msg);
      return;
    }
    s.parked.push({ msg });
    if (s.log.length + s.parked.length > maxParked) destroySession(s);
  }

  function trimLog(s: Session, maxEntries: number, maxBytes: number): void {
    let n = 0;
    while (n < s.log.length && (s.log.length - n > maxEntries || s.logBytes > maxBytes)) {
      const e = s.log[n++];
      s.logBytes -= e.str.length;
      if (e.version > (s.trimmed.get(e.subId) ?? -1)) s.trimmed.set(e.subId, e.version);
    }
    if (n) s.log.splice(0, n);
  }

  /** A sub is gone (unsub, error, not resumed): forget its replay state. */
  function forgetSub(s: Session, id: string): void {
    s.trimmed.delete(id);
    if (!s.log.some((e) => e.subId === id)) return;
    s.log = s.log.filter((e) => {
      if (e.subId !== id) return true;
      s.logBytes -= e.str.length;
      return false;
    });
  }

  // ---------- sessions ----------
  function destroySession(s: Session): void {
    if (s.dead) return;
    s.dead = true;
    if (s.parkTimer) clearTimeout(s.parkTimer);
    if (s.authTimer) clearTimeout(s.authTimer);
    if (s.reauthTimer) clearTimeout(s.reauthTimer);
    for (const sub of s.subs.values()) sub.unsub();
    s.subs.clear();
    s.parked = [];
    s.log = [];
    s.logBytes = 0;
    s.trimmed.clear();
    sessions.delete(s.id);
  }

  function park(s: Session): void {
    s.conn = null;
    if (s.dead) return;
    s.parkTimer = setTimeout(() => destroySession(s), sessionTtlMs);
    s.parkTimer.unref?.();
  }

  // ---------- incoming ----------
  // ---------- re-authentication ----------
  /** Closes the session's socket as unauthenticated (the client reconnects with a fresh token). */
  function closeUnauthenticated(s: Session, message: string, drop: boolean): void {
    const c = s.conn;
    if (c) {
      audit({ kind: "unauthenticated", uid: s.ctx.uid, sessionId: s.id, paths: [], req: c.req });
      rawSend(c, { t: "error", code: "unauthenticated", message });
      c.ws.close(4401, "unauthenticated");
    }
    if (drop) destroySession(s);
  }

  /** (Re)arms the expiry and periodic re-auth timers for the session's current token. */
  function armAuth(s: Session): void {
    if (s.authTimer) clearTimeout(s.authTimer);
    s.authTimer = null;
    if (Number.isFinite(s.expiresAt)) {
      // Jitter spreads the reconnects of sessions whose tokens expire together.
      const at = s.expiresAt + authGraceMs + Math.random() * Math.min(10_000, authGraceMs / 2 + 1);
      const fire = () => {
        s.authTimer = null;
        if (s.dead) return;
        const left = at - Date.now();
        if (left > 1000) {
          s.authTimer = setTimeout(fire, Math.min(left, 2 ** 31 - 1));
          s.authTimer.unref?.();
          return;
        }
        // Kept for resume: hello authenticates again, and the subs are re-checked there.
        if (s.conn) closeUnauthenticated(s, "token expired", false);
      };
      // Ask the client for a fresh token at expiry, before the grace period runs out.
      const ask = s.expiresAt - Date.now();
      if (s.conn && ask > 0 && ask < 2 ** 31 - 1) {
        const t = setTimeout(() => {
          if (!s.dead && s.conn && s.expiresAt <= Date.now() + 1000) rawSend(s.conn, { t: "reauth" });
        }, ask);
        t.unref?.();
      }
      s.authTimer = setTimeout(fire, Math.max(0, Math.min(at - Date.now(), 2 ** 31 - 1)));
      s.authTimer.unref?.();
    }
    if (!s.reauthTimer && reauthIntervalMs > 0) scheduleReauth(s);
  }

  function scheduleReauth(s: Session): void {
    s.reauthTimer = setTimeout(() => {
      s.reauthTimer = null;
      if (s.dead) return;
      void periodicReauth(s)
        .catch(onError)
        .finally(() => {
          if (!s.dead && !s.reauthTimer) scheduleReauth(s);
        });
    }, reauthIntervalMs * (0.9 + Math.random() * 0.2));
    s.reauthTimer.unref?.();
  }

  async function periodicReauth(s: Session): Promise<void> {
    if (!s.conn) return; // parked: hello re-authenticates on resume
    if (s.token) {
      let r: AuthResult | null = null;
      try {
        r = await opts.authenticate(s.token, s.conn.req);
      } catch (e) {
        onError(e); // transient: keep the session, try again next round
        return;
      }
      if (s.dead) return;
      if (!r || r.uid !== s.ctx.uid) return closeUnauthenticated(s, "token revoked", true);
      updateCtx(s, r, s.token);
    }
    await recheckSubs(s);
  }

  /** Applies a fresh auth result; re-checks live subs when the claims changed. */
  function updateCtx(s: Session, r: AuthResult, token: string | undefined): void {
    const changed = stableJson(s.ctx.claims) !== stableJson(r.claims);
    s.ctx = policyCtx(r);
    s.token = token;
    s.expiresAt = expiryOf(r);
    armAuth(s);
    if (changed) void recheckSubs(s).catch(onError);
  }

  /** Drops every live subscription the session's current context may no longer read. */
  /** Subs the session's current context may no longer read. */
  async function deniedSubs(s: Session): Promise<Sub[]> {
    const subs = [...s.subs.values()].filter((x) => x.access && x.target !== undefined);
    const results = await Promise.allSettled(subs.map((x) => allowed(s, x.access!, x.target!)));
    return subs.filter((_, i) => results[i].status !== "fulfilled" || !(results[i] as PromiseFulfilledResult<boolean>).value);
  }

  async function recheckSubs(s: Session): Promise<void> {
    const subs = [...s.subs.values()].filter((x) => x.access && x.target !== undefined);
    const results = await Promise.all(subs.map((x) => allowed(s, x.access!, x.target!)));
    subs.forEach((sub, i) => {
      if (results[i] || s.dead || s.subs.get(sub.id) !== sub) return;
      s.subs.delete(sub.id);
      forgetSub(s, sub.id);
      sub.unsub();
      audit({ kind: "denied", access: sub.access, uid: s.ctx.uid, sessionId: s.id, paths: [typeof sub.target === "string" ? sub.target : specPath(sub.target)], req: s.conn?.req ?? ({ headers: {} } as IncomingMessage) });
      fail(s, sub.id, "permission-denied", "Missing or insufficient permissions.");
    });
  }

  /** {"t":"auth","token"}: a refreshed token for the same user. */
  async function onAuth(c: Conn, s: Session, m: Json): Promise<void> {
    const token = typeof m.token === "string" && m.token ? m.token : undefined;
    const reply = (x: Json) => rawSend(c, { t: "auth", ...(m.id !== undefined ? { id: m.id } : {}), ...x });
    if (!token) {
      if (s.ctx.uid === null) return reply({ ok: true, uid: null });
      return reply({ ok: false, code: "failed-precondition", message: "signing out needs a new connection" });
    }
    let r: AuthResult | null = null;
    try {
      r = await opts.authenticate(token, c.req);
    } catch (e) {
      onError(e);
      return reply({ ok: false, code: "unavailable", message: "could not verify the token" });
    }
    if (s.dead || c.session !== s) return;
    if (!r) return closeUnauthenticated(s, "token rejected", false);
    // Another user needs a new session (subs, write keys and replay belong to this one).
    if (r.uid !== s.ctx.uid) return reply({ ok: false, code: "failed-precondition", message: "a different user needs a new connection" });
    updateCtx(s, r, token);
    reply({ ok: true, uid: r.uid, ...(Number.isFinite(s.expiresAt) ? { expiresAt: s.expiresAt } : {}) });
  }

  async function onHello(c: Conn, m: Json): Promise<void> {
    if (c.helloTimer) clearTimeout(c.helloTimer);
    let ctx: AuthResult | null = null;
    const token = typeof m.token === "string" && m.token ? m.token : undefined;
    if (!token && allowAnonymous) ctx = { uid: null, claims: {} };
    else {
      try {
        ctx = await opts.authenticate(token, c.req);
      } catch (e) {
        onError(e);
      }
    }
    if (!ctx) {
      audit({ kind: "unauthenticated", uid: null, paths: [], req: c.req });
      rawSend(c, { t: "error", code: "unauthenticated" });
      c.ws.close(4401, "unauthenticated");
      return;
    }
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (expiryOf(ctx) + authGraceMs < Date.now()) {
      audit({ kind: "unauthenticated", uid: null, paths: [], req: c.req });
      rawSend(c, { t: "error", code: "unauthenticated", message: "token expired" });
      c.ws.close(4401, "unauthenticated");
      return;
    }
    const resume = (m.resume && typeof m.resume === "object" ? m.resume : {}) as Record<string, number>;
    const old = typeof m.sessionId === "string" ? sessions.get(m.sessionId) : undefined;
    if (old && !old.dead && old.ctx.uid === ctx.uid) {
      if (old.conn && old.conn !== c) {
        old.conn.session = null;
        old.conn.ws.close(4409, "session taken over");
      }
      if (old.parkTimer) clearTimeout(old.parkTimer);
      old.parkTimer = null;
      // Snapshots in the replay log were redacted for the old claims: with different claims
      // nothing is resumed (every sub is re-checked and re-sent under the new ones).
      const sameClaims = stableJson(old.ctx.claims) === stableJson(ctx.claims);
      old.ctx = policyCtx(ctx);
      old.token = token;
      old.expiresAt = expiryOf(ctx);
      for (const [id, sub] of old.subs) {
        const rv = Number(resume[id]);
        // Not resumable: unknown to the client, or snapshots after its version were trimmed.
        if (!sameClaims || !(id in resume) || !Number.isFinite(rv) || (old.trimmed.get(id) ?? -1) > rv) {
          sub.unsub();
          old.subs.delete(id);
          forgetSub(old, id);
        }
      }
      // Rules may depend on other documents (membership) that changed while the socket was away: re-check every
      // sub before anything buffered meanwhile is replayed. The session stays parked (snapshots keep buffering)
      // until then; a denied sub is not resumed and the client's re-subscribe gets permission-denied.
      old.conn = null;
      old.resuming = c;
      let denied: Sub[];
      try {
        denied = await deniedSubs(old);
      } catch (e) {
        onError(e);
        denied = [...old.subs.values()];
      }
      if (old.resuming !== c) {
        // A later hello for this session took over while this one was re-checking.
        c.ws.close(4409, "session taken over");
        return;
      }
      old.resuming = null;
      if (old.dead || c.ws.readyState !== WebSocket.OPEN || c.session) {
        if (!old.dead && !old.conn) park(old);
        return;
      }
      for (const sub of denied) {
        if (old.subs.get(sub.id) !== sub) continue;
        old.subs.delete(sub.id);
        forgetSub(old, sub.id);
        sub.unsub();
        audit({ kind: "denied", access: sub.access!, uid: old.ctx.uid, sessionId: old.id, paths: [typeof sub.target === "string" ? sub.target : specPath(sub.target)], req: c.req });
      }
      const parked = old.parked;
      old.parked = [];
      old.conn = c;
      c.session = old;
      rawSend(c, { t: "ready", sessionId: old.id, resumed: [...old.subs.keys()], uid: ctx.uid });
      queueMicrotask(() => drainPre(c));
      // Everything the client has not seen, whether produced while parked or lost in flight.
      for (const e of old.log) {
        if (old.subs.has(e.subId) && e.version > Number(resume[e.subId])) rawSendStr(c, e.str);
      }
      trimLog(old, replayMaxEntries, replayMaxBytes);
      for (const p of parked) rawSend(c, p.msg);
      armAuth(old);
      return;
    }
    const s: Session = { id: randomUUID(), int64: m.int64 === true, ctx: policyCtx(ctx), token, expiresAt: expiryOf(ctx), authTimer: null, reauthTimer: null, subs: new Map(), conn: c, parked: [], log: [], logBytes: 0, trimmed: new Map(), parkTimer: null, dead: false, writeChain: Promise.resolve(), writeKeys: new Map() };
    sessions.set(s.id, s);
    c.session = s;
    rawSend(c, { t: "ready", sessionId: s.id, resumed: [], uid: ctx.uid });
    armAuth(s);
    drainPre(c);
  }

  function drainPre(c: Conn): void {
    const pre = c.pre ?? [];
    c.pre = null;
    for (const m of pre) dispatchTo(c, m);
  }

  function dispatchTo(c: Conn, m: Json): void {
    const s = c.session;
    if (!s) return;
    if (m.t === "auth") {
      void onAuth(c, s, m).catch(onError);
      return;
    }
    if (c.inflight >= maxInflight && c.waiting.length >= maxQueued) {
      const id = m.id;
      if (typeof id === "string" || typeof id === "number") fail(s, id, "resource-exhausted", "too many requests in flight");
      return;
    }
    void withSlot(c, () => handle(c, s, m)).catch(onError);
  }

  async function withSlot(c: Conn, fn: () => Promise<void>): Promise<void> {
    if (c.inflight >= maxInflight) await new Promise<void>((r) => c.waiting.push(r));
    c.inflight++;
    try {
      await fn();
    } finally {
      c.inflight--;
      c.waiting.shift()?.();
    }
  }

  async function allowed(s: Session, access: Access, target: string | QuerySpec, data?: unknown): Promise<boolean> {
    if (access === "list" && typeof target === "object" && target !== null && (target as QuerySpec).allDescendants && !opts.allowCollectionGroupList) {
      return false;
    }
    if (access === "write" && s.ctx.uid == null && !opts.allowAnonymousWrites) return false;
    try {
      return await policy.check(s.ctx, access, target, data);
    } catch (e) {
      onError(e);
      return false;
    }
  }

  /** Policy verdict on a write batch, plus the document versions it depended on (when the policy reports them). */
  async function checkWriteBatch(s: Session, ops: WriteOp[]): Promise<{ denied?: string[]; expect?: Record<string, number> }> {
    if (s.ctx.uid == null && !opts.allowAnonymousWrites) return { denied: [...new Set(ops.map((o) => String(o.path)))] };
    if (typeof policy.checkWrites === "function") {
      const reads = new Map<string, number>();
      let ok = false;
      try {
        ok = await policy.checkWrites(s.ctx, ops, { reads });
      } catch (e) {
        onError(e);
      }
      if (!ok) return { denied: [...new Set(ops.map((o) => String(o.path)))] };
      return reads.size ? { expect: Object.fromEntries(reads) } : {};
    }
    // Op-by-op policies cannot judge two ops on one document together (each would see the stored state).
    if (new Set(ops.map((o) => o.path)).size !== ops.length) {
      throw new DocstoreError("invalid-argument" as any, "a write may change each document once with this policy");
    }
    const checks = await Promise.allSettled(ops.map((op) => allowed(s, "write", op.path, op)));
    const denied = ops.filter((_, i) => checks[i].status !== "fulfilled" || !(checks[i] as PromiseFulfilledResult<boolean>).value);
    return denied.length ? { denied: denied.map((o) => String(o.path)) } : {};
  }

  function fail(s: Session, id: unknown, code: string, message: string): void {
    sessionSend(s, { t: "res", id, ok: false, code, message });
  }

  async function handle(c: Conn, s: Session, m: Json): Promise<void> {
    const id = m.id;
    if (typeof id !== "string" && typeof id !== "number") {
      rawSend(c, { t: "error", code: "invalid-argument", message: "missing id" });
      return;
    }
    try {
      switch (m.t) {
        case "get": {
          if (!isDocPath(m.path)) return fail(s, id, "invalid-argument", "invalid document path");
          if (!(await allowed(s, "read", m.path))) {
            audit({ kind: "denied", access: "read", uid: s.ctx.uid, sessionId: s.id, paths: [m.path], req: c.req });
            return fail(s, id, "permission-denied", "Missing or insufficient permissions.");
          }
          const doc = await redactWire(s, await opts.store.get(m.path));
          return sessionSend(s, { t: "res", id, ok: true, doc });
        }
        case "query":
        case "count":
        case "aggregate": {
          const chk = checkSpec(m.spec);
          if (!chk.spec) return fail(s, id, "invalid-argument", chk.error!);
          const spec = chk.spec;
          let aggs: AggregateSpec[] = [];
          if (m.t === "aggregate") {
            const a = checkAggs(m.aggs);
            if (!a.aggs) return fail(s, id, "invalid-argument", a.error!);
            aggs = a.aggs;
          }
          // An aggregation is judged as the query ordered by every aggregated field: those are exactly the documents
          // it reads (sum and average skip documents without the field), and a secret field can never be summed.
          const listSpec = aggs.some((a) => a.field)
            ? { ...spec, orderBy: [...spec.orderBy, ...aggs.filter((a) => a.field).map((a) => ({ field: a.field!, dir: "asc" as const }))] }
            : spec;
          if (!(await allowed(s, "list", listSpec))) {
            audit({ kind: "denied", access: "list", uid: s.ctx.uid, sessionId: s.id, paths: [specPath(spec)], req: c.req });
            return fail(s, id, "permission-denied", "Missing or insufficient permissions.");
          }
          if (m.t === "aggregate") {
            const bounded = !!(spec.limit || spec.limitToLast);
            const run = bounded ? spec : { ...spec, limit: maxCount + 1 };
            let result: Record<string, number | bigint | null>;
            let total: number;
            if (opts.store.aggregate) ({ result, total } = await opts.store.aggregate(run, aggs));
            else if (aggs.every((a) => a.op === "count")) {
              total = await opts.store.count(run);
              result = Object.fromEntries(aggs.map((a) => [a.alias, total]));
            } else throw new DocstoreError("unimplemented" as any, "this server's store cannot compute sum() or average()");
            if (total > maxCount) throw new DocstoreError("resource-exhausted" as any, `the query aggregates more than ${maxCount} documents; add a narrower filter`);
            // NaN, the infinities and integers beyond 2^53 are not JSON numbers: they travel in the value encoding.
            const enc = (v: number | bigint | null) =>
              typeof v === "bigint" ? (s.int64 ? { __t: "int", v: String(v) } : Number(v)) : typeof v === "number" && !Number.isFinite(v) ? { __t: "num", v: String(v) } : v;
            const wire = Object.fromEntries(Object.entries(result).map(([k, v]) => [k, enc(v)]));
            return sessionSend(s, { t: "res", id, ok: true, result: wire });
          }
          if (m.t === "count") {
            // Counting walks every matching row: an unbounded count stops one past the cap and is refused above it.
            const bounded = !!(spec.limit || spec.limitToLast);
            const n = await opts.store.count(bounded ? spec : { ...spec, limit: maxCount + 1 });
            if (n > maxCount) throw new DocstoreError("resource-exhausted" as any, `the query counts more than ${maxCount} documents; add a narrower filter`);
            return sessionSend(s, { t: "res", id, ok: true, count: n });
          }
          // Full documents, so hidden() sees every field it needs; projected after redaction. One past the cap
          // tells an oversized result from one that fits.
          const capped = spec.limit == null && spec.limitToLast == null;
          const r = await opts.store.query({ ...spec, select: undefined, ...(capped ? { limit: maxResults + 1 } : {}) });
          if (r.docs.length > maxResults) throw tooMany();
          const docs = await Promise.all(r.docs.map((d) => redactWire(s, d, spec.select)));
          return sessionSend(s, { t: "res", id, ok: true, docs, version: r.version });
        }
        case "write": {
          const ops = m.ops as WriteOp[];
          if (!Array.isArray(ops) || !ops.length) return fail(s, id, "invalid-argument", "ops must be a non-empty array");
          if (ops.length > maxOps) return fail(s, id, "invalid-argument", `at most ${maxOps} ops per write`);
          for (const op of ops) {
            if (!op || !["set", "update", "delete", "create"].includes(op.op) || !isDocPath(op.path))
              return fail(s, id, "invalid-argument", "invalid write op");
            if (op.op !== "delete" && (typeof (op as any).data !== "object" || (op as any).data === null || Array.isArray((op as any).data)))
              return fail(s, id, "invalid-argument", "write data must be an object");
          }
          const opList = () => ops.map((o) => ({ op: String(o.op), path: String(o.path) }));
          const key = typeof m.key === "string" && m.key ? m.key.slice(0, 256) : undefined;
          if (key) {
            const prior = s.writeKeys.get(key);
            if (prior && Date.now() - prior.at < WRITE_KEY_TTL_MS) {
              const r = await prior.run;
              return sessionSend(s, { t: "res", id, ok: true, version: r.version });
            }
          }
          const meta = key ? { key, scope: s.ctx.uid ? `uid:${s.ctx.uid}` : `session:${s.id}` } : undefined;
          // Check, then commit bound to the versions the check read: a document the decision depended on that
          // changes in between aborts the commit, and the check runs again on the new state.
          const attempt = async (): Promise<{ version: number }> => {
            for (let tries = 0; ; tries++) {
              const verdict = await checkWriteBatch(s, ops);
              if (verdict.denied) {
                audit({ kind: "denied", access: "write", uid: s.ctx.uid, sessionId: s.id, paths: verdict.denied, ops: opList(), req: c.req });
                throw new DocstoreError("permission-denied" as any, "Missing or insufficient permissions.");
              }
              try {
                return await opts.store.write(ops, meta, verdict.expect);
              } catch (e) {
                if (errCode(e) !== "aborted" || !verdict.expect || tries >= 2) throw e;
              }
            }
          };
          const run = s.writeChain.then(attempt);
          s.writeChain = run.catch(() => {});
          if (key) rememberWriteKey(s, key, run);
          let r: { version: number };
          try {
            r = await run;
          } catch (e) {
            if (errCode(e) !== "permission-denied") {
              audit({ kind: "write_failed", access: "write", uid: s.ctx.uid, sessionId: s.id, paths: ops.map((o) => String(o.path)), ops: opList(), code: errCode(e), req: c.req });
            }
            throw e;
          }
          audit({ kind: "write", access: "write", uid: s.ctx.uid, sessionId: s.id, paths: ops.map((o) => String(o.path)), ops: opList(), req: c.req });
          return sessionSend(s, { t: "res", id, ok: true, version: r.version });
        }
        case "sub":
          return await subscribe(s, String(id), m);
        case "unsub": {
          const sub = s.subs.get(String(id));
          sub?.unsub();
          s.subs.delete(String(id));
          forgetSub(s, String(id));
          return;
        }
        default:
          return fail(s, id, "invalid-argument", `unknown message type ${String(m.t)}`);
      }
    } catch (e) {
      const code = errCode(e);
      if (code === "internal") onError(e);
      fail(s, id, code, code === "internal" ? "internal error" : (e as Error).message);
    }
  }

  /**
   * Removes the fields this session must not see, then applies the query's `select`. Every doc
   * sent to a browser goes through here.
   */
  async function redactWire(s: Session, w: WireDoc | null, select?: string[]): Promise<WireDoc | null> {
    if (!w) return w;
    let data = w.data as Record<string, unknown>;
    if (policy.redact && data && typeof data === "object") data = await policy.redact(w.path, data, s.ctx);
    if (select) data = projectData(data, select);
    if (!s.int64) data = roundIntegers(data) as Record<string, unknown>;
    return { ...w, data };
  }

  /** Builds (redacts) a snapshot off the hub's callback and sends it in hub order. */
  function inOrder(s: Session, sub: Sub, build: () => Promise<Json>, onErr: (e: unknown) => void): void {
    sub.chain = sub.chain.then(async () => {
      if (s.subs.get(sub.id) !== sub || s.dead) return;
      let msg: Json;
      try {
        msg = await build();
      } catch (e) {
        onErr(e);
        return;
      }
      if (s.subs.get(sub.id) !== sub || s.dead) return;
      sessionSend(s, msg, { subId: sub.id, version: Number(msg.version), initial: !!msg.initial });
    });
  }

  async function subscribe(s: Session, id: string, m: Json): Promise<void> {
    if (s.subs.has(id)) return fail(s, id, "invalid-argument", "subscription id already in use");
    if (s.subs.size >= maxSubs) return fail(s, id, "resource-exhausted", `at most ${maxSubs} subscriptions per connection`);
    // Reserve the slot before the async policy check so limits hold under bursts.
    const sub: Sub = { id, unsub: () => {}, chain: Promise.resolve() };
    s.subs.set(id, sub);
    const drop = (code: string, message: string) => {
      if (s.subs.get(id) === sub) {
        s.subs.delete(id);
        forgetSub(s, id);
      }
      sub.unsub();
      fail(s, id, code, message);
    };
    const onErr = (e: unknown) => {
      const code = errCode(e);
      if (code === "internal") onError(e);
      drop(code, code === "internal" ? "listener failed" : (e as Error).message);
    };
    if (m.kind === "doc") {
      if (!isDocPath(m.path)) return drop("invalid-argument", "invalid document path");
      const p = m.path;
      if (!(await allowed(s, "read", p))) {
        audit({ kind: "denied", access: "read", uid: s.ctx.uid, sessionId: s.id, paths: [p], req: s.conn?.req ?? ({ headers: {} } as IncomingMessage) });
        return drop("permission-denied", "Missing or insufficient permissions.");
      }
      if (s.subs.get(id) !== sub || s.dead) return;
      sub.access = "read";
      sub.target = p;
      sub.unsub = opts.hub.listenDoc(
        p,
        (e) => {
          const raw = e.doc ? toWire(e.doc) : null;
          const { version, initial, type } = e;
          inOrder(s, sub, async () => {
            const doc = await redactWire(s, raw);
            const changes: Json[] = [];
            if (initial) {
              if (doc) changes.push({ type: "added", doc, oldIndex: -1, newIndex: 0 });
            } else if (type === "removed") {
              changes.push({ type: "removed", doc: { path: p, data: {}, version }, oldIndex: 0, newIndex: -1 });
            } else if (doc) {
              changes.push({ type, doc, oldIndex: type === "added" ? -1 : 0, newIndex: 0 });
            }
            return { t: "snap", id, version, initial, doc, changes };
          }, onErr);
        },
        onErr
      );
      return;
    }
    if (m.kind === "query") {
      const chk = checkSpec(m.spec);
      if (!chk.spec) return drop("invalid-argument", chk.error!);
      const spec = chk.spec;
      if (!(await allowed(s, "list", spec))) {
        audit({ kind: "denied", access: "list", uid: s.ctx.uid, sessionId: s.id, paths: [specPath(spec)], req: s.conn?.req ?? ({ headers: {} } as IncomingMessage) });
        return drop("permission-denied", "Missing or insufficient permissions.");
      }
      if (s.subs.get(id) !== sub || s.dead) return;
      sub.access = "list";
      sub.target = spec;
      const bounded = spec.limit != null || spec.limitToLast != null;
      let size = 0;
      sub.unsub = opts.hub.listenQuery(
        spec,
        (e) => {
          if (!bounded) {
            for (const ch of e.changes as DocChange[]) size += ch.type === "added" ? 1 : ch.type === "removed" ? -1 : 0;
            if (size > maxResults) return onErr(tooMany());
          }
          const raw = e.changes.map((ch: DocChange) => ({ ch, doc: toWire(ch.doc) }));
          const { version, initial } = e;
          inOrder(s, sub, async () => {
            const docs = await Promise.all(raw.map((x) => redactWire(s, x.doc, spec.select)));
            const changes = raw.map((x, i) => ({ type: x.ch.type, doc: docs[i], oldIndex: x.ch.oldIndex, newIndex: x.ch.newIndex }));
            return { t: "snap", id, version, initial, changes };
          }, onErr);
        },
        onErr
      );
      return;
    }
    drop("invalid-argument", "kind must be doc or query");
  }

  function onConnection(ws: WebSocket, req: IncomingMessage): void {
    const c: Conn = {
      ws,
      req,
      session: null,
      alive: true,
      lastRecvAt: Date.now(),
      inflight: 0,
      waiting: [],
      outQueue: [],
      outBytes: 0,
      flushTimer: null,
      helloTimer: null,
      closing: false,
      pre: [],
      clientKey: (req as any).__cinderClientKey ?? clientKeyOf(req) ?? "?",
      tokens: msgRate * 2,
      tokensAt: Date.now(),
    };
    conns.add(c);
    const open = (connsPerClient.get(c.clientKey) ?? 0) + 1;
    connsPerClient.set(c.clientKey, open);
    // Upgrades that raced past the check in handleUpgrade.
    if (open > maxConnsPerClient) {
      c.closing = true;
      ws.close(1008, "too many connections");
    }
    c.helloTimer = setTimeout(() => {
      if (!c.session) ws.close(4408, "hello timeout");
    }, helloTimeoutMs);
    c.helloTimer.unref?.();
    let helloSeen = false;
    ws.on("pong", () => (c.alive = true));
    ws.on("message", (raw) => {
      c.alive = true;
      const now = Date.now();
      c.lastRecvAt = now;
      c.tokens = Math.min(msgRate * 2, c.tokens + ((now - c.tokensAt) * msgRate) / 1000);
      c.tokensAt = now;
      if (--c.tokens < 0) {
        if (!c.closing) {
          c.closing = true;
          ws.close(1008, "message rate limit");
        }
        return;
      }
      let m: Json;
      try {
        m = JSON.parse(rawToString(raw));
        if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("not an object");
      } catch {
        rawSend(c, { t: "error", code: "invalid-argument", message: "messages must be JSON objects" });
        return;
      }
      if (m.t === "ping") return rawSend(c, { t: "pong", ts: m.ts });
      if (!helloSeen) {
        if (m.t !== "hello") {
          rawSend(c, { t: "error", code: "unauthenticated", message: "first message must be hello" });
          ws.close(4401, "unauthenticated");
          return;
        }
        if (opts.databaseId && typeof m.db === "string" && m.db && m.db !== opts.databaseId) {
          rawSend(c, { t: "error", code: "failed-precondition", message: `this gateway serves database ${opts.databaseId}, not ${m.db}` });
          ws.close(4400, "wrong database");
          return;
        }
        helloSeen = true;
        void onHello(c, m).catch(onError);
        return;
      }
      if (c.pre) {
        if (c.pre.length >= maxInflight * 4) {
          rawSend(c, { t: "error", code: "resource-exhausted", message: "too many messages before ready" });
          ws.close(1008, "too many messages before ready");
          return;
        }
        c.pre.push(m);
        return;
      }
      dispatch(m);
    });
    const dispatch = (m: Json) => dispatchTo(c, m);
    ws.on("close", () => {
      conns.delete(c);
      const left = (connsPerClient.get(c.clientKey) ?? 1) - 1;
      if (left > 0) connsPerClient.set(c.clientKey, left);
      else connsPerClient.delete(c.clientKey);
      if (c.helloTimer) clearTimeout(c.helloTimer);
      if (c.flushTimer) clearTimeout(c.flushTimer);
      const s = c.session;
      c.session = null;
      if (s && s.conn === c) park(s);
    });
    ws.on("error", (e) => onError(e));
  }

  wss.on("connection", onConnection);

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== path) return false;
    const refuse = (status: number, text: string) => {
      try {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {}
      socket.destroy();
      return true;
    };
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const ao = opts.allowedOrigins;
    if (ao && origin !== undefined && !(typeof ao === "function" ? ao(origin, req) : ao.includes(origin))) return refuse(403, "Forbidden");
    const key = clientKeyOf(req);
    // No client address (a malformed X-Forwarded-For past your proxies): refused, never one bucket for everyone.
    if (key == null) return refuse(400, "Bad Request");
    noteAddress(req);
    if ((connsPerClient.get(key) ?? 0) >= maxConnsPerClient) return refuse(429, "Too Many Requests");
    (req as any).__cinderClientKey = key;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    return true;
  }

  const upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    handleUpgrade(req, socket, head);
  };

  return {
    wss,
    handleUpgrade,
    attach(server: Server) {
      server.on("upgrade", upgradeListener);
      attached.push(server);
    },
    async close() {
      clearInterval(heartbeat);
      for (const s of attached) s.off("upgrade", upgradeListener);
      for (const c of conns) c.ws.terminate();
      for (const s of [...sessions.values()]) destroySession(s);
      await new Promise<void>((r) => wss.close(() => r()));
    },
    get stats() {
      let subs = 0;
      let parkedSessions = 0;
      for (const s of sessions.values()) {
        subs += s.subs.size;
        if (!s.conn) parkedSessions++;
      }
      return { connections: conns.size, sessions: sessions.size, parkedSessions, subs };
    },
  };
}

/** Runs the gateway on its own HTTP server. Port 0 picks a free port. */
export async function startStandaloneGateway(
  opts: GatewayOptions & { port?: number; host?: string }
): Promise<{ url: string; port: number; gateway: Gateway; close(): Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const gateway = createGateway(opts);
  gateway.attach(server);
  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => r()));
  const port = (server.address() as any).port as number;
  return {
    url: `ws://${opts.host ?? "127.0.0.1"}:${port}${opts.path ?? "/docstore/ws"}`,
    port,
    gateway,
    async close() {
      await gateway.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export { DocstoreError };
