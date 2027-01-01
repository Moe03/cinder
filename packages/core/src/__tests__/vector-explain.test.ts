import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, DocstoreError, describeIndex, hasPgvector, rankNearest, vectorDistance, type QuerySpec, type VectorSearch } from "..";
import { createTestDb, type TestDb, pgGate } from "../testing";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: DocStore;
const vec = (v: number[]) => ({ __t: "vec", v });

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
  await store.commit([
    { op: "set", path: "v/a", data: { k: "x", e: vec([1, 0, 0]) } },
    { op: "set", path: "v/b", data: { k: "x", e: vec([0, 1, 0]) } },
    { op: "set", path: "v/c", data: { k: "y", e: vec([0.9, 0.1, 0]) } },
    { op: "set", path: "v/d", data: { k: "y", e: vec([-1, -1, 0.5]) } },
    { op: "set", path: "v/e", data: { k: "y", e: vec([2, 2, 2]) } },
    { op: "set", path: "v/f", data: { k: "z", e: vec([1, 2]) } },
    { op: "set", path: "v/g", data: { k: "z", e: [1, 0, 0] } },
    { op: "set", path: "v/h", data: { k: "z", e: "text" } },
    { op: "set", path: "v/i", data: { k: "z" } },
    { op: "set", path: "v/j", data: { k: "x", e: vec([1, 0, 0]) } },
  ]);
});

afterAll(async () => {
  await db?.drop();
});

const spec = (over: Partial<QuerySpec> = {}): QuerySpec => ({ parent: "v", where: [], orderBy: [], ...over });
const search = (over: Partial<VectorSearch> = {}): VectorSearch => ({ field: "e", queryVector: [1, 0, 0], limit: 10, distanceMeasure: "EUCLIDEAN", ...over });
const ids = (r: { rec: { path: string }; distance: number }[]) => r.map((x) => x.rec.path.slice(2));

describe("findNearest", () => {
  test("distances, order (ties in document order), dimensions and non-vectors", async () => {
    const r = await store.findNearest(spec(), search());
    expect(ids(r)).toEqual(["a", "j", "c", "b", "d", "e"]);
    expect(r[0].distance).toBe(0);
    expect(r[3].distance).toBe(Math.SQRT2);
    const cos = await store.findNearest(spec(), search({ distanceMeasure: "COSINE" }));
    expect(ids(cos)).toEqual(["a", "j", "c", "e", "b", "d"]);
    const dot = await store.findNearest(spec(), search({ distanceMeasure: "DOT_PRODUCT" }));
    expect(ids(dot)).toEqual(["e", "a", "j", "c", "b", "d"]);
    expect(dot[0].distance).toBe(2);
  });

  test("threshold, limit, filters; cursors and orders of the base query do not apply", async () => {
    expect(ids(await store.findNearest(spec(), search({ distanceThreshold: 0.2 })))).toEqual(["a", "j", "c"]);
    expect(ids(await store.findNearest(spec(), search({ distanceMeasure: "DOT_PRODUCT", distanceThreshold: 0.95 })))).toEqual(["e", "a", "j"]);
    expect(ids(await store.findNearest(spec(), search({ limit: 2 })))).toEqual(["a", "j"]);
    expect(ids(await store.findNearest(spec({ where: [{ field: "k", op: "==", value: "y" }] }), search()))).toEqual(["c", "d", "e"]);
    expect(ids(await store.findNearest(spec({ orderBy: [{ field: "k", dir: "desc" }], limit: 1 }), search({ limit: 3 })))).toEqual(["a", "j", "c"]);
  });

  test("server-side validation", async () => {
    for (const bad of [search({ limit: 1001 }), search({ limit: 0 }), search({ distanceMeasure: "MANHATTAN" as any }), search({ queryVector: [] }), search({ field: "__name__" })]) {
      const e = await store.findNearest(spec(), bad).catch((x) => x);
      expect(e).toBeInstanceOf(DocstoreError);
      expect(e.code).toBe("invalid-argument");
    }
  });

  test("rankNearest matches the SQL path and vectorDistance follows Firestore's definitions", async () => {
    const all = (await store.query(spec())).map((r) => ({ data: r.data as Record<string, unknown>, path: r.path }));
    for (const m of ["EUCLIDEAN", "COSINE", "DOT_PRODUCT"] as const) {
      const sql = await store.findNearest(spec(), search({ distanceMeasure: m }));
      const mem = rankNearest(all, search({ distanceMeasure: m }));
      expect(mem.map((x) => x.row.path.slice(2))).toEqual(ids(sql));
      expect(mem.map((x) => x.distance)).toEqual(sql.map((x) => x.distance));
    }
    expect(vectorDistance("EUCLIDEAN", [3, 4], [0, 0])).toBe(5);
    expect(vectorDistance("COSINE", [1, 0], [0, 1])).toBe(1);
    expect(vectorDistance("DOT_PRODUCT", [1, 2], [3, 4])).toBe(11);
  });

  test("pgvector path agrees with the in-memory path (runs only where the extension can be installed)", async () => {
    const avail = await db.pool.query(`select 1 from pg_available_extensions where name = 'vector'`);
    if (!avail.rows.length) {
      console.log("pgvector is not installed in this Postgres: only the in-memory path was tested");
      return;
    }
    await db.pool.query(`create extension if not exists vector`);
    const { resetPgvectorCache } = await import("..");
    resetPgvectorCache(db.pool);
    expect(await hasPgvector(db.pool)).toBe(true);
    for (const m of ["EUCLIDEAN", "COSINE", "DOT_PRODUCT"] as const) {
      const all = (await store.query(spec())).map((r) => ({ data: r.data as Record<string, unknown>, path: r.path }));
      const pg = await store.findNearest(spec(), search({ distanceMeasure: m }));
      const mem = rankNearest(all, search({ distanceMeasure: m }));
      expect(ids(pg)).toEqual(mem.map((x) => x.row.path.slice(2)));
      expect(pg.map((x) => x.distance)).toEqual(mem.map((x) => x.distance));
    }
  });
});

describe("explain", () => {
  test("plan only: indexes used, no execution stats", async () => {
    const m = await store.explainQuery(spec({ where: [{ field: "k", op: "==", value: "x" }] }));
    expect(m.executionStats).toBeNull();
    expect(Array.isArray(m.planSummary.indexesUsed)).toBe(true);
  });

  test("analyze: results returned, duration, reads, the Postgres plan", async () => {
    const m = await store.explainQuery(spec({ where: [{ field: "k", op: "==", value: "y" }] }), { analyze: true });
    expect(m.executionStats!.resultsReturned).toBe(3);
    expect(m.executionStats!.readOperations).toBeGreaterThanOrEqual(1);
    expect(typeof m.executionStats!.executionDuration.seconds).toBe("number");
    expect(m.executionStats!.executionDuration.nanoseconds).toBeGreaterThanOrEqual(0);
    expect(m.executionStats!.debugStats.postgres_plan).toBeDefined();
    const a = await store.explainAggregate(spec(), [{ alias: "c", op: "count" }], { analyze: true });
    expect(a.executionStats!.resultsReturned).toBe(1);
  });

  test("an index the planner picks is described in Firestore's terms", async () => {
    // Enough rows and a matching index so the planner prefers it.
    await db.pool.query(
      `insert into docstore_docs (path, parent, coll_id, doc_id, data) select 'w/' || lpad(i::text, 5, '0'), 'w', 'w', lpad(i::text, 5, '0'), jsonb_build_object('n', i) from generate_series(1, 20000) i`
    );
    await db.pool.query(`create index wn_idx on docstore_docs (parent, docstore_key(data #> '{n}'), doc_id) where coll_id = 'w' and not deleted`);
    await db.pool.query(`analyze docstore_docs`);
    const m = await store.explainQuery({ parent: "w", where: [{ field: "n", op: "==", value: 5 }], orderBy: [] });
    const used = m.planSummary.indexesUsed;
    expect(used.length).toBeGreaterThan(0);
    expect(used.some((u) => typeof u.properties === "string" || typeof u.definition === "string")).toBe(true);
  });

  test("describeIndex", () => {
    expect(describeIndex("i1", `CREATE INDEX i1 ON public.docstore_docs USING btree (parent, docstore_key((data #> '{n}'::text[])) DESC, doc_id) WHERE ((coll_id = 'w'::text) AND (NOT deleted))`)).toEqual({
      index: "i1",
      query_scope: "Collection",
      properties: "(n DESC, __name__ ASC)",
      collection: "w",
    });
    expect(describeIndex("i2", `CREATE INDEX i2 ON public.docstore_docs USING btree (coll_id, docstore_key((data #> '{a,b}'::text[])), path)`)).toMatchObject({
      query_scope: "Collection group",
      properties: "(a.b ASC, __name__ ASC)",
    });
  });
});
