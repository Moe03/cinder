// Test helpers: throwaway database, a minimal stand-in for core/ (used only while workstream
// A's engine is not available), and a tiny writer that follows the contract's write rules.

import { randomBytes } from "node:crypto";
import { Client, Pool } from "pg";
import { DOC_COLUMNS, rowToRawDoc } from "../engine";
import type { DocLike, Filter, Queryable, QuerySpec, RawDoc, RealtimeEngine } from "../types";
import type { WriteOp } from "../gateway";

import { TEST_PG_URL } from "@cinderdb/core/testing";

const ADMIN_URL = TEST_PG_URL;

export const SCHEMA_SQL = `
create sequence if not exists docstore_version_seq;
create table if not exists docstore_docs (
  path        text primary key,
  parent      text not null,
  coll_id     text not null,
  doc_id      text not null,
  data        jsonb not null,
  version     bigint not null default nextval('docstore_version_seq'),
  deleted     boolean not null default false,
  create_time timestamptz not null default now(),
  update_time timestamptz not null default now()
);
create index if not exists docstore_docs_parent_idx  on docstore_docs (parent, doc_id) where not deleted;
create index if not exists docstore_docs_coll_idx    on docstore_docs (coll_id) where not deleted;
create index if not exists docstore_docs_version_idx on docstore_docs (version);
create index if not exists docstore_docs_data_gin    on docstore_docs using gin (data jsonb_path_ops);
`;

export interface TestDb {
  name: string;
  url: string;
  pool: Pool;
  drop(): Promise<void>;
}

export async function createTestDb(poolMax = 20): Promise<TestDb> {
  const name = `docstore_rt_${randomBytes(5).toString("hex")}`;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  const pool = new Pool({ connectionString: url, max: poolMax });
  pool.on("error", () => {});
  await pool.query(SCHEMA_SQL);
  return {
    name,
    url,
    pool,
    async drop() {
      await pool.end().catch(() => {});
      const a = new Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [name]);
      await a.query(`drop database if exists ${name}`);
      await a.end();
    },
  };
}

// ---------------- fallback engine (stand-in for core/) ----------------

function getField(data: any, field: string, path: string): unknown {
  if (field === "__name__") return path;
  let v = data;
  for (const p of field.split(".")) {
    if (v == null || typeof v !== "object") return undefined;
    v = v[p];
  }
  return v;
}

function cmpVal(a: any, b: any): number {
  const rank = (x: any) => (x === null ? 0 : typeof x === "boolean" ? 1 : typeof x === "number" ? 2 : typeof x === "string" ? 4 : Array.isArray(x) ? 8 : 9);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === "number" || typeof a === "string" || typeof a === "boolean") return a < b ? -1 : a > b ? 1 : 0;
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

const eq = (a: unknown, b: unknown) => a !== undefined && cmpVal(a, b) === 0;

function evalFilter(f: Filter, path: string, data: any): boolean {
  if ("filters" in f) {
    return f.op === "or" ? f.filters.some((x) => evalFilter(x, path, data)) : f.filters.every((x) => evalFilter(x, path, data));
  }
  const v = getField(data, f.field, path);
  const w: any = f.value;
  switch (f.op) {
    case "==":
      return eq(v, w);
    case "!=":
      return v !== undefined && v !== null && !eq(v, w);
    case "<":
      return v !== undefined && typeof v === typeof w && cmpVal(v, w) < 0;
    case "<=":
      return v !== undefined && typeof v === typeof w && cmpVal(v, w) <= 0;
    case ">":
      return v !== undefined && typeof v === typeof w && cmpVal(v, w) > 0;
    case ">=":
      return v !== undefined && typeof v === typeof w && cmpVal(v, w) >= 0;
    case "in":
      return (w as unknown[]).some((x) => eq(v, x));
    case "not-in":
      return v !== undefined && v !== null && !(w as unknown[]).some((x) => eq(v, x));
    case "array-contains":
      return Array.isArray(v) && v.some((x) => eq(x, w));
    case "array-contains-any":
      return Array.isArray(v) && v.some((x) => (w as unknown[]).some((y) => eq(x, y)));
  }
}

function comparator(spec: QuerySpec): (a: DocLike, b: DocLike) => number {
  return (a, b) => {
    for (const o of spec.orderBy ?? []) {
      const c = cmpVal(getField(a.data, o.field, a.path), getField(b.data, o.field, b.path));
      if (c) return o.dir === "desc" ? -c : c;
    }
    const lastDir = spec.orderBy?.length ? spec.orderBy[spec.orderBy.length - 1].dir : "asc";
    const c = a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    return lastDir === "desc" ? -c : c;
  };
}

export const fallbackEngine: RealtimeEngine = {
  matches(spec, path, data) {
    for (const o of spec.orderBy ?? []) if (o.field !== "__name__" && getField(data, o.field, path) === undefined) return false;
    return (spec.where ?? []).every((f) => evalFilter(f, path, data));
  },
  compareDocs: comparator,
  compileQuery() {
    throw new Error("fallback engine has no SQL compiler");
  },
  async runQuery(client: Queryable, spec: QuerySpec): Promise<RawDoc[]> {
    const r = spec.allDescendants
      ? await client.query(`select ${DOC_COLUMNS} from docstore_docs where not deleted and coll_id = $1 and ($2 = '' or path like $2 || '/%')`, [
          spec.collectionId,
          spec.parent,
        ])
      : await client.query(`select ${DOC_COLUMNS} from docstore_docs where not deleted and parent = $1`, [spec.parent]);
    const cmp = comparator(spec);
    let docs = r.rows.map(rowToRawDoc).filter((d) => fallbackEngine.matches(spec, d.path, d.data));
    docs.sort(cmp);
    if (spec.offset) docs = docs.slice(spec.offset);
    if (spec.limit != null) docs = docs.slice(0, spec.limit);
    if (spec.limitToLast != null) docs = docs.slice(Math.max(0, docs.length - spec.limitToLast));
    return docs;
  },
};

// ---------------- writer (stand-in for core's DocStore) ----------------

function split(path: string) {
  const parts = path.split("/");
  return { parent: parts.slice(0, -1).join("/"), collId: parts[parts.length - 2], docId: parts[parts.length - 1] };
}

export async function writeDoc(db: Queryable, path: string, data: Record<string, unknown>): Promise<number> {
  const s = split(path);
  const r = await db.query(
    `insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, $2, $3, $4, $5)
     on conflict (path) do update set data = excluded.data, deleted = false,
       version = nextval('docstore_version_seq'), update_time = now(),
       create_time = case when docstore_docs.deleted then now() else docstore_docs.create_time end
     returning version`,
    [path, s.parent, s.collId, s.docId, JSON.stringify(data)]
  );
  return Number(r.rows[0].version);
}

export async function deleteDoc(db: Queryable, path: string): Promise<number | null> {
  const r = await db.query(
    `update docstore_docs set deleted = true, data = '{}', version = nextval('docstore_version_seq'), update_time = now()
      where path = $1 and not deleted returning version`,
    [path]
  );
  return r.rows.length ? Number(r.rows[0].version) : null;
}

function applyTransforms(prev: Record<string, any>, data: Record<string, any>, dotted: boolean): Record<string, any> {
  const out = JSON.parse(JSON.stringify(prev));
  for (const [k, v] of Object.entries(data)) {
    const keys = dotted ? k.split(".") : [k];
    let o = out;
    for (const p of keys.slice(0, -1)) o = o[p] && typeof o[p] === "object" ? o[p] : (o[p] = {});
    const leaf = keys[keys.length - 1];
    if (v && typeof v === "object" && "__fv" in v) {
      const fv = v as { __fv: string; v?: any };
      if (fv.__fv === "delete") delete o[leaf];
      else if (fv.__fv === "increment") o[leaf] = (typeof o[leaf] === "number" ? o[leaf] : 0) + fv.v;
      else if (fv.__fv === "serverTimestamp") {
        const ms = Date.now();
        o[leaf] = { __t: "ts", s: Math.floor(ms / 1000), n: (ms % 1000) * 1e6 };
      } else if (fv.__fv === "arrayUnion") {
        const arr: any[] = Array.isArray(o[leaf]) ? o[leaf] : [];
        for (const x of fv.v) if (!arr.some((y) => JSON.stringify(y) === JSON.stringify(x))) arr.push(x);
        o[leaf] = arr;
      } else if (fv.__fv === "arrayRemove") {
        const arr: any[] = Array.isArray(o[leaf]) ? o[leaf] : [];
        o[leaf] = arr.filter((y) => !fv.v.some((x: any) => JSON.stringify(x) === JSON.stringify(y)));
      }
    } else o[leaf] = v;
  }
  return out;
}

/** Atomic wire-op commit, a stand-in for A's DocStore. */
export function fallbackCommit(pool: Pool) {
  return async (ops: WriteOp[]): Promise<{ version: number }> => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      let version = 0;
      for (const op of ops) {
        const cur = await c.query("select data, deleted from docstore_docs where path = $1 for update", [op.path]);
        const exists = cur.rows.length > 0 && !cur.rows[0].deleted;
        const prev = exists ? cur.rows[0].data : {};
        if (op.op === "delete") {
          version = (await deleteDoc(c, op.path)) ?? version;
          continue;
        }
        if (op.op === "create" && exists) throw Object.assign(new Error("Document already exists"), { code: "already-exists" });
        if (op.op === "update" && !exists) throw Object.assign(new Error(`No document to update: ${op.path}`), { code: "not-found" });
        const next =
          op.op === "update"
            ? applyTransforms(prev, op.data, true)
            : op.op === "set" && op.merge
              ? applyTransforms(prev, op.data, false)
              : applyTransforms({}, op.data, false);
        version = await writeDoc(c, op.path, next);
      }
      await c.query("commit");
      return { version };
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };
}

// ---------------- waiting ----------------

export async function waitFor(pred: () => boolean, timeoutMs = 5000, what = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Replays Firestore-style changes onto a path list; used to check oldIndex/newIndex. */
export function applyChanges(list: string[], changes: { type: string; doc: { path: string }; oldIndex: number; newIndex: number }[]): string[] {
  const out = list.slice();
  for (const ch of changes) {
    if (ch.oldIndex >= 0) {
      if (out[ch.oldIndex] !== ch.doc.path) throw new Error(`oldIndex ${ch.oldIndex} points at ${out[ch.oldIndex]}, expected ${ch.doc.path}`);
      out.splice(ch.oldIndex, 1);
    }
    if (ch.newIndex >= 0) out.splice(ch.newIndex, 0, ch.doc.path);
  }
  return out;
}
