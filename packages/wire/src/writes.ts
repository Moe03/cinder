// Firestore Write messages (proto3 JSON) -> cinder write ops, and the commit executor that applies them with
// Firestore's semantics: preconditions checked write by write (a create then an update of one document in a batch
// works), field transforms reporting their results, verify writes, and optional version checks for documents a
// policy or an optimistic transaction read.

import type { PoolClient } from "pg";
import { DocStore, type WriteOp as CoreWriteOp, type DocRecord, type TimeValue } from "@cinderdb/core";
import { escapeKey, quoteIdent, unescapeKey } from "@cinderdb/core";
import { WireError } from "./errors";
import { docPathOf, documentName, fromFields, fromValue, getAtPath, joinFieldPath, splitFieldPath, toValue, type DbRef, type JsonValue } from "./values";

function invalid(msg: string): never {
  throw new WireError("invalid-argument", msg);
}

export type Precondition = { exists: boolean } | { updateTime: TimeValue };

export interface TransformRef {
  segs: string[];
  kind: "serverTimestamp" | "increment" | "arrayUnion" | "arrayRemove" | "maximum" | "minimum";
}

/** One translated Write: the cinder op (absent for verify), its precondition and the transforms it carries. */
export interface PlannedWrite {
  path: string;
  op?: CoreWriteOp;
  precondition?: Precondition;
  transforms: TransformRef[];
  /** "verify" writes only check their precondition. */
  verify?: boolean;
}

function precondition(cd: any): Precondition | undefined {
  if (!cd || typeof cd !== "object") return undefined;
  if (cd.exists !== undefined) {
    if (typeof cd.exists !== "boolean") invalid("Invalid precondition exists");
    return { exists: cd.exists };
  }
  if (cd.updateTime !== undefined) {
    const t = cd.updateTime;
    const ts = typeof t === "string" ? parseTs(t) : { seconds: Number(t.seconds ?? 0), nanos: Number(t.nanos ?? 0) };
    return { updateTime: ts };
  }
  return undefined;
}

function parseTs(s: string): TimeValue {
  const v = fromValue({ timestampValue: s }, { projectId: "-", databaseId: "-" }) as { s: number; n: number };
  return { seconds: v.s, nanos: v.n };
}

/** Puts `value` at the user field path `segs` of a cinder data object, creating maps on the way. */
function putAt(data: Record<string, unknown>, segs: readonly string[], value: unknown): void {
  let cur: Record<string, unknown> = data;
  for (let i = 0; i < segs.length - 1; i++) {
    const k = escapeKey(segs[i]);
    const next = cur[k];
    if (!next || typeof next !== "object" || Array.isArray(next) || typeof (next as any).__t === "string" || typeof (next as any).__fv === "string") {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  cur[escapeKey(segs[segs.length - 1])] = value;
}

function transformSentinel(t: any, db: DbRef): { sentinel: Record<string, unknown>; kind: TransformRef["kind"] } {
  if (t.setToServerValue !== undefined) {
    if (t.setToServerValue !== "REQUEST_TIME" && t.setToServerValue !== 1) invalid("Invalid server value");
    return { sentinel: { __fv: "serverTimestamp" }, kind: "serverTimestamp" };
  }
  if (t.increment !== undefined) {
    const v = fromValue(t.increment, db);
    if (numeric(v) === null) invalid("increment needs a number");
    // A whole double looks like an integer once decoded, and adding a double gives a double, not an exact integer.
    const double = t.increment.doubleValue !== undefined && Number.isSafeInteger(v);
    return { sentinel: { __fv: "increment", v, ...(double ? { double: true } : {}) }, kind: "increment" };
  }
  if (t.appendMissingElements !== undefined) {
    return { sentinel: { __fv: "arrayUnion", v: (t.appendMissingElements.values ?? []).map((x: unknown) => fromValue(x, db, true)) }, kind: "arrayUnion" };
  }
  if (t.removeAllFromArray !== undefined) {
    return { sentinel: { __fv: "arrayRemove", v: (t.removeAllFromArray.values ?? []).map((x: unknown) => fromValue(x, db, true)) }, kind: "arrayRemove" };
  }
  if (t.maximum !== undefined || t.minimum !== undefined) {
    const kind = t.maximum !== undefined ? "maximum" : "minimum";
    const v = fromValue(t[kind], db);
    if (numeric(v) === null) invalid(`${kind} needs a number`);
    // Resolved by the executor against the document as it is when the write applies (see resolveMinMax).
    return { sentinel: { __fv: kind, v }, kind };
  }
  invalid("Field transform has no transform type");
}

/**
 * The number a stored value holds (NaN and the infinities included), null when it is not a number. An integer beyond
 * 2^53 is a BigInt: `<` and `>` compare it with a number exactly.
 */
function numeric(v: unknown): number | bigint | null {
  if (typeof v === "number") return v;
  if (v && typeof v === "object" && (v as any).__t === "int") return BigInt((v as any).v);
  if (v && typeof v === "object" && (v as any).__t === "num") return Number((v as any).v);
  return null;
}

/**
 * Firestore's maximum / minimum: a missing or non-numeric field takes the operand; NaN on either side gives NaN;
 * equal values (3 and 3.0, 0 and -0.0) keep the stored one; otherwise the larger (smaller) operand wins.
 */
function minMax(kind: "maximum" | "minimum", stored: unknown, operand: unknown): unknown {
  const a = numeric(stored);
  const b = numeric(operand);
  if (a === null) return operand;
  if (Number.isNaN(a as number)) return stored;
  if (Number.isNaN(b as number)) return operand;
  return (kind === "maximum" ? b! > a : b! < a) ? operand : stored;
}

const isMinMax = (v: unknown): v is { __fv: "maximum" | "minimum"; v: unknown } =>
  !!v && typeof v === "object" && !Array.isArray(v) && ((v as any).__fv === "maximum" || (v as any).__fv === "minimum");

/** Replaces maximum / minimum sentinels in a write's data by their values against the current document. */
function resolveMinMax(op: CoreWriteOp, cur: DocRecord | null, transforms: TransformRef[]): CoreWriteOp {
  if (op.op === "delete" || !transforms.some((t) => t.kind === "maximum" || t.kind === "minimum")) return op;
  const data = (op as any).data as Record<string, unknown>;
  // A full overwrite starts from nothing; merges and updates from the stored document.
  const base = op.op === "set" && !(op as any).merge ? null : ((cur?.data as Record<string, unknown> | undefined) ?? null);
  const storedAt = (segs: string[]) => (base ? getAtPath(base as any, segs) : undefined);
  if (op.op === "update") {
    const next: Record<string, unknown> = { ...data };
    for (const [k, v] of Object.entries(data)) if (isMinMax(v)) next[k] = minMax(v.__fv, storedAt(splitFieldPath(k)), v.v);
    return { ...op, data: next } as CoreWriteOp;
  }
  const walk = (node: Record<string, unknown>, segs: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      const here = [...segs, unescapeKey(k)];
      if (isMinMax(v)) out[k] = minMax(v.__fv, storedAt(here), v.v);
      else if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as any).__t !== "string" && typeof (v as any).__fv !== "string") out[k] = walk(v as Record<string, unknown>, here);
      else out[k] = v;
    }
    return out;
  };
  return { ...op, data: walk(data, []) } as CoreWriteOp;
}

/** Translates one Firestore Write. */
export function planWrite(w: any, db: DbRef): PlannedWrite {
  if (!w || typeof w !== "object") invalid("Invalid write");
  const ops = ["update", "delete", "verify", "transform"].filter((k) => w[k] !== undefined);
  if (ops.length !== 1) invalid("A write must have exactly one of update, delete, verify, transform");
  const pre = precondition(w.currentDocument);
  if (w.delete !== undefined) {
    const path = docPathOf(db, w.delete);
    return { path, op: { op: "delete", path }, precondition: pre, transforms: [] };
  }
  if (w.verify !== undefined) {
    const path = docPathOf(db, w.verify);
    if (!pre) invalid("A verify write needs a precondition");
    return { path, precondition: pre, transforms: [], verify: true };
  }
  const isTransformOnly = w.transform !== undefined;
  const path = docPathOf(db, isTransformOnly ? w.transform.document : w.update?.name);
  const fieldTransforms: any[] = isTransformOnly ? (w.transform.fieldTransforms ?? []) : (w.updateTransforms ?? []);
  const data = isTransformOnly ? {} : fromFields(w.update?.fields, db);
  const transforms: TransformRef[] = [];
  const tPaths: string[] = [];
  const sentinels: { segs: string[]; sentinel: Record<string, unknown> }[] = [];
  for (const t of fieldTransforms) {
    const segs = splitFieldPath(t?.fieldPath);
    const { sentinel, kind } = transformSentinel(t, db);
    transforms.push({ segs, kind });
    sentinels.push({ segs, sentinel });
    tPaths.push(joinFieldPath(segs));
  }
  const mask: string[] | undefined = isTransformOnly ? [] : w.updateMask ? (w.updateMask.fieldPaths ?? []) : undefined;
  if (mask === undefined) {
    // Full overwrite (set), or create when the document must not exist.
    for (const s of sentinels) putAt(data, s.segs, s.sentinel);
    const op: CoreWriteOp = pre && "exists" in pre && pre.exists === false ? { op: "create", path, data } : { op: "set", path, data };
    if (pre && "exists" in pre && pre.exists === false) return { path, op, transforms };
    return { path, op, precondition: pre, transforms };
  }
  const maskSegs = mask.map((p) => splitFieldPath(p));
  if (pre && ("updateTime" in pre || pre.exists === true)) {
    // update(): field paths as keys; a masked path missing from the data deletes the field. Core's update
    // enforces existence itself; an update-time precondition is checked by the executor.
    // Firestore applies the mask first, then the transforms. A transform inside a masked field (updateDoc with
    // { nested: { n: increment(1) } } masks `nested` and transforms `nested.n`) goes into that field's new value,
    // since core's update takes each field path once.
    const isPrefix = (a: string[], b: string[]) => a.length < b.length && a.every((s, i) => s === b[i]);
    const separate = sentinels.filter((s) => {
      if (!maskSegs.some((m) => isPrefix(m, s.segs))) return true;
      putAt(data, s.segs, s.sentinel);
      return false;
    });
    const upd: Record<string, unknown> = {};
    maskSegs.forEach((segs) => {
      const v = getAtPath(data, segs);
      upd[joinFieldPath(segs)] = v === undefined ? { __fv: "delete" } : v;
    });
    for (const s of separate) upd[joinFieldPath(s.segs)] = s.sentinel;
    // An update with an empty mask and no transforms only checks the precondition.
    if (!Object.keys(upd).length) return { path, precondition: pre, transforms, verify: true };
    return { path, op: { op: "update", path, data: upd }, precondition: "updateTime" in pre ? pre : undefined, transforms };
  }
  // set(..., { merge }) and plain patches: merge exactly the masked paths.
  const merged: Record<string, unknown> = {};
  const fields: string[] = [];
  maskSegs.forEach((segs) => {
    const v = getAtPath(data, segs);
    putAt(merged, segs, v === undefined ? { __fv: "delete" } : v);
    fields.push(joinFieldPath(segs));
  });
  for (const s of sentinels) {
    putAt(merged, s.segs, s.sentinel);
    const p = joinFieldPath(s.segs);
    if (!fields.includes(p)) fields.push(p);
  }
  if (!fields.length) {
    // Nothing to change: Firestore still creates the document when it is missing (an empty merge).
    return { path, op: { op: "set", path, data: {}, merge: true }, precondition: pre, transforms };
  }
  if (pre && "exists" in pre && pre.exists === false) return { path, op: { op: "create", path, data: merged }, transforms };
  return { path, op: { op: "set", path, data: merged, merge: fields }, precondition: pre, transforms };
}

export function planWrites(writes: unknown, db: DbRef): PlannedWrite[] {
  if (writes === undefined) return [];
  if (!Array.isArray(writes)) invalid("writes must be a list");
  const plan = writes.map((w: any) => planWrite(w, db));
  // Firestore refuses an update of a document the same commit deleted (a set in between makes it a new document).
  const deleted = new Set<string>();
  for (const w of plan) {
    if (!w.op) continue;
    if (w.op.op === "delete") deleted.add(w.path);
    else if (w.op.op === "update" && deleted.has(w.path)) invalid("Cannot delete then update an entity in the same request.");
    else deleted.delete(w.path);
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Commit

export interface WriteOutcome {
  updateTime?: TimeValue;
  transformResults: JsonValue[];
}

export interface CommitOutcome {
  writeResults: WriteOutcome[];
  commitTime: TimeValue;
  /** Highest version written (0 when nothing changed). */
  version: number;
}

export interface CommitChecks {
  /** path -> version (0 = missing) that must still hold, for documents read but maybe not written. */
  expectVersions?: Record<string, number>;
}

function microsOf(t: TimeValue): bigint {
  return BigInt(t.seconds) * 1_000_000n + BigInt(Math.floor((t.nanos || 0) / 1000));
}

function sameTime(a: TimeValue, b: TimeValue): boolean {
  return microsOf(a) === microsOf(b);
}

function checkPrecondition(db: DbRef, w: PlannedWrite, cur: DocRecord | null): void {
  const pre = w.precondition;
  if (!pre) return;
  const name = documentName(db, w.path);
  if ("exists" in pre) {
    if (pre.exists && !cur) {
      throw new WireError("not-found", w.op?.op === "delete" ? `No document to delete: ${name}` : `No document to update: ${name}`);
    }
    if (!pre.exists && cur) throw new WireError("already-exists", `Document already exists: ${name}`);
    return;
  }
  // No document can have been written after now: Firestore rejects such a precondition as an invalid argument
  // (python-firestore's test_document_delete) instead of comparing it.
  if (microsOf(pre.updateTime) > BigInt(Date.now()) * 1000n + 1_000_000n) {
    throw new WireError("invalid-argument", `The update time precondition of ${name} is in the future.`);
  }
  if (!cur) throw new WireError("not-found", `No document to update: ${name}`);
  if (!sameTime(cur.updateTime, pre.updateTime)) {
    throw new WireError("failed-precondition", `The document ${name} has been modified (update time precondition failed).`);
  }
}

const RETRYABLE = new Set(["40001", "40P01"]);

/** Runs the plan inside the pg transaction `c` (already begun). Writes are applied in order. */
export async function applyPlanned(store: DocStore, c: PoolClient, db: DbRef, plan: PlannedWrite[], checks: CommitChecks = {}): Promise<CommitOutcome> {
  const T = `${quoteIdent(store.schema)}.docstore_docs`;
  const written = [...new Set(plan.filter((w) => w.op).map((w) => w.path))];
  const checkedOnly = [...new Set(plan.filter((w) => !w.op).map((w) => w.path))].filter((p) => !written.includes(p));
  // Lock every written document (missing ones as placeholders, so a concurrent create waits), in path order.
  if (written.length) await store._lockGet(c, written);
  if (checkedOnly.length) await c.query(`select 1 from ${T} where path = any($1::text[]) and not deleted for share`, [checkedOnly]);
  const expect = checks.expectVersions ?? {};
  const expectPaths = Object.keys(expect);
  if (expectPaths.length) {
    const r = await c.query(`select path, version from ${T} where path = any($1::text[]) and not deleted for share`, [expectPaths]);
    const have = new Map<string, number>(r.rows.map((x: any) => [x.path, Number(x.version)]));
    for (const p of expectPaths) {
      if ((have.get(p) ?? 0) !== expect[p]) throw new WireError("aborted", `Transaction aborted: ${documentName(db, p)} changed since it was read`);
    }
  }
  const results: WriteOutcome[] = [];
  let version = 0;
  let commitTime: TimeValue | null = null;
  for (const w of plan) {
    const minMaxWrite = w.transforms.some((t) => t.kind === "maximum" || t.kind === "minimum");
    const needsCur = !!w.precondition || !w.op || minMaxWrite;
    const cur = needsCur ? await store.get(w.path, c) : null;
    checkPrecondition(db, w, cur);
    if (!w.op) {
      results.push({ transformResults: [] });
      continue;
    }
    // The document is locked (above), so the value read here is the one the write replaces.
    const op = minMaxWrite ? resolveMinMax(w.op, cur, w.transforms) : w.op;
    let res;
    try {
      res = await store._apply(c, store._prepare([op]));
    } catch (e: any) {
      if (e?.code === "not-found") throw new WireError("not-found", `No document to update: ${documentName(db, w.path)}`);
      if (e?.code === "already-exists") throw new WireError("already-exists", `Document already exists: ${documentName(db, w.path)}`);
      throw e;
    }
    const r = res.results[0];
    if (r.version > version) version = r.version;
    if (r.version > 0) commitTime = r.updateTime;
    results.push({ updateTime: w.op.op === "delete" ? undefined : r.version > 0 ? r.updateTime : undefined, transformResults: [] });
  }
  if (!commitTime) {
    const r = await c.query(`select (extract(epoch from now()) * 1000000)::bigint as us`);
    const us = BigInt(r.rows[0].us);
    commitTime = { seconds: Number(us / 1_000_000n), nanos: Number(us % 1_000_000n) * 1000 };
  }
  // Writes that changed nothing report the document's current update time; transforms report their results.
  const needRead = plan.map((w, i) => (w.op && w.op.op !== "delete" && (results[i].updateTime === undefined || w.transforms.length) ? w.path : null));
  const paths = [...new Set(needRead.filter((p): p is string => !!p))];
  if (paths.length) {
    const docs = await store.getAll(paths, c);
    const byPath = new Map(paths.map((p, i) => [p, docs[i]]));
    plan.forEach((w, i) => {
      const d = needRead[i] ? byPath.get(w.path) : null;
      if (!d) return;
      if (results[i].updateTime === undefined) results[i].updateTime = d.updateTime;
      results[i].transformResults = w.transforms.map((t) =>
        t.kind === "arrayUnion" || t.kind === "arrayRemove" ? { nullValue: "NULL_VALUE" } : toValue(getAtPath(d.data as any, t.segs) ?? null, db)
      );
    });
  }
  return { writeResults: results, commitTime, version };
}

/** True when the plan needs the full executor (preconditions, transforms, verify writes, version checks). */
export function needsExecutor(plan: PlannedWrite[], checks: CommitChecks = {}): boolean {
  if (checks.expectVersions && Object.keys(checks.expectVersions).length) return true;
  return plan.some((w) => w.precondition || !w.op || w.transforms.length);
}

/** Commits a plan atomically in its own transaction (retrying serialization failures and deadlocks). */
export async function commitPlanned(store: DocStore, db: DbRef, plan: PlannedWrite[], checks: CommitChecks = {}): Promise<CommitOutcome> {
  if (!needsExecutor(plan, checks)) {
    // Fast path: plain sets, updates and deletes; core applies them atomically (one statement for one write).
    const ops = plan.map((w) => w.op!);
    let r;
    try {
      r = await store.commit(ops);
    } catch (e: any) {
      const p = plan.find((w) => e?.message?.includes(w.path));
      if (e?.code === "not-found") throw new WireError("not-found", `No document to update: ${documentName(db, p?.path ?? "")}`);
      if (e?.code === "already-exists") throw new WireError("already-exists", `Document already exists: ${documentName(db, p?.path ?? "")}`);
      throw e;
    }
    const noop = r.results.map((x, i) => (x.version === 0 && plan[i].op!.op !== "delete" ? i : -1)).filter((i) => i >= 0);
    const results: WriteOutcome[] = r.results.map((x, i) => ({
      updateTime: plan[i].op!.op === "delete" ? undefined : x.version > 0 ? x.updateTime : undefined,
      transformResults: [],
    }));
    if (noop.length) {
      const docs = await store.getAll(noop.map((i) => plan[i].path));
      noop.forEach((i, j) => {
        results[i].updateTime = docs[j]?.updateTime ?? r.commitTime;
      });
    }
    return { writeResults: results, commitTime: r.commitTime, version: r.version };
  }
  for (let attempt = 1; ; attempt++) {
    const c = await store.pool.connect();
    let broken = false;
    try {
      await c.query("begin");
      try {
        const out = await applyPlanned(store, c, db, plan, checks);
        await c.query("commit");
        return out;
      } catch (e) {
        await c.query("rollback").catch(() => {
          broken = true;
        });
        throw e;
      }
    } catch (e: any) {
      if (RETRYABLE.has(e?.code) && attempt < 5) {
        await new Promise((r) => setTimeout(r, Math.min(500, 10 * 2 ** attempt) * (0.5 + Math.random())));
        continue;
      }
      if (RETRYABLE.has(e?.code)) throw new WireError("aborted", "Transaction aborted: too much contention on these documents.");
      throw e;
    } finally {
      c.release(broken || undefined);
    }
  }
}

/** The op in the shape @cinderdb/policy (and the WebSocket gateway) judge: {op, path, data, merge}. */
export function policyOps(plan: PlannedWrite[]): CoreWriteOp[] {
  return plan.filter((w) => w.op).map((w) => w.op!);
}

/**
 * The ops a policy judges, with maximum / minimum resolved against the documents as they are now, and the versions
 * that resolution read (the commit then requires them unchanged, so the policy judged the values that get written).
 * A min/max write to a document an earlier write of the same request changes is left unresolved: policies refuse
 * transforms they do not know, so such a request is denied rather than judged on a guess.
 */
export async function policyView(store: DocStore, plan: PlannedWrite[]): Promise<{ ops: CoreWriteOp[]; versions: Record<string, number> }> {
  const versions: Record<string, number> = {};
  const seen = new Set<string>();
  const ops: CoreWriteOp[] = [];
  for (const w of plan) {
    if (!w.op) continue;
    let op = w.op;
    if (w.transforms.some((t) => t.kind === "maximum" || t.kind === "minimum") && !seen.has(w.path)) {
      const cur = await store.get(w.path);
      versions[w.path] = cur?.version ?? 0;
      op = resolveMinMax(w.op, cur, w.transforms);
    }
    seen.add(w.path);
    ops.push(op);
  }
  return { ops, versions };
}
