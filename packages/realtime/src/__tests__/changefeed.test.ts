import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { ChangeFeed, INSTALL_MARK, installChangeFeed } from "../changefeed";
import type { RawDoc } from "../types";
import { createTestDb, deleteDoc, sleep, waitFor, writeDoc, type TestDb } from "./helpers";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb(30);
});
afterAll(async () => {
  await db?.drop();
});

async function withFeed(opts: Partial<ConstructorParameters<typeof ChangeFeed>[0]>, fn: (feed: ChangeFeed, events: RawDoc[]) => Promise<void>) {
  const feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {}, ...opts });
  const events: RawDoc[] = [];
  feed.onChanges((evs) => events.push(...evs));
  await feed.start();
  try {
    await fn(feed, events);
  } finally {
    await feed.stop();
  }
}

function assertStrictlyIncreasing(events: RawDoc[]) {
  for (let i = 1; i < events.length; i++) {
    if (events[i].version <= events[i - 1].version) {
      throw new Error(`order broken at ${i}: ${events[i - 1].version} then ${events[i].version}`);
    }
  }
}

describe("change feed", () => {
  test("streams inserts, updates and tombstones in version order", async () => {
    await withFeed({}, async (_feed, events) => {
      const v1 = await writeDoc(db.pool, "cf1/a", { n: 1 });
      const v2 = await writeDoc(db.pool, "cf1/a", { n: 2 });
      const v3 = await deleteDoc(db.pool, "cf1/a");
      await waitFor(() => events.some((e) => e.version === v3), 3000, "tombstone");
      const mine = events.filter((e) => e.path === "cf1/a");
      // The feed reads current rows, so it may coalesce intermediate versions of one doc,
      // but the last event must be the tombstone and order must hold.
      assertStrictlyIncreasing(mine);
      expect(mine[mine.length - 1]).toMatchObject({ deleted: true, version: v3!, parent: "cf1", collId: "cf1", docId: "a" });
      expect(v1 < v2 && v2 < v3!).toBe(true);
      expect(mine[mine.length - 1].createTime.__t).toBe("ts");
    });
  });

  test("gap race: a lower version committing late is delivered before the higher one", async () => {
    await withFeed({}, async (_feed, events) => {
      const slow = await db.pool.connect();
      try {
        await slow.query("begin");
        const vSlow = await writeDoc(slow, "gap/slow", { x: 1 });
        const vFast = await writeDoc(db.pool, "gap/fast", { x: 2 });
        expect(vSlow).toBeLessThan(vFast);
        await sleep(300);
        // The fast commit must be held back while a lower version is still in flight.
        expect(events.some((e) => e.path === "gap/fast")).toBe(false);
        await slow.query("commit");
      } finally {
        slow.release();
      }
      await waitFor(() => events.some((e) => e.path === "gap/fast"), 3000, "fast write");
      const idxSlow = events.findIndex((e) => e.path === "gap/slow");
      const idxFast = events.findIndex((e) => e.path === "gap/fast");
      expect(idxSlow).toBeGreaterThanOrEqual(0);
      expect(idxSlow).toBeLessThan(idxFast);
      assertStrictlyIncreasing(events);
    });
  });

  test("a rolled-back in-flight writer does not stall the feed", async () => {
    await withFeed({}, async (_feed, events) => {
      const slow = await db.pool.connect();
      try {
        await slow.query("begin");
        await writeDoc(slow, "rb/slow", { x: 1 });
        await writeDoc(db.pool, "rb/fast", { x: 2 });
        await sleep(100);
        expect(events.some((e) => e.path === "rb/fast")).toBe(false);
        await slow.query("rollback");
      } finally {
        slow.release();
      }
      await waitFor(() => events.some((e) => e.path === "rb/fast"), 1500, "fast write after rollback");
      expect(events.some((e) => e.path === "rb/slow")).toBe(false);
    });
  });

  test("ordering and completeness under concurrent writers with slow transactions", async () => {
    await withFeed({}, async (_feed, events) => {
      const writers = 12;
      const perWriter = 80;
      const committed = new Map<string, number>();
      await Promise.all(
        Array.from({ length: writers }, async (_, w) => {
          const c = await db.pool.connect();
          try {
            for (let i = 0; i < perWriter; i++) {
              const multi = i % 5 === 0;
              if (multi) await c.query("begin");
              const n = multi ? 3 : 1;
              const vs: [string, number][] = [];
              for (let k = 0; k < n; k++) {
                const path = `conc/d${(w * 7 + i + k) % 40}`;
                vs.push([path, await writeDoc(c, path, { w, i, k })]);
              }
              if (multi) {
                await sleep(Math.random() * 15); // hold low versions open while others commit
                if (i % 10 === 0) {
                  await c.query("rollback");
                  continue;
                }
                await c.query("commit");
              }
              for (const [p, v] of vs) committed.set(p, Math.max(committed.get(p) ?? 0, v));
            }
          } finally {
            c.release();
          }
        })
      );
      const finalRows = await db.pool.query("select path, version from docstore_docs where parent = 'conc'");
      const finalByPath = new Map(finalRows.rows.map((r) => [r.path as string, Number(r.version)]));
      await waitFor(
        () => [...finalByPath].every(([p, v]) => events.some((e) => e.path === p && e.version === v)),
        5000,
        "final versions of every doc"
      );
      assertStrictlyIncreasing(events);
      for (const [p, v] of committed) expect(finalByPath.get(p)).toBe(v);
    }, );
  }, 30000);

  test("no missed updates when NOTIFY is lost (safety poll)", async () => {
    await withFeed({ pollIntervalMs: 250 }, async (feed, events) => {
      feed.ignoreNotifications = true;
      const v = await writeDoc(db.pool, "lost/a", { n: 1 });
      await waitFor(() => events.some((e) => e.version === v), 2000, "poll delivery");
      expect(feed.stats.notifications).toBe(0);
    });
  });

  test("listener reconnect catches up on writes made while it was down", async () => {
    await withFeed({ pollIntervalMs: 60000 }, async (feed, events) => {
      await writeDoc(db.pool, "rc/warm", { n: 0 });
      await waitFor(() => events.some((e) => e.path === "rc/warm"), 2000, "warm-up");
      const before = feed.stats.reconnects;
      await feed.killListener();
      const vs: number[] = [];
      for (let i = 0; i < 20; i++) vs.push(await writeDoc(db.pool, `rc/d${i}`, { i }));
      await waitFor(() => vs.every((v) => events.some((e) => e.version === v)), 4000, "catch-up after reconnect");
      expect(feed.stats.reconnects).toBeGreaterThan(before);
      assertStrictlyIncreasing(events);
    });
  });

  test("startFrom resumes from a saved position without gaps", async () => {
    let saved = 0;
    await withFeed({}, async (feed) => {
      saved = feed.watermark;
    });
    const vs: number[] = [];
    for (let i = 0; i < 5; i++) vs.push(await writeDoc(db.pool, `resume/d${i}`, { i }));
    await withFeed({ startFrom: saved, install: false }, async (_feed, events) => {
      await waitFor(() => vs.every((v) => events.some((e) => e.version === v)), 3000, "resumed events");
      expect(events[0].version).toBeGreaterThan(saved);
    });
  });

  test("writers that skip the wake-up (another writer holds the notify key) are still delivered promptly", async () => {
    // Poll far slower than the test window: only notifications and held-watermark retries can deliver.
    await withFeed({ pollIntervalMs: 60_000 }, async (_feed, events) => {
      const notifier = await db.pool.connect();
      const skipper = await db.pool.connect();
      try {
        await notifier.query("begin");
        await writeDoc(notifier, "wake/n", { x: 1 }); // takes the notify key
        await skipper.query("begin");
        const vS = await writeDoc(skipper, "wake/s", { x: 2 }); // key busy: no NOTIFY
        const notes: string[] = [];
        const listen = await db.pool.connect();
        try {
          await listen.query("listen docstore_changes");
          listen.on("notification", (m) => notes.push(String(m.payload)));
          await notifier.query("commit"); // wakes the feed; the skipper is still in flight
          await sleep(100);
          await skipper.query("commit"); // sends nothing
          await waitFor(() => events.some((e) => e.version === vS), 1000, "skipper delivered without its own notify");
          await sleep(50);
          expect(notes.some((p) => p.startsWith("wake|"))).toBe(true);
          expect(notes.filter((p) => p.endsWith(`|${vS}`))).toEqual([]);
        } finally {
          await listen.query("unlisten *").catch(() => {});
          listen.release();
        }
      } finally {
        await notifier.query("rollback").catch(() => {});
        await skipper.query("rollback").catch(() => {});
        notifier.release();
        skipper.release();
      }
    });
  });

  test("a lone writer still notifies (no poll needed)", async () => {
    await withFeed({ pollIntervalMs: 60_000 }, async (_feed, events) => {
      const v = await writeDoc(db.pool, "wake/lone", { x: 1 });
      await waitFor(() => events.some((e) => e.version === v), 1000, "lone write delivered");
    });
  });

  test("concurrent writers do not queue on the notify commit lock", async () => {
    await withFeed({}, async (_feed, events) => {
      const vs = await Promise.all(Array.from({ length: 200 }, (_, i) => writeDoc(db.pool, `wake/c${i % 20}`, { i })));
      const max = Math.max(...vs);
      await waitFor(() => events.some((e) => e.version === max), 3000, "burst delivered");
      const waits = await db.pool.query(
        "select count(*)::int as n from pg_locks where not granted and locktype = 'object' and classid = 1262"
      );
      expect(waits.rows[0].n).toBe(0);
    });
  });
});

describe("installChangeFeed", () => {
  test("a second install of the same SQL takes no lock and leaves the triggers alone", async () => {
    await installChangeFeed(db.pool);
    const oids = async () =>
      (await db.pool.query(`select t.oid::text from pg_trigger t where t.tgrelid = to_regclass('docstore_docs') and t.tgname like 'docstore_rt_%' order by 1`)).rows.map((r: any) => r.oid);
    const before = await oids();
    expect(before.length).toBe(2);
    const mark = await db.pool.query(`select obj_description(to_regprocedure('docstore_rt_fetch(bigint,integer)'), 'pg_proc') as m`);
    expect(mark.rows[0].m).toBe(INSTALL_MARK);
    // Hold a lock that conflicts with the install's DDL: a no-op install must not wait for it.
    const holder = await db.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("lock table docstore_docs in row exclusive mode");
      const t0 = Date.now();
      await installChangeFeed(db.pool);
      expect(Date.now() - t0).toBeLessThan(2000);
      await holder.query("rollback");
    } finally {
      holder.release();
    }
    expect(await oids()).toEqual(before);
    // A missing trigger is reinstalled.
    await db.pool.query("drop trigger docstore_rt_notify on docstore_docs");
    await installChangeFeed(db.pool);
    expect((await oids()).length).toBe(2);
  });
});
