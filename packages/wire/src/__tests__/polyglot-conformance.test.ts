// Regression tests for what the Python server SDK suites (googleapis/python-firestore system tests,
// firebase-admin-python integration tests; packages/conformance/polyglot) found, over Firestore REST v1 with the
// trusted `Bearer owner` token those SDKs send to an emulator. Synthetic data only.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { startCinder, type Cinder } from "./harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

const P = "projects/demo-polyglot/databases/(default)/documents";
let cinder: Cinder;
let base = "";

async function call(path: string, body: unknown, token = "owner"): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const runQuery = (parent: string, structuredQuery: unknown, token?: string) => call(`${parent}:runQuery`, { structuredQuery }, token);
const names = (r: any[]) => r.filter((x) => x.document).map((x) => x.document.name.slice(P.length + 1));

async function write(writes: unknown[]) {
  const r = await call(`projects/demo-polyglot/databases/(default)/documents:commit`, { writes });
  expect(r.status).toBe(200);
  return r.json;
}
const upsert = (path: string, fields: Record<string, unknown>) => ({ update: { name: `${P}/${path}`, fields } });

beforeAll(async () => {
  cinder = await startCinder();
  base = `http://${cinder.host}:${cinder.port}`;
  const writes = [];
  for (const id of ["A1", "b2", "c3"]) {
    writes.push(upsert(`rec/${id}`, { n: { integerValue: "1" } }));
    writes.push(upsert(`rec/${id}/sub/x`, { n: { integerValue: "2" } }));
  }
  writes.push(upsert(`other/o1`, { n: { integerValue: "3" } }), upsert(`recz/z1`, { n: { integerValue: "4" } }));
  // Products of a 5x5 grid, the shape of python-firestore's aggregation fixtures.
  for (let a = 0; a < 5; a++) for (let b = 0; b < 5; b++) writes.push(upsert(`grid/g${(a * 7 + b * 3) % 25}-${a}${b}`, { p: { integerValue: String(a * b) } }));
  await write(writes);
}, 60_000);

afterAll(async () => {
  await cinder?.close();
});

describe("kindless queries (recursive delete, recursive())", () => {
  // What python-firestore's CollectionReference.recursive() sends: a kindless query from the root, bounded by the
  // collection's numeric-id minimum and the same path with a NUL after the collection id.
  const edge = "__id-9223372036854775808__";
  const recursive = {
    from: [{ allDescendants: true }],
    orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
    startAt: { values: [{ referenceValue: `${P}/rec/${edge}` }], before: true },
    endAt: { values: [{ referenceValue: `${P}/rec\u0000/${edge}` }], before: false },
  };

  test("every document below the collection, whatever its collection, and nothing else", async () => {
    const r = await runQuery(P, recursive);
    expect(r.status).toBe(200);
    expect(names(r.json)).toEqual(["rec/A1", "rec/A1/sub/x", "rec/b2", "rec/b2/sub/x", "rec/c3", "rec/c3/sub/x"]);
  });

  test("below a document", async () => {
    const r = await runQuery(`${P}/rec/b2`, { from: [{ allDescendants: true }] });
    expect(r.status).toBe(200);
    expect(names(r.json)).toEqual(["rec/b2/sub/x"]);
  });

  test("an untrusted caller is refused", async () => {
    const r = await runQuery(P, recursive, "not-a-token");
    expect([401, 403]).toContain(r.status);
  });
});

describe("aggregations", () => {
  const agg = (aggregations: unknown[], extra: Record<string, unknown> = {}) =>
    call(`${P}:runAggregationQuery`, { structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: "grid" }], ...extra }, aggregations } });

  test("error messages match Firestore", async () => {
    const empty = await agg([]);
    expect(empty.status).toBe(400);
    expect(empty.json.error.message).toContain("Aggregations can not be empty");
    const dup = await agg([{ alias: "t", count: {} }, { alias: "t", count: {} }]);
    expect(dup.status).toBe(400);
    expect(dup.json.error.message).toContain("Aggregation aliases contain duplicate alias");
  });

  test("average() is a double even when whole", async () => {
    const r = await agg([{ alias: "a", avg: { field: { fieldPath: "p" } } }]);
    expect(r.json[0].result.aggregateFields.a).toEqual({ doubleValue: 4 });
  });

  // google-cloud-go firestore, TestIntegration "Aggregations with EndBefore": 22.5 + 0.5 is 23.0, not the integer 23.
  test("sum() is a double when a double took part, an integer when none did", async () => {
    const doc = (id: string, fields: object) => ({ update: { name: `${P}/wholesum/${id}`.replace(/^\/?v1\//, ""), fields } });
    const w = await call(`${P}:commit`, { writes: [doc("a", { d: { doubleValue: 22.5 }, i: { integerValue: "20" } }), doc("b", { d: { doubleValue: 0.5 }, i: { integerValue: "3" } })] });
    expect(w.status).toBe(200);
    const r = await call(`${P}:runAggregationQuery`, {
      structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: "wholesum" }] }, aggregations: [{ alias: "d", sum: { field: { fieldPath: "d" } } }, { alias: "i", sum: { field: { fieldPath: "i" } } }] },
    });
    expect(r.json[0].result.aggregateFields).toEqual({ d: { doubleValue: 23 }, i: { integerValue: "23" } });
  });

  test("sum() around int64: exact as an integer, a double past its range or as soon as a double takes part", async () => {
    const sets: Record<string, [object[], object]> = {
      exact: [[{ integerValue: "9007199254740992" }, { integerValue: "1" }], { integerValue: "9007199254740993" }],
      max: [[{ integerValue: "9223372036854775806" }, { integerValue: "1" }], { integerValue: "9223372036854775807" }],
      min: [[{ integerValue: "-9223372036854775807" }, { integerValue: "-1" }], { integerValue: "-9223372036854775808" }],
      over: [[{ integerValue: "9223372036854775807" }, { integerValue: "1" }], { doubleValue: 2 ** 63 }],
      under: [[{ integerValue: "-9223372036854775808" }, { integerValue: "-1" }], { doubleValue: -(2 ** 63) }],
      mixed: [[{ integerValue: "9007199254740993" }, { doubleValue: 0.5 }], { doubleValue: 2 ** 53 }],
      whole: [[{ doubleValue: 1.5 }, { doubleValue: 0.5 }, { integerValue: "1" }], { doubleValue: 3 }],
    };
    for (const [name, [values, want]] of Object.entries(sets)) {
      const writes = values.map((v, i) => ({ update: { name: `${P}/sum-${name}/d${i}`.replace(/^\/?v1\//, ""), fields: { v } } }));
      expect((await call(`${P}:commit`, { writes })).status).toBe(200);
      const r = await call(`${P}:runAggregationQuery`, {
        structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: `sum-${name}` }] }, aggregations: [{ alias: "s", sum: { field: { fieldPath: "v" } } }] },
      });
      expect({ [name]: r.json[0].result.aggregateFields.s }).toEqual({ [name]: want });
    }
  });

  test("sum() and average() over an unordered limit take the lowest values of the field", async () => {
    // Sorted products: nine 0s, then 1, 2, 2, ...: the first 12 sum to 5.
    const r = await agg([{ alias: "s", sum: { field: { fieldPath: "p" } } }, { alias: "a", avg: { field: { fieldPath: "p" } } }], { limit: 12 });
    expect(r.json[0].result.aggregateFields).toEqual({ s: { integerValue: "5" }, a: { doubleValue: 5 / 12 } });
  });
});

describe("preconditions and read times", () => {
  test("an update-time precondition in the future is an invalid argument", async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const r = await call(`projects/demo-polyglot/databases/(default)/documents:commit`, { writes: [{ delete: `${P}/other/o1`, currentDocument: { updateTime: future } }] });
    expect(r.status).toBe(400);
    expect(r.json.error.status).toBe("INVALID_ARGUMENT");
  });

  test("listing collections at a read time is refused like every other read at a read time", async () => {
    const r = await call(`${P}/rec/A1:listCollectionIds`, { readTime: new Date(Date.now() - 1000).toISOString() });
    expect(r.status).toBe(400);
    expect(r.json.error.status).toBe("FAILED_PRECONDITION");
  });
});

describe("Listen on a named database", () => {
  test("a listener on another database id gets its snapshots from that database's change feed", async () => {
    const { ensureSchema } = await import("@cinderdb/core");
    const { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } = await import("@cinderdb/realtime");
    const { initializeApp, deleteApp } = await import("firebase-admin/app");
    const { getFirestore } = await import("firebase-admin/firestore");
    const schema = "docstore_named_listen";
    await ensureSchema(cinder.db.pool, { schema });
    await installChangeFeed(cinder.db.pool, schema);
    const feed = new ChangeFeed({ pool: cinder.db.pool, listen: cinder.db.url, schema, install: false, pollIntervalMs: 200, onError: () => {} });
    await feed.start();
    const hub = new SubscriptionHub({ feed, engine: await loadCoreEngine(), debounceMs: 5, onError: () => {} } as any);
    const { createWireServer } = await import("../index");
    const wire = createWireServer({
      pool: cinder.db.pool,
      databases: { "(default)": "public", named: schema },
      policy: { check: async () => true },
      authenticate: async () => null,
      adminTokens: ["owner"],
      realtime: { hub: cinder.hub, hubs: { named: hub } },
    });
    const { port } = await wire.listen(0, "127.0.0.1");
    const app = initializeApp({ projectId: "demo-polyglot" }, `named-listen-${Date.now()}`);
    try {
      const db = getFirestore(app, "named");
      db.settings({ host: `127.0.0.1:${port}`, ssl: false, customHeaders: { Authorization: "Bearer owner" } });
      const seen: unknown[] = [];
      const got = new Promise<void>((resolve, reject) => {
        const un = db.doc("live/d").onSnapshot(
          (s) => {
            seen.push(s.exists ? s.data() : null);
            if (s.exists) {
              un();
              resolve();
            }
          },
          reject
        );
      });
      await Bun.sleep(300);
      await db.doc("live/d").set({ v: 1 });
      await got;
      expect(seen.at(-1)).toEqual({ v: 1 });
      // The write went to the named database's schema, not to (default).
      expect((await cinder.db.pool.query(`select count(*)::int as n from ${schema}.docstore_docs where path = 'live/d' and not deleted`)).rows[0].n).toBe(1);
      expect((await cinder.db.pool.query(`select count(*)::int as n from public.docstore_docs where path = 'live/d'`)).rows[0].n).toBe(0);
    } finally {
      await deleteApp(app);
      await wire.close();
      hub.close();
      await feed.stop();
    }
  }, 30_000);
});
