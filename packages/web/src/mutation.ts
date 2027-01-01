// Local application of writes, used for latency compensation. Mirrors what the server
// does with the same ops so the UI sees the result before the server confirms it.

import {
  DocData,
  FieldValue,
  PendingServerTimestamp,
  Timestamp,
  cloneData,
  decodeValue,
  getField,
  isMap,
  parseCanonicalField,
  valuesEqual,
} from "./values";

export type LocalOp =
  | { type: "set"; path: string; data: DocData; merge?: true | string[][] }
  | { type: "update"; path: string; fields: Array<[string[], unknown]> }
  | { type: "delete"; path: string }
  | { type: "verify"; path: string };

/** A document as the client knows it. `undefined` means "unknown" (not cached). */
export interface LocalDoc {
  exists: boolean;
  data: DocData | null;
}

function transform(fv: FieldValue, prev: unknown, writeTime: Timestamp): unknown {
  switch (fv._kind) {
    case "serverTimestamp":
      return new PendingServerTimestamp(writeTime, prev instanceof PendingServerTimestamp ? prev.previous : prev);
    case "increment": {
      const n = fv._operand as number;
      return typeof prev === "number" ? prev + n : n;
    }
    case "arrayUnion": {
      const base = Array.isArray(prev) ? [...prev] : [];
      for (const e of fv._operand as unknown[]) if (!base.some((x) => valuesEqual(x, e))) base.push(cloneData(e));
      return base;
    }
    case "arrayRemove": {
      const base = Array.isArray(prev) ? prev : [];
      const rm = fv._operand as unknown[];
      return base.filter((x) => !rm.some((e) => valuesEqual(x, e)));
    }
    default:
      return undefined;
  }
}

/** Turns a value that may contain sentinels into a concrete local value. */
function materialize(value: unknown, prev: unknown, writeTime: Timestamp): unknown {
  if (value instanceof FieldValue) return transform(value, prev, writeTime);
  if (isMap(value)) {
    const out: DocData = {};
    const prevMap = isMap(prev) ? prev : undefined;
    for (const k of Object.keys(value)) {
      const child = value[k];
      if (child instanceof FieldValue && child._kind === "delete") continue;
      out[k] = materialize(child, prevMap?.[k], writeTime);
    }
    return out;
  }
  return cloneData(value);
}

function setPath(target: DocData, segs: string[], value: unknown, writeTime: Timestamp): void {
  let cur = target;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (!isMap(cur[s])) {
      if (value instanceof FieldValue && value._kind === "delete") return;
      cur[s] = {};
    } else {
      cur[s] = { ...(cur[s] as DocData) };
    }
    cur = cur[s] as DocData;
  }
  const leaf = segs[segs.length - 1];
  if (value instanceof FieldValue && value._kind === "delete") {
    delete cur[leaf];
    return;
  }
  cur[leaf] = materialize(value, cur[leaf], writeTime);
}

/** Leaf field paths of a merge:true payload (maps recurse; empty maps are leaves). */
function leafPaths(data: DocData, prefix: string[] = [], out: string[][] = []): string[][] {
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (isMap(v) && Object.keys(v).length > 0) leafPaths(v, [...prefix, k], out);
    else out.push([...prefix, k]);
  }
  return out;
}

export function applyOp(base: LocalDoc | undefined, op: LocalOp, writeTime: Timestamp): LocalDoc | undefined {
  switch (op.type) {
    case "delete":
      return { exists: false, data: null };
    case "verify":
      return base;
    case "set": {
      if (!op.merge) {
        const prevData = base?.exists ? base.data : undefined;
        return { exists: true, data: materialize(op.data, prevData, writeTime) as DocData };
      }
      // No precondition (like firebase's PatchMutation with Precondition.none): on an unknown
      // document the merged fields alone are shown until the server state arrives.
      const result: DocData = base?.exists && base.data ? { ...base.data } : {};
      const paths = op.merge === true ? leafPaths(op.data) : op.merge;
      for (const p of paths) {
        const v = getField(op.data, p);
        if (v === undefined) continue;
        setPath(result, p, v, writeTime);
      }
      return { exists: true, data: result };
    }
    case "update": {
      if (!base) return undefined;
      if (!base.exists) return base; // server answers not-found; nothing to show locally
      const result: DocData = { ...(base.data ?? {}) };
      for (const [p, v] of op.fields) setPath(result, p, v, writeTime);
      return { exists: true, data: result };
    }
  }
}

/** Rebuilds the local form of a wire WriteOp (used for writes restored from persistence). */
export function localFromWire(op: Record<string, any>, makeRef: (path: string) => unknown): LocalOp {
  const path = String(op.path);
  if (op.op === "delete") return { type: "delete", path };
  const data = decodeValue(op.data ?? {}, makeRef) as DocData;
  if (op.op === "update") {
    return { type: "update", path, fields: Object.keys(data).map((k) => [parseCanonicalField(k), data[k]] as [string[], unknown]) };
  }
  const merge = op.merge === true ? true : Array.isArray(op.merge) ? op.merge.map((f: string) => parseCanonicalField(f)) : undefined;
  return { type: "set", path, data, merge };
}
