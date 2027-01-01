import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, DocstoreError, aggregateInMemory, runInMemory, setDocStoreQueryObserver, type AggregateSpec, type QuerySpec } from "..";
import { createTestDb, type TestDb, pgGate } from "../testing";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: DocStore;
const N = 100_000;

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
  // 100k documents in one statement: n = i, half of them also have g = 'even'.
  await db.pool.query(
    `insert into docstore_docs (path, parent, coll_id, doc_id, data)
     select 'big/' || lpad(i::text, 6, '0'), 'big', 'big', lpad(i::text, 6, '0'),
            jsonb_build_object('n', i, 'f', i / 4.0) || case when i % 2 = 0 then '{"g":"even"}'::jsonb else '{}'::jsonb end
     from generate_series(1, ${N}) i`
  );
  // 100k rows can take longer than the default 5 s hook timeout on a busy machine.
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

const spec = (over: Partial<QuerySpec> = {}): QuerySpec => ({ parent: "big", where: [], orderBy: [], ...over });

describe("aggregations in SQL", () => {
  test("sum / average / count over 100k documents is one SQL statement", async () => {
    let statements = 0;
    setDocStoreQueryObserver(() => statements++);
    try {
      const r = await store.aggregate(spec(), [
        { alias: "s", op: "sum", field: "n" },
        { alias: "a", op: "avg", field: "n" },
        { alias: "c", op: "count" },
        { alias: "q", op: "sum", field: "f" },
      ]);
      expect(statements).toBe(1);
      expect(r).toEqual({ s: (N * (N + 1)) / 2, a: (N + 1) / 2, c: N, q: (N * (N + 1)) / 8 });
    } finally {
      setDocStoreQueryObserver(null);
    }
  });

  test("filters, limits and cursors apply before aggregating", async () => {
    const even = await store.aggregate(spec({ where: [{ field: "g", op: "==", value: "even" }] }), [
      { alias: "s", op: "sum", field: "n" },
      { alias: "c", op: "count" },
    ]);
    expect(even).toEqual({ s: (N / 2) * (N / 2 + 1), c: N / 2 });
    const top = await store.aggregate(spec({ orderBy: [{ field: "n", dir: "desc" }], limit: 10 }), [{ alias: "s", op: "sum", field: "n" }]);
    expect(top.s).toBe(Array.from({ length: 10 }, (_, i) => N - i).reduce((a, b) => a + b, 0));
    const last = await store.aggregate(spec({ orderBy: [{ field: "n", dir: "asc" }], limitToLast: 3 }), [{ alias: "s", op: "sum", field: "n" }]);
    expect(last.s).toBe(N + (N - 1) + (N - 2));
    const after = await store.aggregate(spec({ orderBy: [{ field: "n", dir: "asc" }], startAfter: [N - 5] }), [{ alias: "c", op: "count" }]);
    expect(after.c).toBe(5);
  });

  test("Firestore number rules: existence filter, non-numbers, NaN, infinities, exact sums", async () => {
    await store.commit([
      { op: "set", path: "m/a", data: { v: 0.1, k: "frac" } },
      { op: "set", path: "m/b", data: { v: 0.2, k: "frac" } },
      { op: "set", path: "m/c", data: { v: 0.3, k: "frac" } },
      { op: "set", path: "m/d", data: { v: "text", k: "mixed" } },
      { op: "set", path: "m/e", data: { v: null, k: "mixed" } },
      { op: "set", path: "m/f", data: { k: "missing" } },
      { op: "set", path: "m/g", data: { v: { __t: "num", v: "NaN" }, k: "nan" } },
      { op: "set", path: "m/h", data: { v: { __t: "num", v: "Infinity" }, k: "inf" } },
      { op: "set", path: "m/i", data: { v: { __t: "num", v: "-Infinity" }, k: "inf" } },
      { op: "set", path: "m/j", data: { v: 9007199254740991, k: "big" } },
      { op: "set", path: "m/k", data: { v: 9007199254740991, k: "big" } },
    ]);
    const by = (k: string) => spec({ parent: "m", where: [{ field: "k", op: "==", value: k }] });
    const aggs: AggregateSpec[] = [
      { alias: "s", op: "sum", field: "v" },
      { alias: "a", op: "avg", field: "v" },
      { alias: "c", op: "count" },
    ];
    expect(await store.aggregate(by("frac"), aggs)).toEqual({ s: 0.6, a: 0.19999999999999998, c: 3 });
    // Doubles are summed with Kahan compensation in query order, like the emulator (not exactly: that would be 0.15).
    expect(await store.aggregate(spec({ parent: "m", where: [{ field: "k", op: "==", value: "frac" }, { field: "v", op: "<", value: 0.25 }] }), aggs)).toEqual({ s: 0.30000000000000004, a: 0.15000000000000002, c: 2 });
    expect(await store.aggregate(by("mixed"), aggs)).toEqual({ s: 0, a: null, c: 2 });
    expect(await store.aggregate(by("missing"), aggs)).toEqual({ s: 0, a: null, c: 0 });
    expect(await store.aggregate(by("missing"), [{ alias: "c", op: "count" }])).toEqual({ c: 1 });
    const nan = await store.aggregate(by("nan"), aggs);
    expect(Number.isNaN(nan.s)).toBe(true);
    expect(Number.isNaN(nan.a)).toBe(true);
    const inf = await store.aggregate(by("inf"), aggs);
    expect(Number.isNaN(inf.s)).toBe(true);
    expect(await store.aggregate(spec({ parent: "m", where: [{ field: "v", op: "==", value: { __t: "num", v: "Infinity" } }] }), aggs)).toEqual({
      s: Infinity,
      a: Infinity,
      c: 1,
    });
    expect(await store.aggregate(by("big"), aggs)).toEqual({ s: 18014398509481982n, a: 9007199254740991, c: 2 });
  });

  test("in-memory aggregation agrees with SQL", async () => {
    const rows = await store.query(spec({ parent: "m" }));
    const aggs: AggregateSpec[] = [
      { alias: "s", op: "sum", field: "v" },
      { alias: "a", op: "avg", field: "v" },
      { alias: "c", op: "count" },
    ];
    for (const k of ["frac", "mixed", "missing", "nan", "inf", "big"]) {
      const q = spec({ parent: "m", where: [{ field: "k", op: "==", value: k }] });
      const mem = aggregateInMemory(runInMemory(q, rows), aggs);
      const sql = await store.aggregate(q, aggs);
      expect(mem).toEqual(sql);
    }
  });

  test("a double sum that overflows is +/-Infinity, in SQL and in memory (Firestore's answer, not a Postgres error)", async () => {
    const M = Number.MAX_VALUE;
    await store.commit([
      { op: "set", path: "o/a", data: { v: M, k: "pos" } },
      { op: "set", path: "o/b", data: { v: M, k: "pos" } },
      { op: "set", path: "o/c", data: { v: 1e293, k: "pos" } },
      { op: "set", path: "o/d", data: { v: -M, k: "neg" } },
      { op: "set", path: "o/e", data: { v: -M, k: "neg" } },
      { op: "set", path: "o/f", data: { v: M, k: "near" } },
      { op: "set", path: "o/g", data: { v: 1, k: "near" } },
    ]);
    const aggs: AggregateSpec[] = [
      { alias: "s", op: "sum", field: "v" },
      { alias: "a", op: "avg", field: "v" },
    ];
    const rows = await store.query(spec({ parent: "o" }));
    const want: Record<string, unknown> = { pos: { s: Infinity, a: Infinity }, neg: { s: -Infinity, a: -Infinity }, near: { s: M, a: M / 2 } };
    for (const k of Object.keys(want)) {
      const q = spec({ parent: "o", where: [{ field: "k", op: "==", value: k }], orderBy: [{ field: "__name__", dir: "asc" }] });
      expect(await store.aggregate(q, aggs)).toEqual(want[k] as any);
      expect(aggregateInMemory(runInMemory(q, rows), aggs)).toEqual(want[k] as any);
    }
  });

  test("server errors: too many aggregations, __name__", async () => {
    const err = async (aggs: AggregateSpec[]) => {
      try {
        await store.aggregate(spec(), aggs);
        return "ok";
      } catch (e) {
        expect(e).toBeInstanceOf(DocstoreError);
        expect((e as DocstoreError).serverSide).toBe(true);
        return (e as DocstoreError).code;
      }
    };
    expect(await err(Array.from({ length: 6 }, (_, i) => ({ alias: `c${i}`, op: "count" as const })))).toBe("invalid-argument");
    expect(await err([{ alias: "s", op: "sum", field: "__name__" }])).toBe("invalid-argument");
    expect(await err([])).toBe("invalid-argument");
  });

  test("inside a transaction", async () => {
    const r = await store.runTransaction((tx) => tx.aggregate(spec({ where: [{ field: "n", op: "<=", value: 10 }] }), [{ alias: "s", op: "sum", field: "n" }]));
    expect(r).toEqual({ s: 55 });
  });
});
