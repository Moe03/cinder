import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, DocstoreError, planDocstoreIndexes, startTtlSweeper, sweepExpired, ttlPolicies } from "..";
import { createTestDb, type TestDb, pgGate } from "../testing";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: DocStore;

const ts = (ms: number) => ({ __t: "ts", s: Math.floor(ms / 1000), n: (ms % 1000) * 1e6 });
const json = {
  indexes: [],
  fieldOverrides: [
    { collectionGroup: "sessions", fieldPath: "expireAt", ttl: true, indexes: [] },
    { collectionGroup: "logs", fieldPath: "meta.until", ttl: true },
    { collectionGroup: "plain", fieldPath: "x", indexes: [{ order: "ASCENDING", queryScope: "COLLECTION" }] },
  ],
};

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
});

afterAll(async () => {
  await db?.drop();
});

describe("TTL policies", () => {
  test("ttlPolicies reads the ttl overrides; bad entries are refused", () => {
    expect(ttlPolicies(json)).toEqual([
      { collectionGroup: "sessions", fieldPath: "expireAt" },
      { collectionGroup: "logs", fieldPath: "meta.until" },
    ]);
    expect(() => ttlPolicies({ fieldOverrides: [{ ttl: true, fieldPath: "x" }] })).toThrow(DocstoreError);
  });

  test("index plan: the sweep's collection-group index; an override replaces automatic single-field indexes", () => {
    const plan = planDocstoreIndexes(json, {
      extraIndexes: [
        { collectionGroup: "plain", queryScope: "COLLECTION_GROUP", fields: [{ fieldPath: "x", order: "ASCENDING" }] },
        { collectionGroup: "plain", queryScope: "COLLECTION", fields: [{ fieldPath: "y", order: "ASCENDING" }] },
      ],
    });
    const src = plan.created.map((p) => `${p.source.queryScope}:${p.source.collectionGroup}:${p.source.fields.map((f) => f.fieldPath).join(",")}`).sort();
    expect(src).toEqual(["COLLECTION:plain:x", "COLLECTION:plain:y", "COLLECTION_GROUP:logs:meta.until", "COLLECTION_GROUP:sessions:expireAt"]);
  });

  test("a sweep deletes expired timestamps only, at any depth, and keeps documents rewritten meanwhile", async () => {
    const now = Date.now();
    await store.commit([
      { op: "set", path: "sessions/old", data: { expireAt: ts(now - 60_000) } },
      { op: "set", path: "users/u1/sessions/nested", data: { expireAt: ts(now - 1) } },
      { op: "set", path: "sessions/future", data: { expireAt: ts(now + 3_600_000) } },
      { op: "set", path: "sessions/string", data: { expireAt: "2000-01-01" } },
      { op: "set", path: "sessions/number", data: { expireAt: 0 } },
      { op: "set", path: "sessions/none", data: {} },
      { op: "set", path: "other/old", data: { expireAt: ts(now - 60_000) } },
      { op: "set", path: "logs/l1", data: { meta: { until: ts(now - 5) } } },
    ]);
    const r = await sweepExpired(store, ttlPolicies(json), { now: new Date(now) });
    expect(r).toEqual({ deleted: 3, skipped: 0, errors: [] });
    const left = (await Promise.all(["sessions/old", "users/u1/sessions/nested", "sessions/future", "sessions/string", "sessions/number", "sessions/none", "other/old", "logs/l1"].map((p) => store.get(p)))).map((x) => x?.path ?? null);
    expect(left).toEqual([null, null, "sessions/future", "sessions/string", "sessions/number", "sessions/none", "other/old", null]);
    expect(await sweepExpired(store, ttlPolicies(json), { now: new Date(now) })).toEqual({ deleted: 0, skipped: 0, errors: [] });
  });

  test("batches and maxDeletes", async () => {
    const now = Date.now();
    await store.commit(Array.from({ length: 25 }, (_, i) => ({ op: "set" as const, path: `sessions/b${i}`, data: { expireAt: ts(now - 1000 - i) } })));
    const first = await sweepExpired(store, ttlPolicies(json), { now: new Date(now), batchSize: 4, concurrency: 3, maxDeletes: 10 });
    expect(first.deleted).toBe(10);
    const rest = await sweepExpired(store, ttlPolicies(json), { now: new Date(now), batchSize: 4 });
    expect(rest.deleted).toBe(15);
  });

  test("startTtlSweeper deletes within one interval; stop() ends it", async () => {
    const sweeps: number[] = [];
    const sweeper = startTtlSweeper(store, ttlPolicies(json), { intervalMs: 50, onSweep: (r) => sweeps.push(r.deleted) });
    await store.commit([{ op: "set", path: "sessions/soon", data: { expireAt: ts(Date.now() + 100) } }]);
    expect(await store.get("sessions/soon")).not.toBeNull();
    const t0 = Date.now();
    while ((await store.get("sessions/soon")) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    expect(await store.get("sessions/soon")).toBeNull();
    expect(Date.now() - t0).toBeLessThan(500);
    expect((await sweeper.sweep()).deleted).toBe(0);
    await sweeper.stop();
    expect(sweeps.reduce((a, b) => a + b, 0)).toBe(1);
  });
});
