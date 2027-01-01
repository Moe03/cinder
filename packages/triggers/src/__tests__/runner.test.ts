// Trigger runner against a throwaway local Postgres (docstore_triggers_<random>), using the real
// docstore engine (admin/) and the realtime change feed. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import { createTriggerTestDb, sleep, waitFor, type TriggerTestDb } from "./pg";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

type Mod = typeof import("../index");
type Admin = typeof import("@cinderdb/admin");
let T: Mod;
let A: Admin;
let db: TriggerTestDb;
let fs: import("@cinderdb/admin").Firestore;
const runners: import("../runner").TriggerRunner[] = [];

const quiet = () => {};

async function startRunner(defs: import("../functions").TriggerDefinition[], extra: Partial<import("../runner").TriggerRunnerOptions> = {}) {
  const r = new T.TriggerRunner({ pool: db.pool, listen: db.url, firestore: fs, definitions: defs, pollIntervalMs: 100, log: quiet, ...extra });
  runners.push(r);
  await r.start();
  return r;
}

async function stopAll() {
  await Promise.allSettled(runners.splice(0).map((r) => r.stop()));
}

beforeAll(async () => {
  T = await import("../index");
  A = await import("@cinderdb/admin");
  db = await createTriggerTestDb();
  fs = A.createFirestore({ pool: db.pool });
  await fs.ensureSchema();
  await T.installTriggerSchema(db.pool);
  await db.pool.query(`create table delivered (who text, version bigint, doc text, at timestamptz default now())`);
});

afterAll(async () => {
  await stopAll();
  await A?.closeDocstore().catch(() => {});
  await db?.drop();
});

describe("patterns and cron", () => {
  test("wildcard document patterns", () => {
    const p = T.compilePattern("users/{uid}/agents/{agentId}");
    expect(p.match("users/u1/agents/a1")).toEqual({ uid: "u1", agentId: "a1" });
    expect(p.match("users/u1/other/a1")).toBeNull();
    expect(p.match("users/u1/agents/a1/threads/c1")).toBeNull();
    expect(p.collIds).toEqual(["agents"]);
    expect(T.compilePattern("{coll}/{id}").collIds).toEqual(["*"]);
    expect(T.compilePattern("logs/{rest=**}").match("logs/a/b/c")).toEqual({ rest: "a/b/c" });
    expect(() => T.compilePattern("users/{uid}/agents")).toThrow();
  });

  test("cron next fire times", () => {
    const at = (s: string) => new Date(s);
    expect(T.parseCron("0 0 * * 0").next(at("2026-12-08T10:00:00Z")).toISOString()).toBe("2026-12-13T00:00:00.000Z");
    expect(T.parseCron("*/15 * * * *").next(at("2026-12-08T10:07:30Z")).toISOString()).toBe("2026-12-08T10:15:00.000Z");
    expect(T.parseCron("10 1 1 * *").next(at("2026-12-08T10:00:00Z")).toISOString()).toBe("2027-01-01T01:10:00.000Z");
    expect(T.parseCron("5 1 * * mon").next(at("2026-12-08T10:00:00Z")).toISOString()).toBe("2026-12-14T01:05:00.000Z");
    expect(T.parseCron("every 5 minutes").next(at("2026-12-08T10:07:00Z")).toISOString()).toBe("2026-12-08T10:10:00.000Z");
    // 09:00 in Cairo (UTC+2 in December)
    expect(T.parseCron("0 9 * * *", "Africa/Cairo").next(at("2026-12-08T10:00:00Z")).toISOString()).toBe("2026-12-09T07:00:00.000Z");
  });
});

describe("document triggers", () => {
  test("create / update / delete / written with params and before/after snapshots", async () => {
    const seen: Record<string, any[]> = { created: [], updated: [], deleted: [], written: [] };
    const doc = "users/{uid}/agents/{agentId}";
    await startRunner([
      T.onDocumentCreated({ document: doc, name: "c1" }, (e) => void seen.created.push({ params: e.params, data: e.data?.data(), id: e.id })),
      T.onDocumentUpdated({ document: doc, name: "u1" }, (e) =>
        void seen.updated.push({ params: e.params, before: e.data?.before.data(), after: e.data?.after.data() })
      ),
      T.onDocumentDeleted({ document: doc, name: "d1" }, (e) => void seen.deleted.push({ params: e.params, data: e.data?.data(), type: e.type })),
      T.onDocumentWritten({ document: doc, name: "w1" }, (e) =>
        void seen.written.push({ before: e.data?.before.exists, after: e.data?.after.exists, ref: e.data?.after.ref.path })
      ),
    ]);

    const ts = A.Timestamp.fromMillis(1_765_000_000_000);
    const ref = fs.doc("users/u1/agents/a1");
    await ref.set({ name: "one", at: ts });
    await ref.update({ name: "two" });
    await ref.update({ name: "three" }); // two quick updates must not coalesce
    await ref.set({ name: "three", at: ts }); // identical data: no event (Firestore does not fire)
    await ref.delete();
    await fs.doc("users/u1/other/x").set({ n: 1 }); // other collection
    await fs.doc("agents/a1").set({ n: 1 }); // same collection id, wrong depth
    await fs.runTransaction(async (tx) => void (await tx.get(fs.doc("users/u2/agents/ghost")))); // tombstone placeholder: no-op

    await waitFor(() => seen.deleted.length === 1 && seen.written.length === 4, 8000, "events");
    await sleep(300);

    expect(seen.created).toHaveLength(1);
    expect(seen.created[0].params).toEqual({ uid: "u1", agentId: "a1" });
    expect(seen.created[0].data.name).toBe("one");
    expect(seen.created[0].data.at).toBeInstanceOf(A.Timestamp);
    expect(seen.created[0].data.at.toMillis()).toBe(1_765_000_000_000);
    expect(seen.updated.map((u) => [u.before.name, u.after.name])).toEqual([
      ["one", "two"],
      ["two", "three"],
    ]);
    expect(seen.deleted).toHaveLength(1);
    expect(seen.deleted[0].data.name).toBe("three");
    expect(seen.deleted[0].type).toBe("google.cloud.firestore.document.v1.deleted");
    expect(seen.written.map((w) => [w.before, w.after])).toEqual([
      [false, true],
      [true, true],
      [true, true],
      [true, false],
    ]);
    expect(seen.written[0].ref).toBe("users/u1/agents/a1");
    await stopAll();
  });

  test("numeric ids as parameters, integers beyond 2^53 as the numbers firebase-functions gives", async () => {
    const seen: any[] = [];
    await startRunner([T.onDocumentWritten({ document: "nums/{id}", name: "big" }, (e) => void seen.push([e.params.id, e.data?.before.data()?.v, e.data?.after.data()?.v]))]);
    const ref = fs.doc("nums/__id7__");
    await ref.set({ v: 2n ** 53n });
    await ref.update({ v: A.FieldValue.increment(1) }); // rounds to the same number, yet it is a change
    await ref.update({ v: 5 });
    await waitFor(() => seen.length === 3, 8000, "events");
    expect(seen).toEqual([["__id7__", undefined, 2 ** 53], ["__id7__", 2 ** 53, 2 ** 53], ["__id7__", 2 ** 53, 5]]);
    await stopAll();
  });

  test("a lower version that commits late is delivered, in version order", async () => {
    const got: number[] = [];
    await startRunner([T.onDocumentCreated({ document: "gap/{id}", name: "gap" }, (e) => void got.push(e.version))]);
    const slow = await db.pool.connect();
    try {
      await slow.query("begin");
      const r = await slow.query(
        `insert into docstore_docs (path, parent, coll_id, doc_id, data) values ('gap/slow', 'gap', 'gap', 'slow', '{"x":1}') returning version`
      );
      const vSlow = Number(r.rows[0].version);
      await fs.doc("gap/fast").set({ x: 2 });
      await sleep(400);
      expect(got).toEqual([]); // the fast one is held back behind the open transaction
      await slow.query("commit");
      await waitFor(() => got.length === 2, 5000, "both gap events");
      expect(got[0]).toBe(vSlow);
      expect(got[0]).toBeLessThan(got[1]!);
    } finally {
      slow.release();
    }
    await stopAll();
  });

  test("retries with backoff, keeps per-handler order", async () => {
    const attempts: Array<[string, number]> = [];
    let failures = 0;
    const r = await startRunner(
      [
        T.onDocumentCreated({ document: "retry/{id}", name: "retry" }, (e) => {
          attempts.push([e.params.id, e.attempt]);
          if (e.params.id === "a" && failures < 2) {
            failures++;
            throw new Error("transient");
          }
        }),
      ],
      { backoffBaseMs: 100 }
    );
    await fs.doc("retry/a").set({ n: 1 });
    await fs.doc("retry/b").set({ n: 2 });
    await waitFor(() => attempts.some(([id]) => id === "b"), 8000, "b delivered");
    expect(attempts).toEqual([
      ["a", 1],
      ["a", 2],
      ["a", 3],
      ["b", 1],
    ]);
    const cur = (await db.pool.query(`select attempts, last_error from docstore_trigger_cursors where handler = 'retry'`)).rows[0];
    expect(cur.attempts).toBe(0);
    expect(cur.last_error).toBeNull();
    expect(r.stats.failed).toBe(2);
    await stopAll();
  });

  test("dead-letters after maxAttempts, moves on, and can replay", async () => {
    let fixed = false;
    const got: string[] = [];
    const r = await startRunner(
      [
        T.onDocumentWritten({ document: "dlq/{id}", name: "dlq", maxAttempts: 3 }, (e) => {
          if (e.params.id === "bad" && !fixed) throw new Error("permanent failure");
          got.push(e.params.id);
        }),
      ],
      { backoffBaseMs: 30 }
    );
    await fs.doc("dlq/bad").set({ n: 1 });
    await fs.doc("dlq/good").set({ n: 2 });
    await waitFor(() => got.includes("good"), 8000, "good delivered after dead letter");
    const dl = (await db.pool.query(`select handler, path, kind, attempts, error from docstore_trigger_dead_letters where handler = 'dlq'`)).rows;
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ path: "dlq/bad", kind: "created", attempts: 3 });
    expect(dl[0].error).toContain("permanent failure");
    expect(r.stats.deadLettered).toBe(1);

    fixed = true;
    expect(await r.replayDeadLetters("dlq")).toEqual({ replayed: 1, failed: 0 });
    expect(got).toContain("bad");
    const left = (await db.pool.query(`select count(*)::int as n from docstore_trigger_dead_letters where handler = 'dlq' and replayed_at is null`)).rows[0].n;
    expect(left).toBe(0);
    await stopAll();
  });

  test("a replay requested in the table (the console's action) runs on the next poll: failure, then success", async () => {
    let fixed = false;
    const got: string[] = [];
    await startRunner(
      [
        T.onDocumentWritten({ document: "dlr/{id}", name: "dlr", maxAttempts: 2 }, (e) => {
          if (e.params.id === "bad" && !fixed) throw new Error("still broken");
          got.push(e.params.id);
        }),
      ],
      { backoffBaseMs: 20 }
    );
    await fs.doc("dlr/bad").set({ n: 1 });
    await waitFor(async () => (await db.pool.query(`select 1 from docstore_trigger_dead_letters where handler = 'dlr'`)).rowCount === 1, 8000, "dead letter");
    const ask = () => db.pool.query(`update docstore_trigger_dead_letters set replay_requested_at = now(), replay_requested_by = 'test' where handler = 'dlr'`);
    const row = async () => (await db.pool.query(`select replayed_at, replay_requested_at, replay_error, replay_attempted_at, replay_lease_until from docstore_trigger_dead_letters where handler = 'dlr'`)).rows[0];

    await ask();
    await waitFor(async () => (await row()).replay_error !== null, 5000, "failed replay recorded");
    expect(await row()).toMatchObject({ replayed_at: null, replay_requested_at: null, replay_lease_until: null });
    expect((await row()).replay_error).toContain("still broken");
    expect((await row()).replay_attempted_at).not.toBeNull();

    fixed = true;
    await ask();
    await waitFor(async () => (await row()).replayed_at !== null, 5000, "successful replay recorded");
    expect(await row()).toMatchObject({ replay_requested_at: null, replay_error: null, replay_lease_until: null });
    expect(got).toEqual(["bad"]);
    await stopAll();
  });

  test("a replay request another runner holds a live lease on waits; an expired lease is taken over", async () => {
    const got: string[] = [];
    const r = await startRunner([T.onDocumentWritten({ document: "dll/{id}", name: "dll" }, (e) => void got.push(e.params.id))], { install: false });
    await db.pool.query(
      `insert into docstore_trigger_dead_letters (handler, version, path, kind, attempts, error, event, replay_requested_at, replay_lease_until)
       values ('dll', 1, 'dll/x', 'created', 1, 'boom', $1, now(), now() + interval '1 hour')`,
      [JSON.stringify({ version: "1", path: "dll/x", coll_id: "dll", before_data: null, after_data: { n: 1 }, before_create_us: null, before_update_us: null, after_create_us: "1", after_update_us: "1", logged_us: "1" })]
    );
    expect(await r.replayRequested()).toEqual({ replayed: 0, failed: 0 });
    await db.pool.query(`update docstore_trigger_dead_letters set replay_lease_until = now() - interval '1 second' where handler = 'dll'`);
    await waitFor(() => got.includes("x"), 5000, "replayed after the lease expired");
    await stopAll();
  });

  test("crash (SIGKILL mid-delivery) and resume: no lost events", async () => {
    const child = spawn(process.execPath, [path.join(import.meta.dir, "crash-child.ts")], {
      env: { ...process.env, TEST_DB_URL: db.url, CRASH_ON: "d07" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", () => {});
    const exited = new Promise<string | null>((res) => (child as any).on("exit", (_code: number | null, sig: string | null) => res(sig)));
    await waitFor(() => out.includes("ready"), 15000, "child runner ready");

    for (let i = 0; i < 12; i++) await fs.doc(`crash/d${String(i).padStart(2, "0")}`).set({ i });
    expect(await exited).toBe("SIGKILL");
    // Writes while no runner is alive must be picked up too.
    for (let i = 12; i < 16; i++) await fs.doc(`crash/d${i}`).set({ i });

    const childGot = (await db.pool.query(`select doc from delivered where who = 'child' order by version`)).rows.map((r) => r.doc);
    expect(childGot).toEqual(["d00", "d01", "d02", "d03", "d04", "d05", "d06"]);

    const parentGot: string[] = [];
    const t0 = Date.now();
    await startRunner(
      [T.onDocumentWritten({ document: "crash/{id}", name: "crashy" }, (e) => void parentGot.push(e.params.id))],
      { leaseMs: 1500, batchSize: 3 }
    );
    await waitFor(() => parentGot.length >= 9, 10000, "resume after lease expiry");
    // the dead process's lease had to expire first
    expect(Date.now() - t0).toBeGreaterThan(300);
    expect(parentGot).toEqual(["d07", "d08", "d09", "d10", "d11", "d12", "d13", "d14", "d15"]);
    const all = new Set([...childGot, ...parentGot]);
    expect(all.size).toBe(16);
    await stopAll();
  }, 30000);

  test("two runners share a handler without double delivery", async () => {
    const got: string[] = [];
    const def = () => T.onDocumentCreated({ document: "pair/{id}", name: "pair" }, async (e) => void got.push(e.params.id));
    await startRunner([def()]);
    await startRunner([def()]);
    for (let i = 0; i < 20; i++) await fs.doc(`pair/p${i}`).set({ i });
    await waitFor(() => got.length >= 20, 8000, "pair events");
    await sleep(300);
    expect(got).toHaveLength(20);
    expect(new Set(got).size).toBe(20);
    await stopAll();
  });

  test("prune drops log rows every live cursor has passed", async () => {
    const r = await startRunner([T.onDocumentCreated({ document: "prune/{id}", name: "prune" }, () => {})], { logRetentionMs: 0 });
    await fs.doc("prune/a").set({ n: 1 });
    await r.drain();
    // other test handlers are stopped but their cursors are live (< 7 days); move them to the head too
    const head = Number((await db.pool.query(`select safe from docstore_rt_horizon()`)).rows[0].safe);
    await db.pool.query(`update docstore_trigger_cursors set position = $1`, [head]);
    await r.prune();
    const n = (await db.pool.query(`select count(*)::int as n from docstore_trigger_log`)).rows[0].n;
    expect(n).toBe(0);
    await stopAll();
  });
});

describe("schedules", () => {
  test("enableSchedules: false arms nothing; one runner per slot when fired", async () => {
    let runs = 0;
    const sched = () => T.onSchedule({ schedule: "* * * * *", name: "every-minute" }, () => void runs++);
    const a = await startRunner([sched()], { enableSchedules: false });
    const b = await startRunner([sched()], { enableSchedules: false });
    await sleep(200);
    expect(runs).toBe(0);
    const slot = new Date("2026-12-08T10:00:00Z");
    const results = await Promise.all([a.fireSchedule("every-minute", slot), b.fireSchedule("every-minute", slot)]);
    expect(results.sort()).toEqual(["ran", "skipped"]);
    expect(runs).toBe(1);
    expect(await a.fireSchedule("every-minute", new Date("2026-12-08T10:01:00Z"))).toBe("ran");
    expect(runs).toBe(2);
    await stopAll();
  });

  test("collectDefinitions names definitions after their export", async () => {
    const mod = {
      nightly: T.onSchedule({ schedule: "0 3 * * *" }, () => {}),
      onPost: T.onDocumentCreated({ document: "posts/{id}" }, () => {}),
      notATrigger: 42,
    };
    const defs = T.collectDefinitions(mod);
    expect(defs.map((d) => d.name).sort()).toEqual(["nightly", "onPost"]);
  });
});
