import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, RefValue, Timestamp, compareDocs, compileCount, compileQuery, matches, runInMemory, type QuerySpec } from "..";
import { createTestDb, type TestDb, pgGate } from "../testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: DocStore;
const all: { path: string; data: Record<string, unknown> }[] = [];

const DOCS: Record<string, Record<string, unknown>> = {
  "items/a": { n: 1, s: "apple", tags: ["x", "y"], m: { k: 1, deep: { v: "q" } }, t: new Timestamp(100, 0), b: true },
  "items/b": { n: 2, s: "banana", tags: ["y"], m: { k: 2 }, t: new Timestamp(200, 0), b: false, z: null },
  "items/c": { n: 3, s: "cherry", tags: [], m: { k: 3 }, t: new Timestamp(150, 5) },
  "items/d": { n: 2.5, s: "date", tags: ["x", { o: 1 }], b: true, z: 0 },
  "items/e": { n: "2", s: "elder", tags: "x", m: "notamap" },
  "items/f": { s: "fig", n: null, z: NaN },
  "items/g": { n: NaN, s: "grape", "dot.key": "yes", "sp ace": 1 },
  "items/h": { n: -Infinity, s: "Honeydew", r: new RefValue("items/a") },
  "items/i": { n: 10, s: "", arr2: [1, 2, 3], r: new RefValue("other/x") },
  "items/j": { n: 2, s: "jack", m: { k: 2, other: true } },
  "items/a/sub/s1": { n: 100, s: "nested" },
  "other/x": { n: 5, s: "outsider" },
  "groups/g1/members/m1": { role: "admin", n: 1 },
  "groups/g1/members/m2": { role: "user", n: 2 },
  "groups/g2/members/m3": { role: "admin", n: 3 },
  "members/m0": { role: "admin", n: 0 },
};

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
  await store.commit(Object.entries(DOCS).map(([path, data]) => ({ op: "set" as const, path, data })));
  const r = await db.pool.query(`select path, data from docstore_docs where not deleted`);
  for (const row of r.rows) all.push({ path: row.path, data: row.data });
  // a tombstone that must never show up
  await store.set("items/zz", { n: 1 });
  await store.delete("items/zz");
});

afterAll(async () => {
  await db.drop();
});

const q = (p: Partial<QuerySpec>): QuerySpec => ({ parent: "items", where: [], orderBy: [], ...p });

async function sqlPaths(spec: QuerySpec): Promise<string[]> {
  return (await store.query(spec)).map((d) => d.path);
}

function memPaths(spec: QuerySpec): string[] {
  return runInMemory(spec, all).map((d) => d.path);
}

/** Runs SQL and in-memory and checks they agree; returns the ids. */
async function check(spec: QuerySpec): Promise<string[]> {
  const sql = await sqlPaths(spec);
  const mem = memPaths(spec);
  expect(sql).toEqual(mem);
  return sql.map((p) => p.split("/").pop()!);
}

describe("filters", () => {
  test("default order is by document id", async () => {
    expect(await check(q({}))).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
  });

  test("== matches numbers across int/double and excludes other types", async () => {
    expect(await check(q({ where: [{ field: "n", op: "==", value: 2 }] }))).toEqual(["b", "j"]);
    expect(await check(q({ where: [{ field: "n", op: "==", value: "2" }] }))).toEqual(["e"]);
    expect(await check(q({ where: [{ field: "n", op: "==", value: null }] }))).toEqual(["f"]);
    expect(await check(q({ where: [{ field: "n", op: "==", value: NaN }] }))).toEqual(["g"]);
    expect(await check(q({ where: [{ field: "z", op: "==", value: 0 }] }))).toEqual(["d"]);
  });

  test("nested fields, maps and special keys", async () => {
    expect(await check(q({ where: [{ field: "m.k", op: "==", value: 2 }] }))).toEqual(["b", "j"]);
    expect(await check(q({ where: [{ field: "m.deep.v", op: "==", value: "q" }] }))).toEqual(["a"]);
    expect(await check(q({ where: [{ field: "m", op: "==", value: { k: 2 } }] }))).toEqual(["b"]);
    expect(await check(q({ where: [{ field: "`dot.key`", op: "==", value: "yes" }] }))).toEqual(["g"]);
    expect(await check(q({ where: [{ field: "`sp ace`", op: "==", value: 1 }] }))).toEqual(["g"]);
  });

  test("!= excludes missing and null", async () => {
    expect(await check(q({ where: [{ field: "n", op: "!=", value: 2 }] }))).toEqual(["g", "h", "a", "d", "c", "i", "e"]);
    expect(await check(q({ where: [{ field: "z", op: "!=", value: null }] }))).toEqual(["f", "d"]);
  });

  test("range filters stay within the operand type, NaN never matches", async () => {
    expect(await check(q({ where: [{ field: "n", op: ">", value: 1 }] }))).toEqual(["b", "j", "d", "c", "i"]);
    expect(await check(q({ where: [{ field: "n", op: "<", value: 2 }] }))).toEqual(["h", "a"]);
    expect(await check(q({ where: [{ field: "n", op: ">=", value: 2 }, { field: "n", op: "<=", value: 3 }] }))).toEqual(["b", "j", "d", "c"]);
    expect(await check(q({ where: [{ field: "s", op: ">=", value: "c" }] }))).toEqual(["c", "d", "e", "f", "g", "j"]);
    expect(await check(q({ where: [{ field: "t", op: ">", value: new Timestamp(100, 0) }] }))).toEqual(["c", "b"]);
    expect(() => compileQuery(q({ where: [{ field: "n", op: ">", value: null }] }))).toThrow(/Null and NaN/);
  });

  test("in / not-in", async () => {
    expect(await check(q({ where: [{ field: "n", op: "in", value: [1, 3, "2"] }] }))).toEqual(["a", "c", "e"]);
    expect(await check(q({ where: [{ field: "n", op: "not-in", value: [1, 2, 3] }] }))).toEqual(["g", "h", "d", "i", "e"]);
    expect(await check(q({ where: [{ field: "n", op: "not-in", value: [null, 1] }] }))).toEqual([]);
    // null and NaN in an `in` list match nothing (Firestore needs == for them).
    expect(await check(q({ where: [{ field: "n", op: "in", value: [NaN, 1] }] }))).toEqual(["a"]);
    expect(await check(q({ where: [{ field: "n", op: "in", value: [null, NaN] }] }))).toEqual([]);
    expect(() => compileQuery(q({ where: [{ field: "n", op: "in", value: [] }] }))).toThrow(/non-empty/);
  });

  test("array-contains / array-contains-any", async () => {
    expect(await check(q({ where: [{ field: "tags", op: "array-contains", value: "x" }] }))).toEqual(["a", "d"]);
    expect(await check(q({ where: [{ field: "tags", op: "array-contains", value: { o: 1 } }] }))).toEqual(["d"]);
    expect(await check(q({ where: [{ field: "tags", op: "array-contains-any", value: ["y", "nope"] }] }))).toEqual(["a", "b"]);
    expect(await check(q({ where: [{ field: "arr2", op: "array-contains", value: 2.0 }] }))).toEqual(["i"]);
    expect(await check(q({ where: [{ field: "tags", op: "array-contains-any", value: [null, NaN, "y"] }] }))).toEqual(["a", "b"]);
    expect(await check(q({ where: [{ field: "tags", op: "array-contains-any", value: [null] }] }))).toEqual([]);
  });

  test("references", async () => {
    expect(await check(q({ where: [{ field: "r", op: "==", value: new RefValue("items/a") }] }))).toEqual(["h"]);
    expect(await check(q({ where: [{ field: "r", op: ">", value: new RefValue("items/b") }] }))).toEqual(["i"]);
  });

  test("composite and / or", async () => {
    const spec = q({
      where: [
        {
          op: "or",
          filters: [
            { field: "n", op: "==", value: 1 },
            { op: "and", filters: [{ field: "b", op: "==", value: true }, { field: "s", op: ">", value: "c" }] },
            { field: "s", op: "==", value: "fig" },
          ],
        },
      ],
    });
    expect(await check(spec)).toEqual(["a", "d", "f"]);
  });

  test("document id filters", async () => {
    expect(await check(q({ where: [{ field: "__name__", op: ">=", value: "c" }, { field: "__name__", op: "<", value: "f" }] }))).toEqual(["c", "d", "e"]);
    expect(await check(q({ where: [{ field: "__name__", op: "in", value: ["a", new RefValue("items/j")] }] }))).toEqual(["a", "j"]);
    expect(await check(q({ where: [{ field: "__name__", op: "not-in", value: ["a", "b"] }], limit: 2 }))).toEqual(["c", "d"]);
    expect(() => compileQuery(q({ where: [{ field: "__name__", op: "==", value: "a/b" }] }))).toThrow(/slash|'\/'/);
  });
});

describe("ordering, limits, cursors", () => {
  test("orderBy excludes docs missing the field and uses type order", async () => {
    expect(await check(q({ orderBy: [{ field: "n", dir: "asc" }] }))).toEqual(["f", "g", "h", "a", "b", "j", "d", "c", "i", "e"]);
    expect(await check(q({ orderBy: [{ field: "n", dir: "desc" }] }))).toEqual(["e", "i", "c", "d", "j", "b", "a", "h", "g", "f"]);
    expect(await check(q({ orderBy: [{ field: "m", dir: "asc" }] }))).toEqual(["e", "a", "b", "j", "c"]);
  });

  test("multiple orderBy with __name__ tie-break following last direction", async () => {
    expect(await check(q({ orderBy: [{ field: "b", dir: "desc" }, { field: "s", dir: "asc" }] }))).toEqual(["a", "d", "b"]);
    expect(await check(q({ where: [{ field: "n", op: "==", value: 2 }], orderBy: [{ field: "m.k", dir: "desc" }] }))).toEqual(["j", "b"]);
    expect(await check(q({ orderBy: [{ field: "__name__", dir: "desc" }], limit: 3 }))).toEqual(["j", "i", "h"]);
  });

  test("inequality implies ordering by that field", async () => {
    expect(await check(q({ where: [{ field: "n", op: ">", value: 0 }] }))).toEqual(["a", "b", "j", "d", "c", "i"]);
    expect(await check(q({ where: [{ field: "n", op: ">", value: 0 }], orderBy: [{ field: "s", dir: "desc" }] }))).toEqual(["j", "d", "c", "b", "a", "i"]);
  });

  test("limit, offset, limitToLast", async () => {
    const base = { where: [{ field: "n", op: ">=" as const, value: 1 }], orderBy: [{ field: "n", dir: "asc" as const }] };
    expect(await check(q({ ...base, limit: 2 }))).toEqual(["a", "b"]);
    expect(await check(q({ ...base, limit: 2, offset: 2 }))).toEqual(["j", "d"]);
    expect(await check(q({ ...base, limitToLast: 2 }))).toEqual(["c", "i"]);
    expect(await check(q({ ...base, limitToLast: 2, offset: 1 }))).toEqual(["d", "c"]);
  });

  test("cursors with values", async () => {
    const ob = { orderBy: [{ field: "n", dir: "asc" as const }], where: [{ field: "n", op: ">=" as const, value: 1 }] };
    expect(await check(q({ ...ob, startAt: [2] }))).toEqual(["b", "j", "d", "c", "i"]);
    expect(await check(q({ ...ob, startAfter: [2] }))).toEqual(["d", "c", "i"]);
    expect(await check(q({ ...ob, endAt: [2.5] }))).toEqual(["a", "b", "j", "d"]);
    expect(await check(q({ ...ob, endBefore: [2.5] }))).toEqual(["a", "b", "j"]);
    expect(await check(q({ ...ob, startAfter: [2, "b"] }))).toEqual(["j", "d", "c", "i"]);
    expect(await check(q({ ...ob, startAt: [2, "b"], endAt: [3] }))).toEqual(["b", "j", "d", "c"]);
    expect(await check(q({ ...ob, startAfter: [1], limitToLast: 2 }))).toEqual(["c", "i"]);
    expect(await check(q({ orderBy: [{ field: "n", dir: "desc" }], startAfter: [3], limit: 3 }))).toEqual(["d", "j", "b"]);
    expect(await check(q({ orderBy: [{ field: "__name__", dir: "asc" }], startAfter: ["c"], endBefore: ["f"] }))).toEqual(["d", "e"]);
    expect(() => compileQuery(q({ orderBy: [], startAt: [1, 2] }))).toThrow(/Too many cursor/);
  });

  test("select projection", async () => {
    const rows = await store.query(q({ where: [{ field: "__name__", op: "==", value: "a" }], select: ["s", "m.deep", "missing"] }));
    expect(rows[0].data).toEqual({ s: "apple", m: { deep: { v: "q" } } } as any);
    const none = await store.query(q({ select: [], limit: 1 }));
    expect(none[0].data).toEqual({});
  });

  test("count respects filters and limit", async () => {
    expect(await store.count(q({}))).toBe(10);
    expect(await store.count(q({ where: [{ field: "n", op: ">", value: 1 }] }))).toBe(5);
    expect(await store.count(q({ limit: 3 }))).toBe(3);
    expect(compileCount(q({})).sql).toContain("count(*)");
  });
});

describe("collection groups", () => {
  test("collectionGroup spans parents and orders by full path", async () => {
    const spec: QuerySpec = { parent: "", collectionId: "members", allDescendants: true, where: [], orderBy: [] };
    expect(await sqlPaths(spec)).toEqual(["groups/g1/members/m1", "groups/g1/members/m2", "groups/g2/members/m3", "members/m0"]);
    expect(memPaths(spec)).toEqual(await sqlPaths(spec));
    const admins: QuerySpec = { ...spec, where: [{ field: "role", op: "==", value: "admin" }], orderBy: [{ field: "n", dir: "desc" }] };
    expect(await sqlPaths(admins)).toEqual(["groups/g2/members/m3", "groups/g1/members/m1", "members/m0"]);
    expect(memPaths(admins)).toEqual(await sqlPaths(admins));
    const under: QuerySpec = { ...spec, parent: "groups/g1" };
    expect(await sqlPaths(under)).toEqual(["groups/g1/members/m1", "groups/g1/members/m2"]);
    const byName: QuerySpec = { ...spec, where: [{ field: "__name__", op: ">", value: "groups/g1/members/m2" }] };
    expect(await sqlPaths(byName)).toEqual(["groups/g2/members/m3", "members/m0"]);
    expect(memPaths(byName)).toEqual(await sqlPaths(byName));
  });

  test("subcollection docs are not part of the parent collection", async () => {
    expect(await sqlPaths(q({ where: [{ field: "n", op: "==", value: 100 }] }))).toEqual([]);
    expect(await sqlPaths({ parent: "items/a/sub", where: [], orderBy: [] })).toEqual(["items/a/sub/s1"]);
  });
});

describe("matches / compareDocs (realtime helpers)", () => {
  test("matches mirrors SQL on stored data", () => {
    const spec = q({ where: [{ field: "n", op: ">", value: 1 }], startAfter: [2] });
    const d = all.find((x) => x.path === "items/d")!;
    const b = all.find((x) => x.path === "items/b")!;
    expect(matches(spec, d.path, d.data)).toBe(true);
    expect(matches(spec, b.path, b.data)).toBe(false);
    expect(matches(spec, "other/x", { n: 5 })).toBe(false);
    expect(matches(q({ orderBy: [{ field: "missing", dir: "asc" }] }), d.path, d.data)).toBe(false);
  });

  test("compareDocs breaks ties by document name", () => {
    const cmp = compareDocs(q({ orderBy: [{ field: "n", dir: "desc" }] }));
    expect(cmp({ path: "items/b", data: { n: 2 } }, { path: "items/j", data: { n: 2 } })).toBeGreaterThan(0);
    expect(cmp({ path: "items/a", data: { n: 3 } }, { path: "items/b", data: { n: 2 } })).toBeLessThan(0);
  });

  test("compileQuery returns the columns realtime needs", async () => {
    const { sql, params } = compileQuery(q({ limitToLast: 1, orderBy: [{ field: "n", dir: "asc" }] }));
    const r = await db.pool.query(sql, params);
    for (const c of ["path", "data", "version", "create_time", "update_time", "parent", "coll_id", "doc_id", "deleted"]) {
      expect(Object.keys(r.rows[0])).toContain(c);
    }
    expect(r.rows[0].path).toBe("items/e");
  });
});
