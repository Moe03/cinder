// Upgrading a database the previous release created (fixtures/pre-int64.sql): it works before the data upgrade, the
// upgrade gives old rows today's stored form without an event or a version change, and a process of the old release
// can go on writing next to the new ones.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DocStore, FieldTransform, upgradeStoredData, type QuerySpec } from "@cinderdb/core";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { migrateRoles, rollbackData } from "../roles";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

let db: TestDb;
let store: DocStore;
const lines: { msg: string; extra?: any }[] = [];
const FIXTURE = readFileSync(join(import.meta.dir, "fixtures/pre-int64.sql"), "utf8");
const indexes = { indexes: [{ collectionGroup: "posts", queryScope: "COLLECTION_GROUP", fields: [{ fieldPath: "t", order: "ASCENDING" }] }] };

const options = (roles: any[] = ["gateway", "functions"]) =>
  ({ config: { databaseUrl: db.url }, configDir: import.meta.dir, roles, indexes, env: {}, log: (_l: string, msg: string, extra?: any) => void lines.push({ msg, extra }) }) as any;
const migrate = (upgradeData = true) => migrateRoles({ ...options(), upgradeData });

const q = (parent: string, extra: Partial<QuerySpec> = {}): QuerySpec => ({ parent, where: [], orderBy: [], ...extra }) as QuerySpec;
const ids = async (spec: QuerySpec) => (await store.query(spec)).map((d) => d.path.slice(d.path.indexOf("/") + 1));
const group = (extra: Partial<QuerySpec> = {}) => q("", { allDescendants: true, collectionId: "posts", ...extra } as any);
const rows = async () => (await db.pool.query("select path, version::text as v, update_time::text as u, create_time::text as c from docstore_docs order by path")).rows;

beforeAll(async () => {
  db = await createTestDb();
  await db.pool.query(FIXTURE);
  store = new DocStore(db.pool);
});
afterAll(async () => {
  await db?.drop();
});

describe("a database of the previous release", () => {
  test("reads and queries as before once the new functions are installed, before any row is rewritten", async () => {
    await store.ensureSchema();
    const loud = await upgradeStoredData(db.pool);
    expect(loud.skipped).toBe(true);
    expect(loud.blockedBy).toContain("docstore_trigger_log");
    expect(await ids(q("nums", { orderBy: [{ field: "n", dir: "asc" }] }))).toEqual(["frac", "small", "safe-max", "counter", "double-2p60", "double-1e300"]);
    expect((await store.get("users/__id7__"))!.data).toEqual({ n: 7, big: 9007199254740992 });
    expect(await ids(q("users", { where: [{ field: "__name__", op: "==", value: "__id7__" }] }))).toEqual(["__id7__"]);
    expect(await ids(q("users", { where: [{ field: "ref", op: "==", value: { __t: "ref", p: "users/__id7__" } }] }))).toEqual(["__id-3__"]);
  });

  test("a plain migrate leaves the rows alone and says what is left to do", async () => {
    const raw = async () => (await db.pool.query("select path, doc_id, data::text as d from docstore_docs order by path")).rows;
    const before = await raw();
    await migrate(false);
    expect(lines.some((l) => l.msg === "migrate.data.pending")).toBe(true);
    expect(await raw()).toEqual(before);
    expect(await ids(q("nums", { orderBy: [{ field: "n", dir: "asc" }] }))).toEqual(["frac", "small", "safe-max", "counter", "double-2p60", "double-1e300"]);
  });

  test("--upgrade-data rewrites the old rows, quietly", async () => {
    const before = await rows();
    const events = Number((await db.pool.query("select count(*)::int as n from docstore_trigger_log")).rows[0].n);
    await migrate();
    const done = lines.find((l) => l.msg === "migrate.data.done");
    // Four numeric-id rows, the odd id, the counter (users/__id-3__ also has two references). p2 below __id7__ stays.
    expect(done?.extra).toMatchObject({ scanned: 15, changed: 6 });
    expect(await rows()).toEqual(before);
    expect(Number((await db.pool.query("select count(*)::int as n from docstore_trigger_log")).rows[0].n)).toBe(events);

    expect((await store.get("nums/counter"))!.data).toEqual({ n: { __t: "int", v: "9007199254740995" } });
    expect((await store.get("nums/double-2p60"))!.data).toEqual({ n: 2 ** 60 });
    expect(await ids(q("nums", { orderBy: [{ field: "n", dir: "asc" }] }))).toEqual(["frac", "small", "safe-max", "counter", "double-2p60", "double-1e300"]);
    expect(await ids(q("nums", { where: [{ field: "n", op: "==", value: { __t: "int", v: String(2n ** 60n) } }] }))).toEqual(["double-2p60"]);
    expect(await ids(q("users"))).toEqual(["__id-3__", "__id7__", "__id10__", "\u0001odd", "alice", "bob"]);
    expect(await ids(q("users", { startAfter: ["__id7__"] }))).toEqual(["__id10__", "\u0001odd", "alice", "bob"]);
    expect((await store.query(group({ orderBy: [{ field: "t", dir: "asc" }] }))).map((d) => d.path)).toEqual(["users/__id7__/posts/p2", "users/__id10__/posts/__id2__", "users/alice/posts/p1"]);
    expect(await ids(q("users", { orderBy: [{ field: "ref", dir: "asc" }] }))).toEqual(["__id-3__", "alice"]);
  });

  test("a second run changes nothing; what an old release writes later is right, and another run converts it", async () => {
    lines.length = 0;
    await migrate();
    expect(lines.find((l) => l.msg === "migrate.data.done")?.extra.changed).toBe(0);
    await migrate(false);
    expect(lines.some((l) => l.msg === "migrate.data.pending")).toBe(false);
    lines.length = 0;
    // The old release's increment (no int64 mark) and its import (doc_id is the id).
    const old = (n: number) => db.pool.query("update docstore_docs set data = docstore_apply(data, $1::jsonb, null) where path = 'nums/safe-max'", [JSON.stringify([["inc", ["n"], n]])]);
    await old(4);
    expect(await ids(q("nums", { orderBy: [{ field: "n", dir: "asc" }] }))).toEqual(["frac", "small", "counter", "safe-max", "double-2p60", "double-1e300"]);
    await db.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ('users/__id8__', 'users', 'users', '__id8__', '{"n": 8}')`);
    // Exact arithmetic goes on from what the old release left.
    await store.update("nums/safe-max", { n: new FieldTransform("increment", 1) });
    expect((await store.get("nums/safe-max"))!.data).toEqual({ n: { __t: "int", v: "9007199254740996" } });
    // And an old increment keeps a tagged value exact.
    await old(1);
    expect((await store.get("nums/safe-max"))!.data).toEqual({ n: { __t: "int", v: "9007199254740997" } });
    await migrate();
    expect(lines.find((l) => l.msg === "migrate.data.done")?.extra).toMatchObject({ changed: 1 });
    expect(await ids(q("users", { limit: 4 }))).toEqual(["__id-3__", "__id7__", "__id8__", "__id10__"]);
  });

  test("a write moves an old row to its place without the upgrade", async () => {
    await db.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ('users/__id9__', 'users', 'users', '__id9__', '{"n": 9}')`);
    await store.set("users/__id9__", { n: 90 });
    expect(await ids(q("users", { limit: 5 }))).toEqual(["__id-3__", "__id7__", "__id8__", "__id9__", "__id10__"]);
  });

  test("a counter written all the time while the upgrade runs is upgraded too", async () => {
    await db.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) select 'hot/f' || i, 'hot', 'hot', 'f' || i, '{}' from generate_series(1, 150) i`);
    await db.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ('hot/counter', 'hot', 'hot', 'counter', '{"n": 9007199254740993}')`);
    let running = true;
    let n = 0;
    // A process that still has CINDER_LEGACY_INTEGERS=1: its increments carry no int64 mark.
    const writer = (async () => {
      for (; running; n++) await db.pool.query(`update docstore_docs set data = docstore_apply(data, '[["inc", ["n"], 1]]', null), version = nextval('docstore_version_seq') where path = 'hot/counter'`);
    })();
    while (n < 5) await new Promise((r) => setTimeout(r, 1));
    await upgradeStoredData(db.pool, { recheck: true, batchSize: 5 });
    running = false;
    await writer;
    expect((await store.get("hot/counter"))!.data).toEqual({ n: { __t: "int", v: String(9007199254740993n + BigInt(n)) } });
    await db.pool.query(`delete from docstore_docs where parent = 'hot'`);
  });

  test("a counter the old release left at any value past 2^53 goes on exactly", async () => {
    const starts = [2n ** 53n, 2n ** 53n + 1n, 2n ** 53n + 2n, 2n ** 53n + 3n, 2n ** 53n + 4n, -(2n ** 53n) - 10n, 10n ** 17n, 2n ** 60n, 2n ** 60n + 1n];
    for (const [i, v] of starts.entries()) await db.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, 'cnt', 'cnt', $2, jsonb_build_object('n', $3::numeric))`, [`cnt/c${i}`, `c${i}`, String(v)]);
    await migrate();
    for (const [i, v] of starts.entries()) {
      for (let k = 0; k < 3; k++) await store.update(`cnt/c${i}`, { n: new FieldTransform("increment", 1) });
      expect((await store.get(`cnt/c${i}`))!.data).toEqual({ n: { __t: "int", v: String(v + 3n) } });
    }
    // Doubles with a fraction, beyond int64, or written with a double's digits stay doubles.
    for (const [id, text] of [["f", "9007199254740993.5"], ["big", "1e300"], ["short", "1152921504606847000"]]) await db.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, 'cnt', 'cnt', $2, jsonb_build_object('n', $3::numeric))`, [`cnt/${id}`, id, text]);
    await migrate();
    for (const id of ["f", "big", "short"]) expect(typeof (await store.get(`cnt/${id}`))!.data.n).toBe("number");
    await db.pool.query(`delete from docstore_docs where parent = 'cnt'`);
  });

  test("rolling back gives every row the old release's form again, and a later upgrade picks up from there", async () => {
    const all = async () => (await db.pool.query("select path, doc_id, data::text as d from docstore_docs order by path")).rows;
    const before = await all();
    const versions = await rows();
    lines.length = 0;
    await rollbackData(options());
    expect(lines.find((l) => l.msg === "rollback.data.done")?.extra.changed).toBeGreaterThan(0);
    const old = await all();
    for (const r of old) {
      expect(r.doc_id).toBe(r.path.split("/").pop());
      expect(r.d).not.toContain('"int"');
      expect(r.d).not.toContain('"k"');
    }
    expect(old.find((r) => r.path === "nums/counter")!.d).toBe('{"n": 9007199254740995}');
    expect(await rows()).toEqual(versions);
    await migrate();
    expect(await all()).toEqual(before);
  });
});
