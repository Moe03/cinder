// Shared types for the browser access policy.

export type Access = "read" | "write" | "list";

/**
 * Who is calling, as resolved by your gateway `authenticate` hook.
 * `uid` is null for anonymous sessions. `claims` carries whatever verified claims your auth layer
 * puts in the session token (for example `email`, `email_verified`, `role`).
 */
export interface PolicyContext {
  uid: string | null;
  claims: Record<string, unknown>;
}

export type Doc = Record<string, unknown>;

export type FieldFilter = {
  field: string;
  op: "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains" | "array-contains-any";
  value: unknown;
};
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

/** The wire WriteOp. The gateway passes it as `data` for `write` checks. */
export type WriteOp =
  | { op: "set"; path: string; data: Doc; merge?: true | string[] }
  | { op: "update"; path: string; data: Doc }
  | { op: "create"; path: string; data: Doc }
  | { op: "delete"; path: string };

/** Read-only document reader the gateway injects (trusted, server-side, no policy). Tests use an in-memory fake. */
export interface PolicyData {
  getDoc(path: string): Promise<Doc | null>;
  /**
   * Optional: the document and its version (0 when missing). When present, the loader records the version of every
   * document a write check read, and the gateway commits only if none of them changed in between (see CheckOptions).
   */
  getDocWithVersion?(path: string): Promise<{ data: Doc | null; version: number }>;
}

/** Extra outputs of a check. */
export interface CheckOptions {
  /** Filled with path -> version (0 = missing) of every document the check read, when the reader reports versions. */
  reads?: Map<string, number>;
}

/** What every rule hook receives. */
export interface Req {
  /** The caller (parsed from the context). */
  v: import("./context").Viewer;
  /** Memoised trusted reader: each path is fetched at most once per check. */
  L: import("./context").Loader;
  /** The raw context the gateway passed. */
  ctx: PolicyContext;
  /** Document path being read or written (for list: the collection path). */
  path: string;
  /** Values of `{name}` segments in the matched pattern. */
  params: Record<string, string>;
}

export interface ListReq extends Req {
  spec: QuerySpec;
}

export interface WriteInfo {
  /** Top-level keys changed by the write (Firestore `diff().affectedKeys()`). */
  changed: Set<string>;
}

/**
 * One rule per path pattern. Pattern segments are literals, `{name}` (one segment) or a final `**`
 * (one or more remaining segments). Any missing hook denies.
 */
export interface Rule {
  name: string;
  pattern: string;
  /** Single-document read. `doc` is null when it does not exist. */
  read?(r: Req, doc: Doc | null): Promise<boolean> | boolean;
  /**
   * Query on the collection; must be provable from `r.spec` alone (like Firestore rules, which evaluate
   * `list` against the query, not the results). `__name__ ==` queries are handled generically via `read`.
   */
  list?(r: ListReq): Promise<boolean> | boolean;
  /**
   * Collection-group query (`collectionGroup(id)`, optionally under a document) that this rule may allow, like a
   * Firestore `match /{path=**}/id/{doc}` block. The rule is matched against `<parent>/<id>/<doc>` (so `**` or a
   * pattern ending in the collection id with a `{doc}` wildcard), `r.path` is the parent ("" for the whole database)
   * and `r.spec.collectionId` the group. Like `list`, it must be provable from the query alone. Without this hook a
   * collection-group query is denied. The gateway refuses them all unless `allowCollectionGroupList` is set.
   */
  listGroup?(r: ListReq): Promise<boolean> | boolean;
  create?(r: Req, after: Doc): Promise<boolean> | boolean;
  update?(r: Req, before: Doc, after: Doc, w: WriteInfo): Promise<boolean> | boolean;
  delete?(r: Req, before: Doc): Promise<boolean> | boolean;
  /**
   * Top-level fields this caller must never see or write on this document. A rule with `hidden` or `writeOnly` must
   * also list every field they can return in `secretFields`, so no query can filter or order on them.
   */
  hidden?(r: Req, doc: Doc): Promise<string[]> | string[];
  /**
   * Secret fields (top-level names or dotted paths) no browser query may filter, order or page on.
   * Required when the rule has `hidden` or `writeOnly`. `hidden` strips them from results, but a
   * filter like `secret >= "m"` plus count would still read them back one comparison at a time.
   */
  secretFields?: string[];
  /**
   * Fields removed from what this caller reads but still writable by them (write-only secrets).
   * Entries are top-level names or dotted paths into maps (`settings.apiKey`).
   */
  writeOnly?(r: Req, doc: Doc): Promise<string[]> | string[];
}

export interface PolicyOptions {
  /** Your rules, in order. First matching pattern wins; a path with no rule is denied. */
  rules: readonly Rule[];
  /** Trusted, server-side document reader used by rules that need to look at other documents. */
  data: PolicyData;
  /**
   * Let signed-out callers (uid null) write when a rule's create / update / delete hook allows it, as Firestore does
   * when the rules say so. Default false: every write without a uid is denied before any rule runs. The gateway has
   * its own `allowAnonymousWrites` switch, which must be on too.
   */
  allowAnonymousWrites?: boolean;
}
