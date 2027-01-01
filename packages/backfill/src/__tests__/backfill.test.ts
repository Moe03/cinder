// End-to-end: seed the emulator -> export -> read -> COPY load -> verify, plus resume, filters,
// difference detection, the API reader and the tail catch-up.

import { commitTimeLockNamespace } from "@cinderdb/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Firestore } from "firebase-admin/firestore";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { clearEmulator, createTempDb, ensureEmulator, exportEmulator, getDb, type TempDb } from "./helpers";
import { seedRich } from "./seed";
import { ExportSource, readExport } from "../export-reader";
import { ApiSource } from "../api-reader";
import { runLoad } from "../load";
import { runVerify } from "../verify";
import { runTail } from "../tail";
import { silentLogger, type DocSource, type ReadItem, type ShardDescriptor } from "../types";
import { canonicalJson } from "../canonical";
import { DocFilter } from "../filters";
import { makePool } from "../pg-util";

const SEED_N = 600;
let db: Firestore;
let exportDir: string;
let seeded: string[];
const dbs: TempDb[] = [];
const newDb = async () => {
  const t = await createTempDb();
  dbs.push(t);
  return t;
};

beforeAll(async () => {
  await ensureEmulator();
  await clearEmulator();
  db = await getDb("main");
  seeded = await seedRich(db, SEED_N);
  exportDir = await exportEmulator();
}, 120_000);

afterAll(async () => {
  await Promise.allSettled(dbs.map((d) => d.drop()));
  await db?.terminate();
});

const uniq = (xs: string[]) => [...new Set(xs)];

describe("export reader", () => {
  test("reads every document with its full path", async () => {
    const paths: string[] = [];
    for await (const d of readExport(exportDir)) paths.push(d.path);
    expect(paths.sort()).toEqual(uniq(seeded).sort());
  });

  test("decodes exactly what the Firestore API returns (all value types)", async () => {
    const api = new ApiSource(db, { collectionIds: ["agents", "convos", "messages", "notifications", "odd", "children", "large"] });
    const fromApi = new Map<string, string>();
    for (const s of await api.listShards()) for await (const it of api.readShard(s, null)) fromApi.set(it.doc.path, canonicalJson(it.doc.data));
    let n = 0;
    for await (const d of readExport(exportDir)) {
      expect(canonicalJson(d.data)).toBe(fromApi.get(d.path)!);
      n++;
    }
    expect(n).toBe(fromApi.size);
  }, 60_000);

  test("byte-range shards cover every record exactly once", async () => {
    const src = new ExportSource(exportDir, { splitBytes: 64 * 1024 });
    const shards = await src.listShards();
    expect(shards.length).toBeGreaterThan(3);
    const paths: string[] = [];
    for (const s of shards) for await (const it of src.readShard(s, null)) paths.push(it.doc.path);
    expect(paths.length).toBe(uniq(seeded).length);
    expect(uniq(paths).length).toBe(paths.length);
  });
});

describe("load + verify", () => {
  test("export -> load -> verify: zero differences", async () => {
    const t = await newDb();
    const load = await runLoad({ pool: t.pool, source: new ExportSource(exportDir, { splitBytes: 128 * 1024 }), job: "j1", concurrency: 4, batchDocs: 250, logger: silentLogger });
    expect(load.docsRead).toBe(uniq(seeded).length);
    expect(load.docsWritten).toBe(uniq(seeded).length);
    expect(load.rejected).toBe(0);
    const v = await runVerify({ pool: t.pool, source: new ExportSource(exportDir), logger: silentLogger });
    expect(v.totals.mismatched).toBe(0);
    expect(v.totals.missing).toBe(0);
    expect(v.totals.extra).toBe(0);
    expect(v.ok).toBe(true);
    expect(v.collections.convos.sourceDocs).toBe(SEED_N);

    // Cross-check: the API view of the emulator matches what was loaded from the export.
    const v2 = await runVerify({ pool: t.pool, source: new ApiSource(db, { collectionIds: ["agents", "convos", "messages", "notifications", "odd", "children", "large"] }), logger: silentLogger });
    expect(v2.ok).toBe(true);
    expect(v2.totals.compared).toBe(uniq(seeded).length);

    // Stored rows follow the contract.
    const row = (await t.pool.query("select parent, coll_id, doc_id, data, deleted from docstore_docs where path = 'agents/a1/convos/c1'")).rows[0];
    expect(row).toMatchObject({ parent: "agents/a1/convos", coll_id: "convos", doc_id: "c1", deleted: false });
    expect(row.data.ts.__t).toBe("ts");
    expect(row.data.ref).toEqual({ __t: "ref", p: "agents/a1/convos/c1" });
    expect(row.data.vec.__t).toBe("vec");
    expect(row.data.nan).toEqual({ __t: "num", v: "NaN" });
    // Every loaded row is in the origin ledger with the version the load gave it and its update time.
    const led = (
      await t.pool.query(
        `select count(*)::int n, count(*) filter (where l.row_version = d.version and l.src_us = (extract(epoch from d.update_time) * 1000000)::bigint and not l.deleted)::int ok,
                count(*) filter (where l.event_id like 'backfill:%')::int labelled
         from docstore_docs d join cdc_ledger l on l.path = d.path`
      )
    ).rows[0];
    const rows = Number((await t.pool.query("select count(*) n from docstore_docs")).rows[0].n);
    expect(led).toEqual({ n: rows, ok: rows, labelled: rows });
    const odd = (await t.pool.query("select doc_id from docstore_docs where parent = 'odd' order by doc_id")).rows.map((r) => r.doc_id);
    expect(odd).toContain("tab\tid");
    expect(odd).toContain("new\nline");
    expect(odd).toContain("back\\slash");

    // Idempotent: a fresh run over the same export writes nothing.
    const again = await runLoad({ pool: t.pool, source: new ExportSource(exportDir), job: "j1", restart: true, logger: silentLogger });
    expect(again.docsWritten).toBe(0);
    expect(again.docsUnchanged).toBe(uniq(seeded).length);
  }, 120_000);

  test("a named Firestore database loads into its own schema", async () => {
    const t = await newDb();
    const pool = makePool(t.url, 4, "docstore_named");
    try {
      const load = await runLoad({ pool, source: new ExportSource(exportDir), job: "named", concurrency: 2, logger: silentLogger });
      expect(load.rejected).toBe(0);
      const n = (s: string) => t.pool.query(`select count(*)::int n from ${s}.docstore_docs`).then((r) => r.rows[0].n);
      expect(await n("docstore_named")).toBe(uniq(seeded).length);
      expect((await t.pool.query(`select to_regclass('public.docstore_docs') t`)).rows[0].t).toBeNull();
      expect((await t.pool.query(`select count(*)::int n from docstore_named.cdc_ledger`)).rows[0].n).toBe(uniq(seeded).length);
      const v = await runVerify({ pool, source: new ExportSource(exportDir), logger: silentLogger });
      expect(v.ok).toBe(true);
    } finally {
      await pool.end();
    }
    expect(() => makePool(t.url, 1, "bad-name")).toThrow(/unsupported schema/);
  }, 120_000);

  test("resumes from the checkpoint after a crash", async () => {
    const t = await newDb();
    const inner = new ExportSource(exportDir, { splitBytes: 64 * 1024 });
    let budget = 400;
    const crashing: DocSource = {
      kind: "export",
      listShards: () => inner.listShards(),
      snapshotMicros: () => inner.snapshotMicros(),
      async *readShard(s: ShardDescriptor, c: string | null): AsyncGenerator<ReadItem> {
        for await (const it of inner.readShard(s, c)) {
          if (--budget < 0) throw new Error("simulated crash");
          yield it;
        }
      },
    };
    await expect(runLoad({ pool: t.pool, source: crashing, job: "crash", concurrency: 2, batchDocs: 50, logger: silentLogger })).rejects.toThrow("simulated crash");
    const partial = Number((await t.pool.query("select count(*) from docstore_docs")).rows[0].count);
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(uniq(seeded).length);

    const resumed = await runLoad({ pool: t.pool, source: new ExportSource(exportDir, { splitBytes: 64 * 1024 }), job: "crash", concurrency: 2, logger: silentLogger });
    expect(resumed.resumed).toBe(true);
    expect(resumed.docsRead).toBeLessThan(uniq(seeded).length);
    const v = await runVerify({ pool: t.pool, source: new ExportSource(exportDir), logger: silentLogger });
    expect(v.ok).toBe(true);
  }, 120_000);

  test("include/exclude and age filters; verify uses the same filters", async () => {
    const t = await newDb();
    const filter = {
      exclude: ["notifications", "odd"],
      ageFilters: [{ collections: ["agents/*/convos"], field: "ts", olderThan: "2024-01-01T00:00:00Z" }],
    };
    const load = await runLoad({ pool: t.pool, source: new ExportSource(exportDir), job: "f", filter, logger: silentLogger });
    expect(load.skipped.excluded).toBeGreaterThan(0);
    expect(load.skipped.tooOld).toBeGreaterThan(0);
    const n = (await t.pool.query("select count(*) from docstore_docs where coll_id in ('notifications', 'odd')")).rows[0].count;
    expect(Number(n)).toBe(0);
    // messages under old convos are still copied: age filters apply to the matching collection only
    const v = await runVerify({ pool: t.pool, source: new ExportSource(exportDir), filter, logger: silentLogger });
    expect(v.ok).toBe(true);
    const f = new DocFilter({ include: ["agents/**"], exclude: ["messages"] });
    expect(f.pathAllowed("agents/a/convos/c")).toBe(true);
    expect(f.pathAllowed("agents/a/convos/c/messages/m")).toBe(false);
    expect(f.pathAllowed("odd/x")).toBe(false);
  }, 60_000);

  test("verify reports mismatched, missing and extra documents", async () => {
    const t = await newDb();
    await runLoad({ pool: t.pool, source: new ExportSource(exportDir), job: "d", logger: silentLogger });
    await t.pool.query(`update docstore_docs set data = jsonb_set(data, '{str}', '"tampered"') where path = 'agents/a2/convos/c2'`);
    await t.pool.query(`update docstore_docs set deleted = true, data = '{}' where path = 'notifications/n10'`);
    await t.pool.query(`delete from docstore_docs where path = 'odd/日本語'`);
    await t.pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data, update_time) values ('odd/extra', 'odd', 'odd', 'extra', '{}', '2000-01-01')`);
    const v = await runVerify({ pool: t.pool, source: new ExportSource(exportDir), logger: silentLogger });
    expect(v.ok).toBe(false);
    expect(v.totals).toMatchObject({ mismatched: 1, missing: 2, extra: 1 });
    expect(v.collections.convos.examples.mismatched[0].path).toBe("agents/a2/convos/c2");
    expect(v.collections.odd.examples.extra).toEqual(["odd/extra"]);
    // sampled mode compares a deterministic subset
    const s = await runVerify({ pool: t.pool, source: new ExportSource(exportDir), sampleRate: 0.5, logger: silentLogger });
    expect(s.mode).toBe("sample");
    expect(s.totals.compared).toBeLessThan(uniq(seeded).length);
  }, 60_000);

  test("API reader as the load source (partitioned, rate limited)", async () => {
    const t = await newDb();
    const src = new ApiSource(db, { collectionIds: ["agents", "convos", "messages", "notifications", "odd", "children", "large"], pageSize: 100, partitionsPerGroup: 4 });
    const load = await runLoad({ pool: t.pool, source: src, job: "api", logger: silentLogger });
    expect(load.docsWritten).toBe(uniq(seeded).length);
    // API rows carry the real create/update times
    const r = (await t.pool.query("select create_time <= update_time as ok from docstore_docs where path = 'large/l0'")).rows[0];
    expect(r.ok).toBe(true);
    const v = await runVerify({ pool: t.pool, source: new ExportSource(exportDir), logger: silentLogger });
    expect(v.ok).toBe(true);
  }, 60_000);

  test("rejects documents jsonb cannot store and reports them", async () => {
    const t = await newDb();
    const src: DocSource = {
      kind: "api",
      listShards: async () => [{ id: "s" }],
      async *readShard() {
        yield { doc: { path: "c/ok", data: { a: "fine \\u0000 literal" }, updateMicros: 1e15 }, cursor: "1" };
        yield { doc: { path: "c/bad", data: { a: "nul \u0000 char" }, updateMicros: 1e15 }, cursor: "2" };
      },
    };
    const load = await runLoad({ pool: t.pool, source: src, job: "nul", logger: silentLogger });
    expect(load.rejected).toBe(1);
    const rej = (await t.pool.query("select path, reason from docstore_backfill_rejects where job = 'nul'")).rows;
    expect(rej).toEqual([{ path: "c/bad", reason: expect.stringContaining("U+0000") }]);
    expect((await t.pool.query("select data->>'a' as a from docstore_docs where path = 'c/ok'")).rows[0].a).toBe("fine \\u0000 literal");
  });
});

describe("tail", () => {
  test("copies changes made after the export, including deletes", async () => {
    const t = await newDb();
    const load = await runLoad({ pool: t.pool, source: new ExportSource(exportDir), job: "tail", logger: silentLogger });
    const since = load.snapshotMicros!;

    // changes after the export
    await db.doc("agents/a1/convos/c1").update({ str: "changed after export", updatedAt: Timestamp.now() });
    await db.doc("agents/a3/convos/c999").set({ str: "created after export", updatedAt: Timestamp.now() });
    await db.doc("notifications/n20").update({ read: true });
    await db.doc("notifications/n25").delete();
    await db.doc("odd/with space").set({ arr: FieldValue.arrayUnion("new") }, { merge: true });

    // The tail's tombstones hold core's commit-time lock, which bounds the read times of live listeners.
    await t.pool.query("create table tail_locks (path text, held int)");
    await t.pool.query(`create function tail_locks_log() returns trigger language plpgsql as $f$ begin
      insert into tail_locks select new.path, count(*) from pg_locks where locktype = 'advisory' and classid = ${commitTimeLockNamespace()} and pid = pg_backend_pid();
      return new; end $f$`);
    await t.pool.query("create trigger tail_locks_log before update on docstore_docs for each row when (new.deleted) execute function tail_locks_log()");
    const report = await runTail({
      pool: t.pool,
      db,
      sinceMicros: since - 1_000_000,
      collections: [
        { collectionId: "convos", updatedField: "updatedAt" },
        { collectionId: "notifications" },
        { collectionId: "odd" },
      ],
      detectDeletes: true,
      partitionsPerGroup: 2,
      logger: silentLogger,
    });
    expect(report.totals.written).toBe(4);
    expect(report.totals.deleted).toBe(1);
    const del = (await t.pool.query("select deleted from docstore_docs where path = 'notifications/n25'")).rows[0];
    expect(del.deleted).toBe(true);
    expect((await t.pool.query("select path, held from tail_locks")).rows).toEqual([{ path: "notifications/n25", held: 1 }]);
    await t.pool.query("drop trigger tail_locks_log on docstore_docs");

    const v = await runVerify({
      pool: t.pool,
      source: new ApiSource(db, { collectionIds: ["agents", "convos", "messages", "notifications", "odd", "children", "large"] }),
      logger: silentLogger,
    });
    expect(v.totals).toMatchObject({ missing: 0, mismatched: 0, extra: 0 });

    // a second pass finds nothing new
    const again = await runTail({ pool: t.pool, db, sinceMicros: since - 1_000_000, collections: [{ collectionId: "convos", updatedField: "updatedAt" }, { collectionId: "notifications" }], logger: silentLogger });
    expect(again.totals.written).toBe(0);

    // restore emulator state for other suites
    await db.doc("agents/a3/convos/c999").delete();
  }, 120_000);
});
