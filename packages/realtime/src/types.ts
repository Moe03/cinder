// Shared realtime types. QuerySpec mirrors docs/PROTOCOL.md "Query model" structurally so this
// folder does not depend on core/ being finished; core's own type is assignable to it.

export type FieldFilterOp =
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not-in"
  | "array-contains"
  | "array-contains-any";

export type FieldFilter = { field: string; op: FieldFilterOp; value: unknown };
export type CompositeFilter = { op: "and" | "or"; filters: Filter[] };
export type Filter = FieldFilter | CompositeFilter;

export type QuerySpec = {
  parent: string;
  collectionId?: string;
  allDescendants?: boolean;
  where: Filter[];
  orderBy: { field: string; dir: "asc" | "desc" }[];
  limit?: number;
  limitToLast?: number;
  offset?: number;
  startAt?: unknown[];
  startAfter?: unknown[];
  endAt?: unknown[];
  endBefore?: unknown[];
  select?: string[];
};

/** Timestamp in the contract's value encoding. */
export type TsJson = { __t: "ts"; s: number; n: number };

/** One row of docstore_docs as realtime sees it. `data` stays in the stored encoding. */
export interface RawDoc {
  path: string;
  parent: string;
  collId: string;
  docId: string;
  data: Record<string, unknown>;
  version: number;
  deleted: boolean;
  createTime: TsJson;
  updateTime: TsJson;
}

/** Wire / API document shape (docs/PROTOCOL.md "Server to client"). */
export interface WireDoc {
  path: string;
  data: Record<string, unknown>;
  version: number;
  createTime: TsJson;
  updateTime: TsJson;
}

export type ChangeType = "added" | "modified" | "removed";

export interface DocChange {
  type: ChangeType;
  doc: RawDoc;
  oldIndex: number;
  newIndex: number;
}

export interface DocLike {
  path: string;
  data: Record<string, unknown>;
}

/** What realtime needs from core/ (workstream A). */
export interface RealtimeEngine {
  matches(spec: QuerySpec, docPath: string, data: Record<string, unknown>): boolean;
  compareDocs(spec: QuerySpec): (a: DocLike, b: DocLike) => number;
  /** `opts.schema`: docstore schema to read (default public). */
  compileQuery(spec: QuerySpec, opts?: { schema?: string }): { sql: string; params: unknown[] };
  /**
   * Optional (core's compileAggregate): one statement computing count / sum / average over a query. `total` reads the
   * number of documents aggregated from its row.
   */
  compileAggregate?(
    spec: QuerySpec,
    aggs: readonly { alias: string; op: "count" | "sum" | "avg"; field?: string }[],
    opts?: { schema?: string }
  ): { sql: string; params: unknown[]; decode(row: Record<string, unknown>): Record<string, number | null>; total(row: Record<string, unknown>): number };
  /** Optional override used by tests: run a query and return rows in final order. */
  runQuery?(client: Queryable, spec: QuerySpec): Promise<RawDoc[]>;
}

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export class DocstoreError extends Error {
  constructor(
    public code:
      | "permission-denied"
      | "not-found"
      | "already-exists"
      | "failed-precondition"
      | "invalid-argument"
      | "resource-exhausted"
      | "unauthenticated"
      | "unavailable"
      | "internal",
    message: string
  ) {
    super(message);
    this.name = "DocstoreError";
  }
}
