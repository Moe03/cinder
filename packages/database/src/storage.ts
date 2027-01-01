// Postgres storage for Realtime Database namespaces.
//
//   rtdb_meta   one row per namespace: its write version (the change log position) and its rules text.
//   rtdb_nodes  one row per leaf and one per priority: (ns, path, value). A leaf "users/alice/age" = 31 is the row
//               ('users/alice/age', 31); the priority of "users/alice" is the row ('users/alice/.priority', "p").
//               The root leaf is path '' and the root priority '.priority'. Paths compare in the "C" collation, so a
//               subtree is one index range: path = P or P || '/' <= path < P || '0' ('0' follows '/').
//   rtdb_log    every committed write, in version order: (ns, version, path, kind 's' set | 'm' merge, data).
//               Each process tails it to update its listeners, as the docstore change feed tails docstore_docs.
//
// Writes to one namespace are serialized by a row lock on its rtdb_meta row, held to commit (one Realtime Database
// processes writes one at a time too). Every write therefore takes version = previous + 1 with no gaps, and a
// version becomes visible only after every smaller version (the lock is released after commit). A reader that has
// seen version N can ask for version > N and never miss one; a jump means the log was pruned past it.

import type { Pool, PoolClient } from "pg";
import {
  RtdbError,
  childKeys,
  childOf,
  isObject,
  joinPath,
  leafValue,
  priorityOf,
  setAt,
  type Leaf,
  type Value,
} from "./node";

export const NOTIFY_CHANNEL = "cinder_rtdb";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,45}$/;

export interface StorageNames {
  schema: string;
  meta: string;
  nodes: string;
  log: string;
  ondisconnect: string;
  owners: string;
  channel: string;
}

export function storageNames(schema = "public"): StorageNames {
  if (!SCHEMA_RE.test(schema)) throw new Error(`cinder database: unsupported schema name ${JSON.stringify(schema)}`);
  const q = (t: string) => (schema === "public" ? t : `${schema}.${t}`);
  return {
    schema,
    meta: q("rtdb_meta"),
    nodes: q("rtdb_nodes"),
    log: q("rtdb_log"),
    ondisconnect: q("rtdb_ondisconnect"),
    owners: q("rtdb_owners"),
    channel: schema === "public" ? NOTIFY_CHANNEL : `${NOTIFY_CHANNEL}_${schema}`,
  };
}

export function schemaSql(n: StorageNames): string {
  return `
${n.schema === "public" ? "" : `create schema if not exists ${n.schema};`}
create table if not exists ${n.meta} (
  ns      text primary key,
  version bigint not null default 0,
  rules   text
);
create table if not exists ${n.nodes} (
  ns    text not null,
  path  text collate "C" not null,
  value jsonb not null,
  primary key (ns, path)
);
create table if not exists ${n.log} (
  ns       text not null,
  version  bigint not null,
  path     text not null,
  kind     char(1) not null,
  data     jsonb,
  at       timestamptz not null default now(),
  primary key (ns, version)
);
create index if not exists rtdb_log_at_idx on ${n.log} (at);
create table if not exists ${n.owners} (
  owner     text primary key,
  heartbeat timestamptz not null default now()
);
create table if not exists ${n.ondisconnect} (
  id       bigserial primary key,
  owner    text not null,
  conn     text not null,
  ns       text not null,
  kind     char(1) not null,
  path     text not null,
  data     jsonb,
  auth     jsonb,
  created  timestamptz not null default now()
);
create index if not exists rtdb_ondisconnect_conn_idx on ${n.ondisconnect} (owner, conn, id);
`;
}

export async function ensureSchema(pool: Pool, schema = "public"): Promise<void> {
  const n = storageNames(schema);
  const c = await pool.connect();
  try {
    await c.query("begin");
    // One installer at a time across processes ("RTDB" in ASCII).
    await c.query("select pg_advisory_xact_lock(1381254210, 0)");
    await c.query(schemaSql(n));
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ---------------------------------------------------------------- encoding

/** jsonb cannot hold U+0000, so strings that contain it are stored tagged; leaves are never objects otherwise. */
function encodeLeaf(v: Leaf): unknown {
  if (typeof v === "string" && v.includes("\u0000")) return { z: Buffer.from(v, "utf8").toString("base64") };
  return v;
}

function decodeLeaf(v: unknown): Leaf {
  if (isObject(v) && typeof (v as any).z === "string") return Buffer.from((v as any).z, "base64").toString("utf8");
  return v as Leaf;
}

const prioPath = (p: string) => (p === "" ? ".priority" : `${p}/.priority`);
const join = (base: string, k: string) => (base === "" ? k : `${base}/${k}`);

/** Rows for a value stored at `path`. */
export function flatten(v: Value, path: string, out: Array<[string, unknown]> = []): Array<[string, unknown]> {
  if (v === null) return out;
  const p = priorityOf(v);
  if (p !== null) out.push([prioPath(path), encodeLeaf(p)]);
  const leaf = leafValue(v);
  if (leaf !== undefined) {
    out.push([path, encodeLeaf(leaf)]);
    return out;
  }
  for (const k of childKeys(v)) flatten(childOf(v, k), join(path, k), out);
  return out;
}

/** Rebuilds the value at `base` from its rows. */
export function unflatten(rows: Array<{ path: string; value: unknown }>, base: string): Value {
  // Built in place (copying per row would be quadratic on wide nodes), then normalized once.
  const root: Record<string, any> = {};
  const baseLen = base === "" ? 0 : base.length + 1;
  const prios: Array<[string[], unknown]> = [];
  for (const r of rows) {
    const rel = r.path === base ? "" : r.path.slice(baseLen);
    const segs = rel === "" ? [] : rel.split("/");
    if (segs.length && segs[segs.length - 1] === ".priority") {
      prios.push([segs.slice(0, -1), r.value]);
      continue;
    }
    let node = root;
    for (const s of segs) node = node[s] ??= {};
    node[".value"] = decodeLeaf(r.value);
  }
  // A priority on a node that has no data is meaningless (and cannot be stored, but stay safe).
  for (const [segs, v] of prios) {
    let node: Record<string, any> | undefined = root;
    for (const s of segs) node = node?.[s];
    if (node) node[".priority"] = decodeLeaf(v);
  }
  const finish = (o: Record<string, any>): Value => {
    if (".value" in o) return ".priority" in o ? { ".value": o[".value"], ".priority": o[".priority"] } : (o[".value"] as Leaf);
    let any = false;
    for (const k of Object.keys(o)) {
      if (k === ".priority") continue;
      const c = finish(o[k]);
      if (c === null) delete o[k];
      else {
        o[k] = c;
        any = true;
      }
    }
    return any ? (o as Value) : null;
  };
  return finish(root);
}

/** SQL condition (and params) for the subtree at `path`, with params starting at $idx. */
function subtreeCond(path: string, idx: number): { sql: string; params: string[] } {
  if (path === "") return { sql: "true", params: [] };
  return {
    sql: `(path = $${idx} or (path >= $${idx + 1} and path < $${idx + 2}))`,
    params: [path, path + "/", path + "0"],
  };
}

type Q = Pool | PoolClient;

/** Reads the value at `segs` (".priority" as the last segment reads a priority). */
export async function readValue(db: Q, n: StorageNames, ns: string, segs: readonly string[]): Promise<Value> {
  if (segs.length && segs[segs.length - 1] === ".priority") {
    const node = joinPath(segs.slice(0, -1));
    const r = await db.query(`select value from ${n.nodes} where ns = $1 and path = $2`, [ns, prioPath(node)]);
    return r.rows.length ? decodeLeaf(r.rows[0].value) : null;
  }
  const path = joinPath(segs);
  const c = subtreeCond(path, 2);
  const r = await db.query(`select path, value from ${n.nodes} where ns = $1 and ${c.sql}`, [ns, ...c.params]);
  return unflatten(r.rows, path);
}

/**
 * The value at `segs` and the namespace version it reflects, in one statement (so one snapshot, and one round
 * trip: listens start with this).
 */
export async function readValueAt(db: Q, n: StorageNames, ns: string, segs: readonly string[]): Promise<{ value: Value; version: number }> {
  const prio = segs.length > 0 && segs[segs.length - 1] === ".priority";
  const path = prio ? prioPath(joinPath(segs.slice(0, -1))) : joinPath(segs);
  const c = prio ? { sql: "path = $2", params: [path] } : subtreeCond(path, 2);
  const r = await db.query(
    `select m.v as version, t.path, t.value
       from (select coalesce((select version from ${n.meta} where ns = $1), 0) as v) m
       left join (select path, value from ${n.nodes} where ns = $1 and ${c.sql}) t on true`,
    [ns, ...c.params]
  );
  const version = Number(r.rows[0].version);
  const rows = r.rows.filter((x) => x.path !== null);
  if (prio) return { value: rows.length ? decodeLeaf(rows[0].value) : null, version };
  return { value: unflatten(rows, path), version };
}

/** True when the node at `path` has data (a priority alone does not count). */
async function hasData(db: Q, n: StorageNames, ns: string, path: string): Promise<boolean> {
  const c = subtreeCond(path, 2);
  const r = await db.query(
    `select 1 from ${n.nodes} where ns = $1 and ${c.sql} and path <> '.priority' and right(path, 10) <> '/.priority' limit 1`,
    [ns, ...c.params]
  );
  return r.rows.length > 0;
}

/**
 * Replaces the node at `segs` with `v` (already normalized, server values resolved). Leaves of ancestors are
 * removed (writing below a leaf turns it into a node with children, keeping its priority); ancestors left with no
 * data lose their priority.
 */
export async function writeValue(c: PoolClient, n: StorageNames, ns: string, segs: readonly string[], v: Value): Promise<void> {
  if (segs.length && segs[segs.length - 1] === ".priority") {
    const node = joinPath(segs.slice(0, -1));
    const p = v === null ? null : leafValue(v);
    if (p === null || p === undefined) {
      await c.query(`delete from ${n.nodes} where ns = $1 and path = $2`, [ns, prioPath(node)]);
      return;
    }
    if (typeof p === "boolean") throw new RtdbError("invalid_data", "a priority must be a string or a number");
    // The SDK ignores a priority on an empty node, and so does the server.
    if (!(await hasData(c, n, ns, node))) return;
    await c.query(
      `insert into ${n.nodes} (ns, path, value) values ($1, $2, $3::jsonb) on conflict (ns, path) do update set value = excluded.value`,
      [ns, prioPath(node), JSON.stringify(encodeLeaf(p))]
    );
    return;
  }
  const path = joinPath(segs);
  const sub = subtreeCond(path, 2);
  await c.query(`delete from ${n.nodes} where ns = $1 and ${sub.sql}`, [ns, ...sub.params]);
  if (segs.length) {
    const ancestors: string[] = [];
    for (let i = 0; i < segs.length; i++) ancestors.push(joinPath(segs.slice(0, i)));
    await c.query(`delete from ${n.nodes} where ns = $1 and path = any($2::text[])`, [ns, ancestors]);
  }
  const rows = flatten(v, path);
  if (rows.length) {
    await c.query(
      `insert into ${n.nodes} (ns, path, value) select $1, p, v from unnest($2::text[], $3::jsonb[]) as t(p, v)`,
      [ns, rows.map((r) => r[0]), rows.map((r) => JSON.stringify(r[1]))]
    );
  } else {
    // Removing a node can empty its ancestors; an empty node has no priority.
    for (let i = segs.length - 1; i >= 0; i--) {
      const anc = joinPath(segs.slice(0, i));
      if (await hasData(c, n, ns, anc)) break;
      await c.query(`delete from ${n.nodes} where ns = $1 and path = $2`, [ns, prioPath(anc)]);
    }
  }
}

/** Reads several leaves at once (increments). */
export async function readLeaves(db: Q, n: StorageNames, ns: string, paths: string[]): Promise<Map<string, Leaf>> {
  const out = new Map<string, Leaf>();
  if (!paths.length) return out;
  const r = await db.query(`select path, value from ${n.nodes} where ns = $1 and path = any($2::text[])`, [ns, paths]);
  for (const row of r.rows) out.set(row.path, decodeLeaf(row.value));
  return out;
}

export interface LogEntry {
  version: number;
  path: string;
  kind: "s" | "m";
  data: Value | Record<string, Value>;
}

/** Locks the namespace for writing (creating it on first use) and returns its current version. */
export async function lockNamespace(c: PoolClient, n: StorageNames, ns: string): Promise<number> {
  let r = await c.query(`select version from ${n.meta} where ns = $1 for update`, [ns]);
  if (!r.rows.length) {
    await c.query(`insert into ${n.meta} (ns) values ($1) on conflict (ns) do nothing`, [ns]);
    r = await c.query(`select version from ${n.meta} where ns = $1 for update`, [ns]);
  }
  return Number(r.rows[0].version);
}

/** Records the write in the log, bumps the version and wakes the other processes. Call under lockNamespace. */
export async function appendLog(c: PoolClient, n: StorageNames, ns: string, version: number, entries: Array<Omit<LogEntry, "version">>): Promise<number> {
  let v = version;
  if (!entries.length) return v;
  const versions: number[] = [];
  for (let i = 0; i < entries.length; i++) versions.push(++v);
  await c.query(
    `insert into ${n.log} (ns, version, path, kind, data) select $1, v, p, k, d from unnest($2::bigint[], $3::text[], $4::text[], $5::jsonb[]) as t(v, p, k, d)`,
    [ns, versions, entries.map((e) => e.path), entries.map((e) => e.kind), entries.map((e) => JSON.stringify(e.data))]
  );
  await c.query(`update ${n.meta} set version = $2 where ns = $1`, [ns, v]);
  await c.query(`select pg_notify($1, $2)`, [n.channel, `${ns}|${v}`]);
  return v;
}

export async function readLog(db: Q, n: StorageNames, ns: string, after: number, limit: number): Promise<LogEntry[]> {
  const r = await db.query(`select version, path, kind, data from ${n.log} where ns = $1 and version > $2 order by version limit $3`, [ns, after, limit]);
  return r.rows.map((row) => ({ version: Number(row.version), path: row.path, kind: row.kind, data: decodeData(row.data) }));
}

/** Log data holds leaves in their stored encoding too. */
function decodeData(v: any): any {
  if (!isObject(v)) return v;
  if (typeof (v as any).z === "string" && Object.keys(v).length === 1) return decodeLeaf(v);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) out[k] = decodeData((v as any)[k]);
  return out;
}

/** Log data in the stored encoding (strings with U+0000 tagged). */
export function encodeData(v: any): any {
  if (typeof v === "string") return encodeLeaf(v);
  if (!isObject(v)) return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) out[k] = encodeData((v as any)[k]);
  return out;
}

export async function namespaceVersion(db: Q, n: StorageNames, ns: string): Promise<number> {
  const r = await db.query(`select version from ${n.meta} where ns = $1`, [ns]);
  return r.rows.length ? Number(r.rows[0].version) : 0;
}

export async function readRules(db: Q, n: StorageNames, ns: string): Promise<string | null> {
  const r = await db.query(`select rules from ${n.meta} where ns = $1`, [ns]);
  return r.rows.length ? (r.rows[0].rules as string | null) : null;
}

export async function writeRules(db: Q, n: StorageNames, ns: string, rules: string | null): Promise<void> {
  await db.query(`insert into ${n.meta} (ns, rules) values ($1, $2) on conflict (ns) do update set rules = excluded.rules`, [ns, rules]);
  await db.query(`select pg_notify($1, $2)`, [n.channel, `${ns}|rules`]);
}

/** Deletes log entries older than `olderThanMs` (listeners that fell further behind resync). */
export async function pruneLog(db: Q, n: StorageNames, olderThanMs: number): Promise<number> {
  const r = await db.query(`delete from ${n.log} where at < now() - ($1::double precision * interval '1 millisecond')`, [olderThanMs]);
  return r.rowCount ?? 0;
}

/** Removes every node of a namespace (emulator-style reset). */
export async function clearNamespace(c: PoolClient, n: StorageNames, ns: string): Promise<void> {
  await c.query(`delete from ${n.nodes} where ns = $1`, [ns]);
}
