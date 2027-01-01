// RemoteDocStore: the slice of core's DocStore that admin/ uses, over the docstore HTTP API
// (rest/server.ts) instead of a pg.Pool. For servers that cannot reach Postgres, such as
// serverless functions when Postgres only listens on a private network.
//
// admin/ picks it automatically when env CINDER_REMOTE_URL is set and no Postgres is configured
// (see admin/index.ts `_store`), or explicitly with configureDocstore({ remote: { url, serverKey } }).
//
//   CINDER_REMOTE_URL       origin of the docstore server, e.g. https://api.example.com
//   CINDER_REMOTE_<DB>_URL / _TOKEN    per-database origin and key, win over the two above (@cinderdb/core routing.ts)
//   CINDER_SERVER_TOKEN     shared server key (sent as Authorization: Bearer)
//   CINDER_REMOTE_BASE_PATH    default /docstore/v1
//
// Differences from the Postgres store, by design:
// - Transactions are optimistic: reads are plain reads, and at commit every written document that
//   was read in the transaction carries `ifVersion` (the version read, 0 = missing). A concurrent
//   change aborts the commit and the transaction function is retried (maxAttempts, default 5).
//   Documents that were only read (not written) and query results are not re-checked.
// - recursiveDelete, ensureSchema, createCompositeIndexes and server-side onSnapshot need Postgres
//   and throw `unimplemented`.
//
// Only fetch, URL and AbortController: runs on Node 20.19+, Bun and edge runtimes.

import { DocstoreError, type DocstoreErrorCode } from "@cinderdb/core/errors";
import type { QuerySpec } from "@cinderdb/core/query";
import { observeDocStoreQuery, prepareWrite, type CommitResult, type DocRecord, type TimeValue, type TransactionOptions, type WriteOp } from "@cinderdb/core/store";
import { FieldTransform } from "@cinderdb/core/types";
import { encodeValue, escapeKey, type EncodeOptions } from "@cinderdb/core/values";
import { parseRfc3339 } from "./firestore-json";
import { cinderEnv, remoteTargetFromEnv } from "@cinderdb/core/routing";

export interface RemoteDocStoreOptions {
  /** Origin of the docstore server (no trailing slash needed). */
  baseUrl: string;
  /** Shared server key (Authorization: Bearer). */
  serverKey: string;
  /** Firestore database id: "(default)", "eu-data", ... */
  databaseId?: string;
  /** Default /docstore/v1. */
  basePath?: string;
  /** Per-request timeout, default 30000 ms. */
  timeoutMs?: number;
  ignoreUndefinedProperties?: boolean;
  fetch?: typeof fetch;
}

const MAX_BATCH_GET = 1000;

let processFetch: typeof fetch | null = null;
/**
 * Transport for every RemoteDocStore of this process that has no `fetch` option (null = the global fetch). Node
 * servers that read a remote database on every request set a keep-alive transport (rest/node-keepalive-fetch.ts).
 */
export function setRemoteDocstoreFetch(f: typeof fetch | null): void {
  processFetch = f;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function toTime(t: unknown): TimeValue {
  if (typeof t === "string") {
    const ts = parseRfc3339(t);
    return { seconds: ts.seconds, nanos: ts.nanos };
  }
  if (t && typeof t === "object" && "seconds" in (t as any)) {
    const o = t as any;
    return { seconds: Number(o.seconds), nanos: Number(o.nanos ?? o.nanoseconds ?? 0) };
  }
  return { seconds: 0, nanos: 0 };
}

function toRecord(d: any): DocRecord | null {
  if (!d) return null;
  return {
    path: d.path,
    data: d.data ?? {},
    version: Number(d.version),
    createTime: toTime(d.createTime),
    updateTime: toTime(d.updateTime),
  };
}

/**
 * Encodes JS write data for the wire: JS values to the stored encoding (map keys escaped, see docs/PROTOCOL.md
 * "Fidelity encoding"), FieldTransforms to {"__fv": ...}. `fieldPathKeys`: the top-level keys are
 * field paths (update ops), which stay in user form.
 */
export function encodeWireData(data: unknown, opts: EncodeOptions = {}, path: string[] = [], fieldPathKeys = false): unknown {
  if (data instanceof FieldTransform) {
    const { kind, operand } = data;
    if (kind === "increment") return { __fv: kind, v: encodeValue(operand, opts, path) };
    if (kind === "arrayUnion" || kind === "arrayRemove") {
      const items = Array.isArray(operand) ? operand : [operand];
      return { __fv: kind, v: items.map((x) => encodeValue(x, opts, path, true)) };
    }
    return { __fv: kind };
  }
  if (isPlainObject(data)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined && opts.ignoreUndefinedProperties) continue;
      out[fieldPathKeys && path.length === 0 ? k : escapeKey(k)] = encodeWireData(v, opts, [...path, k]);
    }
    return out;
  }
  return encodeValue(data, opts, path);
}

function encodeFilter(f: any): any {
  if (f && Array.isArray(f.filters)) return { ...f, filters: f.filters.map(encodeFilter) };
  // Spec values are already in the stored encoding (admin/ encodes them); keep tags as tags.
  return { ...f, value: encodeValue(f.value, { mode: "wire" }) };
}

/** Encodes a QuerySpec's values (filters, cursors) for JSON. */
export function encodeSpec(spec: QuerySpec): QuerySpec {
  const s: any = { ...spec, where: (spec.where ?? []).map(encodeFilter), orderBy: spec.orderBy ?? [] };
  for (const k of ["startAt", "startAfter", "endAt", "endBefore"] as const) {
    if ((spec as any)[k]) s[k] = (spec as any)[k].map((v: unknown) => encodeValue(v, { mode: "wire" }));
  }
  for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k];
  return s;
}

function encodePrecondition(p: any): any {
  if (!p) return undefined;
  const out: any = {};
  if (p.exists !== undefined) out.exists = p.exists;
  if (p.lastUpdateTime) out.lastUpdateTime = { seconds: p.lastUpdateTime.seconds, nanos: p.lastUpdateTime.nanos ?? p.lastUpdateTime.nanoseconds ?? 0 };
  return out;
}

export class RemoteDocStore {
  readonly schema: string;
  readonly databaseId: string;
  readonly ignoreUndefinedProperties: boolean;
  private readonly enc: EncodeOptions;
  private readonly base: string;

  constructor(private readonly opts: RemoteDocStoreOptions) {
    if (!opts.baseUrl) throw new Error("docstore remote: baseUrl is required");
    if (!opts.serverKey) throw new Error("docstore remote: serverKey is required (env DOCSTORE_SERVER_TOKEN)");
    this.databaseId = opts.databaseId ?? "(default)";
    this.schema = `remote:${this.databaseId}`;
    this.ignoreUndefinedProperties = !!opts.ignoreUndefinedProperties;
    this.enc = { ignoreUndefinedProperties: this.ignoreUndefinedProperties, mode: "js" };
    this.base = opts.baseUrl.replace(/\/+$/, "") + (opts.basePath ?? "/docstore/v1").replace(/\/+$/, "");
  }

  /** REST endpoint (origin + base path) of this store, e.g. for opening connections ahead of use. */
  get endpoint(): string {
    return this.base;
  }

  /** Postgres-only features (recursiveDelete, indexes) are not available remotely. */
  get pool(): never {
    throw new DocstoreError("unimplemented", "docstore remote: this operation needs a direct Postgres connection", { serverSide: true });
  }

  ensureSchema(): Promise<void> {
    return Promise.reject(new DocstoreError("unimplemented", "docstore remote: ensureSchema runs on the server only", { serverSide: true }));
  }

  private call<T = any>(route: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    return observeDocStoreQuery(() => this.callUnobserved<T>(route, body, query));
  }

  private async callUnobserved<T = any>(route: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const url = new URL(this.base + route);
    if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 30000);
    let res: Response;
    try {
      res = await (this.opts.fetch ?? processFetch ?? fetch)(url.toString(), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${this.opts.serverKey}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
        cache: "no-store",
      } as RequestInit);
    } catch (e) {
      const aborted = (e as Error)?.name === "AbortError";
      throw new DocstoreError(aborted ? "deadline-exceeded" : "unavailable", `docstore remote: ${aborted ? "timeout" : (e as Error)?.message}`, {
        serverSide: true,
      });
    } finally {
      clearTimeout(timer);
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      throw new DocstoreError(res.ok ? "internal" : "unavailable", `docstore remote: HTTP ${res.status} without JSON body`, { serverSide: true });
    }
    if (!json?.ok) {
      const code = (typeof json?.code === "string" ? json.code : "internal") as DocstoreErrorCode;
      throw new DocstoreError(code, String(json?.message ?? `docstore remote: HTTP ${res.status}`), { serverSide: true });
    }
    return json as T;
  }

  async get(path: string): Promise<DocRecord | null> {
    const r = await this.call("/doc", undefined, { path, database: this.databaseId });
    return toRecord(r.doc);
  }

  async getAll(paths: string[]): Promise<(DocRecord | null)[]> {
    if (!paths.length) return [];
    const chunks: string[][] = [];
    for (let i = 0; i < paths.length; i += MAX_BATCH_GET) chunks.push(paths.slice(i, i + MAX_BATCH_GET));
    const results = await Promise.all(chunks.map((c) => this.call("/batchGet", { database: this.databaseId, paths: c })));
    return results.flatMap((r) => (r.docs as any[]).map(toRecord));
  }

  async query(spec: QuerySpec): Promise<DocRecord[]> {
    const r = await this.call("/query", { database: this.databaseId, spec: encodeSpec(spec) });
    return (r.docs as any[]).map((d) => toRecord(d)!);
  }

  async count(spec: QuerySpec): Promise<number> {
    const r = await this.call("/count", { database: this.databaseId, spec: encodeSpec(spec) });
    return Number(r.count);
  }

  async listCollectionIds(docPath: string): Promise<string[]> {
    const r = await this.call("/listCollectionIds", { database: this.databaseId, path: docPath });
    return r.ids;
  }

  async listDocumentIds(collectionPath: string): Promise<string[]> {
    const r = await this.call("/listDocumentIds", { database: this.databaseId, path: collectionPath });
    return r.ids;
  }

  /** Validates writes synchronously (admin/ calls this so errors surface at the call site). */
  _prepare(ops: WriteOp[]) {
    return ops.map((o) => prepareWrite(o, this.enc));
  }

  async commit(ops: WriteOp[]): Promise<CommitResult> {
    this._prepare(ops);
    const wire = ops.map((o: any) => {
      const out: any = { op: o.op, path: o.path };
      if ("data" in o) out.data = encodeWireData(o.data, this.enc, [], o.op === "update");
      if (o.op === "set" && o.merge !== undefined && o.merge !== false) out.merge = o.merge;
      const pre = encodePrecondition(o.precondition);
      if (pre && Object.keys(pre).length) out.precondition = pre;
      if (o.ifVersion !== undefined) out.ifVersion = o.ifVersion;
      return out;
    });
    const r = await this.call("/commit", { database: this.databaseId, ops: wire });
    const commitTime = r.commitTime ? toTime(r.commitTime) : toTime(new Date().toISOString());
    const results = Array.isArray(r.results)
      ? r.results.map((x: any) => ({ path: x.path, version: Number(x.version), updateTime: toTime(x.updateTime) }))
      : ops.map((o) => ({ path: o.path, version: Number(r.version), updateTime: commitTime }));
    return { version: Number(r.version), results, commitTime };
  }

  async runTransaction<T>(fn: (tx: RemoteTransaction) => Promise<T>, opts: TransactionOptions = {}): Promise<T> {
    const maxAttempts = opts.maxAttempts ?? 5;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new DocstoreError("invalid-argument", `Value for argument "maxAttempts" must be a positive integer`);
    }
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const tx = new RemoteTransaction(this, !!opts.readOnly);
      try {
        const value = await fn(tx);
        await tx._commit();
        return value;
      } catch (e) {
        lastErr = e;
        if ((e as any)?.code !== "aborted" || attempt === maxAttempts) throw e;
        await new Promise((r) => setTimeout(r, Math.min(1000, 10 * 2 ** attempt) * (0.5 + Math.random())));
      } finally {
        tx._close();
      }
    }
    throw lastErr;
  }
}

/** Transaction handle with core's Transaction surface (reads before writes, writes buffered). */
export class RemoteTransaction {
  private writes: WriteOp[] = [];
  private readVersions = new Map<string, number>();
  private closed = false;
  result: CommitResult | null = null;

  constructor(
    private readonly store: RemoteDocStore,
    readonly readOnly: boolean
  ) {}

  private checkRead() {
    if (this.closed) throw new DocstoreError("failed-precondition", "The transaction has already finished");
    if (this.writes.length > 0) {
      throw new DocstoreError("invalid-argument", "Firestore transactions require all reads to be executed before all writes.");
    }
  }

  private checkWrite() {
    if (this.closed) throw new DocstoreError("failed-precondition", "The transaction has already finished");
    if (this.readOnly) throw new DocstoreError("invalid-argument", "Firestore read-only transactions cannot execute writes.");
  }

  private remember(path: string, rec: DocRecord | null) {
    if (!this.readVersions.has(path)) this.readVersions.set(path, rec ? rec.version : 0);
  }

  async get(path: string): Promise<DocRecord | null> {
    this.checkRead();
    const rec = await this.store.get(path);
    this.remember(path, rec);
    return rec;
  }

  async getAll(paths: string[]): Promise<(DocRecord | null)[]> {
    this.checkRead();
    const recs = await this.store.getAll(paths);
    paths.forEach((p, i) => this.remember(p, recs[i]));
    return recs;
  }

  async query(spec: QuerySpec): Promise<DocRecord[]> {
    this.checkRead();
    const recs = await this.store.query(spec);
    for (const r of recs) this.remember(r.path, r);
    return recs;
  }

  async count(spec: QuerySpec): Promise<number> {
    this.checkRead();
    return this.store.count(spec);
  }

  write(op: WriteOp): this {
    this.checkWrite();
    this.store._prepare([op]);
    this.writes.push(op);
    return this;
  }

  set(path: string, data: Record<string, unknown>, opts: { merge?: boolean; mergeFields?: string[] } = {}): this {
    const merge = opts.mergeFields ?? (opts.merge ? true : undefined);
    return this.write({ op: "set", path, data, merge });
  }

  update(path: string, data: Record<string, unknown>, precondition?: any): this {
    return this.write({ op: "update", path, data, precondition });
  }

  create(path: string, data: Record<string, unknown>): this {
    return this.write({ op: "create", path, data });
  }

  delete(path: string, precondition?: any): this {
    return this.write({ op: "delete", path, precondition });
  }

  /** @internal */
  async _commit(): Promise<void> {
    if (this.writes.length === 0) return;
    const ops = this.writes.map((o) =>
      o.ifVersion === undefined && this.readVersions.has(o.path) ? { ...o, ifVersion: this.readVersions.get(o.path)! } : o
    );
    this.result = await this.store.commit(ops);
  }

  /** @internal */
  _close() {
    this.closed = true;
  }
}

/**
 * Builds a RemoteDocStore from env, or null when unset: CINDER_REMOTE_<DB>_URL (+ _TOKEN) for this database,
 * else CINDER_REMOTE_URL + CINDER_SERVER_TOKEN (see rest/routing.ts). `generic: false` ignores CINDER_REMOTE_URL.
 */
export function remoteDocStoreFromEnv(
  databaseId: string,
  extra: Partial<RemoteDocStoreOptions> = {},
  env: Record<string, string | undefined> = cinderEnv(),
  opts: { generic?: boolean } = {}
): RemoteDocStore | null {
  const target = remoteTargetFromEnv(databaseId, env, opts);
  if (!target) return null;
  return new RemoteDocStore({
    baseUrl: target.url,
    serverKey: target.serverKey,
    basePath: target.basePath,
    databaseId,
    ...extra,
  });
}
