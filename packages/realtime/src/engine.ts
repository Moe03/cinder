// Glue between realtime and core/ (workstream A): engine loading, row mapping, query execution.

import type { Queryable, QuerySpec, RawDoc, RealtimeEngine, TsJson, WireDoc } from "./types";

let corePromise: Promise<RealtimeEngine> | null = null;

/** Loads matches / compareDocs / compileQuery from ../core (docs/PROTOCOL.md "Query model"). */
export function loadCoreEngine(): Promise<RealtimeEngine> {
  if (!corePromise) {
    corePromise = (async () => {
      const mod: any = await import("@cinderdb/core");
      const engine = mod.default && !mod.matches ? mod.default : mod;
      for (const fn of ["matches", "compareDocs", "compileQuery"]) {
        if (typeof engine[fn] !== "function") {
          throw new Error(`docstore/realtime: ../core does not export ${fn}() yet`);
        }
      }
      return {
        matches: engine.matches,
        compareDocs: engine.compareDocs,
        compileQuery: engine.compileQuery,
        ...(typeof engine.compileAggregate === "function" ? { compileAggregate: engine.compileAggregate } : {}),
      } as RealtimeEngine;
    })();
    corePromise.catch(() => {
      corePromise = null;
    });
  }
  return corePromise;
}

/**
 * The engine bound to one docstore schema: compiled queries read `schema`.docstore_docs. The default schema
 * returns the engine unchanged (core compiles against public by default).
 */
export function engineForSchema(engine: RealtimeEngine, schema: string | undefined): RealtimeEngine {
  if (!schema || schema === "public") return engine;
  const ca = engine.compileAggregate;
  return {
    ...engine,
    compileQuery: (spec, opts) => engine.compileQuery(spec, { ...opts, schema }),
    ...(ca ? { compileAggregate: (spec: QuerySpec, aggs: Parameters<typeof ca>[1], opts?: { schema?: string }) => ca(spec, aggs, { ...opts, schema }) } : {}),
  };
}

/** SQL column list used everywhere realtime reads docstore_docs. */
export const DOC_COLUMNS = `path, parent, coll_id, doc_id, data, version, deleted,
  (extract(epoch from create_time) * 1000000)::bigint as create_us,
  (extract(epoch from update_time) * 1000000)::bigint as update_us`;

export function microsToTs(us: number | string | bigint): TsJson {
  const v = BigInt(us);
  let s = v / 1000000n;
  let rem = v % 1000000n;
  if (rem < 0n) {
    rem += 1000000n;
    s -= 1n;
  }
  return { __t: "ts", s: Number(s), n: Number(rem) * 1000 };
}

function toTs(row: any, usKey: string, dateKey: string): TsJson {
  if (row[usKey] != null) return microsToTs(row[usKey]);
  const d = row[dateKey];
  if (d instanceof Date) return microsToTs(BigInt(d.getTime()) * 1000n);
  if (d && typeof d === "object" && d.__t === "ts") return d as TsJson;
  if (typeof d === "string") return microsToTs(BigInt(Date.parse(d)) * 1000n);
  return { __t: "ts", s: 0, n: 0 };
}

export function splitPath(path: string): { parent: string; collId: string; docId: string } {
  const parts = path.split("/");
  const docId = parts[parts.length - 1] ?? "";
  const collId = parts[parts.length - 2] ?? "";
  return { parent: parts.slice(0, -1).join("/"), collId, docId };
}

export function rowToRawDoc(row: any): RawDoc {
  const sp = splitPath(row.path);
  let data = row.data;
  if (typeof data === "string") data = JSON.parse(data);
  return {
    path: row.path,
    parent: row.parent ?? sp.parent,
    collId: row.coll_id ?? sp.collId,
    // doc_id holds the id's sort key, which differs from the id for numeric ids.
    docId: sp.docId,
    data: data ?? {},
    version: Number(row.version),
    deleted: Boolean(row.deleted),
    createTime: toTs(row, "create_us", "create_time"),
    updateTime: toTs(row, "update_us", "update_time"),
  };
}

export function toWire(doc: RawDoc, select?: string[]): WireDoc {
  return {
    path: doc.path,
    data: select ? projectData(doc.data, select) : doc.data,
    version: doc.version,
    createTime: doc.createTime,
    updateTime: doc.updateTime,
  };
}

/** Firestore `select()` projection on stored data (dotted field paths). */
export function projectData(data: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f === "__name__") continue;
    const parts = f.split(".");
    let src: any = data;
    let ok = true;
    for (const p of parts) {
      if (src && typeof src === "object" && !Array.isArray(src) && p in src) src = src[p];
      else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    let dst: any = out;
    for (let i = 0; i < parts.length - 1; i++) {
      dst[parts[i]] = dst[parts[i]] && typeof dst[parts[i]] === "object" ? dst[parts[i]] : {};
      dst = dst[parts[i]];
    }
    dst[parts[parts.length - 1]] = src;
  }
  return out;
}

/** True when the result set depends on more than per-document matching (needs re-run + diff). */
export function isWindowed(spec: QuerySpec): boolean {
  return (
    spec.limit != null ||
    spec.limitToLast != null ||
    (spec.offset != null && spec.offset > 0) ||
    spec.startAt != null ||
    spec.startAfter != null ||
    spec.endAt != null ||
    spec.endBefore != null
  );
}

/** Spec reduced to its per-document filter part (no window, no projection). */
export function baseSpec(spec: QuerySpec): QuerySpec {
  return { parent: spec.parent, collectionId: spec.collectionId, allDescendants: spec.allDescendants, where: spec.where ?? [], orderBy: spec.orderBy ?? [] };
}

/** Runs a query and returns full (unprojected) rows in the query's final order. */
export async function runQuery(engine: RealtimeEngine, client: Queryable, spec: QuerySpec): Promise<RawDoc[]> {
  const full: QuerySpec = { ...spec };
  delete full.select;
  if (engine.runQuery) return engine.runQuery(client, full);
  const { sql, params } = engine.compileQuery(full);
  const res = await client.query(sql, params);
  return res.rows.map(rowToRawDoc);
}

export async function runCount(engine: RealtimeEngine, client: Queryable, spec: QuerySpec): Promise<number> {
  if (engine.runQuery) return (await engine.runQuery(client, spec)).length;
  const full: QuerySpec = { ...spec };
  delete full.select;
  const { sql, params } = engine.compileQuery(full);
  const res = await client.query(`select count(*)::bigint as n from (${sql}) q`, params);
  return Number(res.rows[0].n);
}

/** Does a changed row belong to the collection (or collection group) a spec reads? */
export function inScope(spec: QuerySpec, doc: { parent: string; collId: string; path: string }): boolean {
  if (spec.allDescendants) {
    if (spec.collectionId && doc.collId !== spec.collectionId) return false;
    if (!spec.parent) return true;
    return doc.path.startsWith(spec.parent + "/");
  }
  return doc.parent === spec.parent;
}
