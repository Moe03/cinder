// What the server SDKs (@google-cloud/firestore, firebase-admin) send that the client SDKs do not, found by running
// googleapis/nodejs-firestore's system tests against Cinder (packages/conformance/admin-firestore):
//  - recursiveDelete() runs a kindless query (every collection under a parent) bounded by
//    `coll/__id-9223372036854775808__` (Firestore's smallest key: numeric ids sort first) and `coll\u0000/...`;
//  - sum() past the double range is Infinity, as Firestore returns it, not a Postgres overflow error.
// SQL and the in-memory evaluator must agree on all of it.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, aggregateInMemory, matches, type QuerySpec } from "..";
import { createTestDb, pgGate, type TestDb } from "../testing";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: DocStore;

const DOCS: Record<string, Record<string, unknown>> = {
  "users/a": { n: 1 },
  "users/a/posts/p1": { n: 2 },
  "users/a/posts/p1/likes/l1": { n: 3 },
  "users/b": { n: 4 },
  "users/A": { n: 5 },
  "users/_x": { n: 6 },
  "users0/c": { n: 7 },
  "usersX/d": { n: 8 },
  "other/e": { n: 9 },
  "big/m1": { v: Number.MAX_VALUE },
  "big/m2": { v: Number.MAX_VALUE },
  "big/m3": { v: 1 },
  "neg/m1": { v: -Number.MAX_VALUE },
  "neg/m2": { v: -Number.MAX_VALUE },
};

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
  await store.commit(Object.entries(DOCS).map(([path, data]) => ({ op: "set" as const, path, data })));
});

afterAll(async () => {
  await db?.drop();
});

const MIN_ID = "__id-9223372036854775808__";

async function both(spec: QuerySpec): Promise<string[]> {
  const sql = (await store.query(spec)).map((d) => d.path);
  const mem = Object.keys(DOCS)
    .filter((p) => matches(spec, p, DOCS[p] as any))
    .sort((a, b) => {
      const as = a.split("/");
      const bs = b.split("/");
      for (let i = 0; i < Math.min(as.length, bs.length); i++) if (as[i] !== bs[i]) return as[i] < bs[i] ? -1 : 1;
      return as.length - bs.length;
    });
  expect(sql).toEqual(mem);
  return sql;
}

describe("kindless queries (recursiveDelete)", () => {
  test("every document under a collection, at any depth, and nothing else", async () => {
    const spec: QuerySpec = {
      parent: "",
      allDescendants: true,
      collectionId: "",
      where: [
        { field: "__name__", op: ">=", value: { __t: "ref", p: `users/${MIN_ID}` } },
        { field: "__name__", op: "<", value: { __t: "ref", p: `users\u0000/${MIN_ID}` } },
      ],
      orderBy: [],
    } as QuerySpec;
    expect(await both(spec)).toEqual(["users/A", "users/_x", "users/a", "users/a/posts/p1", "users/a/posts/p1/likes/l1", "users/b"]);
  });

  test("everything under a document", async () => {
    const spec = { parent: "users/a", allDescendants: true, collectionId: "", where: [], orderBy: [] } as unknown as QuerySpec;
    expect(await both(spec)).toEqual(["users/a/posts/p1", "users/a/posts/p1/likes/l1"]);
  });

  test("startAfter a document and limit page through it", async () => {
    const spec = { parent: "", allDescendants: true, collectionId: "", where: [], orderBy: [], startAfter: [{ __t: "ref", p: "users/a/posts/p1" }], limit: 2 } as unknown as QuerySpec;
    expect((await store.query(spec)).map((d) => d.path)).toEqual(["users/a/posts/p1/likes/l1", "users/b"]);
  });

  test("filters and orders on fields are refused, as Firestore refuses them", async () => {
    const bad = { parent: "", allDescendants: true, collectionId: "", where: [{ field: "n", op: "==", value: 1 }], orderBy: [] } as unknown as QuerySpec;
    await expect(store.query(bad)).rejects.toThrow(/__name__/);
    const badOrder = { parent: "", allDescendants: true, collectionId: "", where: [], orderBy: [{ field: "n", dir: "asc" }] } as unknown as QuerySpec;
    await expect(store.query(badOrder)).rejects.toThrow(/__name__/);
  });
});

describe("name bounds no stored document can equal", () => {
  const group = (where: QuerySpec["where"]) => ({ parent: "", allDescendants: true, collectionId: "", where, orderBy: [] }) as unknown as QuerySpec;
  test("numeric ids sort before every string id", async () => {
    expect(await both(group([{ field: "__name__", op: "<", value: { __t: "ref", p: `users/${MIN_ID}` } }]))).toEqual(["big/m1", "big/m2", "big/m3", "neg/m1", "neg/m2", "other/e"]);
    expect(await both(group([{ field: "__name__", op: "==", value: { __t: "ref", p: "users/__id7__" } }]))).toEqual([]);
    expect((await both(group([{ field: "__name__", op: "!=", value: { __t: "ref", p: "users/__id7__" } }]))).length).toBe(Object.keys(DOCS).length);
  });

  test("a U+0000 segment sits just after the segment before it", async () => {
    expect(await both(group([{ field: "__name__", op: ">", value: { __t: "ref", p: "users\u0000/x" } }]))).toEqual(["users0/c", "usersX/d"]);
    expect(await both(group([{ field: "__name__", op: "in", value: [{ __t: "ref", p: "users\u0000/x" }, { __t: "ref", p: "users/b" }] }]))).toEqual(["users/b"]);
  });
});

describe("sum() past the double range", () => {
  test("is Infinity or -Infinity, in SQL and in memory", async () => {
    for (const [coll, want] of [["big", Infinity], ["neg", -Infinity]] as const) {
      const spec = { parent: coll, where: [], orderBy: [] } as unknown as QuerySpec;
      const aggs = [
        { alias: "s", op: "sum" as const, field: "v" },
        { alias: "a", op: "avg" as const, field: "v" },
      ];
      const sql = await store.aggregate(spec, aggs);
      const mem = aggregateInMemory(Object.entries(DOCS).filter(([p]) => p.startsWith(coll + "/")).map(([, data]) => ({ data })), aggs);
      expect(sql).toEqual({ s: want, a: want });
      expect(mem).toEqual({ s: want, a: want });
    }
  });
});
