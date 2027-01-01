// Reverse replay: synthetic data only, a throwaway local Postgres database (pg.ts), and the Firestore emulator
// (`bun run test` starts one: CINDER_TEST_FIRESTORE_EMULATOR; run alone, FIRESTORE_EMULATOR_HOST, default
// 127.0.0.1:8080, and the emulator tests skip when it is down, or fail with CINDER_TEST_REQUIRE_SERVICES=1).
// Never touches live Firestore.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { ensureSchema } from "@cinderdb/core";
import { installChangeFeed } from "@cinderdb/realtime";
import { applyEvents, lockArgs, setAuthority } from "../apply";
import { decodeMessage } from "../event-decode";
import { synthMessage } from "../event-encode";
import { Exclusions, PathRules } from "../rules";
import { ensureCdcSchema } from "../schema";
import { fromFields, fromValue } from "../firestore-rest";
import { canonicalJson } from "@cinderdb/backfill/canonical";
import { chooseTarget, restTarget, runReverseReplay, toRestFields, toRestValue, type FirestoreTarget } from "../reverse-replay";
import { requireService } from "@cinderdb/core/testing";
import { createTestDb, type TestDb } from "./pg";

const FS_EMU = process.env.CINDER_TEST_FIRESTORE_EMULATOR ?? process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080";
const T = 1_765_000_000_000_000;

async function up(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.status < 500;
  } catch {
    return false;
  }
}
const fsUp = requireService(await up(`http://${FS_EMU}/`), `a Firestore emulator at ${FS_EMU}`);

let db: TestDb;
let pool: pg.Pool;

beforeAll(async () => {
  db = await createTestDb("cinder_sync_replay");
  pool = new pg.Pool({ connectionString: db.url, max: 8 });
  pool.on("error", () => {});
  await ensureSchema(pool);
  await installChangeFeed(pool);
  await ensureCdcSchema(pool);
});

afterAll(async () => {
  await pool.end().catch(() => {});
  await db.drop();
});

describe("value conversion: stored encoding <-> Firestore REST values", () => {
  const ROOT = "projects/p/databases/(default)/documents";
  const samples: Record<string, any> = {
    str: "héllo",
    nulstr: { __t: "s0", v: ["a", "b", ""] },
    int: 42,
    negint: -7,
    bigint: 9007199254740992,
    dbl: 1.5,
    negzero: -0,
    nan: { __t: "num", v: "NaN" },
    inf: { __t: "num", v: "Infinity" },
    ninf: { __t: "num", v: "-Infinity" },
    t: true,
    f: false,
    nil: null,
    ts: { __t: "ts", s: 1765000000, n: 123456000 },
    tsOld: { __t: "ts", s: -86400, n: 1000 },
    tsZero: { __t: "ts", s: 1765000000, n: 0 },
    ref: { __t: "ref", p: "users/u1/sub/x" },
    bytes: { __t: "bytes", b: Buffer.from([0, 1, 2, 255]).toString("base64") },
    geo: { __t: "geo", lat: 30.04, lng: -31.2 },
    vec: { __t: "vec", v: [0.5, 1, -2.25] },
    emptyMap: {},
    emptyArr: [],
    nested: { a: [1, { b: [{ c: { __t: "ts", s: 1, n: 2000 } }, []] }], m: { "\u0001__t": "escaped key", "x.y": 1 } },
  };
  test("fromValue(toRestValue(x)) == x for every type", () => {
    for (const [k, v] of Object.entries(samples)) {
      const back = fromValue(toRestValue(v, ROOT));
      expect([k, canonicalJson(back)]).toEqual([k, canonicalJson(v)]);
      if (k === "negzero") expect(Object.is(back, -0)).toBe(true);
    }
    expect(canonicalJson(fromFields(toRestFields(samples, ROOT)))).toBe(canonicalJson(samples));
  });
  test("REST specifics: integers vs doubles, refs, timestamps, user keys", () => {
    expect(toRestValue(42, ROOT)).toEqual({ integerValue: "42" });
    expect(toRestValue(1.5, ROOT)).toEqual({ doubleValue: 1.5 });
    expect(toRestValue({ __t: "num", v: "NaN" } as any, ROOT)).toEqual({ doubleValue: "NaN" });
    expect(toRestValue({ __t: "ref", p: "a/b" } as any, ROOT)).toEqual({ referenceValue: `${ROOT}/a/b` });
    expect(toRestValue({ __t: "ts", s: 1765000000, n: 123456000 } as any, ROOT)).toEqual({ timestampValue: "2025-12-06T05:46:40.123456000Z" });
    expect(Object.keys(toRestFields({ "\u0001__t": 1 } as any, ROOT))).toEqual(["__t"]);
    expect(toRestValue([], ROOT)).toEqual({ arrayValue: {} });
  });
});

describe("live guard", () => {
  const t = { name: "main", project: "p", database: "(default)", keyFile: undefined, tokenFile: undefined };
  test("apply without an emulator or the explicit live flag is refused; live + emulator is refused", () => {
    expect(() => chooseTarget(t, { apply: true, live: false })).toThrow(/refusing to write to live Firestore/);
    expect(() => chooseTarget(t, { apply: true, live: true, emulatorHost: "x:1" })).toThrow(/pick one/);
    expect(chooseTarget(t, { apply: true, live: false, emulatorHost: "127.0.0.1:1", emulatorProject: "demo-x" }).isEmulator).toBe(true);
    expect(chooseTarget(t, { apply: false, live: false }).isEmulator).toBe(false); // dry run may read live (names and update times only)
  });
});

// ---------- end-to-end rehearsal against the Firestore emulator ----------

const PROJECT = `demo-cinder-replay-${randomBytes(3).toString("hex")}`;
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;
const emu = (path: string, init: RequestInit = {}) =>
  fetch(`http://${FS_EMU}/v1/${path}`, { ...init, headers: { authorization: "Bearer owner", "content-type": "application/json", ...(init.headers ?? {}) } });

async function fsCommit(writes: any[]) {
  const r = await emu(`projects/${PROJECT}/databases/(default)/documents:commit`, { method: "POST", body: JSON.stringify({ writes }) });
  if (!r.ok) throw new Error(`seed commit ${r.status} ${await r.text()}`);
}
async function fsGet(paths: string[]): Promise<Map<string, { data: any; updateTime: string }>> {
  const r = await emu(`projects/${PROJECT}/databases/(default)/documents:batchGet`, { method: "POST", body: JSON.stringify({ documents: paths.map((p) => `${ROOT}/${p}`) }) });
  const out = new Map();
  for (const x of (await r.json()) as any[]) if (x.found) out.set(x.found.name.slice(ROOT.length + 1), { data: fromFields(x.found.fields), updateTime: x.found.updateTime });
  return out;
}
const row = async (path: string) => (await pool.query(`select data, deleted, version::text v from docstore_docs where path = $1`, [path])).rows[0];
const nsWrite = (path: string, data: object) => {
  const segs = path.split("/");
  return pool.query(
    `insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, $2, $3, $4, $5::jsonb)
     on conflict (path) do update set data = excluded.data, deleted = false, update_time = now()`,
    [path, segs.slice(0, -1).join("/"), segs[segs.length - 2], segs[segs.length - 1], JSON.stringify(data)]
  );
};
const nsDelete = (path: string) => pool.query(`update docstore_docs set deleted = true, data = '{}', update_time = now() where path = $1`, [path]);
async function seedBoth(path: string, data: Record<string, any>) {
  const segs = path.split("/");
  await pool.query(
    `set session_replication_role = replica;
     insert into docstore_docs (path, parent, coll_id, doc_id, data, create_time, update_time, version)
     values ('${path}', '${segs.slice(0, -1).join("/")}', '${segs[segs.length - 2]}', '${segs[segs.length - 1]}', '${JSON.stringify(data)}', now(), now(), 1);
     set session_replication_role = origin;`
  );
  await fsCommit([{ update: { name: `${ROOT}/${path}`, fields: toRestFields(data, ROOT) } }]);
}
const ev = (path: string, src: number, fields: Record<string, any>, id: string) =>
  decodeMessage(synthMessage({ path, kind: "upsert", srcMicros: src, fields, id, createMicros: T }));
// The target's rules: a protected subtree, a dropped collection, a held collection, a custom drop rule.
const RULES = new PathRules({
  protect: ["users/testWs"],
  exclude: ["internal"],
  hold: ["attachments"],
  decide: (path) => (path.split("/").pop()!.startsWith("test-run") ? { decision: "drop", rule: "test_run" } : { decision: "keep", rule: "" }),
});
const replay = (o: Partial<Parameters<typeof runReverseReplay>[0]> = {}) =>
  runReverseReplay({ pool, target: restTarget({ project: PROJECT, emulatorHost: FS_EMU }), apply: false, rules: RULES, ...o });

describe("reverse replay rehearsal (Firestore emulator)", () => {
  const TYPES = {
    s: "x",
    nul: { __t: "s0", v: ["a", "b"] },
    i: 7,
    d: 2.5,
    nan: { __t: "num", v: "NaN" },
    ts: { __t: "ts", s: 1765000000, n: 987654000 },
    ref: { __t: "ref", p: "teams/a" },
    b: { __t: "bytes", b: "AAEC" },
    g: { __t: "geo", lat: 1.5, lng: 2.5 },
    v: { __t: "vec", v: [1, 2.5] },
    arr: [1, "two", { three: [null, true] }],
    m: { deep: { "\u0001__t": "k" } },
    e: {},
  };

  test.skipIf(!fsUp)("fence, Postgres-side writes, dry run, apply, idempotent re-run, change again, held newer, overwrite-newer", async () => {
    for (const p of ["teams/a", "teams/b", "teams/d", "teams/e", "teams/k", "users/testWs/x/1", "rooms/r1/messages/m1/attachments/a1"]) {
      await seedBoth(p, { seed: p });
    }
    await nsWrite("teams/beforeFence", { pre: true }); // Postgres-side write before the fence: not replayed
    const c = await pool.connect();
    await setAuthority(c, "postgres", "test");
    c.release();
    await new Promise((r) => setTimeout(r, 20));

    await nsWrite("teams/b", { b: 2 }); // update
    await nsWrite("teams/c", { c: 1 }); // create
    await nsDelete("teams/d"); // delete
    await nsWrite("teams/types", TYPES); // every value type
    await nsWrite("users/testWs/x/1", { test: true }); // protected subtree
    await nsWrite("teams/test-run1", { test: true }); // custom drop rule
    await nsWrite("rooms/r1/messages/m1/attachments/a1", { dbg: 1 }); // hold rule
    await nsWrite("rooms/r1/messages/m1/internal/lock", { l: 1 }); // drop rule
    // the live copy applies a late Firestore write to an untouched row after the fence: not replayed
    const cc = await pool.connect();
    const ar = await applyEvents(cc, [ev("teams/e", Date.now() * 1000 + 1_000_000, { cdc: { integerValue: "1" } }, "e1")], { exclusions: new Exclusions(), mode: "apply" });
    cc.release();
    expect(ar.counts.applied).toBe(1);
    // conflict row: the Postgres side wrote it, and Firestore also changed after the fence
    await nsWrite("teams/k", { ns: "k" });
    await fsCommit([{ update: { name: `${ROOT}/teams/k`, fields: toRestFields({ late: true }, ROOT) } }]);

    // dry run: counts, writes nothing anywhere
    const dry = await replay();
    expect(dry).toMatchObject({ mode: "dry-run", sets: 3, deletes: 1, heldFirestoreNewer: 1, cdcApplied: 1, alreadyReplayed: 0, commits: 0 });
    expect(dry.skipped).toEqual({ excluded_subtree: 1, "drop:test_run": 1, "pending:hold": 1, "drop:excluded_collection": 1 });
    expect(dry.heldPaths).toEqual(["teams/k"]);
    expect((await fsGet(["teams/b"])).get("teams/b")!.data).toEqual({ seed: "teams/b" });
    expect((await pool.query(`select count(*)::int n from cdc_reverse_replay`)).rows[0].n).toBe(0);

    // apply
    const a1 = await replay({ apply: true, batch: 2 });
    expect(a1).toMatchObject({ mode: "apply", sets: 3, deletes: 1, heldFirestoreNewer: 1, failed: 0 });
    const fs = await fsGet(["teams/a", "teams/b", "teams/c", "teams/d", "teams/types", "teams/k", "teams/test-run1", "users/testWs/x/1", "rooms/r1/messages/m1/attachments/a1", "teams/beforeFence"]);
    for (const p of ["teams/b", "teams/c", "teams/types"]) expect([p, canonicalJson(fs.get(p)!.data)]).toEqual([p, canonicalJson((await row(p)).data)]);
    expect(fs.has("teams/d")).toBe(false);
    expect(fs.get("teams/a")!.data).toEqual({ seed: "teams/a" }); // untouched
    expect(fs.get("teams/k")!.data).toEqual({ late: true }); // held, not overwritten
    expect(fs.get("users/testWs/x/1")!.data).toEqual({ seed: "users/testWs/x/1" });
    expect(fs.get("rooms/r1/messages/m1/attachments/a1")!.data).toEqual({ seed: "rooms/r1/messages/m1/attachments/a1" });
    expect(fs.has("teams/test-run1")).toBe(false);
    expect(fs.has("teams/beforeFence")).toBe(false);
    const held = (await pool.query(`select action from cdc_reverse_replay where path = 'teams/k'`)).rows[0];
    expect(held.action).toBe("held_firestore_newer");

    // re-run: no-op
    const a2 = await replay({ apply: true });
    expect(a2).toMatchObject({ sets: 0, deletes: 0, alreadyReplayed: 4, heldFirestoreNewer: 1, commits: 0 });

    // the Postgres side changes a replayed row again: replayed again (our own earlier write is not "newer")
    await nsWrite("teams/b", { b: 3 });
    const a3 = await replay({ apply: true });
    expect(a3).toMatchObject({ sets: 1, deletes: 0, heldFirestoreNewer: 1 });
    expect((await fsGet(["teams/b"])).get("teams/b")!.data).toEqual({ b: 3 });

    // but a Firestore write after our replay is newer again: held
    await nsWrite("teams/c", { c: 2 });
    await fsCommit([{ update: { name: `${ROOT}/teams/c`, fields: toRestFields({ other: 1 }, ROOT) } }]);
    const a4 = await replay({ apply: true });
    expect(a4).toMatchObject({ sets: 0, heldFirestoreNewer: 2 });

    // --overwrite-newer: the Postgres side wins
    const a5 = await replay({ apply: true, overwriteNewer: true });
    expect(a5).toMatchObject({ sets: 2, heldFirestoreNewer: 0 });
    const f5 = await fsGet(["teams/c", "teams/k"]);
    expect(f5.get("teams/c")!.data).toEqual({ c: 2 });
    expect(f5.get("teams/k")!.data).toEqual({ ns: "k" });

    // --include-pending replays the held document
    const a6 = await replay({ apply: true, includePending: true });
    expect(a6).toMatchObject({ sets: 1 });
    expect((await fsGet(["rooms/r1/messages/m1/attachments/a1"])).get("rooms/r1/messages/m1/attachments/a1")!.data).toEqual({ dbg: 1 });
  }, 30_000);

  test.skipIf(!fsUp)("the live copy cannot apply while a batch is between 'pending' and its recorded commit time", async () => {
    for (let i = 0; i < 2; i++) await nsWrite(`locked/l${i}`, { i });
    const seen: boolean[] = [];
    const other = await pool.connect();
    try {
      await replay({
        apply: true,
        afterCommit: async () => {
          await other.query("begin");
          seen.push((await other.query(`select pg_try_advisory_xact_lock(${lockArgs(1)}) ok`)).rows[0].ok);
          await other.query("rollback");
        },
      });
      await other.query("begin");
      seen.push((await other.query(`select pg_try_advisory_xact_lock(${lockArgs(1)}) ok`)).rows[0].ok);
      await other.query("rollback");
    } finally {
      other.release();
    }
    expect(seen[0]).toBe(false);
    expect(seen[seen.length - 1]).toBe(true);
  }, 30_000);

  test.skipIf(!fsUp)("interrupted runs resume: crash after commit, and a failed commit", async () => {
    for (let i = 0; i < 6; i++) await nsWrite(`resume/r${i}`, { i });
    // crash after the first commit, before the checkpoint is finalised
    await expect(replay({ apply: true, batch: 2, afterCommit: (n) => { if (n === 1) throw new Error("killed"); } })).rejects.toThrow("killed");
    const pend = (await pool.query(`select count(*) filter (where action = 'pending')::int p from cdc_reverse_replay`)).rows[0];
    expect(pend.p).toBe(2);
    // a failed commit on the next run (network down after one batch)
    const real = restTarget({ project: PROJECT, emulatorHost: FS_EMU });
    let calls = 0;
    const flaky: FirestoreTarget = {
      project: real.project,
      database: real.database,
      docsRoot: real.docsRoot,
      isEmulator: real.isEmulator,
      updateTimes: (paths) => real.updateTimes(paths),
      commit: async (w) => {
        if (++calls === 2) throw new Error("network down");
        return real.commit(w);
      },
    };
    await expect(runReverseReplay({ pool, target: flaky, apply: true, batch: 2, rules: RULES })).rejects.toThrow("network down");
    // resume: everything lands, nothing is held as "newer" (the pending writes were ours)
    const r = await replay({ apply: true, batch: 2 });
    expect(r.heldFirestoreNewer).toBe(0);
    expect(r.failed).toBe(0);
    const fs = await fsGet([0, 1, 2, 3, 4, 5].map((i) => `resume/r${i}`));
    for (let i = 0; i < 6; i++) expect(fs.get(`resume/r${i}`)!.data).toEqual({ i });
    const st = (await pool.query(`select action, count(*)::int n from cdc_reverse_replay where path like 'resume/%' group by 1`)).rows;
    expect(st).toEqual([{ action: "set", n: 6 }]);
    expect((await replay({ apply: true })).sets).toBe(0);
  }, 30_000);

  test.skipIf(!fsUp)("a document Firestore rejects fails alone; the rest of its batch lands", async () => {
    await nsWrite("bad/ok1", { ok: 1 });
    await nsWrite("bad/big", { blob: "x".repeat(1_100_000) }); // over the 1 MiB document limit
    await nsWrite("bad/ok2", { ok: 2 });
    const r = await replay({ apply: true, batch: 10 });
    const fs = await fsGet(["bad/ok1", "bad/ok2", "bad/big"]);
    expect(fs.get("bad/ok1")!.data).toEqual({ ok: 1 });
    expect(fs.get("bad/ok2")!.data).toEqual({ ok: 2 });
    if (fs.has("bad/big")) {
      console.log("note: this emulator accepts documents over 1 MiB; failure path not exercised");
    } else {
      expect(r.failed).toBe(1);
      expect(r.failedPaths).toEqual(["bad/big"]);
      expect((await pool.query(`select action from cdc_reverse_replay where path = 'bad/big'`)).rows[0].action).toBe("failed");
    }
  }, 30_000);

  test("without a fence it refuses unless --since-version and --fence-time are given", async () => {
    const c = await pool.connect();
    await setAuthority(c, "firestore", "test");
    c.release();
    await expect(replay()).rejects.toThrow(/no cutover fence/);
    await expect(replay({ sinceVersion: 0 })).rejects.toThrow(/fence-time/);
    const r = await replay({ sinceVersion: 1e15, fenceTimeMicros: Date.now() * 1000, noFirestoreRead: true });
    expect(r.scanned).toBe(0);
  });
});
