import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, DocstoreError, FieldTransform, Timestamp } from "..";
import { MAX_DOCUMENT_BYTES } from "../store";
import { createTestDb, type TestDb, pgGate } from "../testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let store: DocStore;

const inc = (n: number) => new FieldTransform("increment", n);
const del = () => new FieldTransform("delete");
const ts = () => new FieldTransform("serverTimestamp");
const union = (...v: unknown[]) => new FieldTransform("arrayUnion", v);
const remove = (...v: unknown[]) => new FieldTransform("arrayRemove", v);

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
  await store.ensureSchema(); // idempotent
});

afterAll(async () => {
  await db.drop();
});

async function data(path: string) {
  return (await store.get(path))?.data ?? null;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof DocstoreError) return e.code;
    throw e;
  }
}

describe("crud", () => {
  test("set / get / overwrite / delete tombstone", async () => {
    const r1 = await store.set("c/a", { x: 1, y: { z: 2 } });
    expect(r1.version).toBeGreaterThan(0);
    const doc = await store.get("c/a");
    expect(doc!.data).toEqual({ x: 1, y: { z: 2 } });
    expect(doc!.createTime).toEqual(doc!.updateTime);
    await store.set("c/a", { w: true });
    const doc2 = await store.get("c/a");
    expect(doc2!.data).toEqual({ w: true });
    expect(doc2!.version).toBeGreaterThan(doc!.version);
    expect(doc2!.createTime).toEqual(doc!.createTime);
    await store.delete("c/a");
    expect(await store.get("c/a")).toBeNull();
    const row = (await db.pool.query(`select deleted, data, version from docstore_docs where path = 'c/a'`)).rows[0];
    expect(row.deleted).toBe(true);
    expect(row.data).toEqual({});
    expect(Number(row.version)).toBeGreaterThan(doc2!.version);
    // re-create reuses the row with a fresh create_time
    await store.set("c/a", { again: 1 });
    const doc3 = await store.get("c/a");
    expect(doc3!.data).toEqual({ again: 1 });
    expect(doc3!.createTime.seconds * 1e9 + doc3!.createTime.nanos).toBeGreaterThan(doc!.createTime.seconds * 1e9 + doc!.createTime.nanos);
  });

  test("wire writes reject a non-canonical U+0001 key (it would read back as the protected plain name)", async () => {
    for (const data of [{ "\u0001isAdmin": true }, { internal: { "\u0001tier": "x" } }]) {
      expect(await code(store.set("c/esc", data))).toBe("invalid-argument");
      expect(await code(store.set("c/esc", data, { merge: true }))).toBe("invalid-argument");
    }
    // The canonical escape of a key that starts with U+0001 still round-trips.
    await store.set("c/esc", { "\u0001\u0001\u0001x": 1 });
    expect((await store.get("c/esc"))?.data).toEqual({ "\u0001\u0001\u0001x": 1 });
  });

  test("delete of a missing doc succeeds; with exists precondition fails", async () => {
    expect(await code(store.delete("c/nope"))).toBe("ok");
    expect(await code(store.delete("c/nope", { exists: true }))).toBe("not-found");
  });

  test("create fails when the doc exists, works after delete", async () => {
    await store.create("c/cr", { a: 1 });
    expect(await code(store.create("c/cr", { a: 2 }))).toBe("already-exists");
    await store.delete("c/cr");
    await store.create("c/cr", { a: 3 });
    expect(await data("c/cr")).toEqual({ a: 3 });
  });

  test("update: dotted keys, not-found, nested replace", async () => {
    expect(await code(store.update("c/missing", { a: 1 }))).toBe("not-found");
    await store.set("c/u", { a: { b: 1, c: 2 }, keep: true });
    await store.update("c/u", { "a.b": 10, "x.y.z": "new" });
    expect(await data("c/u")).toEqual({ a: { b: 10, c: 2 }, keep: true, x: { y: { z: "new" } } });
    await store.update("c/u", { a: { only: 1 } });
    expect(await data("c/u")).toEqual({ a: { only: 1 }, keep: true, x: { y: { z: "new" } } });
    await store.update("c/u", { "`we.ird`": 1, keep: del() });
    expect(await data("c/u")).toEqual({ a: { only: 1 }, x: { y: { z: "new" } }, "we.ird": 1 });
    expect(await code(store.update("c/u", {}))).toBe("invalid-argument");
    expect(await code(store.update("c/u", { a: 1, "a.b": 2 }))).toBe("invalid-argument");
    await store.delete("c/u");
    expect(await code(store.update("c/u", { a: 1 }))).toBe("not-found");
  });

  test("update with lastUpdateTime precondition", async () => {
    await store.set("c/pre", { a: 1 });
    const d = await store.get("c/pre");
    await store.update("c/pre", { a: 2 }, { lastUpdateTime: d!.updateTime });
    expect(await code(store.update("c/pre", { a: 3 }, { lastUpdateTime: d!.updateTime }))).toBe("failed-precondition");
  });
});

describe("merge", () => {
  test("merge: true merges leaves, replaces arrays, empty map replaces", async () => {
    await store.set("m/a", { a: { b: 1, c: 2 }, arr: [1, 2], keep: 1, e: { x: 1 } });
    await store.set("m/a", { a: { b: 9 }, arr: [3], e: {} }, { merge: true });
    expect(await data("m/a")).toEqual({ a: { b: 9, c: 2 }, arr: [3], keep: 1, e: {} });
  });

  test("merge on a missing doc creates it", async () => {
    await store.set("m/new", { a: { b: 1 } }, { merge: true });
    expect(await data("m/new")).toEqual({ a: { b: 1 } });
  });

  test("merge delete of a missing nested field does not create the parent map", async () => {
    await store.set("m/d1", { a: { b: del() }, x: 1 }, { merge: true });
    expect(await data("m/d1")).toEqual({ x: 1 });
    await store.set("m/d1", { a: { b: 1, c: 2 } }, { merge: true });
    await store.set("m/d1", { a: { b: del() } }, { merge: true });
    expect(await data("m/d1")).toEqual({ x: 1, a: { c: 2 } });
  });

  test("mergeFields only writes the listed fields", async () => {
    await store.set("m/f", { a: 1, b: 1, n: { x: 1, y: 1 } });
    await store.set("m/f", { a: 2, b: 2, n: { x: 2, y: 2 } }, { mergeFields: ["a", "n.x"] });
    expect(await data("m/f")).toEqual({ a: 2, b: 1, n: { x: 2, y: 1 } });
    expect(await code(store.set("m/f", { a: 1 }, { mergeFields: ["zz"] }))).toBe("invalid-argument");
  });

  test("delete transform outside merge is rejected", async () => {
    expect(await code(store.set("m/bad", { a: del() }))).toBe("invalid-argument");
    expect(await code(store.update("m/f", { n: { x: del() } }))).toBe("invalid-argument");
    expect(await code(store.set("m/bad", { a: [inc(1)] }))).toBe("invalid-argument");
  });
});

describe("transforms", () => {
  test("increment ints exactly, doubles as float64, non-numbers replaced", async () => {
    await store.set("t/i", { n: 1, f: 0.1, s: "x" });
    await store.update("t/i", { n: inc(2), f: inc(0.2), s: inc(5), missing: inc(7), "deep.k": inc(1) });
    expect(await data("t/i")).toEqual({ n: 3, f: 0.1 + 0.2, s: 5, missing: 7, deep: { k: 1 } });
    await store.update("t/i", { n: inc(-10) });
    expect((await data("t/i"))!.n).toBe(-7);
  });

  test("arrayUnion dedups with Firestore equality, arrayRemove removes all copies", async () => {
    await store.set("t/a", { arr: [1, "a", { k: 1 }, 1] });
    await store.update("t/a", { arr: union(1.0, "b", { k: 1 }, "b", { k: 2 }) });
    expect((await data("t/a"))!.arr).toEqual([1, "a", { k: 1 }, 1, "b", { k: 2 }]);
    await store.update("t/a", { arr: remove(1, { k: 1 }) });
    expect((await data("t/a"))!.arr).toEqual(["a", "b", { k: 2 }]);
    await store.update("t/a", { notArr: remove(1), newArr: union(5) });
    const d = (await data("t/a"))!;
    expect(d.notArr).toEqual([]);
    expect(d.newArr).toEqual([5]);
  });

  test("serverTimestamp equals the commit's update time", async () => {
    await store.set("t/ts", { at: ts(), nested: { at: ts() } });
    const d = await store.get("t/ts");
    const at = d!.data.at as any;
    expect(at.__t).toBe("ts");
    expect({ seconds: at.s, nanos: at.n }).toEqual(d!.updateTime);
    expect((d!.data.nested as any).at).toEqual(at);
    const now = Date.now() / 1000;
    expect(Math.abs(at.s - now)).toBeLessThan(60);
  });

  test("wire transforms ({__fv}) and tagged values via commitWireOps", async () => {
    const res = await store.commitWireOps([
      { op: "set", path: "t/w", data: { n: 1, t: { __t: "ts", s: 5, n: 0 }, arr: [1] } },
      { op: "update", path: "t/w", data: { n: { __fv: "increment", v: 4 }, arr: { __fv: "arrayUnion", v: [2] }, when: { __fv: "serverTimestamp" } } },
      { op: "set", path: "t/w", data: { gone: 1 }, merge: true },
      { op: "update", path: "t/w", data: { gone: { __fv: "delete" } } },
    ]);
    expect(res.version).toBeGreaterThan(0);
    const d = (await data("t/w"))!;
    expect(d.n).toBe(5);
    expect(d.arr).toEqual([1, 2]);
    expect(d.t).toEqual({ __t: "ts", s: 5, n: 0 });
    expect((d.when as any).__t).toBe("ts");
    expect("gone" in d).toBe(false);
  });

  test("concurrent increments without a transaction are not lost", async () => {
    await store.set("t/counter", { n: 0 });
    await Promise.all(Array.from({ length: 25 }, () => store.update("t/counter", { n: inc(1) })));
    expect((await data("t/counter"))!.n).toBe(25);
  });

  test("vectors are stored as tagged values", async () => {
    await store.set("t/v", { e: { __t: "vec", v: [0.1, 0.2] } });
    expect((await data("t/v"))!.e).toEqual({ __t: "vec", v: [0.1, 0.2] });
  });
});

describe("batch", () => {
  test("all ops commit atomically and share one commit time", async () => {
    await store.set("b/upd", { n: 1 });
    const r = await store.commit([
      { op: "set", path: "b/s1", data: { a: 1 } },
      { op: "update", path: "b/upd", data: { n: inc(5) } },
      { op: "create", path: "b/cr", data: { c: true } },
      { op: "delete", path: "b/nothing" },
    ]);
    expect(r.results).toHaveLength(4);
    const times = new Set(r.results.map((x) => `${x.updateTime.seconds}.${x.updateTime.nanos}`));
    expect(times.size).toBe(1);
    expect(await data("b/upd")).toEqual({ n: 6 });
  });

  test("a failing op rolls back the whole batch", async () => {
    await store.set("b/exists", { n: 1 });
    expect(
      await code(
        store.commit([
          { op: "set", path: "b/new1", data: { a: 1 } },
          { op: "update", path: "b/exists", data: { n: 2 } },
          { op: "create", path: "b/exists", data: { x: 1 } },
        ])
      )
    ).toBe("already-exists");
    expect(await store.get("b/new1")).toBeNull();
    expect(await data("b/exists")).toEqual({ n: 1 });
  });

  test("same doc written several times in one batch applies in order", async () => {
    await store.commit([
      { op: "set", path: "b/x", data: { a: 1, b: 1 } },
      { op: "update", path: "b/x", data: { b: 2, n: inc(1) } },
      { op: "set", path: "b/x", data: { c: 3 }, merge: true },
    ]);
    expect(await data("b/x")).toEqual({ a: 1, b: 2, n: 1, c: 3 });
  });

  test("empty commit", async () => {
    const r = await store.commit([]);
    expect(r.results).toEqual([]);
  });
});

describe("transactions", () => {
  test("concurrent read-modify-write transactions serialise", async () => {
    await store.set("x/ctr", { n: 0 });
    await Promise.all(
      Array.from({ length: 8 }, () =>
        store.runTransaction(async (tx) => {
          const d = await tx.get("x/ctr");
          tx.set("x/ctr", { n: (d!.data.n as number) + 1 });
        })
      )
    );
    expect(await data("x/ctr")).toEqual({ n: 8 });
  });

  test("concurrent create-if-missing on a missing doc does not lose writes", async () => {
    await Promise.all(
      Array.from({ length: 6 }, () =>
        store.runTransaction(async (tx) => {
          const d = await tx.get("x/lazy");
          if (!d) tx.set("x/lazy", { n: 1 });
          else tx.update("x/lazy", { n: (d.data.n as number) + 1 });
        })
      )
    );
    expect(await data("x/lazy")).toEqual({ n: 6 });
  });

  test("reads after writes are rejected", async () => {
    const c = await code(
      store.runTransaction(async (tx) => {
        tx.set("x/rw", { a: 1 });
        await tx.get("x/rw");
      })
    );
    expect(c).toBe("invalid-argument");
    expect(await store.get("x/rw")).toBeNull();
  });

  test("errors roll back buffered writes and are rethrown", async () => {
    await expect(
      store.runTransaction(async (tx) => {
        tx.set("x/rb", { a: 1 });
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(await store.get("x/rb")).toBeNull();
    expect(await code(store.runTransaction(async (tx) => void tx.update("x/missing", { a: 1 })))).toBe("not-found");
  });

  test("queries, getAll and count inside a transaction; value is returned", async () => {
    await store.commit([
      { op: "set", path: "q/1", data: { n: 1 } },
      { op: "set", path: "q/2", data: { n: 2 } },
    ]);
    const out = await store.runTransaction(async (tx) => {
      const rows = await tx.query({ parent: "q", where: [{ field: "n", op: ">", value: 0 }], orderBy: [] });
      const [a, missing] = await tx.getAll(["q/1", "q/none"]);
      const n = await tx.count({ parent: "q", where: [], orderBy: [] });
      tx.update("q/1", { n: inc(10) });
      return { ids: rows.map((r) => r.path), a: a!.data.n, missing, n };
    });
    expect(out).toEqual({ ids: ["q/1", "q/2"], a: 1, missing: null, n: 2 });
    expect(await data("q/1")).toEqual({ n: 11 });
  });

  test("read-only transactions refuse writes", async () => {
    expect(await code(store.runTransaction(async (tx) => void tx.set("x/ro", { a: 1 }), { readOnly: true }))).toBe("invalid-argument");
    const v = await store.runTransaction(async (tx) => (await tx.get("q/2"))!.data.n, { readOnly: true });
    expect(v).toBe(2);
  });

  test("serialization failures are retried", async () => {
    let attempts = 0;
    const v = await store.runTransaction(async () => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      return "done";
    });
    expect(v).toBe("done");
    expect(attempts).toBe(3);
    attempts = 0;
    const c = await code(
      store.runTransaction(
        async () => {
          attempts++;
          throw Object.assign(new Error("deadlock"), { code: "40P01" });
        },
        { maxAttempts: 2 }
      )
    );
    expect(c).toBe("aborted");
    expect(attempts).toBe(2);
  });
});

describe("listing", () => {
  test("listCollectionIds and listDocumentIds include missing parents", async () => {
    await store.commit([
      { op: "set", path: "l/a", data: {} },
      { op: "set", path: "l/a/s1/x", data: {} },
      { op: "set", path: "l/a/s2/y/deeper/z", data: {} },
      { op: "set", path: "l/ghost/sub/q", data: {} },
    ]);
    expect(await store.listCollectionIds("l/a")).toEqual(["s1", "s2"]);
    expect(await store.listDocumentIds("l")).toEqual(["a", "ghost"]);
    expect(await store.listCollectionIds("")).toContain("l");
  });
});

describe("no-op writes", () => {
  test("writing identical data keeps version and update time", async () => {
    await store.set("np/a", { n: 1, m: { a: 1 } });
    const before = await store.get("np/a");
    const r1 = await store.set("np/a", { n: 1, m: { a: 1 } });
    const r2 = await store.set("np/a", { m: { a: 1 } }, { merge: true });
    const r3 = await store.update("np/a", { n: 1 });
    expect([r1.version, r2.version, r3.version]).toEqual([0, 0, 0]);
    const after = await store.get("np/a");
    expect(after!.version).toBe(before!.version);
    expect(after!.updateTime).toEqual(before!.updateTime);
    await store.update("np/a", { n: 2 });
    expect((await store.get("np/a"))!.version).toBeGreaterThan(before!.version);
    expect(await code(store.set("np/b", { "": 1 }))).toBe("invalid-argument");
    expect(await code(store.set("np/b", { a: new FieldTransform("arrayUnion", [[1]]) }))).toBe("invalid-argument");
  });
});

describe("server-side validation", () => {
  test("reserved ids and field names, document size", async () => {
    expect(await code(store.set("v/__id__", { a: 1 }))).toBe("invalid-argument");
    expect(await code(store.set("v/..", { a: 1 }))).toBe("invalid-argument");
    expect(await code(store.set("v/ok", { __x__: 1 }))).toBe("invalid-argument");
    expect(await code(store.set("v/ok", { a: { __x__: 1 } }))).toBe("invalid-argument");
    expect(await code(store.update("v/ok", { "a.__x__": 1 }))).toBe("invalid-argument");
    const err = await store.set("v/big", { s: "x".repeat(MAX_DOCUMENT_BYTES) }).catch((e) => e);
    expect(err).toBeInstanceOf(DocstoreError);
    expect(err.serverSide).toBe(true);
    expect(await store.get("v/big")).toBeNull();
    await store.set("v/almost", { s: "x".repeat(MAX_DOCUMENT_BYTES - 1000) });
    // Past Firestore's 1 MiB cap: long transcripts must still save.
    await store.set("v/transcript", { s: "x".repeat(1_200_000) });
  });

  test("in never matches null; limit 0 means no limit", async () => {
    await store.commit([
      { op: "set", path: "nl/a", data: { f: null } },
      { op: "set", path: "nl/b", data: { f: 1 } },
    ]);
    const ids = async (spec: any) => (await store.query({ parent: "nl", where: [], orderBy: [], ...spec })).map((d) => d.path);
    expect(await ids({ where: [{ field: "f", op: "in", value: [null] }] })).toEqual([]);
    expect(await ids({ where: [{ field: "f", op: "in", value: [null, 1] }] })).toEqual(["nl/b"]);
    expect(await ids({ limit: 0 })).toEqual(["nl/a", "nl/b"]);
  });
});

describe("timestamps", () => {
  test("Timestamp API", () => {
    const t = Timestamp.fromMillis(1500.5);
    expect(t.seconds).toBe(1);
    expect(t.nanoseconds).toBe(500500000);
    expect(t.toMillis()).toBe(1500);
    expect(Timestamp.fromDate(new Date(2000)).isEqual(new Timestamp(2, 0))).toBe(true);
    expect(new Timestamp(1, 0) < new Timestamp(2, 0)).toBe(true);
    expect(new Timestamp(-1, 5).valueOf()).toBe("062135596799.000000005");
    expect(JSON.parse(JSON.stringify(new Timestamp(3, 4)))).toEqual({ _seconds: 3, _nanoseconds: 4 });
    expect(() => new Timestamp(1, 1e9)).toThrow();
  });
});

describe("expectVersions (documents a commit depends on)", () => {
  test("unchanged dependencies commit, a changed or created one aborts", async () => {
    await store.set("ev/team", { members: ["alice"] });
    const team = await store.get("ev/team");
    await store.commit([{ op: "set", path: "ev/note1", data: { t: 1 } }], { expectVersions: { "ev/team": team!.version, "ev/missing": 0 } });
    expect(await data("ev/note1")).toEqual({ t: 1 });
    await store.set("ev/team", { members: [] });
    expect(await code(store.commit([{ op: "set", path: "ev/note2", data: { t: 2 } }], { expectVersions: { "ev/team": team!.version } }))).toBe("aborted");
    expect(await store.get("ev/note2")).toBeNull();
    await store.set("ev/missing", { now: "exists" });
    expect(await code(store.commit([{ op: "set", path: "ev/note3", data: { t: 3 } }], { expectVersions: { "ev/missing": 0 } }))).toBe("aborted");
    // A written path is compared too, and must agree with the op's own ifVersion.
    const n1 = await store.get("ev/note1");
    await store.commit([{ op: "update", path: "ev/note1", data: { t: 4 } }], { expectVersions: { "ev/note1": n1!.version } });
    expect(await code(store.commit([{ op: "update", path: "ev/note1", data: { t: 5 } }], { expectVersions: { "ev/note1": n1!.version } }))).toBe("aborted");
    expect(await code(store.commit([{ op: "update", path: "ev/note1", data: { t: 5 }, ifVersion: 1 }], { expectVersions: { "ev/note1": 2 } }))).toBe("aborted");
    // Read-only dependencies that are missing are not materialised as rows.
    const r = await db.pool.query("select count(*)::int as n from docstore_docs where path = 'ev/never'");
    await store.commit([{ op: "set", path: "ev/note6", data: {} }], { expectVersions: { "ev/never": 0 } });
    expect((await db.pool.query("select count(*)::int as n from docstore_docs where path = 'ev/never'")).rows[0].n).toBe(r.rows[0].n);
  });
});

describe("SQL literals", () => {
  test("a backslash in a collection id cannot break out of the literal, whatever standard_conforming_strings says", async () => {
    const c = await db.pool.connect();
    try {
      await c.query("set standard_conforming_strings = off");
      const s2 = new DocStore(c as any);
      await s2.set("sl/a", { v: 1 });
      const evil = "x\\' or true or '";
      // Collection-group queries put the collection id into SQL as a literal.
      const r = await s2.query({ parent: "", collectionId: evil, allDescendants: true, where: [], orderBy: [] } as any);
      expect(r.length).toBe(0);
      const ok = await s2.query({ parent: "", collectionId: "sl", allDescendants: true, where: [], orderBy: [] } as any);
      expect(ok.length).toBe(1);
    } finally {
      await c.query("set standard_conforming_strings = on").catch(() => {});
      c.release();
    }
  });
});

describe("optimistic ifVersion", () => {
  test("matching versions commit, a changed doc aborts the whole commit", async () => {
    await store.set("ov/a", { n: 1 });
    const a = await store.get("ov/a");
    const r = await store.commit([
      { op: "update", path: "ov/a", data: { n: 2 }, ifVersion: a!.version },
      { op: "set", path: "ov/new", data: { x: 1 }, ifVersion: 0 },
    ]);
    expect(r.results).toHaveLength(2);
    // stale read of ov/a: whole commit aborts, ov/other untouched
    expect(
      await code(
        store.commit([
          { op: "set", path: "ov/other", data: { y: 1 } },
          { op: "update", path: "ov/a", data: { n: 3 }, ifVersion: a!.version },
        ])
      )
    ).toBe("aborted");
    expect(await store.get("ov/other")).toBeNull();
    expect((await data("ov/a"))!.n).toBe(2);
    // expected missing but exists
    expect(await code(store.commit([{ op: "set", path: "ov/new", data: { x: 2 }, ifVersion: 0 }]))).toBe("aborted");
    // deleted counts as missing
    await store.delete("ov/new");
    await store.commit([{ op: "set", path: "ov/new", data: { x: 3 }, ifVersion: 0 }]);
    expect(await data("ov/new")).toEqual({ x: 3 });
  });

  test("two optimistic transactions on the same version: exactly one wins", async () => {
    await store.set("ov/race", { n: 0 });
    const v = (await store.get("ov/race"))!.version;
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => store.commit([{ op: "set", path: "ov/race", data: { n: i + 1 }, ifVersion: v }]))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect((r.reason as DocstoreError).code).toBe("aborted");
  });

  test("concurrent create-if-missing via ifVersion 0: exactly one wins", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => store.commit([{ op: "set", path: "ov/fresh", data: { who: i }, ifVersion: 0 }]))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});

describe("idempotency keys", () => {
  test("a repeated key returns the original result without applying again", async () => {
    await store.set("ik/c", { n: 0 });
    const op = [{ op: "update" as const, path: "ik/c", data: { n: { __fv: "increment", v: 1 } } }];
    const first = await store.commitWireOps(op, { idempotency: { scope: "u1", key: "k1" } });
    const again = await store.commitWireOps(op, { idempotency: { scope: "u1", key: "k1" } });
    expect(again).toEqual(first);
    expect((await data("ik/c"))!.n).toBe(1);
    // same key, different scope is a different write
    await store.commitWireOps(op, { idempotency: { scope: "u2", key: "k1" } });
    expect((await data("ik/c"))!.n).toBe(2);
  });

  test("concurrent duplicates apply once", async () => {
    await store.set("ik/d", { n: 0 });
    const op = [{ op: "update" as const, path: "ik/d", data: { n: { __fv: "increment", v: 1 } } }];
    const rs = await Promise.all(Array.from({ length: 6 }, () => store.commitWireOps(op, { idempotency: { scope: "u1", key: "dup" } })));
    expect((await data("ik/d"))!.n).toBe(1);
    expect(new Set(rs.map((r) => r.version)).size).toBe(1);
  });

  test("a failed write does not burn its key", async () => {
    const op = [{ op: "update" as const, path: "ik/missing", data: { a: 1 } }];
    expect(await code(store.commitWireOps(op, { idempotency: { scope: "u1", key: "f" } }))).toBe("not-found");
    await store.set("ik/missing", { a: 0 });
    await store.commitWireOps(op, { idempotency: { scope: "u1", key: "f" } });
    expect(await data("ik/missing")).toEqual({ a: 1 });
  });

  test("expired keys are applied again", async () => {
    await store.set("ik/e", { n: 0 });
    const op = [{ op: "update" as const, path: "ik/e", data: { n: { __fv: "increment", v: 1 } } }];
    await store.commitWireOps(op, { idempotency: { scope: "u1", key: "old" } });
    await db.pool.query(`update docstore_write_keys set created_at = now() - interval '11 minutes' where key = 'old'`);
    await store.commitWireOps(op, { idempotency: { scope: "u1", key: "old" } });
    expect((await data("ik/e"))!.n).toBe(2);
  });
});

describe("prepared statements for path-keyed SQL", () => {
  test("names are stable per text and differ across texts", async () => {
    const { prepared } = await import("../store");
    const a = prepared("select 1 where $1::text = 'x'", ["x"]);
    expect(prepared("select 1 where $1::text = 'x'", ["y"]).name).toBe(a.name);
    expect(prepared("select 2 where $1::text = 'x'", ["x"]).name).not.toBe(a.name);
    expect(a.name).toMatch(/^ds_[0-9a-z]+_[0-9a-z]+$/);
    expect(a.name.length).toBeLessThan(64); // Postgres identifier limit
  });

  test("gets, writes and transactions reuse server-side prepared statements", async () => {
    for (let i = 0; i < 6; i++) {
      await store.set(`prep/d${i}`, { n: i });
      await store.update(`prep/d${i}`, { n: i + 1 });
      expect((await store.get(`prep/d${i}`))?.data).toMatchObject({ n: i + 1 });
    }
    expect((await store.getAll(["prep/d0", "prep/missing"])).map((d) => d?.data ?? null)).toEqual([{ n: 1 }, null]);
    await store.delete("prep/d0");
    expect(await store.get("prep/d0")).toBeNull();
    const c = await db.pool.connect();
    try {
      await store.get("prep/d1", c);
      await store.get("prep/d2", c);
      const r = await c.query("select count(*)::int as n from pg_prepared_statements where name like 'ds_%'");
      expect(r.rows[0].n).toBeGreaterThan(0);
    } finally {
      c.release();
    }
  });
});
