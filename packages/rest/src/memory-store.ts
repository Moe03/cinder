// In-memory `DocStoreLike` used as a test double until workstream A's `core/` DocStore lands.
// It follows Firestore semantics closely enough for the REST parity tests (typed comparison,
// orderBy excluding missing fields, implicit __name__ ordering, cursors, transforms), but it is
// NOT the engine: never use it outside tests.

import type { DocRecord, DocStoreLike, Filter, FieldFilter, QuerySpec, WriteOp } from "./types";
import { DocstoreError } from "./types";
import { comparePaths } from "@cinderdb/core/paths";
import { incrementValue } from "@cinderdb/core/values";

type Row = { data: Record<string, unknown>; version: number; createTime: string; updateTime: string };

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as any).__t !== "string" && typeof (v as any).__fv !== "string";
}

function typeRank(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "boolean") return 1;
  if (typeof v === "number") return 2;
  if (typeof v === "string") return 4;
  if (Array.isArray(v)) return 8;
  const t = (v as any).__t;
  if (t === "num" || t === "int") return 2;
  if (t === "ts") return 3;
  if (t === "bytes") return 5;
  if (t === "ref") return 6;
  if (t === "geo") return 7;
  if (t === "vec") return 8.5;
  return 9;
}

/** BigInt for an "int" tag: `<` and `>` compare it with a number exactly. */
function num(v: unknown): number | bigint {
  if (typeof v === "number") return v;
  const s = (v as any).v;
  if ((v as any).__t === "int") return BigInt(s);
  return s === "NaN" ? NaN : s === "Infinity" ? Infinity : -Infinity;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareValues(a: unknown, b: unknown): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  switch (ra) {
    case 0:
      return 0;
    case 1:
      return a === b ? 0 : a ? 1 : -1;
    case 2: {
      const x = num(a);
      const y = num(b);
      if (Number.isNaN(x as number)) return Number.isNaN(y as number) ? 0 : -1;
      if (Number.isNaN(y as number)) return 1;
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 3: {
      const x = a as any;
      const y = b as any;
      return x.s !== y.s ? (x.s < y.s ? -1 : 1) : x.n === y.n ? 0 : x.n < y.n ? -1 : 1;
    }
    case 4:
      return cmpStr(a as string, b as string);
    case 5:
      return cmpStr((a as any).b, (b as any).b);
    case 6:
      return comparePaths((a as any).p, (b as any).p);
    case 7: {
      const x = a as any;
      const y = b as any;
      return x.lat !== y.lat ? (x.lat < y.lat ? -1 : 1) : x.lng === y.lng ? 0 : x.lng < y.lng ? -1 : 1;
    }
    case 8:
    case 8.5: {
      const x = (ra === 8 ? a : (a as any).v) as unknown[];
      const y = (ra === 8 ? b : (b as any).v) as unknown[];
      if (ra === 8.5 && x.length !== y.length) return x.length < y.length ? -1 : 1;
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const c = compareValues(x[i], y[i]);
        if (c) return c;
      }
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
    }
    default: {
      const x = a as Record<string, unknown>;
      const y = b as Record<string, unknown>;
      const kx = Object.keys(x).sort();
      const ky = Object.keys(y).sort();
      for (let i = 0; i < Math.min(kx.length, ky.length); i++) {
        const c = cmpStr(kx[i], ky[i]) || compareValues(x[kx[i]], y[ky[i]]);
        if (c) return c;
      }
      return kx.length === ky.length ? 0 : kx.length < ky.length ? -1 : 1;
    }
  }
}

function equalValues(a: unknown, b: unknown): boolean {
  if (typeRank(a) !== typeRank(b)) return false;
  if (typeRank(a) === 2 && (Number.isNaN(num(a) as number) || Number.isNaN(num(b) as number))) return false;
  return compareValues(a, b) === 0;
}

const MISSING = Symbol("missing");

function getField(path: string, data: Record<string, unknown>, field: string): unknown {
  if (field === "__name__") return { __t: "ref", p: path };
  let cur: unknown = data;
  for (const seg of field.split(".")) {
    if (!isMap(cur) || !(seg in cur)) return MISSING;
    cur = cur[seg];
  }
  return cur;
}

function matchField(f: FieldFilter, path: string, data: Record<string, unknown>): boolean {
  const v = getField(path, data, f.field);
  if (v === MISSING) return false;
  const fv = f.value;
  switch (f.op) {
    case "==":
      return equalValues(v, fv);
    case "!=":
      // Like not-in, != never matches null values.
      return v !== null && !equalValues(v, fv);
    case "<":
    case "<=":
    case ">":
    case ">=": {
      if (typeRank(v) !== typeRank(fv)) return false;
      if (typeRank(v) === 2 && (Number.isNaN(num(v) as number) || Number.isNaN(num(fv) as number))) return false;
      const c = compareValues(v, fv);
      return f.op === "<" ? c < 0 : f.op === "<=" ? c <= 0 : f.op === ">" ? c > 0 : c >= 0;
    }
    case "in":
      return (fv as unknown[]).some((x) => equalValues(v, x));
    case "not-in":
      return v !== null && !(fv as unknown[]).some((x) => equalValues(v, x));
    case "array-contains":
      return Array.isArray(v) && v.some((x) => equalValues(x, fv));
    case "array-contains-any":
      return Array.isArray(v) && v.some((x) => (fv as unknown[]).some((y) => equalValues(x, y)));
  }
  return false;
}

function matchFilter(f: Filter, path: string, data: Record<string, unknown>): boolean {
  if (f.op === "and") return (f as any).filters.every((x: Filter) => matchFilter(x, path, data));
  if (f.op === "or") return (f as any).filters.some((x: Filter) => matchFilter(x, path, data));
  return matchField(f as FieldFilter, path, data);
}

function inequalityFields(filters: Filter[], out: Set<string>) {
  for (const f of filters) {
    if (f.op === "and" || f.op === "or") inequalityFields((f as any).filters, out);
    else if (["!=", "<", "<=", ">", ">=", "not-in"].includes(f.op)) out.add((f as FieldFilter).field);
  }
}

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function nowIso(): string {
  return new Date().toISOString();
}

function validDocPath(path: string): boolean {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.endsWith("/")) return false;
  const segs = path.split("/");
  return segs.length % 2 === 0 && segs.every((s) => s.length > 0);
}

function applyTransform(existing: unknown, t: { __fv: string; v?: unknown }): unknown {
  switch (t.__fv) {
    case "serverTimestamp": {
      const ms = Date.now();
      return { __t: "ts", s: Math.floor(ms / 1000), n: (ms % 1000) * 1e6 };
    }
    case "increment":
      return incrementValue(existing, t.v);
    case "arrayUnion": {
      const arr = Array.isArray(existing) ? [...existing] : [];
      for (const x of t.v as unknown[]) if (!arr.some((y) => equalValues(x, y))) arr.push(x);
      return arr;
    }
    case "arrayRemove":
      return Array.isArray(existing) ? existing.filter((y) => !(t.v as unknown[]).some((x) => equalValues(x, y))) : [];
  }
  throw new DocstoreError("invalid-argument", `Unknown transform ${t.__fv}`);
}

function setPath(target: Record<string, unknown>, segs: string[], value: unknown) {
  const isDelete = value !== null && typeof value === "object" && (value as any).__fv === "delete";
  let cur = target;
  for (let i = 0; i < segs.length - 1; i++) {
    // Deleting a nested field never creates its parent maps (Firestore behaviour).
    if (isDelete && !isMap(cur[segs[i]])) return;
    if (!isMap(cur[segs[i]])) cur[segs[i]] = {};
    cur = cur[segs[i]] as Record<string, unknown>;
  }
  const last = segs[segs.length - 1];
  const isFv = value !== null && typeof value === "object" && typeof (value as any).__fv === "string";
  if (isFv && (value as any).__fv === "delete") delete cur[last];
  else if (isFv) cur[last] = applyTransform(cur[last], value as any);
  else cur[last] = clone(value);
}

function leafPaths(data: Record<string, unknown>, prefix: string[] = []): string[][] {
  const out: string[][] = [];
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (isMap(v) && Object.keys(v).length) out.push(...leafPaths(v, [...prefix, k]));
    else out.push([...prefix, k]);
  }
  return out;
}

function valueAt(data: Record<string, unknown>, segs: string[]): unknown {
  let cur: unknown = data;
  for (const s of segs) {
    if (!isMap(cur) && !(cur && typeof cur === "object" && s in (cur as any))) return MISSING;
    if (!(s in (cur as any))) return MISSING;
    cur = (cur as any)[s];
  }
  return cur;
}

function stripTransforms(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of leafPaths(data)) setPath(out, p, valueAt(data, p));
  return out;
}

export class MemoryDocStore implements DocStoreLike {
  rows = new Map<string, Row>();
  private seq = 0;

  async get(path: string): Promise<DocRecord | null> {
    if (!validDocPath(path)) throw new DocstoreError("invalid-argument", `Invalid document path ${path}`);
    const r = this.rows.get(path);
    return r ? { path, data: clone(r.data), version: r.version, createTime: r.createTime, updateTime: r.updateTime } : null;
  }

  async getAll(paths: string[]): Promise<(DocRecord | null)[]> {
    return Promise.all(paths.map((p) => this.get(p)));
  }

  async query(spec: QuerySpec): Promise<DocRecord[]> {
    const parentPrefix = spec.parent ? spec.parent + "/" : "";
    let docs: { path: string; data: Record<string, unknown>; row: Row }[] = [];
    for (const [path, row] of this.rows) {
      const segs = path.split("/");
      const collId = segs[segs.length - 2];
      const parent = segs.slice(0, -1).join("/");
      if (spec.allDescendants) {
        if (spec.collectionId && collId !== spec.collectionId) continue;
        if (parentPrefix && !path.startsWith(parentPrefix)) continue;
      } else {
        const want = spec.collectionId ? parentPrefix + spec.collectionId : spec.parent;
        if (parent !== want) continue;
      }
      docs.push({ path, data: row.data, row });
    }
    docs = docs.filter((d) => spec.where.every((f) => matchFilter(f, d.path, d.data)));

    const order = [...spec.orderBy];
    const ineq = new Set<string>();
    inequalityFields(spec.where, ineq);
    for (const f of [...ineq].sort()) if (!order.some((o) => o.field === f)) order.push({ field: f, dir: "asc" });
    if (!order.some((o) => o.field === "__name__")) {
      order.push({ field: "__name__", dir: order.length ? order[order.length - 1].dir : "asc" });
    }
    docs = docs.filter((d) => order.every((o) => getField(d.path, d.data, o.field) !== MISSING));
    const cmpDocs = (a: { path: string; data: Record<string, unknown> }, b: { path: string; data: Record<string, unknown> }) => {
      for (const o of order) {
        const c = compareValues(getField(a.path, a.data, o.field), getField(b.path, b.data, o.field));
        if (c) return o.dir === "desc" ? -c : c;
      }
      return 0;
    };
    docs.sort(cmpDocs);

    const cursorCmp = (d: { path: string; data: Record<string, unknown> }, values: unknown[]) => {
      for (let i = 0; i < values.length && i < order.length; i++) {
        const o = order[i];
        let cv = values[i];
        if (o.field === "__name__" && typeof cv === "string") cv = { __t: "ref", p: cv.includes("/") ? cv : parentPrefix + (spec.collectionId ? spec.collectionId + "/" : "") + cv };
        const c = compareValues(getField(d.path, d.data, o.field), cv);
        if (c) return o.dir === "desc" ? -c : c;
      }
      return 0;
    };
    if (spec.startAt) docs = docs.filter((d) => cursorCmp(d, spec.startAt!) >= 0);
    if (spec.startAfter) docs = docs.filter((d) => cursorCmp(d, spec.startAfter!) > 0);
    if (spec.endAt) docs = docs.filter((d) => cursorCmp(d, spec.endAt!) <= 0);
    if (spec.endBefore) docs = docs.filter((d) => cursorCmp(d, spec.endBefore!) < 0);

    if (spec.offset) docs = docs.slice(spec.offset);
    if (spec.limit !== undefined) docs = docs.slice(0, spec.limit);
    if (spec.limitToLast !== undefined) docs = docs.slice(Math.max(0, docs.length - spec.limitToLast));

    return docs.map((d) => {
      let data = clone(d.data);
      if (spec.select) {
        const picked: Record<string, unknown> = {};
        for (const f of spec.select) {
          if (f === "__name__") continue;
          const v = valueAt(data, f.split("."));
          if (v !== MISSING) setPath(picked, f.split("."), v);
        }
        data = picked;
      }
      return { path: d.path, data, version: d.row.version, createTime: d.row.createTime, updateTime: d.row.updateTime };
    });
  }

  async commit(ops: WriteOp[]): Promise<{ version: number }> {
    // Validate everything first so the batch is atomic.
    const staged = new Map<string, Row | null>();
    const read = (p: string) => (staged.has(p) ? staged.get(p)! : this.rows.get(p) ?? null);
    const version = ++this.seq;
    const now = nowIso();
    for (const op of ops) {
      if (!validDocPath(op.path)) throw new DocstoreError("invalid-argument", `Invalid document path ${op.path}`);
      const existing = read(op.path);
      if (op.op === "delete") {
        staged.set(op.path, null);
        continue;
      }
      if (op.op === "create" && existing) throw new DocstoreError("already-exists", `Document already exists: ${op.path}`);
      if (op.op === "update" && !existing) throw new DocstoreError("not-found", `No document to update: ${op.path}`);
      let data: Record<string, unknown>;
      if (op.op === "set" && op.merge === undefined) data = stripTransforms(op.data);
      else if (op.op === "create") data = stripTransforms(op.data);
      else {
        data = clone(existing?.data ?? {});
        let paths: string[][];
        if (op.op === "update") paths = Object.keys(op.data).map((k) => k.split("."));
        else if (op.merge === true) paths = leafPaths(op.data);
        else paths = op.merge!.map((k) => k.split("."));
        for (const p of paths) {
          const v = op.op === "update" ? op.data[p.join(".")] : valueAt(op.data, p);
          if (v === MISSING) throw new DocstoreError("invalid-argument", `Field ${p.join(".")} is in merge fields but not in data`);
          setPath(data, p, v);
        }
      }
      staged.set(op.path, {
        data,
        version,
        createTime: existing?.createTime ?? now,
        updateTime: now,
      });
    }
    for (const [p, r] of staged) {
      if (r) this.rows.set(p, r);
      else this.rows.delete(p);
    }
    return { version };
  }
}
