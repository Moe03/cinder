// DocStore: Firestore-semantics document store over a pg.Pool.
//
// Writes are single SQL statements (insert ... on conflict / update) whose new data is computed
// by docstore_apply() inside Postgres, so transforms (increment, arrayUnion, ...) are atomic even
// without a transaction. Every write takes the next version from docstore_version_seq and sets
// update_time to the transaction's commit time (below); deletes are tombstones (deleted = true, data = '{}').
//
// Update times
// ------------
// A write's update time is docstore_commit_ts(): the clock when the transaction makes its first write, the same for
// all its writes and their serverTimestamp values, and raised to 1 microsecond past the row's previous update time
// when another transaction committed that row with a time not before it (so one document's update times always
// increase in commit order, also across server processes; the row lock orders the two writers). It is not now(), the transaction start: a transaction that starts early and
// commits late would get a time older than snapshots taken while it ran. docstore_commit_ts() publishes a lower bound
// of the time in pg_locks before it reads the clock, which is what the realtime change feed bounds read times with
// (realtime changefeed.ts "Read times").
//
// Transactions run in READ COMMITTED with `select ... for update` row locks (pessimistic, like the
// Firestore server SDKs). Reading a missing document inside a read-write transaction inserts a
// tombstone placeholder row so it can be locked, which makes concurrent creates of that document
// wait for the transaction. Reads must come before writes; writes are buffered and applied at commit.
// A read that waits LOCK_WAIT_MS for another transaction's lock, or that Postgres finds in a deadlock, stops waiting: the transaction gives up its locks,
// goes on with plain reads, and its commit locks everything it read and fails if any of it changed. So two
// transactions that wait for each other to read the same document both get to commit, and one of them is retried, as
// in Firestore (where readers share the lock).
// Serialization failures, deadlocks and such failed commits are retried (5 attempts by default).

import type { Pool, PoolClient } from "pg";
import { DocstoreError } from "./errors";
import { assertCollectionPath, assertDocumentPath, canonicalFieldPath, compareSegments, docParts, isMalformedNumericId, malformedNumericIdMessage, numericIdOf, parseFieldPath, splitPath } from "./paths";
import { DOC_COLUMNS, QuerySpec, compileCount, compileQuery } from "./query";
import { AggregateResult, AggregateSpec, compileAggregate } from "./aggregate";
import { ExplainMetricsData, explainStatement } from "./explain";
import { VectorSearch, findNearest } from "./vector";
import { DEFAULT_SCHEMA, ensureSchema, quoteIdent, rowUpdateTimeSql } from "./schema";
import { FieldTransform, TransformKind } from "./types";
import { EncodeOptions, Encoded, assertCanonicalWireKey, encodeValue, escapeKey, storedSegments, writesInt64 } from "./values";

// ---------- public types ----------

/** Time as microsecond-precision seconds + nanos (also satisfies rest/types TimeLike). */
export interface TimeValue {
  seconds: number;
  nanos: number;
}

export interface DocRecord {
  path: string;
  /** Stored encoding (docs/PROTOCOL.md "Value encoding"). */
  data: Record<string, Encoded>;
  version: number;
  createTime: TimeValue;
  updateTime: TimeValue;
}

export interface Precondition {
  exists?: boolean;
  lastUpdateTime?: TimeValue | { seconds: number; nanoseconds: number };
}

/**
 * One write. `data` may contain JS values (Timestamp, refs, FieldTransform sentinels) or the wire
 * encoding (tagged values, {"__fv": ...} transforms). Update keys are field paths ("a.b", "`x.y`.z").
 */
export type WriteOp = (
  | { op: "set"; path: string; data: Record<string, unknown>; merge?: boolean | string[] }
  | { op: "update"; path: string; data: Record<string, unknown>; precondition?: Precondition }
  | { op: "delete"; path: string; precondition?: Precondition }
  | { op: "create"; path: string; data: Record<string, unknown> }
) & {
  /**
   * Optimistic check (browser transactions): the document's version when it was read, 0 = it did not
   * exist. If the current version differs, the whole commit fails with `aborted`.
   */
  ifVersion?: number;
};

export interface CommitOptions {
  /**
   * Idempotency key: a commit with a (scope, key) seen in the last `keyTtlMs` is not applied again;
   * the original result is returned. Recorded in the same transaction as the writes.
   */
  idempotency?: { scope: string; key: string };
  /**
   * Documents the commit depends on without writing them (for example the ones an access policy read):
   * path -> version, 0 = missing. If any changed, the commit fails with `aborted`. Existing rows are locked
   * (FOR SHARE) until the commit ends.
   */
  expectVersions?: Record<string, number>;
}

/** How long idempotency keys are remembered. */
export const WRITE_KEY_TTL_MS = 10 * 60 * 1000;

export interface WriteResult {
  path: string;
  version: number;
  updateTime: TimeValue;
}

export interface CommitResult {
  /** Highest version written by this commit (0 when nothing changed). */
  version: number;
  results: WriteResult[];
  commitTime: TimeValue;
}

export interface DocStoreOptions {
  /** Postgres schema holding docstore_docs (one per Firestore databaseId). Default 'public'. */
  schema?: string;
  /** Drop undefined values instead of throwing (firestore.settings({ ignoreUndefinedProperties })). */
  ignoreUndefinedProperties?: boolean;
  /**
   * How write data is read. 'wire' (default): the wire encoding ({"__t"} tags, {"__fv"}
   * transforms, escaped keys), as the gateway and REST send it. 'js': JS values as firebase-admin
   * callers pass them (admin/ uses this); plain objects are always user maps.
   */
  inputMode?: "wire" | "js";
}

export interface TransactionOptions {
  maxAttempts?: number;
  readOnly?: boolean;
  /** How long a read waits for another transaction's lock before it reads without one (LOCK_WAIT_MS; 0 = for ever). */
  lockWaitMs?: number;
}

/** How long a read in a server transaction waits for a lock on its first attempt; each retry waits twice as long. */
export const LOCK_WAIT_MS = 2_000;
/** The most a retry waits. Below the 15 s statement timeout cinder serve sets, which would end the transaction. */
const MAX_LOCK_WAIT_MS = 8_000;

/** The lock wait of attempt `attempt` (0 = the first): longer each time, so a transaction behind a queue gets its turn. */
export function lockWaitFor(attempt: number, first: number = LOCK_WAIT_MS): number {
  return first > 0 ? Math.max(first, Math.min(MAX_LOCK_WAIT_MS, first * 2 ** Math.min(attempt, 10))) : 0;
}

type Client = Pick<PoolClient, "query">;

/**
 * Named (server-side prepared) form of a fixed-shape statement: Postgres plans it once per connection instead of on
 * every call. docstore_docs carries ~170 indexes, so planning a primary-key lookup costs far more than running it
 * (in our load tests about 10k vs 157k primary-key selects/s, simple vs prepared). Only for statements whose best plan
 * does not depend on the parameters (lookups and writes by path); structured queries stay unprepared. Works through
 * PgBouncer in transaction mode (max_prepared_statements > 0). The name is a hash of the text, so equal text shares
 * one statement and different text can never reuse a name.
 */
export function prepared(text: string, values: unknown[]): { name: string; text: string; values: unknown[] } {
  // FNV-1a over two independent 32-bit lanes (64 bits): no node:* import, collisions negligible for a few hundred texts.
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    a = Math.imul(a ^ ch, 16777619) >>> 0;
    b = Math.imul(b ^ ch, 2246822519) >>> 0;
  }
  return { name: `ds_${a.toString(36)}_${b.toString(36)}`, text, values };
}

// ---------- helpers ----------

export function microsToTime(us: string | number | bigint): TimeValue {
  const v = BigInt(us);
  let s = v / 1000000n;
  let rem = v % 1000000n;
  if (rem < 0n) {
    rem += 1000000n;
    s -= 1n;
  }
  return { seconds: Number(s), nanos: Number(rem) * 1000 };
}

function timeToMicros(t: Precondition["lastUpdateTime"]): string {
  const anyT = t as any;
  const nanos = anyT.nanos ?? anyT.nanoseconds ?? 0;
  return (BigInt(anyT.seconds) * 1000000n + BigInt(Math.floor(nanos / 1000))).toString();
}

export function rowToRecord(row: any): DocRecord {
  let data = row.data;
  if (typeof data === "string") data = JSON.parse(data);
  return {
    path: row.path,
    data: data ?? {},
    version: Number(row.version),
    createTime: microsToTime(row.create_us),
    updateTime: microsToTime(row.update_us),
  };
}

const RETRYABLE = new Set(["40001", "40P01"]);
/** Postgres' code for a lock_timeout. */
const LOCK_NOT_AVAILABLE = "55P03";

function isRetryable(e: any): boolean {
  return !!e && RETRYABLE.has(e.code);
}

/** A transform sentinel: FieldTransform instances always; {"__fv": ...} objects only in wire input. */
function asTransform(v: unknown, wire = true): FieldTransform | null {
  if (v instanceof FieldTransform) return v;
  if (wire && typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as any).__fv === "string") {
    const kind = (v as any).__fv as TransformKind;
    if (!["delete", "serverTimestamp", "increment", "arrayUnion", "arrayRemove"].includes(kind)) {
      throw new DocstoreError("invalid-argument", `Unknown field transform "${kind}"`);
    }
    return new FieldTransform(kind, (v as any).v, (v as any).double === true);
  }
  return null;
}

/** A user map. In wire input, objects with "__t" (tagged values) or "__fv" (transforms) are not maps. */
function isPlainMap(v: unknown, wire = true): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  if (wire && Object.prototype.hasOwnProperty.call(v, "__t")) return false;
  if (wire && typeof (v as any).__fv === "string") return false;
  return true;
}

/** Stored key for a data key: JS keys are escaped; wire keys are already stored keys. */
function storedKey(k: string, wire: boolean): string {
  // A non-canonical "\u0001name" would pass the rules under another name and read back as "name".
  if (wire) assertCanonicalWireKey(k);
  return wire && !k.includes("\u0000") ? k : escapeKey(k);
}

/**
 * [kind, stored path, value, int64]; int64 = true lets "inc" write the "int" tag, "double" makes it add as doubles
 * (schema.ts docstore_apply).
 */
type ApplyOp = [string, string[], Encoded?, (boolean | "double")?];

class WritePlan {
  ops: ApplyOp[] = [];
  readonly wire: boolean;
  constructor(private readonly enc: EncodeOptions) {
    this.wire = enc.mode !== "js";
  }

  transform(t: FieldTransform, segs: string[], where: string) {
    switch (t.kind) {
      case "delete":
        this.ops.push(["delete", segs]);
        return;
      case "serverTimestamp":
        this.ops.push(["ts", segs]);
        return;
      case "increment": {
        const n = t.operand;
        // Wire operands may be tagged: {"__t":"int"} beyond 2^53, {"__t":"num"} for NaN and the infinities.
        const tagged = this.wire && typeof n === "object" && n !== null && ((n as any).__t === "int" || (n as any).__t === "num");
        if (typeof n !== "number" && typeof n !== "bigint" && !tagged) throw new DocstoreError("invalid-argument", `FieldValue.increment() requires a number (${where})`);
        const operand = encodeValue(n, this.enc) as Encoded;
        this.ops.push(writesInt64() ? ["inc", segs, operand, t.double ? "double" : true] : ["inc", segs, operand]);
        return;
      }
      case "arrayUnion":
      case "arrayRemove": {
        const items = Array.isArray(t.operand) ? t.operand : [];
        const enc = items.map((x) => {
          if (asTransform(x, this.wire)) throw new DocstoreError("invalid-argument", `FieldValue.${t.kind}() cannot contain field transforms`);
          if (Array.isArray(x)) throw new DocstoreError("invalid-argument", `FieldValue.${t.kind}() cannot contain nested arrays (${where})`);
          return encodeValue(x, this.enc, segs, true) as Encoded;
        });
        this.ops.push([t.kind === "arrayUnion" ? "union" : "remove", segs, enc]);
        return;
      }
    }
  }

  /**
   * Encode `value` for path `segs`, pulling nested transforms out into ops (applied after the set).
   * `allowDelete` = FieldValue.delete() may appear at this level (merge set leaf / update key).
   */
  extract(value: unknown, segs: string[], allowNestedDelete: boolean, sink: ApplyOp[]): Encoded | undefined {
    const t = asTransform(value, this.wire);
    if (t) {
      if (t.kind === "delete" && !allowNestedDelete) {
        throw new DocstoreError(
          "invalid-argument",
          `FieldValue.delete() must appear at the top-level and can only be used in update() or set() with {merge:true} (found in field "${canonicalFieldPath(segs)}").`
        );
      }
      const p = new WritePlan(this.enc);
      p.transform(t, segs, canonicalFieldPath(segs));
      sink.push(...p.ops);
      return undefined;
    }
    if (Array.isArray(value)) {
      for (const e of value) {
        if (asTransform(e, this.wire)) {
          throw new DocstoreError(
            "invalid-argument",
            `FieldValue transforms cannot be used inside arrays (found in field "${canonicalFieldPath(segs)}").`
          );
        }
      }
      return encodeValue(value, this.enc, segs) as Encoded;
    }
    if (isPlainMap(value, this.wire)) {
      const out: Record<string, Encoded> = {};
      for (const k of Object.keys(value)) {
        checkKey(k, segs);
        const sk = storedKey(k, this.wire);
        const e = this.extract(value[k], [...segs, sk], false, sink);
        if (e !== undefined) out[sk] = e;
      }
      return out;
    }
    return encodeValue(value, this.enc, segs);
  }
}

function checkKey(k: string, segs: string[]) {
  if (k === "") {
    throw new DocstoreError(
      "invalid-argument",
      `Value for argument "data" is not a valid Firestore document. Element at index ${segs.length} should not be an empty string.`
    );
  }
}

function assertData(data: unknown, what: string): asserts data is Record<string, unknown> {
  if (!isPlainMap(data, false)) {
    throw new DocstoreError("invalid-argument", `Value for argument "${what}" is not a valid Firestore document. Input is not a plain JavaScript object.`);
  }
}

export interface PreparedWrite {
  kind: "set" | "merge" | "update" | "create" | "delete";
  path: string;
  ifVersion?: number;
  base?: Encoded;
  ops: ApplyOp[];
  precondition?: Precondition;
}

const RESERVED = /^__.*__$/;
/**
 * Maximum document size, measured like Firestore. Firestore's own cap is 1 MiB; cinder allows 8 MiB so
 * that a document which slowly grows (a long chat transcript, for example) does not start failing writes. The REST
 * body (@cinderdb/rest server.ts), your reverse proxy's body limit and the realtime gateway payload limits are sized
 * to carry one such document with encoding overhead; raise them together.
 */
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

function serverInvalid(msg: string): never {
  throw new DocstoreError("invalid-argument", msg, { serverSide: true });
}

function utf8Len(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Firestore storage size of an encoded value (https://firebase.google.com/docs/firestore/storage-size). */
export function valueSize(v: Encoded | undefined): number {
  if (v === null || v === undefined) return 1;
  if (typeof v === "boolean") return 1;
  if (typeof v === "number") return 8;
  if (typeof v === "string") return utf8Len(v) + 1;
  if (Array.isArray(v)) return v.reduce((s: number, e) => s + valueSize(e), 0);
  const t = (v as any).__t;
  if (t === "ts" || t === "num" || t === "int") return 8;
  if (t === "geo") return 16;
  if (t === "bytes") return Math.floor(((v as any).b.length * 3) / 4);
  if (t === "ref") return pathSize((v as any).p);
  if (t === "vec") return 8 * (v as any).v.length;
  let n = 0;
  for (const k of Object.keys(v)) n += utf8Len(k) + 1 + valueSize((v as any)[k]);
  return n;
}

function pathSize(path: string): number {
  return path.split("/").reduce((s, seg) => s + utf8Len(seg) + 1, 0) + 16;
}

function checkPath(path: string) {
  const segs = path.split("/");
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === "." || seg === "..") serverInvalid(`Resource id "${seg}" is invalid because it is reserved (${path}).`);
    if (!RESERVED.test(seg)) continue;
    // Of the reserved ids only the numeric document ids, `__id<n>__`, are usable; collection ids never are.
    if (i % 2 === 1) {
      const n = numericIdOf(seg);
      if (n === 0n) serverInvalid("Document ID of type long must be non-zero");
      if (n !== null) continue;
      if (isMalformedNumericId(seg)) serverInvalid(malformedNumericIdMessage(seg));
    }
    serverInvalid(`Resource id "${seg}" is invalid because it is reserved (${path}).`);
  }
}

function checkFieldNames(v: Encoded | undefined, segs: string[] = []) {
  for (const s of segs) if (RESERVED.test(s)) serverInvalid(`Field name "${s}" is reserved (in "${canonicalFieldPath(segs)}").`);
  if (v === null || v === undefined || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const e of v) checkFieldNames(e);
    return;
  }
  if (typeof (v as any).__t === "string" && ["ts", "ref", "bytes", "geo", "vec", "num", "int"].includes((v as any).__t)) return;
  for (const k of Object.keys(v)) {
    if (RESERVED.test(k)) serverInvalid(`Field name "${k}" is reserved.`);
    checkFieldNames((v as any)[k]);
  }
}

function checkPrepared(p: PreparedWrite) {
  checkPath(p.path);
  if (p.kind === "delete") return;
  checkFieldNames(p.base);
  let size = pathSize(p.path) + 32 + (p.base ? valueSize(p.base) : 0);
  for (const [, segs, val] of p.ops) {
    checkFieldNames(val, segs);
    size += val === undefined ? 8 : valueSize(val);
  }
  if (size > MAX_DOCUMENT_BYTES) {
    serverInvalid(`Document "${p.path}" cannot be written because its size (${size} bytes) exceeds the maximum allowed size of ${MAX_DOCUMENT_BYTES} bytes.`);
  }
}

/** Turn a WriteOp into a base document + docstore_apply ops. Pure; validates like Firestore. */
export function prepareWrite(w: WriteOp, enc: EncodeOptions = {}): PreparedWrite {
  const p = prepareWriteInner(w, enc);
  checkPrepared(p);
  if (w.ifVersion !== undefined && w.ifVersion !== null) {
    if (typeof w.ifVersion !== "number" || !Number.isInteger(w.ifVersion) || w.ifVersion < 0) {
      throw new DocstoreError("invalid-argument", `ifVersion must be a non-negative integer (${w.path})`, { serverSide: true });
    }
    p.ifVersion = w.ifVersion;
  }
  return p;
}

function prepareWriteInner(w: WriteOp, enc: EncodeOptions): PreparedWrite {
  const path = assertDocumentPath(w.path);
  const plan = new WritePlan(enc);
  const wire = plan.wire;
  switch (w.op) {
    case "delete":
      return { kind: "delete", path, ops: [], precondition: w.precondition };
    case "create":
    case "set": {
      assertData(w.data, "data");
      const merge = w.op === "set" ? w.merge : undefined;
      if (!merge) {
        const after: ApplyOp[] = [];
        const base = plan.extract(w.data, [], false, after) ?? {};
        return { kind: w.op === "create" ? "create" : "set", path, base, ops: after };
      }
      if (merge === true) {
        const ops: ApplyOp[] = [];
        const walk = (obj: Record<string, unknown>, segs: string[]) => {
          for (const k of Object.keys(obj)) {
            checkKey(k, segs);
            const v = obj[k];
            const s = [...segs, storedKey(k, wire)];
            const t = asTransform(v, wire);
            if (t) {
              plan.transform(t, s, canonicalFieldPath(s));
              continue;
            }
            if (isPlainMap(v, wire) && Object.keys(v).length > 0) {
              walk(v, s);
              continue;
            }
            if (v === undefined && enc.ignoreUndefinedProperties) continue;
            const after: ApplyOp[] = [];
            const e = plan.extract(v, s, false, after);
            if (e !== undefined) ops.push(["set", s, e]);
            ops.push(...after);
          }
        };
        walk(w.data, []);
        return { kind: "merge", path, base: {}, ops: [...ops, ...plan.ops] };
      }
      if (!Array.isArray(merge)) throw new DocstoreError("invalid-argument", `"mergeFields" must be an array of field paths`);
      const ops: ApplyOp[] = [];
      for (const f of merge) {
        const user = parseFieldPath(String(f));
        const segs = storedSegments(user);
        let cur: any = w.data;
        for (const s of wire ? segs : user) {
          if (!isPlainMap(cur, wire) || !Object.prototype.hasOwnProperty.call(cur, s)) {
            throw new DocstoreError("invalid-argument", `Input data is missing for field "${canonicalFieldPath(user)}".`);
          }
          cur = cur[s];
        }
        const t = asTransform(cur, wire);
        if (t) {
          const p = new WritePlan(enc);
          p.transform(t, segs, canonicalFieldPath(segs));
          ops.push(...p.ops);
          continue;
        }
        const after: ApplyOp[] = [];
        const e = plan.extract(cur, segs, false, after);
        if (e !== undefined) ops.push(["set", segs, e]);
        ops.push(...after);
      }
      return { kind: "merge", path, base: {}, ops };
    }
    case "update": {
      assertData(w.data, "dataOrField");
      const keys = Object.keys(w.data);
      if (keys.length === 0) throw new DocstoreError("invalid-argument", "At least one field must be updated.");
      const parsed = keys.map((k) => parseFieldPath(k));
      for (let i = 0; i < parsed.length; i++) {
        for (let j = 0; j < parsed.length; j++) {
          if (i === j) continue;
          const a = parsed[i];
          const b = parsed[j];
          if (a.length <= b.length && a.every((s, x) => s === b[x])) {
            throw new DocstoreError("invalid-argument", `Field "${canonicalFieldPath(a)}" was specified multiple times.`);
          }
        }
      }
      const ops: ApplyOp[] = [];
      keys.forEach((k, i) => {
        const segs = storedSegments(parsed[i]);
        const v = w.data[k];
        if (v === undefined && enc.ignoreUndefinedProperties) return;
        const t = asTransform(v, wire);
        if (t) {
          const p = new WritePlan(enc);
          p.transform(t, segs, k);
          ops.push(...p.ops);
          return;
        }
        const after: ApplyOp[] = [];
        const e = plan.extract(v, segs, false, after);
        if (e !== undefined) ops.push(["set", segs, e]);
        ops.push(...after);
      });
      return { kind: "update", path, ops, precondition: w.precondition };
    }
  }
  throw new DocstoreError("invalid-argument", `Unknown write op ${(w as any).op}`);
}

// ---------- query timing ----------

/**
 * Optional observer told how long each docstore read/commit took (for example to fill a Server-Timing header).
 * Kept on globalThis so every loaded copy of this module reports to the same observer.
 */
const OBSERVER_KEY = Symbol.for("cinder.docstore.queryObserver");
export function setDocStoreQueryObserver(fn: ((ms: number) => void) | null): void {
  (globalThis as any)[OBSERVER_KEY] = fn;
}
export async function observeDocStoreQuery<T>(run: () => Promise<T>): Promise<T> {
  const obs: ((ms: number) => void) | null | undefined = (globalThis as any)[OBSERVER_KEY];
  if (!obs) return run();
  const t0 = performance.now();
  try {
    return await run();
  } finally {
    try {
      obs(performance.now() - t0);
    } catch {
      // an observer never breaks a query
    }
  }
}

// ---------- the store ----------

export class DocStore {
  readonly pool: Pool;
  readonly schema: string;
  readonly ignoreUndefinedProperties: boolean;
  readonly inputMode: "wire" | "js";
  private readonly S: string;
  private readonly T: string;
  private readonly SEQ: string;

  constructor(pool: Pool, opts: DocStoreOptions = {}) {
    this.pool = pool;
    this.schema = opts.schema ?? DEFAULT_SCHEMA;
    this.ignoreUndefinedProperties = !!opts.ignoreUndefinedProperties;
    this.inputMode = opts.inputMode ?? "wire";
    this.S = quoteIdent(this.schema);
    this.T = `${this.S}.docstore_docs`;
    this.SEQ = `nextval('${this.S.replace(/'/g, "''")}.docstore_version_seq')`;
  }

  /** Create table, sequence, indexes and helper functions in this store's schema. */
  ensureSchema(): Promise<void> {
    return ensureSchema(this.pool, { schema: this.schema });
  }

  private get enc(): EncodeOptions {
    return { ignoreUndefinedProperties: this.ignoreUndefinedProperties, mode: this.inputMode };
  }

  // ----- reads -----

  async get(path: string, client: Client = this.pool): Promise<DocRecord | null> {
    const p = assertDocumentPath(path);
    const r = await observeDocStoreQuery(() => client.query(prepared(`select ${DOC_COLUMNS} from ${this.T} where path = $1 and not deleted`, [p])));
    return r.rows.length ? rowToRecord(r.rows[0]) : null;
  }

  /** Results in the order of `paths` (null for missing documents). */
  async getAll(paths: string[], client: Client = this.pool): Promise<(DocRecord | null)[]> {
    if (paths.length === 0) return [];
    const ps = paths.map(assertDocumentPath);
    const r = await observeDocStoreQuery(() => client.query(prepared(`select ${DOC_COLUMNS} from ${this.T} where path = any($1::text[]) and not deleted`, [ps])));
    const byPath = new Map<string, DocRecord>();
    for (const row of r.rows) byPath.set(row.path, rowToRecord(row));
    return ps.map((p) => byPath.get(p) ?? null);
  }

  async query(spec: QuerySpec, client: Client = this.pool, forUpdate = false): Promise<DocRecord[]> {
    const { sql, params } = compileQuery(spec, { schema: this.schema, forUpdate });
    const r = await observeDocStoreQuery(() => client.query(sql, params));
    return r.rows.map(rowToRecord);
  }

  async count(spec: QuerySpec, client: Client = this.pool): Promise<number> {
    const { sql, params } = compileCount(spec, { schema: this.schema });
    const r = await observeDocStoreQuery(() => client.query(sql, params));
    return Number(r.rows[0].count);
  }

  /** count / sum / average over a query in one SQL statement (see aggregate.ts for the Firestore semantics). */
  async aggregate(spec: QuerySpec, aggs: readonly AggregateSpec[], client: Client = this.pool): Promise<AggregateResult> {
    const c = compileAggregate(spec, aggs, { schema: this.schema });
    const r = await observeDocStoreQuery(() => client.query(c.sql, c.params));
    return c.decode(r.rows[0]);
  }

  /**
   * Vector search over the query's filters (vector.ts): pgvector when the extension is installed, else in memory.
   * Returns full records, nearest first, with their exact distance.
   */
  async findNearest(spec: QuerySpec, v: VectorSearch, client: Client = this.pool): Promise<{ rec: DocRecord; distance: number }[]> {
    const rows = await observeDocStoreQuery(() =>
      findNearest(client, spec, v, { schema: this.schema, columns: DOC_COLUMNS, mapRow: (row) => ({ data: row.data, row }) })
    );
    return rows.map((x) => ({ rec: rowToRecord(x.row.row), distance: x.distance }));
  }

  /** EXPLAIN of a query (see explain.ts); with analyze the statement runs and executionStats is filled in. */
  async explainQuery(spec: QuerySpec, opts: { analyze?: boolean } = {}, client: Client = this.pool): Promise<ExplainMetricsData> {
    const { sql, params } = compileQuery(spec, { schema: this.schema });
    return observeDocStoreQuery(() => explainStatement(client, sql, params, { analyze: opts.analyze, schema: this.schema }));
  }

  /** EXPLAIN of an aggregation; resultsReturned is 1, like Firestore. */
  async explainAggregate(spec: QuerySpec, aggs: readonly AggregateSpec[], opts: { analyze?: boolean } = {}, client: Client = this.pool): Promise<ExplainMetricsData> {
    const c = compileAggregate(spec, aggs, { schema: this.schema });
    return observeDocStoreQuery(() => explainStatement(client, c.sql, c.params, { analyze: opts.analyze, schema: this.schema, resultsReturned: () => 1 }));
  }

  /** Ids of collections directly under a document ('' for root collections). */
  async listCollectionIds(docPath: string, client: Client = this.pool): Promise<string[]> {
    const segs = splitPath(docPath);
    if (segs.length % 2 !== 0) throw new DocstoreError("invalid-argument", `listCollections needs a document path, got "${docPath}"`);
    let r;
    if (segs.length === 0) {
      r = await client.query(`select distinct split_part(path, '/', 1) as id from ${this.T} where not deleted order by 1`);
    } else {
      const prefix = segs.join("/") + "/";
      r = await client.query(
        `select distinct split_part(substr(path, $2), '/', 1) as id from ${this.T} where path like $1 and not deleted order by 1`,
        [likePrefix(prefix), prefix.length + 1]
      );
    }
    return r.rows.map((x: any) => x.id).filter(Boolean);
  }

  /**
   * Document ids in a collection, including "missing" documents that only have subcollections
   * (like Firestore's listDocuments()).
   */
  async listDocumentIds(collectionPath: string, client: Client = this.pool): Promise<string[]> {
    const p = assertCollectionPath(collectionPath);
    const prefix = p + "/";
    const r = await client.query(
      `select distinct split_part(substr(path, $2), '/', 1) as id from ${this.T} where path like $1 and not deleted order by 1`,
      [likePrefix(prefix), prefix.length + 1]
    );
    return r.rows.map((x: any) => x.id).filter(Boolean).sort(compareSegments);
  }

  // ----- writes -----

  /** Apply ops atomically (one statement when there is one op, else a transaction). */
  commit(ops: WriteOp[], opts: CommitOptions = {}): Promise<CommitResult> {
    return observeDocStoreQuery(() => this.commitUnobserved(ops, opts));
  }

  private async commitUnobserved(ops: WriteOp[], opts: CommitOptions = {}): Promise<CommitResult> {
    const prepared = ops.map((o) => prepareWrite(o, this.enc));
    const idem = opts.idempotency;
    const expect = opts.expectVersions && Object.keys(opts.expectVersions).length ? opts.expectVersions : undefined;
    const checked = !!expect || prepared.some((p) => p.ifVersion !== undefined);
    if (prepared.length === 0 && !idem) {
      const r = await this.pool.query(`select (extract(epoch from now()) * 1000000)::bigint as us`);
      const t = microsToTime(r.rows[0].us);
      return { version: 0, results: [], commitTime: t };
    }
    if (prepared.length === 1 && !idem && !checked) return this.applyPrepared(this.pool, prepared);
    return this.withClient(async (c) => {
      await c.query("begin");
      try {
        if (idem) {
          const prior = await this.claimKey(c, idem.scope, idem.key);
          if (prior) {
            await c.query("rollback");
            return prior;
          }
        }
        if (checked) await this.checkVersions(c, prepared, expect);
        const res = await this.applyPrepared(c, prepared);
        if (idem) {
          await c.query(`update ${this.S}.docstore_write_keys set result = $3::jsonb where scope = $1 and key = $2`, [
            idem.scope,
            idem.key,
            JSON.stringify(res),
          ]);
        }
        await c.query("commit");
        if (idem) this.maybePruneKeys();
        return res;
      } catch (e) {
        await c.query("rollback").catch(() => {});
        throw e;
      }
    });
  }

  /**
   * Insert the idempotency key (blocking while a concurrent commit with the same key is in flight).
   * Returns the stored result when the key was already committed.
   */
  private async claimKey(c: Client, scope: string, key: string): Promise<CommitResult | null> {
    const ins = await c.query(
      `insert into ${this.S}.docstore_write_keys (scope, key) values ($1, $2) on conflict (scope, key) do nothing returning 1`,
      [scope, key]
    );
    if (ins.rows.length) return null;
    const r = await c.query(
      `select result, created_at > now() - make_interval(secs => $3::float8 / 1000) as fresh from ${this.S}.docstore_write_keys where scope = $1 and key = $2 for update`,
      [scope, key, WRITE_KEY_TTL_MS]
    );
    const row = r.rows[0];
    if (row && row.fresh && row.result) return row.result as CommitResult;
    // Expired (or a result-less leftover): take the key over and apply the write.
    await c.query(`update ${this.S}.docstore_write_keys set result = null, created_at = now() where scope = $1 and key = $2`, [scope, key]);
    return null;
  }

  private pruneCounter = 0;

  private maybePruneKeys() {
    if (++this.pruneCounter % 200 !== 1) return;
    this.pool
      .query(`delete from ${this.S}.docstore_write_keys where created_at < now() - make_interval(secs => $1::float8 / 1000)`, [WRITE_KEY_TTL_MS])
      .catch(() => {});
  }

  /** Enforce ifVersion: lock the documents and compare their versions (first op per path wins). */
  private async checkVersions(c: Client, prepared: PreparedWrite[], expect?: Record<string, number>): Promise<void> {
    const expected = new Map<string, number>();
    for (const p of prepared) if (p.ifVersion !== undefined && !expected.has(p.path)) expected.set(p.path, p.ifVersion);
    if (expect) {
      const written = new Set(prepared.map((p) => p.path));
      const readOnly: [string, number][] = [];
      for (const [path, v] of Object.entries(expect)) {
        if (!Number.isInteger(v) || v < 0) throw new DocstoreError("invalid-argument", `expectVersions[${path}] must be a non-negative integer`, { serverSide: true });
        // A written document is locked and compared below; its own ifVersion (if any) must agree.
        if (written.has(path)) {
          const own = expected.get(path);
          if (own !== undefined && own !== v) throw new DocstoreError("aborted", `Transaction aborted: ${path} changed since it was read`);
          expected.set(path, v);
        } else readOnly.push([path, v]);
      }
      if (readOnly.length) {
        // Not materialised as tombstones (these paths are not written); existing rows are share-locked.
        const r = await c.query(`select path, version from ${this.T} where path = any($1::text[]) and not deleted for share`, [readOnly.map(([p]) => p)]);
        const have = new Map<string, number>(r.rows.map((x: any) => [x.path, Number(x.version)]));
        for (const [path, want] of readOnly) {
          if ((have.get(path) ?? 0) !== want) throw new DocstoreError("aborted", `Transaction aborted: ${path} changed since it was read`);
        }
      }
    }
    // _lockGet materialises missing documents as tombstones so a concurrent create waits for us.
    const paths = [...expected.keys()];
    const recs = await this._lockGet(c, paths);
    const cur = new Map<string, number>();
    recs.forEach((r, i) => r && cur.set(paths[i], r.version));
    for (const [path, want] of expected) {
      const have = cur.get(path) ?? 0;
      if (have !== want) {
        throw new DocstoreError(
          "aborted",
          want === 0
            ? `Transaction aborted: ${path} was created by another write`
            : `Transaction aborted: ${path} changed since it was read (version ${want}, now ${have || "missing"})`
        );
      }
    }
  }

  /**
   * Apply wire WriteOps ({"__fv": ...} transforms, tagged values) atomically.
   * This is the `commitWrites` the realtime gateway and the REST server use.
   */
  commitWireOps = (ops: WriteOp[], opts: CommitOptions = {}): Promise<CommitResult> => this.commit(ops, opts);

  set(path: string, data: Record<string, unknown>, opts: { merge?: boolean; mergeFields?: string[] } = {}) {
    const merge = opts.mergeFields ?? (opts.merge ? true : undefined);
    return this.commit([{ op: "set", path, data, merge }]).then((r) => r.results[0]);
  }

  update(path: string, data: Record<string, unknown>, precondition?: Precondition) {
    return this.commit([{ op: "update", path, data, precondition }]).then((r) => r.results[0]);
  }

  create(path: string, data: Record<string, unknown>) {
    return this.commit([{ op: "create", path, data }]).then((r) => r.results[0]);
  }

  delete(path: string, precondition?: Precondition) {
    return this.commit([{ op: "delete", path, precondition }]).then((r) => r.results[0]);
  }

  private async withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    let broken = false;
    try {
      return await fn(c);
    } catch (e: any) {
      // Connection-level failures leave the client unusable: destroy it instead of returning it.
      broken = !(e instanceof DocstoreError) && !/^[0-9A-Z]{5}$/.test(String(e?.code ?? ""));
      throw e;
    } finally {
      c.release(broken || undefined);
    }
  }

  private async applyPrepared(c: Client, prepared: PreparedWrite[]): Promise<CommitResult> {
    const results: WriteResult[] = [];
    let max = 0;
    let commitTime: TimeValue | null = null;
    for (const w of prepared) {
      const r = await this.applyOne(c, w);
      results.push(r);
      if (r.version > max) max = r.version;
      if (r.version > 0 && (!commitTime || BigInt(timeToMicros(r.updateTime)) > BigInt(timeToMicros(commitTime)))) commitTime = r.updateTime;
    }
    if (!commitTime) {
      const r = await c.query(`select (extract(epoch from now()) * 1000000)::bigint as us`);
      commitTime = microsToTime(r.rows[0].us);
    }
    for (const r of results) if (r.version === 0) r.updateTime = commitTime;
    return { version: max, results, commitTime };
  }

  private async applyOne(c: Client, w: PreparedWrite): Promise<WriteResult> {
    const T = this.T;
    const S = this.S;
    const ret = `returning version, (extract(epoch from update_time) * 1000000)::bigint as update_us`;
    const out = (row: any): WriteResult => ({ path: w.path, version: Number(row.version), updateTime: microsToTime(row.update_us) });
    const parts = docParts(w.path);
    const ops = JSON.stringify(w.ops);
    // Commit time (header, "Update times"), read once per statement as c.ts; over a row another transaction wrote,
    // also past that row's update time.
    const commitTs = `(select ${S}.docstore_commit_ts() as ts) c`;
    const rowTs = rowUpdateTimeSql;
    const tsJson = (x: string) => `${S}.docstore_ts_json(${x})`;
    switch (w.kind) {
      case "set":
      case "merge":
      case "create": {
        const newData = `${S}.docstore_apply($5::jsonb, $6::jsonb, ${tsJson("c.ts")})`;
        // On conflict the proposed row's update_time is this statement's commit time.
        const ts = rowTs("excluded.update_time");
        const conflictData =
          w.kind === "merge"
            ? `${S}.docstore_apply(case when t.deleted then '{}'::jsonb else t.data end, $6::jsonb, ${tsJson(ts)})`
            : w.ops.some((o) => o[0] === "ts")
              ? `${S}.docstore_apply($5::jsonb, $6::jsonb, ${tsJson(ts)})`
              : `excluded.data`;
        // A write that leaves the document unchanged is a no-op (no new version, same update time),
        // as in Firestore, so listeners do not fire.
        const sql =
          `insert into ${T} as t (path, parent, coll_id, doc_id, data, create_time, update_time) select $1, $2, $3, $4, ${newData}, c.ts, c.ts from ${commitTs} ` +
          `on conflict (path) do update set doc_id = excluded.doc_id, data = ${conflictData}, deleted = false, version = ${this.SEQ}, ` +
          `update_time = ${ts}, create_time = case when t.deleted then ${ts} else t.create_time end` +
          (w.kind === "create" ? ` where t.deleted ` : ` where t.deleted or t.data is distinct from ${conflictData} `) +
          ret;
        const r = await c.query(prepared(sql, [parts.path, parts.parent, parts.collId, parts.docKey, JSON.stringify(w.base ?? {}), ops]));
        if (r.rows.length === 0) {
          if (w.kind === "create") throw new DocstoreError("already-exists", `Document already exists: ${w.path}`);
          return this.noop(c, w.path);
        }
        return out(r.rows[0]);
      }
      case "update": {
        const params: unknown[] = [w.path, ops];
        let pre = "";
        if (w.precondition?.lastUpdateTime) {
          params.push(timeToMicros(w.precondition.lastUpdateTime));
          pre = ` and (extract(epoch from update_time) * 1000000)::bigint = $3::bigint`;
        }
        const newData = `${S}.docstore_apply(t.data, $2::jsonb, ${tsJson(rowTs("c.ts"))})`;
        const r = await c.query(
          prepared(
            `with cur as (select path, (not deleted${pre}) as ok from ${T} where path = $1 and not deleted), ` +
              `upd as (update ${T} t set data = ${newData}, version = ${this.SEQ}, update_time = ${rowTs("c.ts")} ` +
              `from cur, ${commitTs} where t.path = cur.path and cur.ok and t.data is distinct from ${newData} ${ret.replace("returning version", "returning t.version as version").replace("update_time)", "t.update_time)")}) ` +
              `select (select ok from cur) as ok, upd.* from (select 1) one left join upd on true`,
            params
          )
        );
        const row = r.rows[0];
        if (row.ok === null) throw new DocstoreError("not-found", `No document to update: ${w.path}`);
        if (row.ok === false) throw new DocstoreError("failed-precondition", `The update time of ${w.path} does not match the precondition`);
        if (row.version === null) return this.noop(c, w.path);
        return out(row);
      }
      case "delete": {
        const params: unknown[] = [w.path];
        let pre = "";
        if (w.precondition?.lastUpdateTime) {
          params.push(timeToMicros(w.precondition.lastUpdateTime));
          pre = ` and (extract(epoch from update_time) * 1000000)::bigint = $2::bigint`;
        }
        const r = await c.query(
          prepared(`update ${T} t set deleted = true, data = '{}'::jsonb, version = ${this.SEQ}, update_time = ${rowTs("c.ts")} from ${commitTs} ` + `where path = $1 and not deleted${pre} ${ret}`, params)
        );
        if (r.rows.length === 0) {
          const exists = pre ? await this.exists(c, w.path) : false;
          if (exists) throw new DocstoreError("failed-precondition", `The update time of ${w.path} does not match the precondition`);
          if (w.precondition?.exists === true || pre) throw new DocstoreError("not-found", `No document to delete: ${w.path}`);
          return { path: w.path, version: 0, updateTime: { seconds: 0, nanos: 0 } };
        }
        if (w.precondition?.exists === false) {
          throw new DocstoreError("already-exists", `Document already exists: ${w.path}`);
        }
        return out(r.rows[0]);
      }
    }
  }

  /** Result for a write that changed nothing (no new version; writeTime becomes the commit time). */
  private async noop(_c: Client, path: string): Promise<WriteResult> {
    return { path, version: 0, updateTime: { seconds: 0, nanos: 0 } };
  }

  private async exists(c: Client, path: string): Promise<boolean> {
    const r = await c.query(prepared(`select 1 from ${this.T} where path = $1 and not deleted`, [path]));
    return r.rows.length > 0;
  }

  // ----- transactions -----

  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>, opts: TransactionOptions = {}): Promise<T> {
    const maxAttempts = opts.maxAttempts ?? 5;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new DocstoreError("invalid-argument", `Value for argument "maxAttempts" must be a positive integer`);
    }
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const c = await this.pool.connect();
      let release = true;
      let conflicted = false;
      try {
        const tx = new Transaction(this, c, !!opts.readOnly, lockWaitFor(attempt - 1, opts.lockWaitMs));
        await tx._begin();
        try {
          const value = await fn(tx);
          await tx._commit();
          await c.query("commit");
          return value;
        } catch (e) {
          // Reads the callback left running (Promise.all) must be over before the connection is someone else's.
          await tx._end();
          await c.query("rollback").catch(() => {
            release = false;
          });
          // The read's error may reach us wrapped by the caller's own layers.
          conflicted = tx._conflicted;
          throw e;
        } finally {
          tx._close();
        }
      } catch (e) {
        lastErr = e;
        const retryable = conflicted || isRetryable(e);
        if (!retryable || attempt === maxAttempts) {
          if (retryable) {
            throw new DocstoreError("aborted", `Transaction failed after ${maxAttempts} attempts: ${(e as Error).message}`);
          }
          throw e;
        }
        await new Promise((r) => setTimeout(r, Math.min(1000, 10 * 2 ** attempt) * (0.5 + Math.random())));
      } finally {
        if (release) c.release();
        else c.release(true);
      }
    }
    throw lastErr;
  }

  /** @internal used by Transaction */
  async _lockGet(c: Client, paths: string[]): Promise<(DocRecord | null)[]> {
    const ps = paths.map(assertDocumentPath);
    const sorted = [...new Set(ps)].sort();
    // Materialise missing documents as tombstones so they can be row-locked.
    const parts = sorted.map(docParts);
    await c.query(
      `insert into ${this.T} (path, parent, coll_id, doc_id, data, deleted) ` +
        `select p, pa, co, d, '{}'::jsonb, true from unnest($1::text[], $2::text[], $3::text[], $4::text[]) as u(p, pa, co, d) ` +
        `order by p on conflict (path) do nothing`,
      [parts.map((x) => x.path), parts.map((x) => x.parent), parts.map((x) => x.collId), parts.map((x) => x.docKey)]
    );
    const r = await c.query(prepared(`select ${DOC_COLUMNS} from ${this.T} where path = any($1::text[]) order by path for update`, [sorted]));
    const byPath = new Map<string, DocRecord>();
    for (const row of r.rows) if (!row.deleted) byPath.set(row.path, rowToRecord(row));
    return ps.map((p) => byPath.get(p) ?? null);
  }

  /** @internal */
  _prepare(ops: WriteOp[]): PreparedWrite[] {
    return ops.map((o) => prepareWrite(o, this.enc));
  }

  /** @internal */
  _apply(c: Client, prepared: PreparedWrite[]): Promise<CommitResult> {
    return this.applyPrepared(c, prepared);
  }
}

function likePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (m) => "\\" + m) + "%";
}

/** Transaction handle passed to runTransaction's callback. Writes are buffered until commit. */
export class Transaction {
  private writes: WriteOp[] = [];
  private closed = false;
  result: CommitResult | null = null;
  /** Version of every document read (0 = missing). */
  private readonly reads = new Map<string, number>();
  /** Set once a read gave up waiting: no locks are held, and the commit checks `reads` instead. */
  private lockFree = false;
  /** The last read: one at a time, so a read that fails does not take one behind it along. */
  private last: Promise<unknown> = Promise.resolve();
  /** @internal Another transaction got in the way: running this one again can succeed. */
  _conflicted = false;

  constructor(
    private readonly store: DocStore,
    private readonly client: PoolClient,
    readonly readOnly: boolean,
    private readonly lockWaitMs: number = LOCK_WAIT_MS
  ) {}

  /** @internal Opens the Postgres transaction. */
  async _begin(): Promise<void> {
    if (this.readOnly) await this.client.query("begin isolation level repeatable read read only");
    else await this.client.query(this.lockWaitMs > 0 ? `begin; set local lock_timeout = ${Math.round(this.lockWaitMs)}` : "begin");
  }

  private conflict(path: string): never {
    this._conflicted = true;
    throw new DocstoreError("aborted", `Transaction aborted: ${path} changed since it was read`);
  }

  /** Runs a read with locks, or, after one has waited too long for them, without (header, "Transactions"). */
  private read(paths: string[] | null, locked: () => Promise<(DocRecord | null)[]>, plain: () => Promise<(DocRecord | null)[]>): Promise<(DocRecord | null)[]> {
    const run = async () => {
      if (this.closed) throw new DocstoreError("failed-precondition", "The transaction has already finished");
      let docs: (DocRecord | null)[] | undefined;
      if (!this.lockFree) {
        try {
          docs = await locked();
        } catch (e: any) {
          if (!(this.lockWaitMs > 0) || (e?.code !== LOCK_NOT_AVAILABLE && !isRetryable(e))) {
            if (isRetryable(e)) this._conflicted = true;
            throw e;
          }
          // Ended meanwhile: whoever ended it rolls back, and a new one here would stay open on a connection given back.
          if (this.closed) throw e;
          // Waited too long, or in a circle (each reads what the other has read). Postgres has ended the transaction,
          // and with it every lock. Nothing is written yet, so a new one goes on.
          await this.client.query("rollback; begin");
          this.lockFree = true;
        }
      }
      if (!docs) {
        docs = await plain();
        // What was read before must still be current, or the caller would see two states of the database at once.
        await this.checkReads((ps) => this.store.getAll(ps, this.client));
      }
      docs.forEach((d, i) => {
        const path = d?.path ?? paths![i];
        const version = d?.version ?? 0;
        if ((this.reads.get(path) ?? version) !== version) this.conflict(path);
        this.reads.set(path, version);
      });
      return docs;
    };
    const p = this.last.then(run);
    this.last = p.catch(() => {});
    return p;
  }

  private async checkReads(get: (paths: string[]) => Promise<(DocRecord | null)[]>): Promise<void> {
    const paths = [...this.reads.keys()];
    if (!paths.length) return;
    const now = await get(paths);
    paths.forEach((p, i) => {
      if ((now[i]?.version ?? 0) !== this.reads.get(p)) this.conflict(p);
    });
  }

  /**
   * @internal Before the writes of a commit: they wait for locks as long as it takes, and when reads went without
   * locks, everything read is locked here (missing documents too) and must not have changed.
   */
  async _beforeWrites(paths: string[]): Promise<void> {
    if (this.readOnly) return;
    await this.last;
    if (!this.lockFree) {
      if (this.lockWaitMs > 0 && paths.some((p) => !this.reads.has(p))) await this.client.query("set local lock_timeout to default");
      return;
    }
    if (paths.length) await this.checkReads((ps) => this.store._lockGet(this.client, ps));
  }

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

  async get(path: string): Promise<DocRecord | null> {
    this.checkRead();
    if (this.readOnly) return this.store.get(path, this.client);
    return (await this.getAll([path]))[0];
  }

  async getAll(paths: string[]): Promise<(DocRecord | null)[]> {
    this.checkRead();
    if (paths.length === 0) return [];
    if (this.readOnly) return this.store.getAll(paths, this.client);
    return this.read(paths, () => this.store._lockGet(this.client, paths), () => this.store.getAll(paths, this.client));
  }

  async query(spec: QuerySpec): Promise<DocRecord[]> {
    this.checkRead();
    if (this.readOnly) return this.store.query(spec, this.client);
    return (await this.read(null, () => this.store.query(spec, this.client, true), () => this.store.query(spec, this.client))) as DocRecord[];
  }

  async count(spec: QuerySpec): Promise<number> {
    this.checkRead();
    await this.last;
    return this.store.count(spec, this.client);
  }

  async aggregate(spec: QuerySpec, aggs: readonly AggregateSpec[]): Promise<AggregateResult> {
    this.checkRead();
    await this.last;
    return this.store.aggregate(spec, aggs, this.client);
  }

  write(op: WriteOp): this {
    this.checkWrite();
    // Validate eagerly so errors surface at the call site, like firebase-admin.
    this.store._prepare([op]);
    this.writes.push(op);
    return this;
  }

  set(path: string, data: Record<string, unknown>, opts: { merge?: boolean; mergeFields?: string[] } = {}): this {
    const merge = opts.mergeFields ?? (opts.merge ? true : undefined);
    return this.write({ op: "set", path, data, merge });
  }

  update(path: string, data: Record<string, unknown>, precondition?: Precondition): this {
    return this.write({ op: "update", path, data, precondition });
  }

  create(path: string, data: Record<string, unknown>): this {
    return this.write({ op: "create", path, data });
  }

  delete(path: string, precondition?: Precondition): this {
    return this.write({ op: "delete", path, precondition });
  }

  /** @internal */
  async _commit(): Promise<void> {
    if (this.writes.length === 0) return;
    const prepared = this.store._prepare(this.writes);
    await this._beforeWrites(prepared.map((w) => w.path));
    this.result = await this.store._apply(this.client, prepared);
  }

  /** @internal */
  _close() {
    this.closed = true;
  }

  /** @internal No more reads, and none still on its way: from here the connection is the caller's. */
  async _end(): Promise<void> {
    this.closed = true;
    await this.last;
  }
}

/** Standalone form of DocStore.commitWireOps for callers that only hold a pool. */
export function commitWireOps(store: DocStore, ops: WriteOp[], opts: CommitOptions = {}): Promise<CommitResult> {
  return store.commit(ops, opts);
}
