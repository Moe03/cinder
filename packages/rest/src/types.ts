// Shared types for the docstore REST layer (see docs/PROTOCOL.md).
// Pure TypeScript, no runtime imports: safe for Cloudflare Workers, Bun and Node.

export type FieldOp =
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

export type FieldFilter = { field: string; op: FieldOp; value: unknown };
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

/** Field transforms inside write data, exactly as in the wire protocol. */
export type FieldTransform = {
  __fv: "delete" | "serverTimestamp" | "increment" | "arrayUnion" | "arrayRemove";
  v?: unknown;
};

/** Optional write precondition (update and delete only), as core's DocStore accepts it. */
export type WritePrecondition = { exists?: boolean; lastUpdateTime?: { seconds: number; nanos: number } };

/** `ifVersion`: optimistic check, the version the caller read (0 = did not exist); mismatch aborts the commit. */
export type WriteOp = (
  | { op: "set"; path: string; data: Record<string, unknown>; merge?: true | string[] }
  | { op: "update"; path: string; data: Record<string, unknown>; precondition?: WritePrecondition }
  | { op: "delete"; path: string; precondition?: WritePrecondition }
  | { op: "create"; path: string; data: Record<string, unknown> }
) & { ifVersion?: number };

/** Timestamps as the store hands them over. Strings must be RFC 3339. */
export type TimeLike = string | Date | { seconds: number; nanos: number };

export type DocRecord = {
  path: string;
  data: Record<string, unknown>;
  version: number | string;
  createTime: TimeLike;
  updateTime: TimeLike;
};

/**
 * The thin slice of workstream A's `DocStore` that the REST server needs.
 * `core/` is adapted to this interface (see `fromCoreDocStore` in server.ts); tests use the
 * in-memory fake in `memory-store.ts`.
 * Implementations throw `DocstoreError` (or any error with a Firestore `code` string).
 */
export interface DocStoreLike {
  get(path: string): Promise<DocRecord | null>;
  getAll(paths: string[]): Promise<(DocRecord | null)[]>;
  query(spec: QuerySpec): Promise<DocRecord[]>;
  /** Applies all ops atomically. */
  commit(ops: WriteOp[]): Promise<{ version: number | string }>;
  /** Optional: enables POST /count. */
  count?(spec: QuerySpec): Promise<number>;
  /** Optional: enables POST /listCollectionIds ("" = root collections). */
  listCollectionIds?(docPath: string): Promise<string[]>;
  /** Optional: enables POST /listDocumentIds. */
  listDocumentIds?(collectionPath: string): Promise<string[]>;
}

export type DocstoreErrorCode =
  | "invalid-argument"
  | "not-found"
  | "already-exists"
  | "failed-precondition"
  | "permission-denied"
  | "unauthenticated"
  | "resource-exhausted"
  | "internal"
  | "aborted"
  | "out-of-range"
  | "unimplemented"
  | "unavailable"
  | "deadline-exceeded";

export class DocstoreError extends Error {
  code: DocstoreErrorCode;
  constructor(code: DocstoreErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "DocstoreError";
  }
}

/** JSON document as the REST server returns it (data in the cinder value encoding). */
export type WireDoc = {
  path: string;
  data: Record<string, unknown>;
  version: number | string;
  createTime: string;
  updateTime: string;
};
