// Query explain (Firestore's Query.explain / ExplainMetrics) on top of Postgres EXPLAIN.
//
// planSummary.indexesUsed lists every index the Postgres plan reads, described the way Firestore describes its
// indexes: the query scope and the indexed fields in order ("(n ASC, __name__ ASC)"), plus the index name. With
// analyze, the statement runs under EXPLAIN ANALYZE and executionStats reports the rows it returned, its duration,
// the rows it read and the full Postgres plan in debugStats.

import type { Pool, PoolClient } from "pg";
import { DEFAULT_SCHEMA } from "./schema";

type Client = Pick<Pool | PoolClient, "query">;

export interface ExplainDuration {
  seconds: number;
  nanoseconds: number;
}

export interface ExplainPlanSummary {
  indexesUsed: Record<string, unknown>[];
}

export interface ExplainExecutionStats {
  resultsReturned: number;
  executionDuration: ExplainDuration;
  readOperations: number;
  debugStats: Record<string, unknown>;
}

export interface ExplainMetricsData {
  planSummary: ExplainPlanSummary;
  executionStats: ExplainExecutionStats | null;
}

interface PlanNode {
  "Node Type"?: string;
  "Index Name"?: string;
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
  [k: string]: unknown;
}

function walk(n: PlanNode | undefined, fn: (n: PlanNode) => void): void {
  if (!n) return;
  fn(n);
  for (const c of n.Plans ?? []) walk(c, fn);
}

/** Split an index column list on top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = false;
  let cur = "";
  for (const ch of s) {
    if (ch === "'" ) quote = !quote;
    if (!quote) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        out.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Turn pg_get_indexdef output into Firestore's index description. Exported for tests. */
export function describeIndex(name: string, def: string): Record<string, unknown> {
  const head = /\bUSING (\w+) \(/i.exec(def);
  if (!head) return { index: name, definition: def };
  const method = head[1];
  // The column list ends at the parenthesis that balances the one after USING.
  let depth = 1;
  let quote = false;
  let end = head.index + head[0].length;
  for (; end < def.length && depth > 0; end++) {
    const ch = def[end];
    if (ch === "'") quote = !quote;
    else if (!quote && ch === "(") depth++;
    else if (!quote && ch === ")") depth--;
  }
  const cols = def.slice(head.index + head[0].length, end - 1);
  const where = /^\s*WHERE (.*)$/i.exec(def.slice(end))?.[1];
  const coll = where ? /coll_id = '((?:[^']|'')*)'/.exec(where)?.[1]?.replace(/''/g, "'") : undefined;
  if (method.toLowerCase() === "gin") return { index: name, query_scope: "Collection group", properties: "(every field ==, array-contains)", ...(coll ? { collection: coll } : {}) };
  const parts = splitTop(cols);
  const scope = parts[0] === "parent" ? "Collection" : "Collection group";
  const props: string[] = [];
  for (const raw of parts) {
    const dir = /\bDESC$/i.test(raw) ? "DESC" : "ASC";
    const col = raw.replace(/\s+(ASC|DESC)$/i, "");
    if (col === "parent" || col === "coll_id") continue;
    if (col === "doc_id" || col === "path" || /docstore_name\(path/.test(col)) {
      props.push(`__name__ ${dir}`);
      continue;
    }
    const segs = /data #> '\{(.*)\}'::text\[\]/.exec(col);
    if (segs) {
      const fields = segs[1].split(",").map((x) => x.replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"'));
      props.push(`${fields.join(".")} ${dir}`);
    } else if (col === "version") props.push(`(version) ${dir}`);
    else props.push(`${col} ${dir}`);
  }
  return { index: name, query_scope: scope, properties: `(${props.join(", ")})`, ...(coll ? { collection: coll } : {}) };
}

/**
 * EXPLAIN (and with analyze, EXPLAIN ANALYZE) one compiled statement. `countResults` turns the root row count into
 * resultsReturned (aggregations return one row however many documents they read).
 */
export async function explainStatement(
  client: Client,
  sql: string,
  params: unknown[],
  opts: { analyze?: boolean; schema?: string; resultsReturned?: (rootRows: number) => number } = {}
): Promise<ExplainMetricsData> {
  const r = await client.query(`explain (format json${opts.analyze ? ", analyze, buffers" : ""}) ${sql}`, params);
  const raw = r.rows[0]["QUERY PLAN"];
  const doc = (typeof raw === "string" ? JSON.parse(raw) : raw)[0] as { Plan: PlanNode; "Execution Time"?: number; "Planning Time"?: number };
  const names = new Set<string>();
  let scanned = 0;
  walk(doc.Plan, (n) => {
    if (n["Index Name"]) names.add(n["Index Name"]);
    if (opts.analyze && n["Relation Name"] === "docstore_docs" && /Scan/.test(n["Node Type"] ?? "")) {
      scanned += (n["Actual Rows"] ?? 0) * (n["Actual Loops"] ?? 1);
    }
  });
  const indexesUsed: Record<string, unknown>[] = [];
  if (names.size) {
    const defs = await client.query(
      `select c.relname as name, pg_get_indexdef(c.oid) as def from pg_class c join pg_namespace n on n.oid = c.relnamespace ` +
        `where n.nspname = $1 and c.relname = any($2::text[]) order by c.relname`,
      [opts.schema ?? DEFAULT_SCHEMA, [...names]]
    );
    for (const row of defs.rows) indexesUsed.push(describeIndex(row.name, row.def));
  }
  if (!opts.analyze) return { planSummary: { indexesUsed }, executionStats: null };
  const ms = (doc["Execution Time"] ?? 0) + (doc["Planning Time"] ?? 0);
  const rootRows = doc.Plan["Actual Rows"] ?? 0;
  const results = opts.resultsReturned ? opts.resultsReturned(rootRows) : rootRows;
  return {
    planSummary: { indexesUsed },
    executionStats: {
      resultsReturned: results,
      executionDuration: { seconds: Math.floor(ms / 1000), nanoseconds: Math.round((ms % 1000) * 1e6) },
      // Firestore bills at least one read per query; Cinder reports the documents Postgres read.
      readOperations: Math.max(1, scanned),
      debugStats: {
        documents_scanned: String(scanned),
        planning_time_ms: doc["Planning Time"] ?? 0,
        execution_time_ms: doc["Execution Time"] ?? 0,
        postgres_plan: doc.Plan,
      },
    },
  };
}
