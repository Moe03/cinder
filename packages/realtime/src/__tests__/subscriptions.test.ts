import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { ChangeFeed } from "../changefeed";
import { SubscriptionHub, type DocSnapshotEvent, type QuerySnapshotEvent } from "../subscriptions";
import { onDocumentSnapshot, onQuerySnapshot, setDefaultRealtimeHub } from "../admin-onsnapshot";
import type { QuerySpec } from "../types";
import { applyChanges, createTestDb, deleteDoc, fallbackEngine, sleep, waitFor, writeDoc, type TestDb } from "./helpers";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;

beforeAll(async () => {
  db = await createTestDb(30);
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine: fallbackEngine, debounceMs: 50 });
});
afterAll(async () => {
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

const q = (parent: string, extra: Partial<QuerySpec> = {}): QuerySpec => ({ parent, where: [], orderBy: [], ...extra });

/** Collects snapshots and checks that replaying changes reproduces each snapshot's docs. */
function track(spec: QuerySpec) {
  const snaps: QuerySnapshotEvent[] = [];
  let paths: string[] = [];
  const errors: unknown[] = [];
  const unsub = hub.listenQuery(
    spec,
    (s) => {
      paths = applyChanges(s.initial ? [] : paths, s.changes);
      expect(paths).toEqual(s.docs.map((d) => d.path));
      snaps.push(s);
    },
    (e) => errors.push(e)
  );
  return {
    snaps,
    errors,
    unsub,
    get paths() {
      return paths;
    },
  };
}

async function sqlTruth(spec: QuerySpec): Promise<string[]> {
  return (await fallbackEngine.runQuery!(db.pool, spec)).map((d) => d.path);
}

describe("doc listeners", () => {
  test("initial missing, then added, modified, removed", async () => {
    const seen: DocSnapshotEvent[] = [];
    const unsub = hub.listenDoc("users/u1", (s) => seen.push(s));
    await waitFor(() => seen.length === 1, 3000, "initial");
    expect(seen[0]).toMatchObject({ initial: true, doc: null });
    await writeDoc(db.pool, "users/u1", { name: "a" });
    await waitFor(() => seen.length === 2, 3000, "added");
    await writeDoc(db.pool, "users/u1", { name: "b" });
    await waitFor(() => seen.length === 3, 3000, "modified");
    await deleteDoc(db.pool, "users/u1");
    await waitFor(() => seen.length === 4, 3000, "removed");
    expect(seen.map((s) => s.type)).toEqual([undefined, "added", "modified", "removed"]);
    expect(seen[2].doc?.data).toEqual({ name: "b" });
    expect(seen[3].doc).toBeNull();
    unsub();
    await writeDoc(db.pool, "users/u1", { name: "c" });
    await sleep(150);
    expect(seen.length).toBe(4);
  });

  test("initial snapshot of an existing doc, no duplicate for writes already in it", async () => {
    await writeDoc(db.pool, "users/u2", { n: 1 });
    const seen: DocSnapshotEvent[] = [];
    const unsub = hub.listenDoc("users/u2", (s) => seen.push(s));
    await waitFor(() => seen.length >= 1, 3000, "initial");
    await sleep(200);
    expect(seen.length).toBe(1);
    expect(seen[0].doc?.data).toEqual({ n: 1 });
    unsub();
  });
});

describe("query listeners (in memory)", () => {
  test("where + orderBy: adds, moves, leaves, deletes with valid indices", async () => {
    const spec = q("items", { where: [{ field: "kind", op: "==", value: "a" }], orderBy: [{ field: "score", dir: "asc" }] });
    for (let i = 0; i < 5; i++) await writeDoc(db.pool, `items/i${i}`, { kind: "a", score: i * 10 });
    await writeDoc(db.pool, "items/other", { kind: "b", score: 1 });
    const t = track(spec);
    await waitFor(() => t.snaps.length === 1, 3000, "initial");
    expect(t.paths).toEqual(["items/i0", "items/i1", "items/i2", "items/i3", "items/i4"]);
    expect(t.snaps[0].changes.every((c) => c.type === "added")).toBe(true);

    await writeDoc(db.pool, "items/i0", { kind: "a", score: 99 }); // moves to the end
    await writeDoc(db.pool, "items/other", { kind: "a", score: 15 }); // enters
    await writeDoc(db.pool, "items/i2", { kind: "b", score: 20 }); // leaves
    await deleteDoc(db.pool, "items/i3"); // deleted
    const truth = await sqlTruth(spec);
    await waitFor(() => JSON.stringify(t.paths) === JSON.stringify(truth), 3000, "converged");
    const types = t.snaps.slice(1).flatMap((s) => s.changes.map((c) => c.type));
    expect(types).toContain("removed");
    expect(types).toContain("added");
    expect(types).toContain("modified");
    expect(t.errors).toEqual([]);
    t.unsub();
  });

  test("changes inside one snapshot are ordered removed, added, modified", async () => {
    const spec = q("ord", { orderBy: [{ field: "n", dir: "asc" }] });
    await writeDoc(db.pool, "ord/a", { n: 1 });
    await writeDoc(db.pool, "ord/b", { n: 2 });
    const t = track(spec);
    await waitFor(() => t.snaps.length === 1, 3000, "initial");
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      await writeDoc(c, "ord/b", { n: 0 });
      await writeDoc(c, "ord/c", { n: 3 });
      await deleteDoc(c, "ord/a");
      await c.query("commit");
    } finally {
      c.release();
    }
    await waitFor(() => t.paths.join() === "ord/b,ord/c", 3000, "batch applied");
    const last = t.snaps[t.snaps.length - 1];
    expect(last.changes.map((x) => x.type)).toEqual(["removed", "added", "modified"]);
    t.unsub();
  });

  test("collection group queries", async () => {
    const spec: QuerySpec = { parent: "", collectionId: "msgs", allDescendants: true, where: [], orderBy: [{ field: "t", dir: "asc" }] };
    await writeDoc(db.pool, "rooms/r1/msgs/m1", { t: 1 });
    const t = track(spec);
    await waitFor(() => t.snaps.length === 1, 3000, "initial");
    await writeDoc(db.pool, "rooms/r2/msgs/m2", { t: 2 });
    await writeDoc(db.pool, "rooms/r2/other/x", { t: 0 });
    await waitFor(() => t.paths.length === 2, 3000, "group add");
    expect(t.paths).toEqual(["rooms/r1/msgs/m1", "rooms/r2/msgs/m2"]);
    t.unsub();
  });

  test("subscribing during heavy writes: no gaps, no duplicates, converges to SQL", async () => {
    const spec = q("busy", { where: [{ field: "on", op: "==", value: true }], orderBy: [{ field: "v", dir: "desc" }] });
    let stop = false;
    const writers = Array.from({ length: 6 }, async (_, w) => {
      let i = 0;
      while (!stop) {
        const id = `busy/d${(w * 13 + i) % 30}`;
        if (i % 9 === 0) await deleteDoc(db.pool, id);
        else await writeDoc(db.pool, id, { on: i % 3 !== 0, v: (i * 7 + w) % 50 });
        i++;
      }
    });
    await sleep(50);
    const t = track(spec);
    await sleep(500);
    stop = true;
    await Promise.all(writers);
    const truth = await sqlTruth(spec);
    await waitFor(() => JSON.stringify(t.paths) === JSON.stringify(truth), 4000, "converged");
    expect(t.errors).toEqual([]);
    t.unsub();
  }, 15000);
});

describe("snapshot versions are resume cursors", () => {
  // The gateway replays a reconnecting client's missed snapshots by version (> the last one it saw), so a
  // listener's snapshot versions must only grow. A writer can take a version and commit after a higher one.
  test("a writer committing out of version order still gets a higher snapshot version than the initial one", async () => {
    const spec = q("ooo", { orderBy: [{ field: "n", dir: "asc" }] });
    await writeDoc(db.pool, "ooo/seed", { n: 0 });
    const c = await db.pool.connect();
    let open = true;
    try {
      await c.query("begin");
      const va = await writeDoc(c, "ooo/a", { n: 1 }); // in flight
      const vb = await writeDoc(db.pool, "ooo/b", { n: 2 }); // committed first, higher version
      expect(vb).toBeGreaterThan(va);
      const first = track(spec);
      await waitFor(() => first.snaps.length === 1, 3000, "initial");
      expect(first.paths).toEqual(["ooo/seed", "ooo/b"]);
      // A second listener on the same query joins the running view.
      const second = track(spec);
      await waitFor(() => second.snaps.length === 1, 3000, "second initial");
      expect(second.paths).toEqual(["ooo/seed", "ooo/b"]);
      await c.query("commit");
      open = false;
      for (const t of [first, second]) {
        await waitFor(() => t.paths.join() === "ooo/seed,ooo/a,ooo/b", 3000, "a arrives");
        for (let i = 1; i < t.snaps.length; i++) expect(t.snaps[i].version).toBeGreaterThan(t.snaps[i - 1].version);
        expect(t.snaps[0].version).toBeLessThan(va);
        expect(t.errors).toEqual([]);
        t.unsub();
      }
    } finally {
      if (open) await c.query("rollback").catch(() => {});
      c.release();
    }
  });
});

describe("windowed query listeners (re-run + diff)", () => {
  test("orderBy + limit keeps the top-N window right", async () => {
    const spec = q("lb", { orderBy: [{ field: "score", dir: "desc" }], limit: 3 });
    for (let i = 0; i < 6; i++) await writeDoc(db.pool, `lb/p${i}`, { score: i });
    const t = track(spec);
    await waitFor(() => t.snaps.length === 1, 3000, "initial");
    expect(t.paths).toEqual(["lb/p5", "lb/p4", "lb/p3"]);
    await writeDoc(db.pool, "lb/p0", { score: 100 }); // jumps in at the top
    await waitFor(() => t.paths[0] === "lb/p0", 3000, "p0 on top");
    expect(t.paths).toEqual(["lb/p0", "lb/p5", "lb/p4"]);
    await deleteDoc(db.pool, "lb/p5"); // p3 comes back
    await waitFor(() => t.paths.join() === "lb/p0,lb/p4,lb/p3", 3000, "after delete");
    await writeDoc(db.pool, "lb/p1", { score: 1 }); // outside the window: no snapshot
    const n = t.snaps.length;
    await sleep(250);
    expect(t.snaps.length).toBe(n);
    t.unsub();
  });

  test("limitToLast returns the last N in query order", async () => {
    const spec = q("ltl", { orderBy: [{ field: "n", dir: "asc" }], limitToLast: 2 });
    for (let i = 0; i < 4; i++) await writeDoc(db.pool, `ltl/x${i}`, { n: i });
    const t = track(spec);
    await waitFor(() => t.snaps.length === 1, 3000, "initial");
    expect(t.paths).toEqual(["ltl/x2", "ltl/x3"]);
    await writeDoc(db.pool, "ltl/x9", { n: 9 });
    await waitFor(() => t.paths.join() === "ltl/x3,ltl/x9", 3000, "new last");
    t.unsub();
  });

  test("bursts are throttled into few re-runs and still converge", async () => {
    const spec = q("burst", { orderBy: [{ field: "n", dir: "asc" }], limit: 5 });
    const t = track(spec);
    await waitFor(() => t.snaps.length === 1, 3000, "initial");
    await Promise.all(Array.from({ length: 60 }, (_, i) => writeDoc(db.pool, `burst/b${i}`, { n: (i * 37) % 60 })));
    const truth = await sqlTruth(spec);
    await waitFor(() => JSON.stringify(t.paths) === JSON.stringify(truth), 3000, "converged");
    expect(t.snaps.length).toBeLessThan(20);
    t.unsub();
  });
});

describe("admin onSnapshot", () => {
  test("document and query onSnapshot behave like firebase-admin", async () => {
    setDefaultRealtimeHub(hub);
    const docSnaps: any[] = [];
    let syncCall = true;
    let calledSync = false;
    const unsubDoc = onDocumentSnapshot({ path: "adm/d1" }, (s) => {
      if (syncCall) calledSync = true;
      docSnaps.push(s);
    });
    syncCall = false;
    const qSnaps: any[] = [];
    const unsubQ = onQuerySnapshot({ _spec: q("adm") }, (s) => qSnaps.push(s));
    await waitFor(() => docSnaps.length === 1 && qSnaps.length === 1, 3000, "initial snapshots");
    expect(calledSync).toBe(false);
    expect(docSnaps[0].exists).toBe(false);
    expect(qSnaps[0].empty).toBe(true);
    await writeDoc(db.pool, "adm/d1", { a: 1 });
    await waitFor(() => docSnaps.length === 2 && qSnaps.length === 2, 3000, "update");
    expect(docSnaps[1].exists).toBe(true);
    expect(docSnaps[1].data()).toEqual({ a: 1 });
    expect(qSnaps[1].docChanges().map((c: any) => [c.type, c.oldIndex, c.newIndex])).toEqual([["added", -1, 0]]);
    unsubDoc();
    unsubQ();
    unsubQ();
    await writeDoc(db.pool, "adm/d1", { a: 2 });
    await sleep(150);
    expect(docSnaps.length).toBe(2);
  });

  test("errors stop the listener and reach onError once", async () => {
    const errs: Error[] = [];
    const bad = { _spec: q("adm") };
    const throwing = { ...fallbackEngine, runQuery: async () => Promise.reject(Object.assign(new Error("boom"), { code: "internal" })) };
    const hub2 = new SubscriptionHub({ feed, engine: throwing, onError: () => {} });
    setDefaultRealtimeHub(hub2);
    onQuerySnapshot(bad, () => {}, (e) => errs.push(e));
    await waitFor(() => errs.length === 1, 3000, "error");
    await sleep(100);
    expect(errs.length).toBe(1);
    expect(errs[0].message).toBe("boom");
    hub2.close();
    setDefaultRealtimeHub(hub);
  });
});
