// Read times of feed batches and listener snapshots (changefeed.ts "Read times"): every change delivered after a
// batch or snapshot has a later update time, also when the write comes from a transaction that started before the
// snapshot and committed after it, in another server process. Uses core's schema and write path (the update times
// come from docstore_commit_ts()) and separate OS processes as writers. Synthetic data only.
import { afterAll as _afterAll, afterEach as _afterEach, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { DocStore, ensureSchema } from "@cinderdb/core";
import { ChangeFeed, installChangeFeed } from "../changefeed";
import { SubscriptionHub, type DocSnapshotEvent } from "../subscriptions";
import { loadCoreEngine } from "../engine";
import type { RawDoc, TsJson } from "../types";
import { spawnWriter, type SlowWriter } from "../../../core/src/__tests__/fixtures/slow-writer-client";

const { afterAll, afterEach, beforeAll, describe, test } = await pgGate({
  afterAll: _afterAll,
  afterEach: _afterEach,
  beforeAll: _beforeAll,
  describe: _describe,
  test: _test,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const us = (t: TsJson) => t.s * 1_000_000 + Math.floor(t.n / 1000);

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;
let store: DocStore;
let writers: SlowWriter[] = [];
/** Every batch the feed emitted: its read time and events. */
let batches: { readUs: number; events: RawDoc[] }[] = [];
let startUs = 0;

beforeAll(async () => {
  db = await createTestDb();
  await ensureSchema(db.pool);
  await installChangeFeed(db.pool);
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, install: false, pollIntervalMs: 100, onError: () => {} });
  await feed.start();
  startUs = us(feed.readTime);
  feed.onChanges((events, _wm, readTime) => batches.push({ readUs: us(readTime), events }));
  hub = new SubscriptionHub({ feed, engine: await loadCoreEngine(), debounceMs: 5, onError: () => {} });
  store = new DocStore(db.pool);
});

afterEach(async () => {
  for (const w of writers) await w.close();
  writers = [];
});

afterAll(async () => {
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

function writer(): SlowWriter {
  const w = spawnWriter(db.url);
  writers.push(w);
  return w;
}

/** Every event of a batch has an update time after the read time of every earlier batch (and of the feed start). */
function checkBatches(): void {
  let bound = startUs;
  let checked = 0;
  for (const b of batches) {
    for (const e of b.events) {
      checked++;
      if (us(e.updateTime) <= bound) throw new Error(`${e.path} v${e.version} updated at ${us(e.updateTime)}, not after read time ${bound}`);
    }
    expect(b.readUs).toBeGreaterThanOrEqual(bound);
    bound = b.readUs;
  }
  expect(checked).toBeGreaterThan(0);
}

function listenDoc(path: string) {
  const events: DocSnapshotEvent[] = [];
  const unsub = hub.listenDoc(path, (e) => events.push(e));
  return {
    events,
    unsub,
    async until(pred: (e: DocSnapshotEvent) => boolean, ms = 5000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = events.find(pred);
        if (hit) return hit;
        await sleep(5);
      }
      throw new Error(`no matching snapshot for ${path}: ${JSON.stringify(events.map((e) => [e.version, e.doc?.data ?? null]))}`);
    },
  };
}

/** Each listener snapshot's read time is earlier than the update time of every change it gets afterwards. */
function checkSnapshots(events: DocSnapshotEvent[]): void {
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const d = events[j].doc;
      if (d) expect(us(d.updateTime)).toBeGreaterThan(us(events[i].readTime));
    }
  }
}

describe("read times vs. transactions in another process", () => {
  test("a transaction that reads first and writes after a listener attached", async () => {
    const w = writer();
    await w.send({ op: "begin" });
    await w.send({ op: "read", path: "rta/1/docs/x" });
    await sleep(20);
    const y = listenDoc("rta/1/docs/y");
    const initial = await y.until((e) => e.initial);
    expect(initial.doc).toBeNull();
    await w.send({ op: "write", ops: [{ op: "set", path: "rta/1/docs/y", data: { v: "late" } }] });
    await w.send({ op: "commit" });
    const got = await y.until((e) => e.doc?.data.v === "late");
    expect(us(got.doc!.updateTime)).toBeGreaterThan(us(initial.readTime));
    checkSnapshots(y.events);
    y.unsub();
    checkBatches();
  });

  test("a transaction whose first write is before the listener attached and whose commit is after", async () => {
    const w = writer();
    await w.send({ op: "begin" });
    await w.send({ op: "write", ops: [{ op: "set", path: "rta/2/docs/x", data: { v: "early" } }] });
    await sleep(20);
    const x = listenDoc("rta/2/docs/x");
    const y = listenDoc("rta/2/docs/y");
    const [ix, iy] = await Promise.all([x.until((e) => e.initial), y.until((e) => e.initial)]);
    expect([ix.doc, iy.doc]).toEqual([null, null]);
    await sleep(20);
    await w.send({ op: "write", ops: [{ op: "set", path: "rta/2/docs/y", data: { v: "late" } }] });
    await w.send({ op: "commit" });
    const [gx, gy] = await Promise.all([x.until((e) => !!e.doc), y.until((e) => !!e.doc)]);
    // One commit, one update time, after both snapshots.
    expect(us(gx.doc!.updateTime)).toBe(us(gy.doc!.updateTime));
    expect(us(gx.doc!.updateTime)).toBeGreaterThan(Math.max(us(ix.readTime), us(iy.readTime)));
    checkSnapshots(x.events);
    checkSnapshots(y.events);
    x.unsub();
    y.unsub();
    checkBatches();
  });

  test("a later version with an earlier update time, committed while a lower version is in flight", async () => {
    // C holds the lowest version. A fixes its commit time, then B takes a version and a later time lock, then A
    // writes (a version above B's, an update time before B's lock) and commits, then C commits. The batch C's commit
    // releases stops below B, and its read time must still be before A's update time: A's row comes after it.
    const [a, b, c] = [writer(), writer(), writer()];
    await c.send({ op: "begin" });
    await c.send({ op: "write", ops: [{ op: "set", path: "rta/3/docs/c", data: { v: "c" } }] });
    await a.send({ op: "begin" });
    await a.send({ op: "sql", text: "select docstore_commit_ts()" });
    await sleep(5);
    await b.send({ op: "begin" });
    await b.send({ op: "write", ops: [{ op: "set", path: "rta/3/docs/b", data: { v: "b" } }] });
    const ra = await a.send({ op: "write", ops: [{ op: "set", path: "rta/3/docs/a", data: { v: "a" } }] });
    await a.send({ op: "commit" });
    const rb0 = (await db.pool.query(`select version from docstore_docs where path = 'rta/3/docs/a'`)).rows[0];
    expect(Number(rb0.version)).toBe(ra.version);
    const before = batches.length;
    await c.send({ op: "commit" });
    const deadline = Date.now() + 3000;
    while (!batches.slice(before).some((x) => x.events.some((e) => e.path === "rta/3/docs/c")) && Date.now() < deadline) await sleep(5);
    const cut = batches.slice(before).find((x) => x.events.some((e) => e.path === "rta/3/docs/c"))!;
    expect(cut.events.some((e) => e.path === "rta/3/docs/a")).toBe(false);
    expect(cut.readUs).toBeLessThan(us({ __t: "ts", s: ra.results[0].updateTime.seconds, n: ra.results[0].updateTime.nanos }));
    await b.send({ op: "commit" });
    const end = Date.now() + 3000;
    while (!batches.some((x) => x.events.some((e) => e.path === "rta/3/docs/a")) && Date.now() < end) await sleep(5);
    checkBatches();
  });

  test("many writers in two processes and this one: no batch read time reaches a later change", async () => {
    const procs = [writer(), writer()];
    const listeners = Array.from({ length: 6 }, (_, i) => listenDoc(`rtm/d/docs/k${i}`));
    let stop = false;
    const local = Array.from({ length: 6 }, async (_, w) => {
      for (let i = 0; !stop; i++) {
        const k = (w + i) % 6;
        if (i % 3 === 0) {
          // Rows are locked in path order everywhere, so the writers never deadlock.
          const [lo, hi] = [k, (k + 1) % 6].sort();
          await store.runTransaction(async (tx) => {
            await tx.get(`rtm/d/docs/k${lo}`);
            await sleep(i % 2);
            tx.set(`rtm/d/docs/k${lo}`, { w: `l${w}`, i: String(i) });
            tx.set(`rtm/d/docs/k${hi}`, { w: `l${w}`, i: String(i) });
          });
        } else await store.commit([{ op: "set", path: `rtm/d/docs/k${k}`, data: { w: `l${w}`, i: String(i) } }]);
      }
    });
    const remote = procs.map(async (p, w) => {
      for (let i = 0; !stop; i++) {
        const [lo, hi] = [(w * 3 + i) % 6, (w * 3 + i + 2) % 6].sort();
        await p.send({ op: "begin" });
        if (i % 2) await p.send({ op: "write", ops: [{ op: "set", path: `rtm/d/docs/k${lo}`, data: { w: `p${w}`, i: String(i) } }] });
        else await p.send({ op: "read", path: `rtm/d/docs/k${lo}` });
        await sleep(3);
        await p.send({ op: "write", ops: [{ op: "set", path: `rtm/d/docs/k${hi}`, data: { w: `p${w}`, i: String(i) } }] });
        await sleep(i % 3);
        await p.send({ op: "commit" });
      }
    });
    await sleep(3000);
    stop = true;
    await Promise.all([...local, ...remote]);
    await sleep(300);
    // Per document, update times increase with the version (commit order).
    const byPath = new Map<string, RawDoc[]>();
    for (const b of batches) for (const e of b.events) if (e.path.startsWith("rtm/")) byPath.set(e.path, [...(byPath.get(e.path) ?? []), e]);
    let n = 0;
    for (const evs of byPath.values()) {
      for (let i = 1; i < evs.length; i++) {
        expect(evs[i].version).toBeGreaterThan(evs[i - 1].version);
        expect(us(evs[i].updateTime)).toBeGreaterThan(us(evs[i - 1].updateTime));
        n++;
      }
    }
    expect(n).toBeGreaterThan(100);
    for (const l of listeners) {
      checkSnapshots(l.events);
      l.unsub();
    }
    checkBatches();
  }, 20_000);
});
