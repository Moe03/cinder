// Turns an incoming write into Firestore's `resource.data` (before) / `request.resource.data` (after)
// pair so rules can check ownership anchors and protected fields exactly like `diff().affectedKeys()`.

import { incrementValue } from "@cinderdb/core/values";
import type { Doc, WriteOp } from "./types";

const OPS = new Set(["set", "update", "create", "delete"]);

export function isWriteOp(x: unknown): x is WriteOp {
  return !!x && typeof x === "object" && OPS.has((x as { op?: unknown }).op as string) && typeof (x as { path?: unknown }).path === "string";
}

/** Normalises what the gateway passed as `data` for a write check. Raw data means a full `set`; undefined means delete. */
export function toWriteOp(path: string, data: unknown): WriteOp | null {
  if (data === undefined || data === null) return { op: "delete", path };
  if (isWriteOp(data)) return data.path.replace(/^\/+/, "") === path ? data : null;
  if (typeof data === "object" && !Array.isArray(data)) return { op: "set", path, data: data as Doc };
  return null;
}

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x) && (x as { __t?: unknown }).__t === undefined && (x as { __fv?: unknown }).__fv === undefined;

const isTransform = (x: unknown): x is { __fv: string; v?: unknown; double?: boolean } =>
  !!x && typeof x === "object" && typeof (x as { __fv?: unknown }).__fv === "string";

const DELETE = Symbol("delete");

/** Resolves a transform against the previous value. Server timestamps become a placeholder timestamp. */
function resolveValue(prev: unknown, next: unknown): unknown {
  if (isTransform(next)) {
    switch (next.__fv) {
      case "delete":
        return DELETE;
      case "serverTimestamp":
        return { __t: "ts", s: Math.floor(Date.now() / 1000), n: 0 };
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
    // A map value in a non-merge position replaces the old map; nested transforms still resolve.
    const out: Doc = {};
    for (const [k, v] of Object.entries(next)) {
      const r = resolveValue(isPlainObject(prev) ? prev[k] : undefined, v);
      if (r !== DELETE) out[k] = r;
    }
    return out;
  }
  return next;
}

function deepMerge(prev: Doc, patch: Doc): Doc {
  const out: Doc = { ...prev };
  for (const [k, v] of Object.entries(patch)) {
    // An empty map replaces the stored one (Firestore and our engine do the same): it must count as a change.
    if (isPlainObject(v) && Object.keys(v).length > 0) {
      out[k] = deepMerge(isPlainObject(prev[k]) ? (prev[k] as Doc) : {}, v);
    } else {
      const r = resolveValue(prev[k], v);
      if (r === DELETE) delete out[k];
      else out[k] = r;
    }
  }
  return out;
}

/** Splits a Firestore field path (`a.b`, `` `a.b`.c ``) into segments. */
export function splitFieldPath(p: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "`") quoted = !quoted;
    else if (ch === "\\" && quoted && i + 1 < p.length) cur += p[++i];
    else if (ch === "." && !quoted) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  if (out.some((s) => s === "")) throw new Error(`bad field path ${p}`);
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

function setAt(doc: Doc, segs: string[], value: unknown): Doc {
  const [head, ...rest] = segs;
  const out: Doc = { ...doc };
  if (!rest.length) {
    const r = resolveValue(doc[head], value);
    if (r === DELETE) delete out[head];
    else out[head] = r;
    return out;
  }
  out[head] = setAt(isPlainObject(doc[head]) ? (doc[head] as Doc) : {}, rest, value);
  return out;
}

/** The document after the write, or null for a delete. Throws on malformed input (callers deny). */
export function applyWrite(before: Doc | null, op: WriteOp): Doc | null {
  const prev = before || {};
  switch (op.op) {
    case "delete":
      return null;
    case "create":
      return resolveValue({}, op.data) as Doc;
    case "update": {
      let out: Doc = { ...prev };
      for (const [k, v] of Object.entries(op.data)) out = setAt(out, splitFieldPath(k), v);
      return out;
    }
    case "set": {
      if (!op.merge) return resolveValue({}, op.data) as Doc;
      if (op.merge === true) return deepMerge(prev, op.data);
      let out: Doc = { ...prev };
      for (const fp of op.merge) {
        const segs = splitFieldPath(fp);
        const v = getAt(op.data, segs);
        out = v === undefined ? setAt(out, segs, { __fv: "delete" }) : setAt(out, segs, v);
      }
      return out;
    }
  }
}

export function same(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

function stable(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(stable).join(",")}]`;
  if (x && typeof x === "object") {
    // "k" only marks how a reference sorts (core values.ts encodeRef); clients do not send it.
    const ref = (x as Doc).__t === "ref";
    const keys = Object.keys(x as Doc).filter((k) => !(ref && k === "k")).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stable((x as Doc)[k])}`).join(",")}}`;
  }
  return JSON.stringify(x) ?? "undefined";
}

/** Firestore `after.diff(before).affectedKeys()` for top-level keys. */
export function affectedKeys(before: Doc | null | undefined, after: Doc | null | undefined): Set<string> {
  const b = before || {};
  const a = after || {};
  const out = new Set<string>();
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (!(k in a) || !(k in b) || !same(a[k], b[k])) out.add(k);
  }
  return out;
}

/** Affected sub-keys of a map field (for rules that protect keys inside a map, such as `settings`). */
export function affectedSubKeys(before: Doc | null | undefined, after: Doc | null | undefined, field: string): Set<string> {
  const b = before && isPlainObject(before[field]) ? (before[field] as Doc) : {};
  const a = after && isPlainObject(after[field]) ? (after[field] as Doc) : {};
  return affectedKeys(b, a);
}

export function subKeys(doc: Doc | null | undefined, field: string): string[] {
  return doc && isPlainObject(doc[field]) ? Object.keys(doc[field] as Doc) : [];
}
