// Update times (store.ts "Update times"): a transaction's writes get its commit time, taken at its first write and not
// at its start, shared by all its writes and serverTimestamp values, and one document's update times increase in
// commit order even when the other writer is another server process. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "../testing";
import * as core from "../index";
import { DocStore, ensureSchema } from "../index";
import { spawnWriter } from "./fixtures/slow-writer-client";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const us = (t: { seconds: number; nanos: number }) => t.seconds * 1_000_000 + Math.floor(t.nanos / 1000);
const tsUs = (v: any) => v.s * 1_000_000 + Math.floor(v.n / 1000);

let db: TestDb;
let store: DocStore;
beforeAll(async () => {
  db = await createTestDb();
  await ensureSchema(db.pool);
  store = new DocStore(db.pool);
});
afterAll(async () => {
  await db?.drop();
});

describe("update times", () => {
  test("a transaction's update time is its first write's time, not its start", async () => {
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      const start = Number((await c.query(`select (extract(epoch from now()) * 1000000)::bigint as us`)).rows[0].us);
      await c.query("select pg_sleep(0.05)");
      const r = await store._apply(c, store._prepare([{ op: "set", path: "ct/1/docs/a", data: { v: "x" } }]));
      await c.query("commit");
      expect(us(r.commitTime) - start).toBeGreaterThanOrEqual(45_000);
    } finally {
      c.release();
    }
  });

  test("one commit: one update time for every write, its serverTimestamp values and new documents' create time", async () => {
    await store.set("ct/2/docs/old", { v: "0" });
    const r = await store.commit([
      { op: "create", path: "ct/2/docs/a", data: { at: { __fv: "serverTimestamp" } } },
      { op: "set", path: "ct/2/docs/b", data: { at: { __fv: "serverTimestamp" } } },
      { op: "update", path: "ct/2/docs/old", data: { at: { __fv: "serverTimestamp" } } },
      { op: "delete", path: "ct/2/docs/gone" },
    ]);
    const t = us(r.commitTime);
    for (const w of r.results.slice(0, 3)) expect(us(w.updateTime)).toBe(t);
    for (const p of ["ct/2/docs/a", "ct/2/docs/b", "ct/2/docs/old"]) {
      const d = (await store.get(p))!;
      expect(us(d.updateTime)).toBe(t);
      expect(tsUs(d.data.at)).toBe(t);
    }
    // Several writes of one commit to one document: still one time.
    const r2 = await store.commit([
      { op: "set", path: "ct/2/docs/same", data: { v: "1" } },
      { op: "update", path: "ct/2/docs/same", data: { at: { __fv: "serverTimestamp" } } },
      { op: "update", path: "ct/2/docs/old", data: { n: "2" } },
    ]);
    for (const w of r2.results) expect(us(w.updateTime)).toBe(us(r2.commitTime));
    expect(us(r2.commitTime)).toBeGreaterThan(t);
    expect(tsUs((await store.get("ct/2/docs/same"))!.data.at)).toBe(us(r2.commitTime));
    const a = (await store.get("ct/2/docs/a"))!;
    expect(us(a.createTime)).toBe(t);
    expect(us((await store.get("ct/2/docs/old"))!.createTime)).toBeLessThan(t);
  });

  test("a row another process committed after this transaction's first write still gets a later update time", async () => {
    // A (this process) writes first, B (another process) commits y, then A writes y: A's y must be newer than B's y
    // (commit order), and its serverTimestamp is its update time.
    const b = spawnWriter(db.url);
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      await store._apply(c, store._prepare([{ op: "set", path: "ct/3/docs/z", data: { v: "a" } }]));
      await new Promise((r) => setTimeout(r, 10));
      const rb = await b.send({ op: "auto", ops: [{ op: "set", path: "ct/3/docs/y", data: { v: "b" } }] });
      const ra = await store._apply(c, store._prepare([{ op: "set", path: "ct/3/docs/y", data: { v: "a", at: { __fv: "serverTimestamp" } } }]));
      await c.query("commit");
      const y = (await store.get("ct/3/docs/y"))!;
      expect(y.data.v).toBe("a");
      expect(us(y.updateTime)).toBeGreaterThan(us(rb.results[0].updateTime));
      expect(us(y.updateTime)).toBe(us(ra.results[0].updateTime));
      expect(tsUs(y.data.at)).toBe(us(y.updateTime));
      // The same holds for update and delete of a row committed in between.
      await c.query("begin");
      await store._apply(c, store._prepare([{ op: "set", path: "ct/3/docs/z", data: { v: "a2" } }]));
      await new Promise((r) => setTimeout(r, 10));
      const rb2 = await b.send({ op: "auto", ops: [{ op: "set", path: "ct/3/docs/y", data: { v: "b2" } }] });
      await store._apply(c, store._prepare([{ op: "update", path: "ct/3/docs/y", data: { n: "1" } }]));
      await c.query("commit");
      expect(us((await store.get("ct/3/docs/y"))!.updateTime)).toBeGreaterThan(us(rb2.results[0].updateTime));
      await c.query("begin");
      await store._apply(c, store._prepare([{ op: "set", path: "ct/3/docs/z", data: { v: "a3" } }]));
      await new Promise((r) => setTimeout(r, 10));
      const rb3 = await b.send({ op: "auto", ops: [{ op: "set", path: "ct/3/docs/y", data: { v: "b3" } }] });
      const rd = await store._apply(c, store._prepare([{ op: "delete", path: "ct/3/docs/y" }]));
      await c.query("commit");
      expect(us(rd.results[0].updateTime)).toBeGreaterThan(us(rb3.results[0].updateTime));
    } finally {
      c.release();
      await b.close();
    }
  });

  test("the commit time is published as a shared advisory lock whose key is a lower bound of it", async () => {
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      const t = Number((await c.query(`select (extract(epoch from docstore_commit_ts()) * 1000000)::bigint as us`)).rows[0].us);
      const again = Number((await c.query(`select (extract(epoch from docstore_commit_ts()) * 1000000)::bigint as us`)).rows[0].us);
      expect(again).toBe(t);
      const locks = (
        await c.query(`select objid::bigint as k, mode from pg_locks where locktype = 'advisory' and classid = $1 and objsubid = 2 and pid = pg_backend_pid()`, [
          core.commitTimeLockNamespace(),
        ])
      ).rows;
      expect(locks.length).toBe(1);
      expect(locks[0].mode).toBe("ShareLock");
      const keyMs = Number(locks[0].k);
      // Milliseconds mod 2^32 of a clock reading taken just before the commit time.
      const tMs = Math.floor(t / 1000) % 2 ** 32;
      expect(tMs - keyMs).toBeGreaterThanOrEqual(0);
      expect(tMs - keyMs).toBeLessThan(1000);
      await c.query("commit");
      expect((await c.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and classid = $1 and pid = pg_backend_pid()`, [core.commitTimeLockNamespace()])).rows[0].n).toBe(0);
    } finally {
      c.release();
    }
  });

  test("each schema has its own commit-time lock namespace", () => {
    const names = new Set(["public", "docstore_eu_data", "docstore_a", "docstore_b"].map((s) => core.commitTimeLockNamespace(s)));
    expect(names.size).toBe(4);
    expect(core.commitTimeLockNamespace()).toBe(0x444f4354);
  });
});
