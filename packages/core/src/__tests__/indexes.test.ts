// Index generator (planDocstoreIndexes / ensureDocstoreIndexes) and the docstore_key fast paths.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  collectionGroupIndex,
  singleFieldIndex,
  DocStore,
  compileQuery,
  ensureDocstoreIndexes,
  ensureSchema,
  fieldOverrideIndexes,
  planCompositeIndexes,
  planDocstoreIndexes,
} from "..";
import { createTestDb, type TestDb, pgGate } from "../testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

// A generic firestore.indexes.json in the shape the Firebase CLI writes (composites, a mirror, a vector index, overrides).
const REPO_INDEXES = join(import.meta.dir, "fixtures/firestore.indexes.json");

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
  await ensureSchema(db.pool);
});

afterAll(async () => {
  await db.drop();
});

describe("index plan", () => {
  test("an index and its mirror (all directions flipped) become one index", () => {
    const plan = planCompositeIndexes([
      { collectionGroup: "threads", fields: [{ fieldPath: "ts", order: "ASCENDING" }, { fieldPath: "n", order: "ASCENDING" }] },
      { collectionGroup: "threads", fields: [{ fieldPath: "ts", order: "DESCENDING" }, { fieldPath: "n", order: "DESCENDING" }] },
      { collectionGroup: "threads", fields: [{ fieldPath: "ts", order: "DESCENDING" }, { fieldPath: "n", order: "ASCENDING" }] },
    ]);
    expect(plan.created.length).toBe(2);
    expect(plan.skipped.map((s) => s.reason)).toEqual(["duplicate"]);
    // Stored with an ascending first key.
    for (const p of plan.created) expect(p.sql).toMatch(/\(parent, "public"\.docstore_key\(data #> '\{"ts"\}'::text\[\]\) asc/);
  });

  test("fieldOverrides become single-field indexes in their scope", () => {
    const ov = fieldOverrideIndexes({
      fieldOverrides: [
        {
          collectionGroup: "kb",
          fieldPath: "withRefresh",
          indexes: [
            { order: "ASCENDING", queryScope: "COLLECTION" },
            { arrayConfig: "CONTAINS", queryScope: "COLLECTION" },
            { order: "ASCENDING", queryScope: "COLLECTION_GROUP" },
          ],
        },
      ],
    });
    expect(ov.map((x) => x.queryScope)).toEqual(["COLLECTION", "COLLECTION_GROUP"]);
    const plan = planCompositeIndexes(ov);
    expect(plan.created[1].sql).toContain(`"public".docstore_name(path) asc) where coll_id = 'kb'`);
  });

  test("the repo plan has the composites, the overrides and the extra indexes, nothing unexpected skipped", () => {
    const json = JSON.parse(readFileSync(REPO_INDEXES, "utf8"));
    const plan = planDocstoreIndexes(json);
    const unexpected = plan.skipped.filter((s) => s.reason !== "duplicate" && !s.reason.startsWith("vector"));
    expect(unexpected).toEqual([]);
    const extraIndexes = [singleFieldIndex("posts", "createdAt", "DESCENDING"), singleFieldIndex("users", "email"), collectionGroupIndex("tasks", ["due", "ASCENDING"])];
    expect(planDocstoreIndexes(json, { extraIndexes }).created.length).toBe(plan.created.length + extraIndexes.length);
    expect(plan.created.length).toBeGreaterThanOrEqual(15);
    expect(new Set(plan.created.map((p) => p.name)).size).toBe(plan.created.length);
  });
});

describe("array fields never in a btree", () => {
  test("a field queried with array-contains anywhere is left out of ordered composites", () => {
    const plan = planCompositeIndexes([
      { collectionGroup: "threads", queryScope: "COLLECTION", fields: [{ fieldPath: "tags", arrayConfig: "CONTAINS" }, { fieldPath: "ts", order: "DESCENDING" }] },
      { collectionGroup: "threads", queryScope: "COLLECTION", fields: [{ fieldPath: "origin", order: "ASCENDING" }, { fieldPath: "tags", order: "ASCENDING" }, { fieldPath: "ts", order: "DESCENDING" }] },
      { collectionGroup: "kb", queryScope: "COLLECTION", fields: [{ fieldPath: "tags", order: "ASCENDING" }, { fieldPath: "ts", order: "DESCENDING" }] },
    ] as any);
    const sql = plan.created.map((p) => p.sql);
    expect(sql.some((q) => q.includes("'threads'") && q.includes('{"tags"}'))).toBe(false);
    expect(sql.some((q) => q.includes("'threads'") && q.includes('{"origin"}') && q.includes('{"ts"}'))).toBe(true);
    // kb never queries tags with array-contains in this list, so its ordered tags column stays.
    expect(sql.some((q) => q.includes("'kb'") && q.includes('{"tags"}'))).toBe(true);
  });

  test("the repo plan has no threads btree on tags", () => {
    const plan = planDocstoreIndexes(JSON.parse(readFileSync(REPO_INDEXES, "utf8")));
    expect(plan.created.filter((p) => p.sql.includes("'threads'") && p.sql.includes('{"tags"}'))).toEqual([]);
  });
});

describe("ensureDocstoreIndexes", () => {
  const json = {
    indexes: [
      {
        collectionGroup: "visits",
        queryScope: "COLLECTION" as const,
        fields: [
          { fieldPath: "status", order: "ASCENDING" as const },
          { fieldPath: "startAt", order: "DESCENDING" as const },
        ],
      },
    ],
  };

  test("builds, is idempotent, rebuilds an INVALID leftover, reports unplanned", async () => {
    const first = await ensureDocstoreIndexes(db.pool, json, {});
    expect(first.built.length).toBe(1);
    const again = await ensureDocstoreIndexes(db.pool, json, { analyze: false });
    expect(again.built.length).toBe(0);
    expect(again.existing).toEqual(first.built.map((b) => b.name));

    // Simulate an interrupted CREATE INDEX CONCURRENTLY.
    const name = first.built[0].name;
    await db.pool.query(`update pg_index set indisvalid = false where indexrelid = $1::regclass`, [name]).catch(() => null);
    const v = await db.pool.query(`select indisvalid from pg_index where indexrelid = $1::regclass`, [name]);
    if (v.rows[0].indisvalid === false) {
      const fixed = await ensureDocstoreIndexes(db.pool, json, { analyze: false, tuning: false });
      expect(fixed.rebuiltInvalid).toEqual([name]);
      const ok = await db.pool.query(`select indisvalid from pg_index where indexrelid = $1::regclass`, [name]);
      expect(ok.rows[0].indisvalid).toBe(true);
    }

    await db.pool.query(`create index docstore_ix_stale on docstore_docs (doc_id) where coll_id = 'gone'`);
    const report = await ensureDocstoreIndexes(db.pool, json, { analyze: false, tuning: false });
    expect(report.unplanned).toEqual(["docstore_ix_stale"]);
    const dropped = await ensureDocstoreIndexes(db.pool, json, { analyze: false, tuning: false, dropUnplanned: true });
    expect(dropped.dropped).toEqual(["docstore_ix_stale"]);
  });

  test("table tuning is applied", async () => {
    const r = await db.pool.query(`select reloptions from pg_class where relname = 'docstore_docs'`);
    expect(String(r.rows[0].reloptions)).toContain("autovacuum_vacuum_scale_factor=0.01");
    const s = await db.pool.query(`select 1 from pg_statistic_ext where stxname = 'docstore_docs_parent_coll'`);
    expect(s.rowCount).toBe(1);
  });

  test("a descending query uses the mirrored (ascending) index", async () => {
    const store = new DocStore(db.pool);
    const ops = [];
    for (let i = 0; i < 4000; i++) {
      ops.push({ op: "set" as const, path: `agents/a${i % 20}/visits/v${i}`, data: { status: i % 5 === 0 ? "open" : "done", startAt: i } });
    }
    for (let i = 0; i < ops.length; i += 500) await store.commit(ops.slice(i, i + 500));
    await db.pool.query("analyze docstore_docs");
    const spec = {
      parent: "agents/a3/visits",
      where: [{ field: "status", op: "==" as const, value: "done" }],
      orderBy: [{ field: "startAt", dir: "asc" as const }],
      limit: 5,
    };
    const { sql, params } = compileQuery(spec);
    const c = await db.pool.connect();
    try {
      await c.query("set enable_seqscan = off");
      await c.query("set enable_bitmapscan = off");
      const plan = (await c.query(`explain (format json) ${sql}`, params)).rows[0]["QUERY PLAN"][0].Plan;
      const text = JSON.stringify(plan);
      expect(text).toContain("docstore_ix_");
      expect(text).not.toContain('"Node Type":"Sort"');
    } finally {
      c.release();
    }
    const rows = await store.query(spec);
    expect(rows.map((r) => (r.data as any).startAt)).toEqual([3, 23, 43, 63, 83].filter((x) => x % 5 !== 0).concat([103, 123]).slice(0, 5));
  });
});

describe("docstore_key fast paths", () => {
  // Full order coverage is in values.test.ts ("SQL docstore_key matches compareValues"); this pins the
  // timestamp fast path against the generic encoding (14 + order-preserving int8 seconds + int4 nanos).
  test("timestamps keep the generic encoding; a user map with a __t key is not a timestamp", async () => {
    const vals = [
      { __t: "ts", s: 1700000000, n: 123000 },
      { __t: "ts", s: -5, n: 3 },
      { "\u0001__t": "ts", s: 1, n: 2 },
    ];
    const r = await db.pool.query(`select encode(docstore_key(v), 'hex') as k from jsonb_array_elements($1::jsonb) v`, [JSON.stringify(vals)]);
    const k = r.rows.map((x: any) => x.k);
    expect(k[0]).toBe("14" + "800000006553f100" + "0001e078");
    expect(k[1]).toBe("14" + "7ffffffffffffffb" + "00000003");
    expect(k[2].startsWith("32")).toBe(true);
  });
});
