// The access rules judge a predicted "after" document (policy/writes.ts); Postgres makes the real one. Any field the engine
// changes and the prediction misses is a way around the protected-field rules, so random writes must never show one.
import { afterAll as _afterAll, beforeAll as _beforeAll, expect, test as _test } from "bun:test";
import { DocStore } from "@cinderdb/core";
import { affectedKeys, applyWrite } from "@cinderdb/policy";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, test: _test });

let db: TestDb;
let store: DocStore;
beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
});
afterAll(async () => db.drop());

let seed = 20261219;
/** mulberry32: repeatable, and no short cycles. */
const rnd = (n: number) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const pick = <T,>(a: T[]): T => a[rnd(a.length)];
const KEYS = ["a", "b", "c d", "x.y", "__proto__", "constructor"];
const leaf = () =>
  pick<() => unknown>([
    () => rnd(4), () => "s" + rnd(3), () => null, () => true, () => [], () => [1, "s1"], () => ({}),
    () => ({ __t: "ts", s: 1700000000 + rnd(3), n: 0 }), () => ({ __fv: "increment", v: rnd(3) }), () => ({ __fv: "increment", v: "5" }),
    () => ({ __fv: "delete" }), () => ({ __fv: "arrayUnion", v: [1, rnd(3)] }), () => ({ __fv: "arrayRemove", v: [1] }), () => ({ __fv: 3 }), () => ({ __t: null }),
  ])();
const put = (o: Record<string, unknown>, k: string, v: unknown) => Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true });
const map = (depth: number): Record<string, unknown> => {
  const o: Record<string, unknown> = {};
  for (let i = rnd(4); i > 0; i--) put(o, pick(KEYS), depth > 0 && rnd(2) ? map(depth - 1) : leaf());
  return o;
};
const path = () => Array.from({ length: 1 + rnd(3) }, () => pick(["a", "b", "`a`", "`c d`", "`x.y`", "c d", "`b", "", "\\a", "`\\a`"])).join(".");

test("no write changes a field the rules did not see", async () => {
  const missed: unknown[] = [];
  let applied = 0;
  for (let i = 0; i < 4000; i++) {
    const p = `t/d${i}`;
    const before0 = JSON.parse(JSON.stringify({ a: { a: 1, b: { a: 2 } }, b: pick<unknown>([1, [1, 2], { "x.y": 1 }, "s"]), "c d": { b: 1 }, "x.y": 3 }));
    await store.set(p, before0);
    const read = async () => JSON.parse((await db.pool.query("select data::text d from docstore_docs where path=$1 and not deleted", [p])).rows[0]?.d ?? "null");
    const before = await read();
    const kind = rnd(4);
    const op: any =
      kind === 0 ? { op: "set", path: p, data: map(2), merge: true }
      : kind === 1 ? { op: "update", path: p, data: Object.fromEntries(Array.from({ length: 1 + rnd(2) }, () => [path(), rnd(2) ? map(1) : leaf()])) }
      : kind === 2 ? { op: "set", path: p, data: map(2), merge: Array.from({ length: 1 + rnd(2) }, path) }
      : { op: "set", path: p, data: map(2) };
    const wire = JSON.parse(JSON.stringify(op));
    let seen: Set<string> | null;
    try {
      seen = affectedKeys(before, applyWrite(before, wire));
    } catch {
      seen = null; // the rules refuse it
    }
    if (!seen) continue;
    try {
      await store.commitWireOps([wire]);
    } catch {
      continue; // the engine refuses it
    }
    applied++;
    const real = affectedKeys(before, await read());
    const hidden = [...real].filter((k) => !seen!.has(k));
    if (hidden.length) missed.push({ hidden, op: wire });
  }
  expect(applied).toBeGreaterThan(1000);
  expect(missed.slice(0, 5)).toEqual([]);
}, 60_000);
