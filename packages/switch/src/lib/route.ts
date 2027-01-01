// Objects that outlive a mode change.
//
// Apps keep instances: `const db = getFirestore()` at startup, `const users = db.collection("users")` at module
// level, a reference stored in a cache. The switch hands out the real firebase-admin Firestore before the write
// cutover and the @cinderdb/admin one after it, so such objects belong to the backend of the mode they were made
// in. Two things keep them correct when the mode changes at runtime:
//
// 1. Every operation is routed by the CURRENT mode of its database, whichever SDK the object comes from.
//    A real object in `postgres` mode reads (./reads.ts) and writes (here, through the WriteBatch commit hook) on
//    Postgres; a facade object handed out in `postgres` mode writes through the real SDK again once its database
//    is back in `dual` or `firestore` mode, so the dual-write mirror sees those writes.
// 2. References passed from one SDK to the other are rebound by path (with their converter), so
//    `batch.set(oldRef, data)` and `transaction.get(oldRef)` work across the change.

import { realApp } from "../real/app";
import { realFirestore } from "../real/firestore";
import { configuredMode } from "./config";
import { isFieldPathLike, isGeoPointLike, isRefLike, isTimestampLike, isVectorLike, sentinelKind, toTarget, toTargetFieldPath, type Target } from "./convert";
import { isExactInstance as is } from "./instances";

// ---------- references across SDKs ----------

/** The real SDK's default converter, which must not be carried over to a facade reference. */
function isRealDefaultConverter(ref: any): boolean {
  try {
    return ref._converter === ref.firestore.doc(ref.path)._converter;
  } catch {
    return false;
  }
}

/** A reference of the facade database `db` for the same path as `ref` (a real reference), with its converter. */
export function toFacadeRef(ref: any, db: any, mod: any): any {
  if (!isRefLike(ref) || is(ref, mod.DocumentReference)) return ref;
  let out = db.doc(ref.path);
  const conv = ref._converter;
  if (conv && typeof conv.toFirestore === "function" && !isRealDefaultConverter(ref)) out = out.withConverter(conv);
  return out;
}

/** A reference of the real database `realDb` for the same path as `ref` (a facade reference), with its converter. */
export function toRealRef(ref: any, realDb: any): any {
  const R: any = realFirestore();
  if (!isRefLike(ref) || is(ref, R.DocumentReference) || !realDb) return ref;
  let out = realDb.doc(ref.path);
  if (ref._converter) out = out.withConverter(ref._converter);
  return out;
}

// ---------- facade instances handed out in postgres mode ----------

const handedOut = new WeakSet<object>();
const appsByDb = new Map<string, any>();

/** Remember that `db` (a facade Firestore) was given to the app, and for which Firebase app. */
export function markHandedOut(db: any, app: any): void {
  if (!db || typeof db !== "object") return;
  handedOut.add(db);
  if (app && !appsByDb.has(db.databaseId)) appsByDb.set(db.databaseId, app);
}

/** True when a facade Firestore given to the app must now route to the real SDK (its database left postgres mode). */
export function routesToFirestore(db: any): boolean {
  return !!db && handedOut.has(db) && configuredMode(db.databaseId ?? "(default)") !== "postgres";
}

let hooksInstaller: (() => void) | null = null;

/** Set by hooks.ts, so this module does not import it (hooks.ts imports this one). */
export function setHooksInstaller(fn: () => void): void {
  hooksInstaller = fn;
}

/** The real Firestore for a database, with the switch hooks installed (so dual mode mirrors its writes). */
export function realDbFor(databaseId: string): any {
  hooksInstaller?.();
  const R: any = realFirestore();
  let app = appsByDb.get(databaseId);
  if (!app) {
    try {
      app = realApp().getApp();
    } catch {
      app = realApp().getApps()[0];
    }
  }
  if (databaseId === "(default)") return app ? R.getFirestore(app) : R.getFirestore();
  return app ? R.getFirestore(app, databaseId) : R.getFirestore(databaseId);
}

// ---------- facade write ops -> real WriteBatch ----------

/** Field path string in the canonical form (dots, backtick-quoted segments) to its segments. */
export function fieldPathSegments(field: string): string[] {
  if (field === "__name__") return [field];
  const segs: string[] = [];
  let cur = "";
  let ticks = false;
  for (let i = 0; i < field.length; i++) {
    const ch = field[i];
    if (ticks) {
      if (ch === "\\" && i + 1 < field.length) cur += field[++i];
      else if (ch === "`") ticks = false;
      else cur += ch;
    } else if (ch === "`") ticks = true;
    else if (ch === ".") {
      segs.push(cur);
      cur = "";
    } else cur += ch;
  }
  segs.push(cur);
  return segs;
}

function realFieldPath(field: string): any {
  const R: any = realFirestore();
  return field === "__name__" ? R.FieldPath.documentId() : new R.FieldPath(...fieldPathSegments(field));
}

function realPrecondition(p: any): any {
  if (!p) return undefined;
  const R: any = realFirestore();
  const out: any = {};
  if (p.exists !== undefined) out.exists = p.exists;
  const t = p.lastUpdateTime ?? p.updateTime;
  if (t) out.lastUpdateTime = new R.Timestamp(Number(t.seconds), Number(t.nanos ?? t.nanoseconds ?? 0));
  return Object.keys(out).length ? out : undefined;
}

/**
 * Commit @cinderdb/core write ops (what every facade write ends in) through the real SDK instead, and answer in the
 * core commit result shape. Used for a facade Firestore whose database is no longer in postgres mode.
 */
export async function commitOpsOnFirestore(databaseId: string, ops: any[]): Promise<any> {
  const realDb = realDbFor(databaseId);
  const t: Target = { mod: realFirestore() as any, db: realDb };
  const batch = realDb.batch();
  for (const op of ops) {
    if (op.ifVersion !== undefined) throw new Error("cinder-switch: a version-checked write cannot be routed to Firestore");
    const ref = realDb.doc(op.path);
    switch (op.op) {
      case "set": {
        const opts = op.merge === true ? { merge: true } : Array.isArray(op.merge) ? { mergeFields: op.merge.map(realFieldPath) } : undefined;
        if (opts) batch.set(ref, toTarget(op.data, t), opts);
        else batch.set(ref, toTarget(op.data, t));
        break;
      }
      case "create":
        batch.create(ref, toTarget(op.data, t));
        break;
      case "update": {
        const args: any[] = [];
        for (const k of Object.keys(op.data)) args.push(realFieldPath(k), toTarget(op.data[k], t));
        const pre = realPrecondition(op.precondition);
        if (pre) args.push(pre);
        batch.update(ref, ...args);
        break;
      }
      case "delete": {
        const pre = realPrecondition(op.precondition);
        if (pre) batch.delete(ref, pre);
        else batch.delete(ref);
        break;
      }
      default:
        throw new Error(`cinder-switch: unknown write op ${String(op.op)}`);
    }
  }
  const results: any[] = ops.length ? await batch.commit() : [];
  const tv = (ts: any) => ({ seconds: ts.seconds, nanos: ts.nanoseconds });
  const commitTime = results.length ? tv(results[0].writeTime) : tv((realFirestore() as any).Timestamp.now());
  return { version: 0, results: results.map((r) => ({ version: 0, updateTime: tv(r.writeTime) })), commitTime };
}

// ---------- real WriteBatch -> facade batch ----------

const RECORDED = Symbol.for("cinder-switch.batch-calls");

/** Remember a WriteBatch call (method, reference, other arguments), so the batch can be replayed on Postgres. */
export function recordBatchCall(batch: any, method: string, ref: any, rest: any[]): void {
  let calls = batch[RECORDED];
  if (!calls) {
    calls = [];
    Object.defineProperty(batch, RECORDED, { value: calls, configurable: true });
  }
  calls.push({ method, ref, rest });
}

export function clearBatchCalls(batch: any): void {
  if (batch[RECORDED]) batch[RECORDED].length = 0;
}

/**
 * Run the writes of a real WriteBatch on the facade database instead of Firestore (its database is in postgres
 * mode), atomically, and answer in the shape `WriteBatch._commit` resolves with (`commit` and `batchWrite`).
 */
export async function commitBatchOnPostgres(batch: any, facadeDb: any, mod: any): Promise<any> {
  const calls: { method: string; ref: any; rest: any[] }[] = batch[RECORDED] ?? [];
  if (calls.length !== batch._ops.length) {
    throw new Error(`cinder-switch: this batch cannot be routed to Postgres (${batch._ops.length} writes, ${calls.length} recorded)`);
  }
  const target = facadeDb.batch();
  for (const c of calls) target[c.method](toFacadeRef(c.ref, facadeDb, mod), ...c.rest);
  const results: any[] = calls.length ? await target.commit() : [];
  const proto = (ts: any) => ({ seconds: ts.seconds, nanos: ts.nanoseconds });
  const commitTime = results.length ? proto(results[0].writeTime) : proto(mod.Timestamp.now());
  return {
    commitTime,
    writeResults: results.map((r) => ({ updateTime: proto(r.writeTime) })),
    status: results.map(() => ({ code: 0 })),
  };
}

// ---------- write arguments across SDKs ----------

/** Whether a value holds an SDK value (Timestamp, reference, sentinel, FieldPath, ...) of another SDK than `mod`'s. */
function hasForeign(v: any, mod: any, depth = 0): boolean {
  if (v === null || typeof v !== "object" || depth > 64) return false;
  if (isSdkValue(v)) return !ownValue(v, mod);
  if (Array.isArray(v)) return v.some((e) => hasForeign(e, mod, depth + 1));
  const p = Object.getPrototypeOf(v);
  if (p !== Object.prototype && p !== null) return false;
  for (const k in v) if (hasForeign(v[k], mod, depth + 1)) return true;
  return false;
}

function isSdkValue(v: any): boolean {
  return isTimestampLike(v) || isGeoPointLike(v) || isRefLike(v) || isVectorLike(v) || isFieldPathLike(v) || !!sentinelKind(v);
}

function ownValue(v: any, mod: any): boolean {
  return [mod.Timestamp, mod.GeoPoint, mod.DocumentReference, mod.VectorValue, mod.FieldPath, mod.FieldValue].some((C) => is(v, C));
}

/**
 * The arguments after the reference of a write call (set/create/update/delete on a batch, transaction or bulk
 * writer), with values of the other SDK converted for `t`. Returns `rest` itself when nothing needs converting.
 */
export function convertWriteRest(method: string, rest: any[], t: Target): any[] {
  if (!rest.some((a) => hasForeign(a, t.mod))) return rest;
  const field = (a: any) => (isFieldPathLike(a) ? toTargetFieldPath(a, t.mod) : a);
  const out = [...rest];
  if (method === "set" || method === "create") {
    out[0] = toTarget(out[0], t);
    const opts = out[1];
    if (opts && Array.isArray(opts.mergeFields)) out[1] = { ...opts, mergeFields: opts.mergeFields.map(field) };
    return out;
  }
  if (method === "update") {
    const first = out[0];
    if (first && typeof first === "object" && !isFieldPathLike(first)) {
      out[0] = toTarget(first, t);
      if (out[1]) out[1] = toTarget(out[1], t);
      return out;
    }
    for (let i = 0; i < out.length; i += 2) {
      out[i] = field(out[i]);
      if (i + 1 < out.length) out[i + 1] = toTarget(out[i + 1], t);
    }
    return out;
  }
  return out.map((a) => toTarget(a, t));
}
