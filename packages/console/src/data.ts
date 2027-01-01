// Data browser API: collections, documents, queries and edits, in Firestore's REST JSON (typed values), so the
// console shows exactly the types Firestore's console shows.

import type { Pool } from "pg";
import { DOC_COLUMNS, DocStore, DocstoreError, quoteIdent, rowToRecord, segmentSortKey, type WriteOp } from "@cinderdb/core";
import { fromTypedFields, toFirestoreDoc, type ResourceContext } from "@cinderdb/rest/firestore-json";
import { structuredQueryToSpec } from "@cinderdb/rest/structured-query";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface ConsoleDoc {
  id: string;
  path: string;
  fields: Record<string, unknown>;
  createTime: string;
  updateTime: string;
  version: number;
}

const AUTO_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function autoId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let id = "";
  for (const b of bytes) id += AUTO_ID_CHARS[b % AUTO_ID_CHARS.length];
  return id;
}

function segments(path: string): string[] {
  const p = path.replace(/^\/+|\/+$/g, "");
  if (!p) return [];
  const segs = p.split("/");
  if (segs.some((s) => !s)) throw new ApiError(400, "invalid-argument", `bad path "${path}"`);
  return segs;
}

export function docPath(path: unknown): string {
  const segs = segments(String(path ?? ""));
  if (!segs.length || segs.length % 2) throw new ApiError(400, "invalid-argument", `"${path}" is not a document path`);
  return segs.join("/");
}

export function collectionPath(path: unknown): string {
  const segs = segments(String(path ?? ""));
  if (segs.length % 2 !== 1) throw new ApiError(400, "invalid-argument", `"${path}" is not a collection path`);
  return segs.join("/");
}

const OPS: Record<string, string> = {
  "==": "EQUAL",
  "!=": "NOT_EQUAL",
  "<": "LESS_THAN",
  "<=": "LESS_THAN_OR_EQUAL",
  ">": "GREATER_THAN",
  ">=": "GREATER_THAN_OR_EQUAL",
  in: "IN",
  "not-in": "NOT_IN",
  "array-contains": "ARRAY_CONTAINS",
  "array-contains-any": "ARRAY_CONTAINS_ANY",
};

export interface QueryInput {
  /** Collection path ("users", "users/u1/posts"), or a collection id with `group`. */
  collection: string;
  group?: boolean;
  where?: Array<{ field: string; op: string; value: unknown }>;
  orderBy?: Array<{ field: string; dir?: "asc" | "desc" }>;
  limit?: number;
}

export class DataApi {
  private readonly stores = new Map<string, DocStore>();

  constructor(
    private readonly pool: Pool,
    private readonly databases: Record<string, string>,
    private readonly projectId: string
  ) {}

  databaseIds(): string[] {
    return Object.keys(this.databases);
  }

  private schema(db: string): string {
    const s = this.databases[db || "(default)"];
    if (!s) throw new ApiError(404, "not-found", `unknown database "${db}"`);
    return s;
  }

  store(db: string): DocStore {
    const schema = this.schema(db);
    let s = this.stores.get(schema);
    if (!s) this.stores.set(schema, (s = new DocStore(this.pool, { schema })));
    return s;
  }

  private ctx(db: string): ResourceContext {
    return { projectId: this.projectId, database: db || "(default)" };
  }

  private T(db: string): string {
    return `${quoteIdent(this.schema(db))}.docstore_docs`;
  }

  toDoc(db: string, row: any): ConsoleDoc {
    const rec = rowToRecord(row);
    const json = toFirestoreDoc(rec, this.ctx(db));
    return {
      id: rec.path.slice(rec.path.lastIndexOf("/") + 1),
      path: rec.path,
      fields: json.fields ?? {},
      createTime: json.createTime,
      updateTime: json.updateTime,
      version: rec.version,
    };
  }

  /**
   * Collection ids directly under `parent` ("" for the root), by a loose index scan on the primary key: one index
   * probe per collection, however many documents each holds.
   */
  async collectionIds(db: string, parent: string): Promise<string[]> {
    const T = this.T(db);
    const prefix = parent ? docPath(parent) + "/" : "";
    const upper = parent ? docPath(parent) + "0" : null; // "0" is the character after "/"
    const r = await this.pool.query(
      `with recursive ids(seg) as (
         (select split_part(substr(path, $3), '/', 1) from ${T}
           where path >= $1 and ($2::text is null or path < $2) order by path limit 1)
         union all
         select (select split_part(substr(t.path, $3), '/', 1) from ${T} t
                  where t.path >= $1 || ids.seg || '0' and ($2::text is null or t.path < $2) order by t.path limit 1)
           from ids where ids.seg is not null
       )
       select seg from ids where seg is not null and seg <> ''
         and exists (select 1 from ${T} x where x.path >= $1 || seg || '/' and x.path < $1 || seg || '0' and not x.deleted)`,
      [prefix, upper, prefix.length + 1]
    );
    return r.rows.map((x) => x.seg as string);
  }

  async listDocuments(db: string, collection: string, pageSize: number, after: string | null): Promise<{ docs: ConsoleDoc[]; next: string | null }> {
    const coll = collectionPath(collection);
    const n = Math.min(Math.max(1, pageSize || 50), 500);
    const r = await this.pool.query(
      `select ${DOC_COLUMNS} from ${this.T(db)}
        where parent = $1 and not deleted and ($2::text is null or doc_id > $2) order by doc_id limit $3`,
      [coll, after === null ? null : segmentSortKey(after), n + 1]
    );
    const rows = r.rows.slice(0, n);
    const docs = rows.map((row) => this.toDoc(db, row));
    return { docs, next: r.rows.length > n ? docs[docs.length - 1].id : null };
  }

  async getDocument(db: string, path: string): Promise<{ doc: ConsoleDoc | null; collections: string[] }> {
    const p = docPath(path);
    const [r, collections] = await Promise.all([
      this.pool.query(`select ${DOC_COLUMNS} from ${this.T(db)} where path = $1 and not deleted`, [p]),
      this.collectionIds(db, p),
    ]);
    return { doc: r.rows[0] ? this.toDoc(db, r.rows[0]) : null, collections };
  }

  async query(db: string, q: QueryInput): Promise<{ docs: ConsoleDoc[]; ms: number }> {
    let parent = "";
    let collectionId: string;
    if (q.group) {
      collectionId = String(q.collection ?? "");
      if (!collectionId || collectionId.includes("/")) throw new ApiError(400, "invalid-argument", "a collection group query needs a collection id");
    } else {
      const segs = collectionPath(q.collection).split("/");
      collectionId = segs.pop()!;
      parent = segs.join("/");
    }
    const filters = (q.where ?? []).map((w) => {
      const op = OPS[w.op];
      if (!op) throw new ApiError(400, "invalid-argument", `unknown operator ${w.op}`);
      return { fieldFilter: { field: { fieldPath: w.field }, op, value: w.value } };
    });
    const sq: Record<string, unknown> = { from: [{ collectionId, ...(q.group ? { allDescendants: true } : {}) }] };
    if (filters.length === 1) sq.where = filters[0];
    else if (filters.length > 1) sq.where = { compositeFilter: { op: "AND", filters } };
    if (q.orderBy?.length) sq.orderBy = q.orderBy.map((o) => ({ field: { fieldPath: o.field }, direction: o.dir === "desc" ? "DESCENDING" : "ASCENDING" }));
    sq.limit = Math.min(Math.max(1, q.limit ?? 50), 1000);
    let spec;
    try {
      spec = structuredQueryToSpec(parent ? `projects/${this.projectId}/databases/${db}/documents/${parent}` : "", sq);
    } catch (e) {
      throw new ApiError(400, "invalid-argument", (e as Error).message);
    }
    const t0 = performance.now();
    const recs = await this.store(db).query(spec as any);
    const ms = Math.round(performance.now() - t0);
    const ctx = this.ctx(db);
    return {
      ms,
      docs: recs.map((rec) => {
        const json = toFirestoreDoc(rec, ctx);
        return { id: rec.path.slice(rec.path.lastIndexOf("/") + 1), path: rec.path, fields: json.fields ?? {}, createTime: json.createTime, updateTime: json.updateTime, version: rec.version };
      }),
    };
  }

  /** Replaces a document's fields. `ifVersion` (from when it was loaded) makes the save fail if it changed since. */
  async saveDocument(db: string, path: string, fields: unknown, ifVersion?: number): Promise<ConsoleDoc> {
    const p = docPath(path);
    let data: Record<string, unknown>;
    try {
      data = fromTypedFields(fields ?? {});
    } catch (e) {
      throw new ApiError(400, "invalid-argument", (e as Error).message);
    }
    const op: WriteOp = { op: "set", path: p, data, ...(typeof ifVersion === "number" ? { ifVersion } : {}) };
    await this.commit(db, [op]);
    return (await this.getDocument(db, p)).doc!;
  }

  async createDocument(db: string, collection: string, id: string | undefined, fields: unknown): Promise<ConsoleDoc> {
    const coll = collectionPath(collection);
    const docId = id?.trim() || autoId();
    if (docId.includes("/")) throw new ApiError(400, "invalid-argument", "a document id cannot contain /");
    let data: Record<string, unknown>;
    try {
      data = fromTypedFields(fields ?? {});
    } catch (e) {
      throw new ApiError(400, "invalid-argument", (e as Error).message);
    }
    await this.commit(db, [{ op: "create", path: `${coll}/${docId}`, data }]);
    return (await this.getDocument(db, `${coll}/${docId}`)).doc!;
  }

  /** Deletes a document, or with `recursive` also every document below it (its subcollections). */
  async deleteDocument(db: string, path: string, recursive: boolean): Promise<{ deleted: number }> {
    const p = docPath(path);
    let deleted = 0;
    if (recursive) deleted += await this.deleteBelow(db, p + "/", p + "0");
    const r = await this.pool.query(`select 1 from ${this.T(db)} where path = $1 and not deleted`, [p]);
    if (r.rows.length) {
      await this.commit(db, [{ op: "delete", path: p }]);
      deleted++;
    }
    return { deleted };
  }

  /** Deletes every document of a collection and everything below them. */
  async deleteCollection(db: string, collection: string): Promise<{ deleted: number }> {
    const c = collectionPath(collection);
    return { deleted: await this.deleteBelow(db, c + "/", c + "0") };
  }

  private async deleteBelow(db: string, lower: string, upper: string): Promise<number> {
    let n = 0;
    for (;;) {
      const r = await this.pool.query(`select path from ${this.T(db)} where path >= $1 and path < $2 and not deleted order by path limit 400`, [lower, upper]);
      if (!r.rows.length) return n;
      await this.commit(
        db,
        r.rows.map((x) => ({ op: "delete", path: x.path as string })),
      );
      n += r.rows.length;
    }
  }

  private async commit(db: string, ops: WriteOp[]): Promise<void> {
    try {
      await this.store(db).commit(ops);
    } catch (e) {
      if (e instanceof DocstoreError) {
        const code = (e as any).code as string;
        const status = code === "not-found" ? 404 : code === "already-exists" ? 409 : code === "aborted" || code === "failed-precondition" ? 409 : 400;
        throw new ApiError(status, code, e.message);
      }
      throw e;
    }
  }
}
