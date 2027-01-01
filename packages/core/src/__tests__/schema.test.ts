import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DocStore, compileQuery, createCompositeIndexes, ensureSchema, planCompositeIndexes, schemaForDatabaseId } from "..";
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

describe("schema", () => {
  test("table, sequence and contract indexes exist", async () => {
    const idx = await db.pool.query(`select indexname from pg_indexes where tablename = 'docstore_docs' order by 1`);
    const names = idx.rows.map((r: any) => r.indexname);
    for (const n of ["docstore_docs_parent_idx", "docstore_docs_coll_idx", "docstore_docs_version_idx", "docstore_docs_data_gin", "docstore_docs_pkey"]) {
      expect(names).toContain(n);
    }
    const seq = await db.pool.query(`select cache_size from pg_sequences where sequencename = 'docstore_version_seq'`);
    expect(Number(seq.rows[0].cache_size)).toBe(1);
  });

  test("a fresh schema never hands out version 1 (reserved for the Firestore load); re-running ensureSchema keeps the sequence", async () => {
    const st = new DocStore(db.pool, { schema: "docstore_fresh_seq" });
    await st.ensureSchema();
    await st.set("c/first", { n: 1 });
    const v1 = await db.pool.query(`select version from docstore_fresh_seq.docstore_docs where path = 'c/first'`);
    expect(Number(v1.rows[0].version)).toBeGreaterThanOrEqual(2);
    await st.ensureSchema();
    await st.set("c/second", { n: 2 });
    const v2 = await db.pool.query(`select version from docstore_fresh_seq.docstore_docs where path = 'c/second'`);
    expect(Number(v2.rows[0].version)).toBeGreaterThan(Number(v1.rows[0].version));
  });

  test("databaseIds map to separate schemas", async () => {
    expect(schemaForDatabaseId("(default)")).toBe("public");
    expect(schemaForDatabaseId("eu-data")).toBe("docstore_eu_data");
    // Ids past Postgres' 63-byte identifier limit get a hash suffix instead of being cut to the same name.
    const long1 = "x".repeat(60) + "-one";
    const long2 = "x".repeat(60) + "-two";
    expect(schemaForDatabaseId(long1).length).toBeLessThanOrEqual(63);
    expect(schemaForDatabaseId(long1)).not.toBe(schemaForDatabaseId(long2));
    expect(schemaForDatabaseId(long1)).toBe(schemaForDatabaseId(long1));
    expect(schemaForDatabaseId(long1)).toMatch(/^docstore_x+_[0-9a-f]{16}$/);
    expect(schemaForDatabaseId("a".repeat(54))).toBe("docstore_" + "a".repeat(54));
    const eu = new DocStore(db.pool, { schema: schemaForDatabaseId("eu-data") });
    await eu.ensureSchema();
    const na = new DocStore(db.pool);
    await eu.set("c/x", { region: "eu" });
    await na.set("c/x", { region: "na" });
    expect((await eu.get("c/x"))!.data).toEqual({ region: "eu" });
    expect((await na.get("c/x"))!.data).toEqual({ region: "na" });
    expect((await eu.query({ parent: "c", where: [{ field: "region", op: "==", value: "eu" }], orderBy: [] })).length).toBe(1);
  });
});

describe("composite indexes", () => {
  test("every entry of the repo's firestore.indexes.json becomes an index", async () => {
    const json = JSON.parse(readFileSync(REPO_INDEXES, "utf8"));
    const res = await createCompositeIndexes(db.pool, json);
    expect(res.created.length).toBeGreaterThanOrEqual(15);
    const unexpected = res.skipped.filter((s) => s.reason !== "duplicate" && !s.reason.startsWith("vector"));
    expect(unexpected).toEqual([]);
    // idempotent
    const again = await createCompositeIndexes(db.pool, json);
    expect(again.created.map((c) => c.name)).toEqual(res.created.map((c) => c.name));
    const count = await db.pool.query(`select count(*)::int as n from pg_indexes where indexname like 'docstore_ix_%'`);
    expect(count.rows[0].n).toBe(res.created.length);
  });

  test("the planner uses a generated index for a matching query", async () => {
    const plan = planCompositeIndexes([
      {
        collectionGroup: "visits",
        queryScope: "COLLECTION",
        fields: [
          { fieldPath: "status", order: "ASCENDING" },
          { fieldPath: "startAt", order: "DESCENDING" },
        ],
      },
    ]);
    expect(plan.created[0].sql).toContain(`where coll_id = 'visits' and not deleted`);
    await createCompositeIndexes(db.pool, { indexes: [plan.created[0].source] });
    const store = new DocStore(db.pool);
    const ops = [];
    for (let i = 0; i < 3000; i++) {
      ops.push({ op: "set" as const, path: `agents/a${i % 30}/visits/v${i}`, data: { status: i % 7 === 0 ? "open" : "done", startAt: i } });
    }
    for (let i = 0; i < ops.length; i += 500) await store.commit(ops.slice(i, i + 500));
    await db.pool.query("analyze docstore_docs");
    const { sql, params } = compileQuery({
      parent: "agents/a3/visits",
      where: [{ field: "status", op: "==", value: "open" }],
      orderBy: [{ field: "startAt", dir: "desc" }],
      limit: 5,
    });
    const client = await db.pool.connect();
    try {
      await client.query("set enable_seqscan = off");
      const explain = await client.query(`explain ${sql}`, params);
      const text = explain.rows.map((r: any) => r["QUERY PLAN"]).join("\n");
      expect(text).toContain(plan.created[0].name);
      const rows = await client.query(sql, params);
      expect(rows.rows.map((r: any) => r.data.startAt)).toEqual([2793, 2583, 2373, 2163, 1953]);
    } finally {
      await client.query("reset enable_seqscan");
      client.release();
    }
  });
});
