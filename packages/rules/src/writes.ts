// Applies a wire WriteOp to a stored document the way Firestore builds `request.resource.data`, with server
// timestamps resolved to the request time (so `request.resource.data.createdAt == request.time` holds).

import type { Doc, WriteOp } from "@cinderdb/policy";
import { incrementValue, valuesEqual, type Encoded } from "@cinderdb/core/values";
import { splitFieldPath } from "@cinderdb/policy/writes";

const DELETE = Symbol("delete");

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x) && (x as { __t?: unknown }).__t === undefined && (x as { __fv?: unknown }).__fv === undefined;

const isTransform = (x: unknown): x is { __fv: string; v?: unknown; double?: boolean } => !!x && typeof x === "object" && typeof (x as { __fv?: unknown }).__fv === "string";

export interface WriteClock {
  /** Stored timestamp for serverTimestamp(). */
  ts: { __t: "ts"; s: number; n: number };
}

const same = (a: unknown, b: unknown) => valuesEqual(a as Encoded, b as Encoded);

function resolve(prev: unknown, next: unknown, clock: WriteClock): unknown {
  if (isTransform(next)) {
    switch (next.__fv) {
      case "delete":
        return DELETE;
      case "serverTimestamp":
        return { ...clock.ts };
      case "increment":
        return incrementValue(prev, next.v ?? 0, next.double === true);
      case "arrayUnion": {
        const base = Array.isArray(prev) ? [...prev] : [];
        for (const e of Array.isArray(next.v) ? next.v : []) if (!base.some((b) => same(b, e))) base.push(e);
        return base;
      }
      case "arrayRemove": {
        const rm = Array.isArray(next.v) ? next.v : [];
        return (Array.isArray(prev) ? prev : []).filter((b) => !rm.some((e) => same(b, e)));
      }
      default:
        throw new Error(`unknown transform ${next.__fv}`);
    }
  }
  if (isPlainObject(next)) {
    const out: Doc = {};
    for (const [k, v] of Object.entries(next)) {
      const r = resolve(isPlainObject(prev) ? prev[k] : undefined, v, clock);
      if (r !== DELETE) out[k] = r;
    }
    return out;
  }
  return next;
}

function deepMerge(prev: Doc, patch: Doc, clock: WriteClock): Doc {
  const out: Doc = { ...prev };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && Object.keys(v).length > 0) out[k] = deepMerge(isPlainObject(prev[k]) ? (prev[k] as Doc) : {}, v, clock);
    else {
      const r = resolve(prev[k], v, clock);
      if (r === DELETE) delete out[k];
      else out[k] = r;
    }
  }
  return out;
}

function getAt(doc: Doc, segs: string[]): unknown {
  let cur: unknown = doc;
  for (const s of segs) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[s];
  }
  return cur;
}

function setAt(doc: Doc, segs: string[], value: unknown, clock: WriteClock): Doc {
  const [head, ...rest] = segs;
  const out: Doc = { ...doc };
  if (!rest.length) {
    const r = resolve(doc[head], value, clock);
    if (r === DELETE) delete out[head];
    else out[head] = r;
    return out;
  }
  out[head] = setAt(isPlainObject(doc[head]) ? (doc[head] as Doc) : {}, rest, value, clock);
  return out;
}

/** The document after `op`, or null for a delete. Throws on malformed input (callers deny). */
export function applyOp(before: Doc | null, op: WriteOp, clock: WriteClock): Doc | null {
  const prev = before || {};
  switch (op.op) {
    case "delete":
      return null;
    case "create":
      return resolve({}, op.data, clock) as Doc;
    case "update": {
      let out: Doc = { ...prev };
      for (const [k, v] of Object.entries(op.data)) out = setAt(out, splitFieldPath(k), v, clock);
      return out;
    }
    case "set": {
      if (!op.merge) return resolve({}, op.data, clock) as Doc;
      if (op.merge === true) return deepMerge(prev, op.data, clock);
      let out: Doc = { ...prev };
      for (const fp of op.merge) {
        const segs = splitFieldPath(fp);
        const v = getAt(op.data, segs);
        out = v === undefined ? setAt(out, segs, { __fv: "delete" }, clock) : setAt(out, segs, v, clock);
      }
      return out;
    }
  }
  throw new Error("unknown write op");
}
