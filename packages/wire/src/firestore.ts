// google.firestore.v1.Firestore implemented on cinder (proto3 JSON in, proto3 JSON out). Both transports (gRPC in
// grpc.ts, REST v1 in rest.ts) call into this service, so their behaviour is identical.
//
// Security model, the same as the WebSocket gateway (packages/realtime/src/gateway.ts):
// - A caller presenting one of `adminTokens` is a trusted server (firebase-admin, Google Cloud client libraries):
//   no policy, no result caps, like @cinderdb/admin.
// - Everyone else is an end user: the bearer token goes through `authenticate`; no token is an anonymous caller
//   (uid null) when `allowAnonymous` is on. Every read, query, aggregation, listener and write is judged by `policy`,
//   documents are passed through `policy.redact`, and the gateway's flags and limits apply
//   (`allowCollectionGroupList`, `allowAnonymousWrites`, result caps, filter limits). There is no default policy.

import { randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DOUBLE_SUMS, DocStore, LOCK_WAIT_MS, Transaction, comparePaths, compareUtf8, lockWaitFor, nameKeyExpr, schemaForDatabaseId, type DocRecord, type QuerySpec, type TimeValue } from "@cinderdb/core";
import type { Access, PolicyContext } from "@cinderdb/policy";
import type { SubscriptionHub } from "@cinderdb/realtime";
import { queryBoundsError } from "@cinderdb/realtime/query-bounds";
import { WireError, codeOf } from "./errors";
import { translateAggregations, translateQuery, type AggregationSpec, type TranslatedQuery } from "./query";
import { formatRfc3339 } from "./proto";
import {
  databaseName,
  docPathOf,
  documentName,
  maskData,
  parentPathOf,
  parseName,
  toDocument,
  toValue,
  type DbRef,
  type JsonValue,
} from "./values";
import { trustedAccountKeys, verifyServiceAccountToken, type TrustedServiceAccount } from "./service-accounts";
import { applyPlanned, commitPlanned, planWrites, policyOps, policyView, type CommitOutcome, type PlannedWrite } from "./writes";

export type AuthResult = PolicyContext & { expiresAt?: number };

/** What `authenticate` sees about the request (headers are lower-cased gRPC metadata or HTTP headers). */
export interface WireRequestInfo {
  headers: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
  transport: "grpc" | "rest" | "webchannel";
}

/** Same contract as the gateway's PolicyLike (see @cinderdb/realtime). */
export interface PolicyLike {
  check(ctx: PolicyContext, access: Access, pathOrSpec: string | QuerySpec, data?: unknown): Promise<boolean>;
  redact?(path: string, data: Record<string, unknown>, ctx: PolicyContext): Promise<Record<string, unknown>>;
  checkWrites?(ctx: PolicyContext, ops: readonly any[], opts?: { reads?: Map<string, number> }): Promise<boolean>;
}

export interface WireAuditEvent {
  kind: "denied" | "write" | "write_failed" | "unauthenticated";
  access?: Access | "write";
  uid: string | null;
  paths: string[];
  ops?: Array<{ op: string; path: string }>;
  code?: string;
  transport: "grpc" | "rest" | "webchannel";
  remoteAddress?: string;
}

export interface FirestoreServiceOptions {
  pool: Pool;
  /** Firestore database ids mapped to Postgres schemas. Default { "(default)": "public" }. */
  databases?: Record<string, string>;
  /** When set, requests naming another project are refused (NOT_FOUND). Default: any project id is accepted. */
  projectId?: string;
  /**
   * Live listeners (Listen): `hub` serves database `databaseId` (default "(default)"), `hubs` any other database id
   * (each fed by the change feed of its own schema). Without a hub, Listen is UNIMPLEMENTED.
   */
  realtime?: { hub: SubscriptionHub; databaseId?: string; hubs?: Record<string, SubscriptionHub> };
  /** Required: decides every end-user read, query and write (see @cinderdb/policy). */
  policy: PolicyLike;
  /** Required: an end user's bearer token to a policy context (null rejects it with UNAUTHENTICATED). */
  authenticate(token: string, req: WireRequestInfo): Promise<AuthResult | null>;
  /**
   * Bearer tokens that identify trusted servers (no policy). Each should be a long random secret. The Firestore
   * emulator's convention, `owner` (what firebase-admin sends when FIRESTORE_EMULATOR_HOST is set), is accepted only
   * when you list it here: do that for local development only.
   */
  adminTokens?: string[];
  /**
   * Service accounts trusted as servers (no policy): Google's server libraries with these credentials sign their own
   * access tokens (self-signed JWTs), which are verified against the listed public keys. This is how unmodified
   * firebase-admin and @google-cloud/firestore connect with their normal credentials, over gRPC or REST, without an
   * admin token header. See service-accounts.ts.
   */
  trustedServiceAccounts?: TrustedServiceAccount[];
  /** Callers without a token are anonymous (uid null) and judged by the policy. Default true. */
  allowAnonymous?: boolean;
  allowCollectionGroupList?: boolean;
  allowAnonymousWrites?: boolean;
  maxQueryResults?: number;
  maxCountResults?: number;
  maxFilters?: number;
  maxFilterValues?: number;
  maxWritesPerCommit?: number;
  /** A transaction left unused this long is rolled back (default 60 s); none lives longer than transactionMaxMs (270 s). */
  transactionIdleMs?: number;
  transactionMaxMs?: number;
  /**
   * How long a read in a trusted server's transaction waits for another transaction's lock before it reads without
   * one, and the commit checks what was read instead (default 2 s, twice as long on each retry; 0 = wait for ever).
   */
  transactionLockWaitMs?: number;
  /** Pinned-connection (trusted server) transactions open at once (default 32). */
  maxServerTransactions?: number;
  /** How long after expiry a token keeps a stream open (default 60 s); streams then end with UNAUTHENTICATED. */
  authGraceMs?: number;
  /** Listen streams re-authenticate and re-check their targets this often (default 5 min, 0 = off). */
  reauthIntervalMs?: number;
  onAudit?: (e: WireAuditEvent) => void;
  onError?: (e: unknown) => void;
}

export type Caller =
  | { admin: true; owner: string; uid: null; info: WireRequestInfo }
  | { admin: false; owner: string; uid: string | null; ctx: PolicyContext; token?: string; expiresAt: number; info: WireRequestInfo };

interface DbHandle {
  ref: DbRef;
  store: DocStore;
}

type TxState =
  | { kind: "pg"; id: string; owner: string; db: DbHandle; client: PoolClient; tx: Transaction; readOnly: boolean; created: number; used: number; timer: ReturnType<typeof setTimeout> | null; closed: boolean; committing: Promise<unknown> | null }
  | { kind: "opt"; id: string; owner: string; db: DbHandle; readOnly: boolean; reads: Map<string, number>; created: number; used: number; timer: ReturnType<typeof setTimeout> | null; closed: boolean };

/** Random bytes in a transaction id. */
const ID_BYTES = 16;

/** Firestore's words: Google's server libraries run a transaction again only when they find "transaction has expired". */
const TX_GONE = "The referenced transaction has expired or is no longer valid.";

const DENIED = "Missing or insufficient permissions.";

function invalid(msg: string): never {
  throw new WireError("invalid-argument", msg);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function nowTs(): TimeValue {
  const ms = Date.now();
  return { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 };
}

export function rfcOf(t: TimeValue): string {
  return formatRfc3339({ seconds: t.seconds, nanos: t.nanos });
}

function expiryOf(r: AuthResult): number {
  if (typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt)) return r.expiresAt;
  const exp = (r.claims as { exp?: unknown } | undefined)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : Infinity;
}

function policyCtx(r: AuthResult): PolicyContext {
  const { expiresAt: _e, ...rest } = r;
  return rest;
}

function specPath(spec: QuerySpec): string {
  const s = spec as any;
  return [s.parent, s.allDescendants ? s.collectionId : ""].filter(Boolean).join("/") + (s.allDescendants ? " (group)" : "");
}

export class FirestoreService {
  readonly opts: FirestoreServiceOptions;
  private readonly dbs = new Map<string, DbHandle>();
  private readonly txs = new Map<string, TxState>();
  readonly realtimeDb: string;
  /** Database id to the hub serving its Listen streams. */
  readonly hubs = new Map<string, SubscriptionHub>();
  readonly maxResults: number;
  private readonly maxCount: number;
  private readonly maxFilters: number;
  private readonly maxValues: number;
  private readonly maxWrites: number;
  private readonly txIdle: number;
  private readonly txMax: number;
  private readonly txLockWait: number;
  private readonly maxPinned: number;
  readonly authGraceMs: number;
  readonly reauthIntervalMs: number;
  private closed = false;
  private readonly serviceAccounts: Map<string, KeyObject>;

  constructor(opts: FirestoreServiceOptions) {
    if (!opts.policy || typeof opts.policy.check !== "function") {
      throw new Error("cinder wire: a `policy` with a check() method is required (see @cinderdb/policy createPolicy)");
    }
    if (typeof opts.authenticate !== "function") throw new Error("cinder wire: `authenticate` is required");
    for (const t of opts.adminTokens ?? []) if (typeof t !== "string" || !t) throw new Error("cinder wire: adminTokens must be non-empty strings");
    if (opts.adminTokens?.includes("owner") && process.env.NODE_ENV === "production") {
      throw new Error('cinder wire: the admin token "owner" is no secret (every emulator client sends it) and is refused with NODE_ENV=production');
    }
    this.opts = opts;
    this.serviceAccounts = trustedAccountKeys(opts.trustedServiceAccounts);
    const databases = opts.databases && Object.keys(opts.databases).length ? opts.databases : { "(default)": schemaForDatabaseId("(default)") };
    for (const [id, schema] of Object.entries(databases)) this.dbs.set(id, { ref: { projectId: "", databaseId: id }, store: new DocStore(opts.pool, { schema }) });
    this.realtimeDb = opts.realtime?.databaseId ?? "(default)";
    if (opts.realtime) {
      this.hubs.set(this.realtimeDb, opts.realtime.hub);
      for (const [id, hub] of Object.entries(opts.realtime.hubs ?? {})) if (id !== this.realtimeDb) this.hubs.set(id, hub);
    }
    this.maxResults = opts.maxQueryResults ?? 10_000;
    this.maxCount = opts.maxCountResults ?? 100_000;
    this.maxFilters = opts.maxFilters ?? 100;
    this.maxValues = opts.maxFilterValues ?? 30;
    this.maxWrites = opts.maxWritesPerCommit ?? 500;
    this.txIdle = opts.transactionIdleMs ?? 60_000;
    this.txMax = opts.transactionMaxMs ?? 270_000;
    this.txLockWait = opts.transactionLockWaitMs ?? LOCK_WAIT_MS;
    this.maxPinned = opts.maxServerTransactions ?? 32;
    this.authGraceMs = opts.authGraceMs ?? 60_000;
    this.reauthIntervalMs = opts.reauthIntervalMs ?? 300_000;
  }

  onError(e: unknown): void {
    (this.opts.onError ?? ((x) => console.error("[cinder/wire]", x)))(e);
  }

  audit(e: WireAuditEvent): void {
    if (!this.opts.onAudit) return;
    try {
      this.opts.onAudit(e);
    } catch {}
  }

  // ---------- callers ----------

  async caller(info: WireRequestInfo): Promise<Caller> {
    const raw = info.headers["authorization"];
    const h = Array.isArray(raw) ? raw[0] : raw;
    const m = typeof h === "string" ? /^Bearer\s+(.+)$/i.exec(h.trim()) : null;
    const token = m ? m[1].trim() : undefined;
    if (token && (this.opts.adminTokens ?? []).some((t) => safeEqual(t, token))) return { admin: true, owner: "admin", uid: null, info };
    if (token && this.serviceAccounts.size) {
      const host = info.headers[":authority"] ?? info.headers["host"];
      if (verifyServiceAccountToken(token, this.serviceAccounts, Array.isArray(host) ? host[0] : host)) return { admin: true, owner: "admin", uid: null, info };
    }
    if (!token) {
      if (this.opts.allowAnonymous === false) {
        this.audit({ kind: "unauthenticated", uid: null, paths: [], transport: info.transport, remoteAddress: info.remoteAddress });
        throw new WireError("unauthenticated", "Missing authentication token.");
      }
      return { admin: false, owner: "anon", uid: null, ctx: { uid: null, claims: {} }, expiresAt: Infinity, info };
    }
    let r: AuthResult | null;
    try {
      r = await this.opts.authenticate(token, info);
    } catch (e) {
      this.onError(e);
      throw new WireError("unavailable", "could not verify the authentication token");
    }
    const exp = r ? expiryOf(r) : 0;
    if (!r || exp + this.authGraceMs < Date.now()) {
      this.audit({ kind: "unauthenticated", uid: null, paths: [], transport: info.transport, remoteAddress: info.remoteAddress });
      throw new WireError("unauthenticated", "Request had invalid authentication credentials.");
    }
    return { admin: false, owner: r.uid ? `uid:${r.uid}` : "anon", uid: r.uid, ctx: policyCtx(r), token, expiresAt: exp, info };
  }

  async allowed(c: Caller, access: Access, target: string | QuerySpec, data?: unknown): Promise<boolean> {
    if (c.admin) return true;
    if (access === "list" && typeof target === "object" && (target as any).allDescendants && !this.opts.allowCollectionGroupList) return false;
    if (access === "write" && c.ctx.uid == null && !this.opts.allowAnonymousWrites) return false;
    try {
      return await this.opts.policy.check(c.ctx, access, target, data);
    } catch (e) {
      this.onError(e);
      return false;
    }
  }

  async require(c: Caller, access: Access, target: string | QuerySpec): Promise<void> {
    if (await this.allowed(c, access, target)) return;
    this.audit({ kind: "denied", access, uid: c.uid, paths: [typeof target === "string" ? target : specPath(target)], transport: c.info.transport, remoteAddress: c.info.remoteAddress });
    throw new WireError("permission-denied", DENIED);
  }

  /** Stored data a caller may see (policy.redact for end users). */
  async visible(c: Caller, path: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (c.admin || !this.opts.policy.redact) return data;
    return this.opts.policy.redact(path, data, c.ctx);
  }

  /** A record as the Firestore Document the caller may see, optionally masked to field paths. */
  async documentFor(c: Caller, db: DbHandle, rec: { path: string; data: Record<string, unknown>; createTime: any; updateTime: any }, mask?: string[]): Promise<JsonValue> {
    let data = await this.visible(c, rec.path, rec.data as Record<string, unknown>);
    if (mask) data = maskData(data, mask);
    return toDocument({ ...rec, data }, db.ref);
  }

  // ---------- databases ----------

  /** Resolves `projects/{p}/databases/{d}[/documents/...]`. */
  database(name: unknown): DbHandle {
    const s = typeof name === "string" ? name : "";
    const m = /^projects\/([^/]+)\/databases\/([^/]+)(?:\/|$)/.exec(s);
    if (!m) invalid(`Invalid resource name ${JSON.stringify(name)}`);
    const [, projectId, databaseId] = m;
    if (this.opts.projectId && projectId !== this.opts.projectId) throw new WireError("not-found", `Project ${projectId} is not served here`);
    const h = this.dbs.get(databaseId);
    if (!h) throw new WireError("not-found", `The database ${databaseId} does not exist for project ${projectId}`);
    return { ref: { projectId, databaseId }, store: h.store };
  }

  private checkSpecFor(c: Caller, spec: QuerySpec): void {
    if (c.admin) return;
    // Kindless queries span every collection, which no rule can grant: trusted servers only.
    if ((spec as any).allDescendants && !(spec as any).collectionId) throw new WireError("permission-denied", "Missing or insufficient permissions.");
    const e = queryBoundsError(spec, { maxFilters: this.maxFilters, maxFilterValues: this.maxValues, maxResults: this.maxResults });
    if (e) invalid(e);
  }

  // ---------- transactions ----------

  private touch(t: TxState): void {
    t.used = Date.now();
    if (t.timer) clearTimeout(t.timer);
    const left = Math.min(this.txIdle, t.created + this.txMax - Date.now());
    t.timer = setTimeout(() => void this.endTx(t, false).catch((e) => this.onError(e)), Math.max(0, left));
    t.timer.unref?.();
  }

  /**
   * Ends a transaction and gives its connection back, once nothing uses it any more. A timer, a shutdown or a retry
   * may ask while a commit runs: a rollback between that commit's statements would keep only the later ones.
   */
  private async endTx(t: TxState, commit: boolean, committer = false): Promise<void> {
    if (!committer && t.kind === "pg" && t.committing) await t.committing.catch(() => {});
    if (t.closed) return;
    t.closed = true;
    this.txs.delete(t.id);
    if (t.timer) clearTimeout(t.timer);
    if (t.kind !== "pg") return;
    let broken = false;
    await t.tx._end();
    try {
      await t.client.query(commit ? "commit" : "rollback");
    } catch (e) {
      broken = true;
      if (commit) throw e;
    } finally {
      t.client.release(broken || undefined);
    }
  }

  async beginTransaction(c: Caller, db: DbHandle, options: any): Promise<TxState> {
    if (this.closed) throw new WireError("unavailable", "server shutting down");
    const readOnly = !!options?.readOnly;
    if (options?.readOnly?.readTime !== undefined) {
      throw new WireError("failed-precondition", "cinder does not keep old document versions: readTime is not supported");
    }
    const prior = options?.readWrite?.retryTransaction;
    if (prior) {
      const old = this.txs.get(String(prior));
      if (old && old.owner === c.owner) await this.endTx(old, false);
    }
    // The last byte counts the attempts: the client names the failed transaction when it retries, maybe on another process.
    const attempt = prior ? Math.min(255, (Buffer.from(String(prior), "base64")[ID_BYTES] ?? 0) + 1) : 0;
    const id = Buffer.concat([randomBytes(ID_BYTES), Buffer.from([attempt])]).toString("base64");
    const now = Date.now();
    let t: TxState;
    if (c.admin) {
      if ([...this.txs.values()].filter((x) => x.kind === "pg").length >= this.maxPinned) {
        throw new WireError("resource-exhausted", `too many open transactions (at most ${this.maxPinned})`);
      }
      const client = await this.opts.pool.connect();
      const tx = new Transaction(db.store, client, readOnly, lockWaitFor(attempt, this.txLockWait));
      try {
        await tx._begin();
      } catch (e) {
        client.release(true);
        throw e;
      }
      if (this.closed) {
        // Shut down while this waited for a connection: close() has not seen it, and would wait for its idle timer.
        client.release(true);
        throw new WireError("unavailable", "server shutting down");
      }
      t = { kind: "pg", id, owner: c.owner, db, client, tx, readOnly, created: now, used: now, timer: null, closed: false, committing: null };
    } else {
      t = { kind: "opt", id, owner: c.owner, db, readOnly, reads: new Map(), created: now, used: now, timer: null, closed: false };
    }
    this.txs.set(id, t);
    this.touch(t);
    return t;
  }

  tx(c: Caller, db: DbHandle, id: unknown): TxState {
    const t = typeof id === "string" ? this.txs.get(id) : undefined;
    if (!t || t.closed || (t.kind === "pg" && t.committing) || t.owner !== c.owner || t.db.ref.databaseId !== db.ref.databaseId) {
      throw new WireError("invalid-argument", TX_GONE);
    }
    this.touch(t);
    return t;
  }

  /** The transaction a read runs in: an existing one, a new one (newTransaction), or none. */
  private async readTx(c: Caller, db: DbHandle, req: any): Promise<{ t: TxState | null; fresh: boolean }> {
    if (req.readTime !== undefined) throw new WireError("failed-precondition", "cinder does not keep old document versions: readTime is not supported");
    if (req.transaction !== undefined && req.newTransaction !== undefined) invalid("transaction and newTransaction are mutually exclusive");
    if (req.transaction !== undefined) return { t: this.tx(c, db, req.transaction), fresh: false };
    if (req.newTransaction !== undefined) return { t: await this.beginTransaction(c, db, req.newTransaction), fresh: true };
    return { t: null, fresh: false };
  }

  private async getDocs(c: Caller, db: DbHandle, t: TxState | null, paths: string[]): Promise<(DocRecord | null)[]> {
    if (t?.kind === "pg") return t.tx.getAll(paths);
    const docs = await db.store.getAll(paths);
    if (t?.kind === "opt") paths.forEach((p, i) => t.reads.set(p, docs[i]?.version ?? 0));
    return docs;
  }

  // ---------- reads ----------

  async getDocument(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.name);
    const path = docPathOf(db.ref, req.name);
    const { t } = await this.readTx(c, db, req);
    await this.require(c, "read", path);
    const [doc] = await this.getDocs(c, db, t, [path]);
    if (!doc) throw new WireError("not-found", `Document "${documentName(db.ref, path)}" not found.`);
    return this.documentFor(c, db, doc, req.mask ? (req.mask.fieldPaths ?? []) : undefined);
  }

  async batchGetDocuments(c: Caller, req: any, send: (r: any) => void): Promise<void> {
    const db = this.database(req.database);
    const names: string[] = Array.isArray(req.documents) ? req.documents : [];
    const paths = names.map((n) => docPathOf(db.ref, n));
    const { t, fresh } = await this.readTx(c, db, req);
    if (!c.admin) {
      const verdicts = await Promise.all([...new Set(paths)].map(async (p) => [p, await this.allowed(c, "read", p)] as const));
      const denied = verdicts.filter(([, ok]) => !ok).map(([p]) => p);
      if (denied.length) {
        this.audit({ kind: "denied", access: "read", uid: c.uid, paths: denied, transport: c.info.transport, remoteAddress: c.info.remoteAddress });
        throw new WireError("permission-denied", DENIED);
      }
    }
    const docs = paths.length ? await this.getDocs(c, db, t, paths) : [];
    const readTime = rfcOf(nowTs());
    const mask = req.mask ? (req.mask.fieldPaths ?? []) : undefined;
    if (fresh && t) send({ transaction: t.id, readTime });
    for (let i = 0; i < paths.length; i++) {
      const d = docs[i];
      if (d) send({ found: await this.documentFor(c, db, d, mask), readTime });
      else send({ missing: names[i], readTime });
    }
  }

  private queryParent(db: DbHandle, parent: unknown): string {
    return parentPathOf(db.ref, parent);
  }

  async runQuery(c: Caller, req: any, send: (r: any) => void): Promise<void> {
    const db = this.database(req.parent);
    const parent = this.queryParent(db, req.parent);
    if (!req.structuredQuery) invalid("structuredQuery is required");
    const q: TranslatedQuery = translateQuery(parent, req.structuredQuery, db.ref);
    const spec = q.spec;
    this.checkSpecFor(c, spec);
    const { t, fresh } = await this.readTx(c, db, req);
    await this.require(c, "list", spec);
    const readTime = rfcOf(nowTs());
    if (fresh && t) send({ transaction: t.id, readTime });
    if (req.explainOptions && !req.explainOptions.analyze) {
      // Plan only: Firestore answers with the plan and no read time (the SDKs then return no snapshot).
      const m = await db.store.explainQuery(spec, { analyze: false });
      send({ explainMetrics: explainJson(m, 0) });
      return;
    }
    const started = performance.now();
    let docs: DocRecord[];
    const select = (spec as any).select as string[] | undefined;
    if (q.findNearest) {
      const fnq = q.findNearest;
      const rows = await db.store.findNearest({ ...spec, select: undefined } as QuerySpec, {
        field: fnq.field,
        queryVector: fnq.queryVector,
        limit: fnq.limit,
        distanceMeasure: fnq.distanceMeasure as any,
        ...(fnq.distanceThreshold !== undefined ? { distanceThreshold: fnq.distanceThreshold } : {}),
      });
      docs = rows.map((r) => {
        if (!fnq.distanceResultField) return r.rec;
        const segs = fnq.distanceResultField.split(".");
        const data = { ...(r.rec.data as Record<string, unknown>) };
        let cur: any = data;
        for (let i = 0; i < segs.length - 1; i++) cur = cur[segs[i]] = { ...(cur[segs[i]] ?? {}) };
        cur[segs[segs.length - 1]] = r.distance;
        return { ...r.rec, data } as DocRecord;
      });
    } else if (c.admin) {
      docs = t?.kind === "pg" ? await t.tx.query(spec) : await db.store.query(spec);
    } else {
      const capped = spec.limit == null;
      docs = await db.store.query({ ...spec, select: undefined, ...(capped ? { limit: this.maxResults + 1 } : {}) } as QuerySpec);
      if (docs.length > this.maxResults) {
        throw new WireError("resource-exhausted", `the query matches more than ${this.maxResults} documents; add a limit or a narrower filter`);
      }
      if (t?.kind === "opt") for (const d of docs) t.reads.set(d.path, d.version);
    }
    // The store projects plain queries for admins; findNearest results (and every end-user read) are projected here,
    // after the distance field is added, so a select() without it leaves it out (as the emulator does).
    const mask = select && (!c.admin || q.findNearest) ? select : undefined;
    // With analyze, Firestore puts the metrics on the last response (the last document's, or one of its own when
    // nothing matched).
    const metrics = req.explainOptions?.analyze
      ? explainJson(await db.store.explainQuery(spec, { analyze: true }), performance.now() - started, docs.length)
      : undefined;
    for (let i = 0; i < docs.length; i++) {
      const r: any = { document: await this.documentFor(c, db, docs[i], mask), readTime };
      if (metrics && i === docs.length - 1) r.explainMetrics = metrics;
      send(r);
    }
    if (!docs.length) send(metrics ? { explainMetrics: metrics, readTime } : { readTime });
  }

  async runAggregationQuery(c: Caller, req: any, send: (r: any) => void): Promise<void> {
    const db = this.database(req.parent);
    const parent = this.queryParent(db, req.parent);
    const saq = req.structuredAggregationQuery;
    if (!saq?.structuredQuery) invalid("structuredAggregationQuery.structuredQuery is required");
    const { spec } = translateQuery(parent, saq.structuredQuery, db.ref);
    const aggs: AggregationSpec[] = translateAggregations(saq.aggregations);
    this.checkSpecFor(c, spec);
    const { t, fresh } = await this.readTx(c, db, req);
    // Like the gateway: sum / average read their fields, so the policy judges a query ordered by them.
    const listSpec = aggs.some((a) => a.field)
      ? ({ ...spec, orderBy: [...spec.orderBy, ...aggs.filter((a) => a.field).map((a) => ({ field: a.field!, dir: "asc" as const }))] } as QuerySpec)
      : spec;
    await this.require(c, "list", listSpec);
    const readTime = rfcOf(nowTs());
    if (fresh && t) send({ transaction: t.id, readTime });
    const client = t?.kind === "pg" ? t.client : undefined;
    const started = performance.now();
    // count(up_to) is a count over the query with that limit; each count alias may have its own limit.
    const groups = new Map<string, AggregationSpec[]>();
    for (const a of aggs) {
      const key = a.op === "count" && a.upTo !== undefined ? `upTo:${a.upTo}` : "plain";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(a);
    }
    const result: Record<string, JsonValue> = {};
    // Firestore answers sum() / average() over an unordered window (limit or offset, no orderBy, no cursors) from
    // the aggregated field's index, so the window is the lowest values of that field: order by it as well.
    const fields = [...new Set(aggs.filter((a) => a.field).map((a) => a.field!))];
    const s0 = spec as any;
    const windowed = (s0.limit != null || s0.offset != null) && !spec.orderBy.length && !s0.startAt && !s0.startAfter && !s0.endAt && !s0.endBefore;
    const base: QuerySpec = windowed && fields.length === 1 ? ({ ...spec, orderBy: [{ field: fields[0], dir: "asc" }] } as QuerySpec) : spec;
    for (const [key, list] of groups) {
      let run: QuerySpec = key.startsWith("upTo:") ? spec : base;
      if (key.startsWith("upTo:")) {
        const n = Number(key.slice(5));
        run = { ...spec, limit: spec.limit != null ? Math.min(spec.limit, n) : n } as QuerySpec;
      } else if (!c.admin && spec.limit == null) run = { ...base, limit: this.maxCount + 1 } as QuerySpec;
      const values = await db.store.aggregate(run, list.map((a) => ({ alias: a.alias, op: a.op, ...(a.field ? { field: a.field } : {}) })) as any, client);
      if (!c.admin && !key.startsWith("upTo:") && spec.limit == null) {
        const total = list.some((a) => a.op === "count") ? Number(values[list.find((a) => a.op === "count")!.alias]) : await db.store.count(run, client);
        if (total > this.maxCount) throw new WireError("resource-exhausted", `the query aggregates more than ${this.maxCount} documents; add a narrower filter`);
      }
      for (const a of list) {
        const v = values[a.alias];
        result[a.alias] =
          a.op === "count"
            ? { integerValue: String(v ?? 0) }
            : v === null || v === undefined
              ? { nullValue: "NULL_VALUE" }
              : // average() is always a double, even when it comes out whole, and so is a sum() a double took part in or that left int64.
                (a.op === "avg" || (values as any)[DOUBLE_SUMS]?.has(a.alias)) && typeof v === "number"
                ? { doubleValue: Number.isFinite(v) ? v : String(v) }
                : toValue(v, db.ref);
      }
    }
    const res: any = { result: { aggregateFields: result }, readTime };
    if (req.explainOptions) {
      const m = await db.store.explainAggregate(spec, aggs.map((a) => ({ alias: a.alias, op: a.op, ...(a.field ? { field: a.field } : {}) })) as any, { analyze: !!req.explainOptions.analyze });
      if (!req.explainOptions.analyze) {
        send({ explainMetrics: explainJson(m, 0) });
        return;
      }
      res.explainMetrics = explainJson(m, performance.now() - started, 1);
    }
    send(res);
  }

  async listDocuments(c: Caller, req: any): Promise<JsonValue> {
    // Like every other read: a list at an older time would silently answer with the current state.
    if (req.readTime !== undefined) throw new WireError("failed-precondition", "cinder does not keep old document versions: readTime is not supported");
    const db = this.database(req.parent);
    const parent = this.queryParent(db, req.parent);
    const collectionId = req.collectionId;
    if (typeof collectionId !== "string" || !collectionId || collectionId.includes("/")) invalid("Invalid collectionId");
    const coll = parent ? `${parent}/${collectionId}` : collectionId;
    const pageSize = Math.min(Number(req.pageSize) > 0 ? Number(req.pageSize) : 300, c.admin ? 10_000 : this.maxResults);
    const after = req.pageToken ? Buffer.from(String(req.pageToken), "base64").toString("utf8") : undefined;
    if (req.orderBy && !/^\s*(__name__|name)(\s+asc)?\s*$/i.test(String(req.orderBy))) {
      throw new WireError("unimplemented", "ListDocuments supports only the default order (by name)");
    }
    const mask = req.mask ? (req.mask.fieldPaths ?? []) : undefined;
    const { t } = await this.readTx(c, db, req);
    if (req.showMissing) {
      if (!c.admin) throw new WireError("permission-denied", DENIED);
      let ids = await db.store.listDocumentIds(coll);
      if (after !== undefined) ids = ids.filter((id) => comparePaths(`${coll}/${id}`, after) > 0);
      const page = ids.slice(0, pageSize);
      const paths = page.map((id) => `${coll}/${id}`);
      const recs = await db.store.getAll(paths);
      const documents = await Promise.all(
        paths.map(async (p, i) => (recs[i] ? this.documentFor(c, db, recs[i]!, mask) : { name: documentName(db.ref, p) }))
      );
      const out: JsonValue = { documents };
      if (ids.length > pageSize) out.nextPageToken = Buffer.from(paths[paths.length - 1]).toString("base64");
      return out;
    }
    const spec: QuerySpec = {
      parent: coll,
      where: after ? [{ field: "__name__", op: ">", value: { __t: "ref", p: after } }] : [],
      orderBy: [{ field: "__name__", dir: "asc" }],
      limit: pageSize + 1,
    } as QuerySpec;
    await this.require(c, "list", { ...spec, where: [], limit: undefined } as QuerySpec);
    const docs = t?.kind === "pg" ? await db.store.query(spec, t.client, !t.readOnly) : await db.store.query(spec);
    const page = docs.slice(0, pageSize);
    const out: JsonValue = { documents: await Promise.all(page.map((d) => this.documentFor(c, db, d, mask))) };
    if (docs.length > pageSize) out.nextPageToken = Buffer.from(page[page.length - 1].path).toString("base64");
    return out;
  }

  async listCollectionIds(c: Caller, req: any): Promise<JsonValue> {
    // Like every other read: a list at an older time would silently answer with the current state.
    if (req.readTime !== undefined) throw new WireError("failed-precondition", "cinder does not keep old document versions: readTime is not supported");
    const db = this.database(req.parent);
    const parent = this.queryParent(db, req.parent);
    // Client SDKs cannot list collections in Firestore either: trusted servers only.
    if (!c.admin) throw new WireError("permission-denied", DENIED);
    let ids = await db.store.listCollectionIds(parent);
    const after = req.pageToken ? Buffer.from(String(req.pageToken), "base64").toString("utf8") : undefined;
    if (after !== undefined) ids = ids.filter((x) => compareUtf8(x, after) > 0);
    const size = Number(req.pageSize) > 0 ? Number(req.pageSize) : ids.length;
    const page = ids.slice(0, size);
    const out: JsonValue = { collectionIds: page };
    if (ids.length > size) out.nextPageToken = Buffer.from(page[page.length - 1]).toString("base64");
    return out;
  }

  async partitionQuery(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.parent);
    const parent = this.queryParent(db, req.parent);
    const { spec } = translateQuery(parent, req.structuredQuery, db.ref);
    if (!(spec as any).allDescendants) invalid("PartitionQuery requires a collection group query (allDescendants)");
    if (spec.where.length || (spec as any).limit != null || (spec as any).offset) invalid("PartitionQuery does not support filters, limit or offset");
    if (!c.admin) throw new WireError("permission-denied", DENIED);
    const count = Number(req.partitionCount);
    if (!Number.isInteger(count) || count < 1) invalid("partition_count must be positive");
    const S = `"${db.store.schema.replace(/"/g, '""')}"`;
    const prefix = parent ? parent + "/" : "";
    const r = await db.store.pool.query(
      `select path from (select path, row_number() over (order by ${nameKeyExpr(db.store.schema)}) - 1 as rn, count(*) over () as total ` +
        `from ${S}.docstore_docs where coll_id = $1 and not deleted and path like $4) x ` +
        `where rn > 0 and rn % greatest(1, ceil(total::numeric / $2))::bigint = 0 order by rn limit $3`,
      [(spec as any).collectionId, count + 1, count, prefix.replace(/[\\%_]/g, (m) => "\\" + m) + "%"]
    );
    return { partitions: r.rows.map((x: any) => ({ values: [{ referenceValue: documentName(db.ref, x.path) }] })) };
  }

  // ---------- writes ----------

  /** Judges an end user's writes; returns the document versions the verdict depended on. */
  private async checkWrites(c: Caller, plan: PlannedWrite[], store: DocStore): Promise<Record<string, number>> {
    if (c.admin) return {};
    const { ops, versions } = await policyView(store, plan);
    const deny = (paths: string[]): never => {
      this.audit({ kind: "denied", access: "write", uid: c.uid, paths, ops: ops.map((o) => ({ op: o.op, path: o.path })), transport: c.info.transport, remoteAddress: c.info.remoteAddress });
      throw new WireError("permission-denied", DENIED);
    };
    // Verify writes and preconditions disclose whether a document exists: they need read access.
    const verifyPaths = [...new Set(plan.filter((w) => !w.op).map((w) => w.path))];
    for (const p of verifyPaths) if (!(await this.allowed(c, "read", p))) deny([p]);
    if (!ops.length) return {};
    if (c.ctx.uid == null && !this.opts.allowAnonymousWrites) deny([...new Set(ops.map((o) => o.path))]);
    const policy = this.opts.policy;
    if (typeof policy.checkWrites === "function") {
      const reads = new Map<string, number>();
      let ok = false;
      try {
        ok = await policy.checkWrites(c.ctx, ops, { reads });
      } catch (e) {
        this.onError(e);
      }
      if (!ok) deny([...new Set(ops.map((o) => o.path))]);
      for (const [p, v] of Object.entries(versions)) if (reads.has(p) && reads.get(p) !== v) throw new WireError("aborted", `Transaction aborted: ${p} changed while it was judged`);
      return { ...versions, ...Object.fromEntries(reads) };
    }
    if (new Set(ops.map((o) => o.path)).size !== ops.length) invalid("a write may change each document once with this policy");
    const verdicts = await Promise.all(ops.map((op) => this.allowed(c, "write", op.path, op)));
    const denied = ops.filter((_, i) => !verdicts[i]).map((o) => o.path);
    if (denied.length) deny(denied);
    return versions;
  }

  private writeAudit(c: Caller, plan: PlannedWrite[], err?: unknown): void {
    const ops = policyOps(plan);
    if (!ops.length) return;
    const code = err ? codeOf(err) : undefined;
    if (code === "permission-denied") return;
    this.audit({
      kind: err ? "write_failed" : "write",
      access: "write",
      uid: c.uid,
      paths: ops.map((o) => o.path),
      ops: ops.map((o) => ({ op: o.op, path: o.path })),
      ...(code ? { code } : {}),
      transport: c.info.transport,
      remoteAddress: c.info.remoteAddress,
    });
  }

  /** Commits Firestore writes (optionally in a transaction) for a caller, with policy checks. */
  async commitWrites(c: Caller, db: DbHandle, writes: unknown, txId?: unknown): Promise<CommitOutcome> {
    const plan = planWrites(writes, db.ref);
    if (plan.length > this.maxWrites) invalid(`maximum ${this.maxWrites} writes allowed per request`);
    const t = txId !== undefined && txId !== "" ? this.tx(c, db, txId) : null;
    if (t?.readOnly && plan.length) {
      await this.endTx(t, false);
      invalid("Cannot modify entities in a read-only transaction.");
    }
    try {
      for (let tries = 0; ; tries++) {
        const expect = await this.checkWrites(c, plan, db.store);
        try {
          let out: CommitOutcome;
          if (t?.kind === "pg") {
            if (t.closed || t.committing) throw new WireError("invalid-argument", TX_GONE);
            const run = async () => {
              await t.tx._beforeWrites(plan.map((w) => w.path));
              const done = await applyPlanned(db.store, t.client, db.ref, plan, { expectVersions: expect });
              await this.endTx(t, true, true);
              return done;
            };
            try {
              out = await (t.committing = run());
            } catch (e: any) {
              await this.endTx(t, false, true).catch(() => {});
              if (e?.code === "40001" || e?.code === "40P01") throw new WireError("aborted", "Transaction aborted: lock contention, please retry.");
              throw e;
            }
          } else if (t?.kind === "opt") {
            const merged: Record<string, number> = { ...expect };
            for (const [p, v] of t.reads) {
              if (p in merged && merged[p] !== v) throw new WireError("aborted", `Transaction aborted: ${documentName(db.ref, p)} changed since it was read`);
              merged[p] = v;
            }
            try {
              out = await commitPlanned(db.store, db.ref, plan, { expectVersions: merged });
            } finally {
              await this.endTx(t, false);
            }
          } else {
            out = await commitPlanned(db.store, db.ref, plan, { expectVersions: expect });
          }
          this.writeAudit(c, plan);
          return out;
        } catch (e) {
          // The policy read documents that changed before the commit: judge again (as the gateway does).
          if (codeOf(e) !== "aborted" || t || !Object.keys(expect).length || tries >= 2) throw e;
        }
      }
    } catch (e) {
      this.writeAudit(c, plan, e);
      throw e;
    }
  }

  async commit(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.database);
    const out = await this.commitWrites(c, db, req.writes ?? [], req.transaction);
    return commitJson(out);
  }

  async batchWrite(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.database);
    const writes: unknown[] = Array.isArray(req.writes) ? req.writes : [];
    if (writes.length > this.maxWrites) invalid(`maximum ${this.maxWrites} writes allowed per request`);
    // A malformed write (an invalid document name, say) fails the whole request, as Firestore validates the request
    // before it applies any write; only what happens while applying is reported per write.
    planWrites(writes, db.ref);
    const results = await Promise.all(
      writes.map(async (w) => {
        try {
          const out = await this.commitWrites(c, db, [w]);
          return { result: writeResultJson(out.writeResults[0]), status: {} };
        } catch (e) {
          const code = codeOf(e);
          if (code === "internal") this.onError(e);
          return { result: {}, status: { code: grpcNumber(code), message: code === "internal" ? "internal error" : (e as Error).message } };
        }
      })
    );
    return { writeResults: results.map((r) => r.result), status: results.map((r) => r.status) };
  }

  async beginTransactionRpc(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.database);
    const t = await this.beginTransaction(c, db, req.options ?? {});
    return { transaction: t.id };
  }

  async rollback(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.database);
    const t = this.tx(c, db, req.transaction);
    await this.endTx(t, false);
    return {};
  }

  async updateDocument(c: Caller, req: any): Promise<JsonValue> {
    const doc = req.document;
    const db = this.database(doc?.name);
    const write: any = { update: doc };
    if (req.updateMask) write.updateMask = req.updateMask;
    if (req.currentDocument) write.currentDocument = req.currentDocument;
    await this.commitWrites(c, db, [write]);
    const path = docPathOf(db.ref, doc.name);
    const [rec] = await db.store.getAll([path]);
    if (!rec) throw new WireError("not-found", `Document "${doc.name}" not found.`);
    return this.documentFor(c, db, rec, req.mask ? (req.mask.fieldPaths ?? []) : undefined);
  }

  async deleteDocument(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.name);
    const write: any = { delete: req.name };
    if (req.currentDocument) write.currentDocument = req.currentDocument;
    await this.commitWrites(c, db, [write]);
    return {};
  }

  async createDocument(c: Caller, req: any): Promise<JsonValue> {
    const db = this.database(req.parent);
    const parent = this.queryParent(db, req.parent);
    const collectionId = req.collectionId;
    if (typeof collectionId !== "string" || !collectionId || collectionId.includes("/")) invalid("Invalid collectionId");
    const id = req.documentId ? String(req.documentId) : autoId();
    if (id.includes("/")) invalid("Invalid documentId");
    const path = parent ? `${parent}/${collectionId}/${id}` : `${collectionId}/${id}`;
    const name = documentName(db.ref, path);
    await this.commitWrites(c, db, [{ update: { name, fields: req.document?.fields ?? {} }, currentDocument: { exists: false } }]);
    const [rec] = await db.store.getAll([path]);
    return this.documentFor(c, db, rec!, req.mask ? (req.mask.fieldPaths ?? []) : undefined);
  }

  /** Ends every open transaction. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.txs.values()].map((t) => this.endTx(t, false)));
  }

  get stats() {
    let pinned = 0;
    for (const t of this.txs.values()) if (t.kind === "pg") pinned++;
    return { transactions: this.txs.size, pinnedTransactions: pinned };
  }
}

const AUTO_ID = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function autoId(): string {
  const b = randomBytes(20);
  let s = "";
  for (let i = 0; i < 20; i++) s += AUTO_ID[b[i] % AUTO_ID.length];
  return s;
}

function grpcNumber(code: string): number {
  const m: Record<string, number> = {
    cancelled: 1, unknown: 2, "invalid-argument": 3, "deadline-exceeded": 4, "not-found": 5, "already-exists": 6, "permission-denied": 7,
    "resource-exhausted": 8, "failed-precondition": 9, aborted: 10, "out-of-range": 11, unimplemented: 12, internal: 13, unavailable: 14,
    "data-loss": 15, unauthenticated: 16,
  };
  return m[code] ?? 2;
}

export function writeResultJson(w: { updateTime?: TimeValue; transformResults: JsonValue[] }): JsonValue {
  const out: JsonValue = {};
  if (w.updateTime) out.updateTime = rfcOf(w.updateTime);
  if (w.transformResults.length) out.transformResults = w.transformResults;
  return out;
}

export function commitJson(out: CommitOutcome): JsonValue {
  return { writeResults: out.writeResults.map(writeResultJson), commitTime: rfcOf(out.commitTime) };
}

function explainJson(m: any, ms: number, results?: number): JsonValue {
  const indexes = (m?.planSummary?.indexesUsed ?? []).map((x: Record<string, unknown>) => structOf(x));
  const out: JsonValue = { planSummary: { indexesUsed: indexes } };
  if (m?.executionStats || results !== undefined) {
    const s = m?.executionStats ?? {};
    out.executionStats = {
      // What this response actually returned (a findNearest result is cut to its limit after the plan ran).
      resultsReturned: String(results ?? s.resultsReturned ?? 0),
      executionDuration: `${(ms / 1000).toFixed(6)}s`,
      readOperations: String(s.readOperations ?? results ?? 0),
      debugStats: structOf(s.debugStats ?? {}),
    };
  }
  return out;
}

/** A JS object as google.protobuf.Struct JSON (the proto layer maps it). */
function structOf(o: Record<string, unknown>): JsonValue {
  const val = (v: unknown): JsonValue => {
    if (v === null || v === undefined) return { nullValue: "NULL_VALUE" };
    if (typeof v === "number") return { numberValue: v };
    if (typeof v === "boolean") return { boolValue: v };
    if (typeof v === "string") return { stringValue: v };
    if (Array.isArray(v)) return { listValue: { values: v.map(val) } };
    return { structValue: structOf(v as Record<string, unknown>) };
  };
  return { fields: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, val(v)])) };
}

export { databaseName, parseName };
