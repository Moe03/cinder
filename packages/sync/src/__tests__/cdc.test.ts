// Live copy tests: synthetic events only, a throwaway local Postgres database (pg.ts), and the Pub/Sub emulator
// (`bun run test` starts one; run alone, PUBSUB_EMULATOR_HOST, default localhost:8085, and the emulator tests skip
// when it is down, or fail with CINDER_TEST_REQUIRE_SERVICES=1).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { DocStore, ensureSchema } from "@cinderdb/core";
import { installChangeFeed } from "@cinderdb/realtime";
import { applyEvents, postgresOwns, readAuthority, setAuthority } from "../apply";
import { runCompleteness } from "../completeness";
import { CdcConsumer, type CdcMode } from "../consumer";
import { decodeMessage, type CdcEvent } from "../event-decode";
import { synthMessage } from "../event-encode";
import { PubsubRest } from "../pubsub-rest";
import { runReconcile } from "../reconcile";
import { Exclusions, PathRules } from "../rules";
import { compareWithReceived } from "../sweep";
import { runExistCheck } from "../existcheck";
import { ensureCdcSchema } from "../schema";
import { REVERSE_REPLAY_SQL } from "../reverse-replay";
import type { SourceDoc } from "@cinderdb/backfill/types";
import { prepareBatch, prepareConnection, upsertPrepared } from "@cinderdb/backfill/load";
import { firestoreOrigin } from "../ownership";

import { requireService } from "@cinderdb/core/testing";
import { createTestDb, type TestDb } from "./pg";

// `bun run test` starts a Pub/Sub emulator (CINDER_TEST_PUBSUB_EMULATOR); run alone, PUBSUB_EMULATOR_HOST.
const EMU = process.env.CINDER_TEST_PUBSUB_EMULATOR ?? process.env.PUBSUB_EMULATOR_HOST ?? "localhost:8085";
const T = 1_765_000_000_000_000; // a fixed epoch in microseconds

let db: TestDb;
let pool: pg.Pool;

beforeAll(async () => {
  db = await createTestDb();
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

const row = async (path: string) =>
  (
    await pool.query(
      `select data, deleted, version::text v, ((extract(epoch from update_time) * 1000000)::bigint)::text u,
              ((extract(epoch from create_time) * 1000000)::bigint)::text c from docstore_docs where path = $1`,
      [path]
    )
  ).rows[0] as { data: any; deleted: boolean; v: string; u: string; c: string } | undefined;

const ev = (path: string, kind: "upsert" | "delete", src: number, fields?: Record<string, any>, id?: string) =>
  decodeMessage(synthMessage({ path, kind, srcMicros: src, fields, id, createMicros: kind === "upsert" ? T : undefined, oldUpdateMicros: kind === "delete" ? src - 10 : undefined }));

async function apply(events: CdcEvent[], ex = new Exclusions(), mode: "apply" | "observe" = "apply", rules?: PathRules) {
  const c = await pool.connect();
  try {
    return await applyEvents(c, events, { exclusions: ex, mode, rules });
  } finally {
    c.release();
  }
}

describe("decode", () => {
  test("every value type round-trips into the stored encoding", () => {
    const e = ev("c1/d1", "upsert", T + 123_456, {
      s: { stringValue: "héllo" },
      nul: { stringValue: "a\u0000b" },
      i: { integerValue: "42" },
      big: { integerValue: "9007199254740993" },
      neg: { integerValue: "-5" },
      d: { doubleValue: 1.5 },
      nan: { doubleValue: "NaN" },
      inf: { doubleValue: "-Infinity" },
      b: { booleanValue: true },
      f: { booleanValue: false },
      n: { nullValue: null },
      ts: { timestampValue: "2026-12-08T10:00:00.123456789Z" },
      by: { bytesValue: Buffer.from([1, 2, 255]).toString("base64") },
      ref: { referenceValue: "projects/demo-project/databases/(default)/documents/users/u1" },
      geo: { geoPointValue: { latitude: 30.1, longitude: 31.2 } },
      arr: { arrayValue: { values: [{ integerValue: "1" }, { stringValue: "x" }, { arrayValue: { values: [] } }] } },
      map: { mapValue: { fields: { __t: { stringValue: "ts" }, "a.b": { integerValue: "1" }, empty: { mapValue: { fields: {} } } } } },
      vec: { mapValue: { fields: { __type__: { stringValue: "__vector__" }, value: { arrayValue: { values: [{ doubleValue: 0.5 }, { doubleValue: 1 }] } } } } },
    });
    expect(e.kind).toBe("upsert");
    expect(e.path).toBe("c1/d1");
    expect(e.srcMicros).toBe(T + 123_456);
    expect(e.createMicros).toBe(T);
    const d: any = e.data;
    expect(d.s).toBe("héllo");
    expect(d.nul).toEqual({ __t: "s0", v: ["a", "b"] });
    expect(d.i).toBe(42);
    expect(d.neg).toBe(-5);
    expect(d.big).toEqual({ __t: "int", v: "9007199254740993" });
    expect(d.d).toBe(1.5);
    expect(d.nan).toEqual({ __t: "num", v: "NaN" });
    expect(d.inf).toEqual({ __t: "num", v: "-Infinity" });
    expect(d.b).toBe(true);
    expect(d.f).toBe(false);
    expect(d.n).toBeNull();
    expect(d.ts).toEqual({ __t: "ts", s: Date.parse("2026-12-08T10:00:00Z") / 1000, n: 123456000 });
    expect(d.by).toEqual({ __t: "bytes", b: Buffer.from([1, 2, 255]).toString("base64") });
    expect(d.ref).toEqual({ __t: "ref", p: "users/u1" });
    expect(d.geo).toEqual({ __t: "geo", lat: 30.1, lng: 31.2 });
    expect(d.arr).toEqual([1, "x", []]);
    expect(d.map).toEqual({ "\u0001__t": "ts", "a.b": 1, empty: {} });
    expect(d.vec).toEqual({ __t: "vec", v: [0.5, 1] });
  });

  test("int64 values and numeric ids are applied exactly, in the row a write of Cinder's own would make", async () => {
    const ref = "projects/demo-project/databases/(default)/documents/nid/__id7__";
    const [p, q] = [`nid/__id7__`, `nid/__id10__`];
    await apply([
      ev(p, "upsert", T, { min: { integerValue: "-9223372036854775808" }, max: { integerValue: "9223372036854775807" }, d: { doubleValue: 2 ** 60 }, ref: { referenceValue: ref } }),
      ev(q, "upsert", T, { min: { integerValue: "1" } }),
      ev("nid/a", "upsert", T, { min: { integerValue: "2" } }),
    ]);
    const store = new DocStore(pool);
    expect((await store.get(p))!.data).toEqual({ min: { __t: "int", v: "-9223372036854775808" }, max: { __t: "int", v: "9223372036854775807" }, d: 2 ** 60, ref: { __t: "ref", p, k: 1 } });
    expect((await store.query({ parent: "nid", where: [], orderBy: [] })).map((x) => x.path)).toEqual([p, q, "nid/a"]);
    await apply([ev(p, "delete", T + 1_000_000)]);
    expect((await store.query({ parent: "nid", where: [], orderBy: [] })).map((x) => x.path)).toEqual([q, "nid/a"]);
  });

  test("delete uses ce-time and the old document path", () => {
    const e = ev("a/b/c/d", "delete", T + 5);
    expect(e).toMatchObject({ kind: "delete", path: "a/b/c/d", srcMicros: T + 5 });
  });

  test("garbage is a decode error", () => {
    expect(() => decodeMessage({ data: Buffer.from([0xff, 0xff, 0xff]).toString("base64"), attributes: { "ce-document": "x/y" } })).toThrow();
    expect(() => decodeMessage({ attributes: {} })).toThrow();
  });
});

describe("apply rule", () => {
  test("upsert, duplicate, older event, delete, recreate", async () => {
    const p = "rooms/a1/messages/c1";
    let r = await apply([ev(p, "upsert", T + 100, { x: { integerValue: "1" } }, "e1")]);
    expect(r.counts.applied).toBe(1);
    const r1 = (await row(p))!;
    expect(r1.data).toEqual({ x: 1 });
    expect(r1.u).toBe(String(T + 100));
    expect(r1.c).toBe(String(T));

    r = await apply([ev(p, "upsert", T + 100, { x: { integerValue: "1" } }, "e1")]);
    expect(r.counts.stale).toBe(1);
    expect((await row(p))!.v).toBe(r1.v); // no new version: listeners do not fire

    r = await apply([ev(p, "upsert", T + 50, { x: { integerValue: "0" } }, "e0")]);
    expect(r.counts.stale).toBe(1);
    expect((await row(p))!.data).toEqual({ x: 1 });

    r = await apply([ev(p, "delete", T + 200, undefined, "e2")]);
    expect(r.counts.applied).toBe(1);
    const r2 = (await row(p))!;
    expect(r2.deleted).toBe(true);
    expect(r2.data).toEqual({});
    expect(r2.u).toBe(String(T + 200));
    expect(BigInt(r2.v) > BigInt(r1.v)).toBe(true);

    r = await apply([ev(p, "upsert", T + 150, { x: { integerValue: "9" } }, "late")]);
    expect(r.counts.stale).toBe(1);
    expect((await row(p))!.deleted).toBe(true);

    r = await apply([ev(p, "upsert", T + 300, { x: { integerValue: "3" } }, "e3")]);
    expect(r.counts.applied).toBe(1);
    expect((await row(p))!).toMatchObject({ deleted: false, data: { x: 3 } });
  });

  test("a delete for an unknown path leaves a tombstone that blocks an older backfill line", async () => {
    const p = "users/u9";
    await apply([ev(p, "delete", T + 500)]);
    expect((await row(p))!.deleted).toBe(true);
    const r = await apply([ev(p, "upsert", T + 400, { a: { integerValue: "1" } }, "backfill-line")]);
    expect(r.counts.stale).toBe(1);
  });

  test("baseline from a trigger-less bulk-loaded row (version 1); a Postgres-side row is overwritten", async () => {
    await pool.query(
      `set session_replication_role = replica;
       insert into docstore_docs (path, parent, coll_id, doc_id, data, create_time, update_time, version)
       values ('users/dump1', 'users', 'users', 'dump1', '{"v":1}', timestamptz 'epoch' + ${T + 1000} * interval '1 microsecond', timestamptz 'epoch' + ${T + 1000} * interval '1 microsecond', 1);
       set session_replication_role = origin;`
    );
    let r = await apply([ev("users/dump1", "upsert", T + 900, { v: { integerValue: "0" } })]);
    expect(r.counts.stale).toBe(1);
    r = await apply([ev("users/dump1", "upsert", T + 1100, { v: { integerValue: "2" } })]);
    expect(r.counts.applied).toBe(1);

    // a row written by the Postgres side (normal version, update_time = now) does not block production
    await pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ('users/ns1', 'users', 'users', 'ns1', '{"local":true}')`);
    r = await apply([ev("users/ns1", "upsert", T + 1, { prod: { booleanValue: true } })]);
    expect(r.counts.applied).toBe(1);
    expect((await row("users/ns1"))!.data).toEqual({ prod: true });
  });

  test("rows loaded by @cinderdb/backfill (realtime triggers on) are Firestore origin and set the baseline", async () => {
    const c = await pool.connect();
    try {
      await prepareConnection(c);
      const batch = prepareBatch([{ path: "users/bf1", data: { v: 1 }, createMicros: T, updateMicros: T + 2000 }], null);
      await c.query("begin"); // the stage table empties on commit: copy and upsert in one transaction, like runLoad
      expect(await upsertPrepared(c, batch, "newer", "backfill:test")).toBe(1);
      await c.query("commit");
    } finally {
      c.release();
    }
    const loaded = (await row("users/bf1"))!;
    expect(loaded.v).not.toBe("1"); // the BEFORE trigger gave it a normal version
    expect((await firestoreOrigin(pool, ["users/bf1"])).has("users/bf1")).toBe(true);
    let r = await apply([ev("users/bf1", "upsert", T + 1500, { v: { integerValue: "0" } })]);
    expect(r.counts.stale).toBe(1); // older than the loaded update time
    r = await apply([ev("users/bf1", "upsert", T + 2500, { v: { integerValue: "2" } })]);
    expect(r.counts.applied).toBe(1);
    // the loaded row was Firestore's, so replacing it keeps no cdc_overwritten copy
    expect((await pool.query(`select 1 from cdc_overwritten where path = 'users/bf1'`)).rowCount).toBe(0);
  });

  test("events for one path inside a batch collapse to the newest", async () => {
    const p = "orgs/o1";
    const r = await apply([ev(p, "upsert", T + 3, { n: { integerValue: "3" } }), ev(p, "upsert", T + 1, { n: { integerValue: "1" } }), ev(p, "delete", T + 2)]);
    expect(r.counts.applied).toBe(1);
    expect(r.counts.stale).toBe(2);
    expect((await row(p))!.data).toEqual({ n: 3 });
  });

  test("exclusions, drop rules, hold rules, custom rules, other databases", async () => {
    const ex = new Exclusions();
    ex.addRoot("rooms", "private1");
    ex.paths.add("users/alice");
    const rules = new PathRules({
      exclude: ["debug", "rooms/*/usage"],
      hold: ["rooms/*/messages/*/attachments"],
      decide: (path) => (path.startsWith("clients/test-") ? { decision: "drop", rule: "test_clients" } : { decision: "keep", rule: "" }),
    });
    const events = [
      ev("rooms/private1/messages/c", "upsert", T + 10, {}),
      ev("users/alice", "upsert", T + 10, {}),
      ev("users/alice/emails/e1", "upsert", T + 10, {}),
      ev("clients/test-123", "upsert", T + 10, {}),
      ev("debug/x", "upsert", T + 10, {}),
      ev("rooms/a/usage/u", "upsert", T + 10, {}),
      ev("rooms/a/messages/c/attachments/big", "upsert", T + 10, { big: { stringValue: "x" } }),
      { ...ev("users/other1", "upsert", T + 10, {}), database: "other-db" },
    ];
    const r = await apply(events, ex, "apply", rules);
    expect(r.counts.applied).toBe(0);
    expect(r.counts.held).toBe(1);
    expect(r.counts.skipReasons).toEqual({
      excluded_scope: 1,
      excluded_path: 1,
      excluded_subtree: 1,
      "drop:test_clients": 1,
      "drop:excluded_collection": 2,
      other_database: 1,
    });
    for (const p of ["rooms/private1/messages/c", "users/alice", "users/alice/emails/e1", "clients/test-123", "debug/x", "users/other1", "rooms/a/messages/c/attachments/big"]) {
      expect(await row(p)).toBeUndefined();
    }
    const held = await pool.query(`select rule, deleted from cdc_held where path = 'rooms/a/messages/c/attachments/big'`);
    expect(held.rows[0]).toEqual({ rule: "hold", deleted: false });
  });

  test("protected paths from the rules and from cdc_protected_paths", async () => {
    await pool.query(`insert into cdc_protected_paths (path, note) values ('projects/p1', 'owned by Postgres') on conflict do nothing`);
    const ex = await Exclusions.load(pool, new PathRules({ protect: ["/settings/global/"] }));
    expect(ex.reason("projects/p1")).toBe("excluded_path");
    expect(ex.reason("projects/p1/tasks/t1")).toBe("excluded_subtree");
    expect(ex.reason("settings/global")).toBe("excluded_path");
    expect(ex.reason("settings/other")).toBeNull();
    const r = await apply([ev("projects/p1/tasks/t1", "upsert", T + 10, {}), ev("projects/p2", "upsert", T + 10, {})], ex);
    expect(r.counts.applied).toBe(1);
    expect(await row("projects/p1/tasks/t1")).toBeUndefined();
    expect(await row("projects/p2")).toBeDefined();
  });

  test("observe mode writes nothing", async () => {
    const r = await apply([ev("users/obs1", "upsert", T + 10, {})], new Exclusions(), "observe");
    expect(r.counts.applied).toBe(1);
    expect(await row("users/obs1")).toBeUndefined();
    expect((await pool.query(`select 1 from cdc_ledger where path = 'users/obs1'`)).rowCount).toBe(0);
  });

  test("applied writes NOTIFY the realtime channel", async () => {
    const l = new pg.Client({ connectionString: db.url });
    await l.connect();
    const got: string[] = [];
    l.on("notification", (n) => got.push(n.payload ?? ""));
    await l.query("listen docstore_changes");
    await apply([ev("tools/t1", "upsert", T + 10, { a: { integerValue: "1" } })]);
    await new Promise((r) => setTimeout(r, 200));
    await l.end();
    expect(got.some((p) => p.startsWith("tools|"))).toBe(true);
  });
});

describe("reconcile and completeness", () => {
  test("observe and off (mode file) only report: no repairs, mismatches recorded as not repaired", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const P = "tools/obs1";
    await apply([ev(P, "upsert", T + 10, { a: { integerValue: "1" } })]);
    const before = (await row(P))!;
    const now = T + 3_600_000_000;
    const fetch = async () => new Map([[P, { path: P, data: { a: 2 }, createMicros: T, updateMicros: T + 20 } as SourceDoc]]);
    const ledger = async () => (await pool.query(`select src_us::text s from cdc_ledger where path = $1`, [P])).rows[0].s;
    const ledgerBefore = await ledger();

    const modeFile = `${mkdtempSync(`${tmpdir()}/cinder-sync-mode-`)}/mode`;
    writeFileSync(modeFile, "observe\n");
    let rep = await runReconcile({ pool, fetch, paths: [P], nowMicros: () => now, modeFile });
    expect(rep).toMatchObject({ mode: "observe", sampled: 1, mismatched: 1, repaired: 0 });

    writeFileSync(modeFile, "off\n");
    rep = await runReconcile({ pool, fetch, paths: [P], nowMicros: () => now, modeFile });
    expect(rep).toMatchObject({ mode: "off", mismatched: 1, repaired: 0 });

    writeFileSync(modeFile, "garbage\n"); // unreadable value falls back to off, never to apply
    rep = await runReconcile({ pool, fetch, paths: [P], nowMicros: () => now, modeFile, defaultMode: "off" });
    expect(rep).toMatchObject({ mode: "off", repaired: 0 });
    const after = (await row(P))!;
    expect(after).toMatchObject({ data: { a: 1 }, v: before.v }); // untouched: no write, no NOTIFY
    expect(await ledger()).toBe(ledgerBefore);
    const m = await pool.query(`select repaired from cdc_reconcile_mismatches where path = $1`, [P]);
    expect(m.rows.length).toBe(3);
    expect(m.rows.every((r) => r.repaired === false)).toBe(true);

    // the same pass in apply mode repairs it
    rep = await runReconcile({ pool, fetch, paths: [P], nowMicros: () => now, mode: "apply" });
    expect(rep).toMatchObject({ mode: "apply", repaired: 1 });
    expect((await row(P))!.data).toEqual({ a: 2 });
  });

  test("repairs settled mismatches, leaves unsettled ones", async () => {
    await apply([ev("tools/r1", "upsert", T + 10, { a: { integerValue: "1" } }), ev("tools/r2", "upsert", T + 10, { a: { integerValue: "1" } }), ev("tools/r3", "upsert", T + 10, {})]);
    const now = T + 3_600_000_000;
    const fsDocs = new Map<string, SourceDoc>([
      ["tools/r1", { path: "tools/r1", data: { a: 2 }, createMicros: T, updateMicros: T + 20 }], // changed, settled
      ["tools/r2", { path: "tools/r2", data: { a: 5 }, createMicros: T, updateMicros: now - 1000 }], // changed just now
      // tools/r3 missing in Firestore
    ]);
    const rep = await runReconcile({ pool, fetch: async (ps) => new Map(ps.filter((p) => fsDocs.has(p)).map((p) => [p, fsDocs.get(p)!])), paths: ["tools/r1", "tools/r2", "tools/r3"], nowMicros: () => now, mode: "apply" });
    expect(rep).toMatchObject({ sampled: 3, equal: 0, mismatched: 2, unsettled: 1, repaired: 2 });
    expect((await row("tools/r1"))!.data).toEqual({ a: 2 });
    expect((await row("tools/r2"))!.data).toEqual({ a: 1 });
    expect((await row("tools/r3"))!.deleted).toBe(true);
  });

  test("completeness alerts on upserts only; deletes are information", async () => {
    const base = Math.floor(Date.now() / 60_000) * 60_000 - 20 * 60_000;
    const ids: string[] = [], paths: string[] = [], kinds: string[] = [], srcs: string[] = [];
    for (let i = 0; i < 10; i++) {
      for (let j = 0; j < 10; j++) {
        ids.push(`cmp-${i}-${j}`);
        paths.push(`cmpc/d${i}-${j}`);
        kinds.push("upsert");
        srcs.push(String((base + i * 60_000 + j * 1000) * 1000));
      }
    }
    // the same event delivered twice (restart, redelivery) counts once; one real delete received
    ids.push("cmp-0-0", "cmp-del");
    paths.push("cmpc/d0-0", "cmpc/gone");
    kinds.push("upsert", "delete");
    srcs.push(String(base * 1000), String((base + 5 * 60_000) * 1000));
    await pool.query(
      `insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode)
       select i, p, k, s, 'applied', 'observe' from unnest($1::text[], $2::text[], $3::text[], $4::bigint[]) t(i, p, k, s) on conflict (event_id) do nothing`,
      [ids, paths, kinds, srcs]
    );
    // Firestore: 102 upserts (minute 3 has 2 more) and 7 delete ops (6 of them no-op deletes of missing documents)
    const src = async () =>
      new Map(Array.from({ length: 10 }, (_, i) => [new Date(base + i * 60_000).toISOString(), { upserts: i === 3 ? 12 : 10, deletes: i === 5 ? 7 : 0 }] as const));
    const rep = await runCompleteness(pool, src, { windowMinutes: 30, settleMinutes: 5, coverageStartMs: 0 });
    expect(rep).toMatchObject({ firestore: 102, received: 100, gap: 2, deletes: { firestore: 7, received: 1 } });
    expect(rep.worst[0].minute).toBe(new Date(base + 3 * 60_000).toISOString());
    const stored = (await pool.query(`select firestore::int f, received::int r, fs_deletes::int fd, recv_deletes::int rd from cdc_completeness where minute = $1`, [new Date(base + 5 * 60_000)])).rows[0];
    expect(stored).toEqual({ f: 10, r: 10, fd: 7, rd: 1 });

    // deletes alone never make a gap
    const onlyDeletes = async () => new Map(Array.from({ length: 10 }, (_, i) => [new Date(base + i * 60_000).toISOString(), { upserts: 10, deletes: 50 }] as const));
    const rep2 = await runCompleteness(pool, onlyDeletes, { windowMinutes: 30, settleMinutes: 5, coverageStartMs: 0 });
    expect(rep2).toMatchObject({ gap: 0, gapPct: 0, deletes: { firestore: 500, received: 1 } });
  });

  test("the window is clamped to the received log's coverage (no 100% gap before the log began)", async () => {
    // the log began at its first received_at (this test DB: the earliest insert, a few seconds ago)
    const cov = Number((await pool.query(`select (extract(epoch from min(received_at)) * 1000)::bigint::text ms from cdc_received_events`)).rows[0].ms);
    const busy = async () => new Map(Array.from({ length: 600 }, (_, i) => [new Date((Math.floor(cov / 60_000) - 300 + i) * 60_000).toISOString(), { upserts: 40, deletes: 0 }] as const));
    // a window that ends before the log began compares nothing
    const before = await runCompleteness(pool, busy, { windowMinutes: 180, settleMinutes: 5, now: new Date(cov) });
    expect(before).toMatchObject({ minutes: 0, gap: 0, alert: false });
    // a window reaching back before the log began starts at the first full minute after it
    const after = await runCompleteness(pool, busy, { windowMinutes: 180, settleMinutes: 0, now: new Date(cov + 10 * 60_000) });
    expect(after.coverageStart).toBe(new Date(Math.ceil(cov / 60_000) * 60_000).toISOString());
    expect(after.minutes).toBeLessThanOrEqual(10);
    expect(after.minutes).toBeGreaterThanOrEqual(9);
  });

  test("minute-bucket skew at the window edges does not alert; sustained loss does", async () => {
    // 180 minutes, 33 upserts a minute on the Firestore side. Received events are the same writes, but up to 14 of
    // a minute land in the neighbouring source minute (the measured +/- pairs), including across both window edges.
    const base = (Math.floor(Date.now() / 60_000) - 600) * 60_000;
    const W = 180;
    const recv = Array.from({ length: W + 2 }, () => 33); // one extra minute on each side of the window
    for (let m = 0; m < W + 1; m += 2) {
      const k = (m * 7) % 15; // 0..14 moved across the boundary between minute m and m+1
      recv[m] -= k;
      recv[m + 1] += k;
    }
    recv[1] -= 12; // edge: 12 writes Firestore counts in the window's first minute arrive as the minute before it
    recv[0] += 12;
    const insert = async (prefix: string, perMinute: number[], drop: (m: number, j: number) => boolean) => {
      const ids: string[] = [], srcs: string[] = [];
      perMinute.forEach((n, m) => {
        for (let j = 0; j < n; j++) {
          if (drop(m, j)) continue;
          ids.push(`${prefix}-${m}-${j}`);
          srcs.push(String((base + (m - 1) * 60_000 + j * 1000) * 1000)); // index 0 is the minute before the window
        }
      });
      await pool.query(
        `insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode)
         select i, 'skew/' || i, 'upsert', s, 'applied', 'observe' from unnest($1::text[], $2::bigint[]) t(i, s) on conflict (event_id) do nothing`,
        [ids, srcs]
      );
    };
    await insert("skew", recv, () => false);
    const fsSrc = async () => new Map(Array.from({ length: W }, (_, i) => [new Date(base + i * 60_000).toISOString(), { upserts: 33, deletes: 0 }] as const));
    const now = new Date(base + (W + 5) * 60_000);
    const rep = await runCompleteness(pool, fsSrc, { windowMinutes: W, settleMinutes: 5, now, coverageStartMs: 0 });
    expect(rep.minutes).toBe(W);
    expect(rep.gap).toBe(12); // only the edge transfer remains; the interior pairs cancel
    expect(rep.slack).toBe(33); // 0.5 * (33 + 33)
    expect(rep.alert).toBe(false);

    // the same traffic with 1% of the writes never delivered (every 100th write, spread over the window)
    await pool.query(`delete from cdc_received_events where event_id like 'skew-%'`);
    let n = 0;
    await insert("skew", recv, (m) => m >= 1 && m <= W && n++ % 100 === 0);
    const lossy = await runCompleteness(pool, fsSrc, { windowMinutes: W, settleMinutes: 5, now, coverageStartMs: 0 });
    expect(lossy.gap).toBeGreaterThan(lossy.slack);
    expect(lossy.gapPct).toBeGreaterThan(0.5);
    expect(lossy.alert).toBe(true);
  });
});

async function emulatorUp(): Promise<boolean> {
  try {
    await fetch(`http://${EMU}/`);
    return true;
  } catch {
    return false;
  }
}

describe("consumer against the Pub/Sub emulator", async () => {
  const up = requireService(await emulatorUp(), `a Pub/Sub emulator at ${EMU}`);
  const proj = `projects/sync-test-${Math.random().toString(16).slice(2, 8)}`;
  const topic = `${proj}/topics/cinder-events`;
  const subApply = `${proj}/subscriptions/cinder-apply`;
  const subObs = `${proj}/subscriptions/cinder-observe`;

  test.skipIf(!up)("observe then apply, dead letters, redelivery after a failed batch", async () => {
    const admin = new PubsubRest({ subscription: subApply, emulatorHost: EMU, pullTimeoutMs: 1500 });
    await admin.call("PUT", topic, {});
    await admin.call("PUT", subApply, { topic, ackDeadlineSeconds: 10 });
    await admin.call("PUT", subObs, { topic, ackDeadlineSeconds: 10 });
    const apply = new PubsubRest({ subscription: subApply, emulatorHost: EMU, pullTimeoutMs: 1500 });
    const observe = new PubsubRest({ subscription: subObs, emulatorHost: EMU, pullTimeoutMs: 1500 });

    const msgs = [];
    for (let i = 0; i < 120; i++) msgs.push(synthMessage({ path: `teams/tm${i}`, kind: "upsert", srcMicros: T + 10_000 + i, fields: { i: { integerValue: String(i) } } }));
    msgs.push(synthMessage({ path: "teams/tm0", kind: "delete", srcMicros: T + 20_000, oldUpdateMicros: T + 10_000 }));
    msgs.push(msgs[5]); // duplicate delivery
    msgs.push({ data: Buffer.from([0xff, 0xfe]).toString("base64"), attributes: { "ce-id": "bad-1", "ce-document": "teams/bad" } });
    await admin.publish(topic, msgs);

    // observe: counts, writes nothing
    let mode: CdcMode = "observe";
    const c1 = new CdcConsumer({ pool, apply, observe, batch: 50, readMode: () => mode, stopAfterIdlePulls: 2, log: () => {} });
    await c1.run();
    expect(c1.status.totals.received).toBe(122);
    expect(c1.status.totals.decodeErrors).toBe(1);
    expect((await pool.query(`select count(*)::int n from docstore_docs where path like 'teams/tm%'`)).rows[0].n).toBe(0);
    // observe writes minute stats (completeness needs them) but no dead letters
    const evMinute = new Date(Math.floor((T + 10_000) / 60e6) * 60e3);
    const obsStats = (await pool.query(`select received::int r, upserts::int u, deletes::int d from cdc_minute_stats where minute = $1`, [evMinute])).rows[0];
    expect(obsStats).toEqual({ r: 121, u: 120, d: 1 }); // 120 upserts + 1 delete; the duplicate counts once, the bad message is a decode error
    expect((await pool.query(`select count(*)::int n from cdc_dead_letters`)).rows[0].n).toBe(0);
    const comp = await runCompleteness(pool, async () => new Map([[evMinute.toISOString(), { upserts: 120, deletes: 1 }]]), { windowMinutes: 3, settleMinutes: 1, now: new Date(evMinute.getTime() + 3 * 60_000), coverageStartMs: 0 });
    expect(comp).toMatchObject({ firestore: 120, received: 120, gap: 0, deletes: { firestore: 1, received: 1 } });
    // path-level received log: one row per event id (the duplicate once), the undecodable one too, no data
    const recv = async () =>
      (await pool.query(`select kind, count(*)::int n, count(distinct path)::int p, min(mode) m from cdc_received_events where path like 'teams/%' group by kind order by kind`)).rows;
    expect(await recv()).toEqual([
      { kind: "delete", n: 1, p: 1, m: "observe" },
      { kind: "undecodable", n: 1, p: 1, m: "observe" },
      { kind: "upsert", n: 120, p: 120, m: "observe" },
    ]);
    const ag0 = (await pool.query(`select kind, src_us::text s, outcome from cdc_received_events where path = 'teams/tm0' order by src_us`)).rows;
    expect(ag0).toEqual([
      { kind: "upsert", s: String(T + 10_000), outcome: "applied" },
      { kind: "delete", s: String(T + 20_000), outcome: expect.any(String) },
    ]);
    expect(Object.keys((await pool.query(`select * from cdc_received_events limit 1`)).rows[0]).sort()).toEqual(["event_id", "kind", "mode", "outcome", "path", "received_at", "src_us"]);

    // apply with an injected failure on the first batch: it is nacked and redelivered
    mode = "apply";
    const c2 = new CdcConsumer({ pool, apply, observe, batch: 50, readMode: () => mode, stopAfterIdlePulls: 3, log: () => {} });
    const orig = c2.processBatch.bind(c2);
    let failed = false;
    c2.processBatch = async (sub, m, md) => {
      if (!failed) {
        failed = true;
        throw new Error("injected");
      }
      return orig(sub, m, md);
    };
    await c2.run();
    expect(c2.status.totals.failedBatches).toBe(1);
    const n = (await pool.query(`select count(*) filter (where not deleted)::int live, count(*) filter (where deleted)::int dead from docstore_docs where path like 'teams/tm%'`)).rows[0];
    expect(n).toEqual({ live: 119, dead: 1 });
    const dl = await pool.query(`select reason from cdc_dead_letters where event_id = 'bad-1'`);
    expect(dl.rowCount).toBe(1);
    expect(dl.rows[0].reason).toMatch(/^decode:/);
    const stats = (await pool.query(`select sum(received)::int r, sum(applied)::int a from cdc_minute_stats`)).rows[0];
    expect(stats.a).toBeGreaterThanOrEqual(120);
    // the apply pass re-reads the same events (other subscription, other process): the log does not double count
    expect((await pool.query(`select count(*)::int n from cdc_received_events where path like 'teams/%'`)).rows[0].n).toBe(122);

    // off: nothing is pulled
    mode = "off";
    await admin.publish(topic, [synthMessage({ path: "teams/late", kind: "upsert", srcMicros: T + 30_000, fields: {} })]);
    const c3 = new CdcConsumer({ pool, apply, batch: 50, readMode: () => mode, stopAfterIdlePulls: 3, log: () => {} });
    await c3.run();
    expect(await row("teams/late")).toBeUndefined();
    mode = "apply";
    const c4 = new CdcConsumer({ pool, apply, batch: 50, readMode: () => mode, stopAfterIdlePulls: 10, log: () => {} });
    const poll = setInterval(async () => ((await row("teams/late")) ? c4.stop() : null), 300);
    await c4.run();
    clearInterval(poll);
    expect((await row("teams/late"))!.deleted).toBe(false);
  }, 60_000);
});

describe("cutover fence: a late Firestore write never overwrites a newer Postgres-side row", () => {
  const nsWrite = (path: string, data: object) =>
    pool.query(
      `insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, split_part($1, '/', 1), split_part($1, '/', 1), split_part($1, '/', 2), $2::jsonb)
       on conflict (path) do update set data = excluded.data, deleted = false, update_time = now()`,
      [path, JSON.stringify(data)]
    );
  const setAuth = async (a: "firestore" | "postgres") => {
    const c = await pool.connect();
    try {
      return await setAuthority(c, a, "test");
    } finally {
      c.release();
    }
  };
  const conflictsFor = async (path: string) => (await pool.query(`select event_id, deleted, data, row_version::text rv from cdc_conflicts where path = $1`, [path])).rows;

  test("ownership test", () => {
    expect(postgresOwns(10, 10, null)).toBe(false); // written before the fence
    expect(postgresOwns(11, 10, null)).toBe(true); // written after the fence, not by the live copy
    expect(postgresOwns(11, 10, 11)).toBe(false); // the live copy's own write after the fence
    expect(postgresOwns(12, 10, 11)).toBe(true); // Postgres side wrote after the live copy
  });

  test("owned rows refuse late events; untouched rows still take them; rollback restores Firestore authority", async () => {
    const A = "fence/a"; // applied by the live copy before the fence, untouched after
    const B = "fence/b"; // applied by the live copy before, then written by the Postgres side
    const C = "fence/c"; // created by the Postgres side after the fence
    const D = "fence/d"; // applied by the live copy, then deleted by the Postgres side
    await apply([ev(A, "upsert", T + 10, { n: { integerValue: "1" } }), ev(B, "upsert", T + 10, { n: { integerValue: "1" } }), ev(D, "upsert", T + 10, { n: { integerValue: "1" } })]);
    expect((await readAuthority(pool)).authority).toBe("firestore");

    const f = await setAuth("postgres");
    expect(f.cutoverVersion! >= Number((await row(A))!.v)).toBe(true);

    await nsWrite(B, { ns: true });
    await nsWrite(C, { ns: "c" });
    await pool.query(`update docstore_docs set deleted = true, data = '{}', update_time = now() where path = $1`, [D]);
    const vB = (await row(B))!.v;

    // untouched row: a late (in-flight) Firestore write still lands, and a further one too (the live copy's own version)
    let r = await apply([ev(A, "upsert", T + 20, { n: { integerValue: "2" } }, "a2")]);
    expect(r.counts.applied).toBe(1);
    r = await apply([ev(A, "upsert", T + 30, { n: { integerValue: "3" } }, "a3")]);
    expect(r.counts.applied).toBe(1);
    expect((await row(A))!.data).toEqual({ n: 3 });

    // owned rows: refused, unchanged, no new version (no NOTIFY), recorded once even on redelivery
    r = await apply([ev(B, "upsert", T + 9_000_000_000, { n: { integerValue: "9" } }, "b9"), ev(C, "delete", T + 9_000_000_000, undefined, "c-del"), ev(D, "upsert", T + 9_000_000_000, { n: { integerValue: "9" } }, "d9")]);
    expect(r.counts.conflict).toBe(3);
    expect(r.counts.applied).toBe(0);
    expect(r.outcomes).toEqual(["conflict", "conflict", "conflict"]);
    expect((await row(B))!).toMatchObject({ data: { ns: true }, v: vB });
    expect((await row(C))!).toMatchObject({ data: { ns: "c" }, deleted: false });
    expect((await row(D))!.deleted).toBe(true);
    await apply([ev(B, "upsert", T + 9_000_000_000, { n: { integerValue: "9" } }, "b9")]);
    const cb = await conflictsFor(B);
    expect(cb.length).toBe(1);
    expect(cb[0]).toMatchObject({ event_id: "b9", deleted: false, data: { n: 9 }, rv: vB });
    expect((await conflictsFor(C))[0]).toMatchObject({ event_id: "c-del", deleted: true, data: null });

    // an event older than the ledger is still just stale
    r = await apply([ev(B, "upsert", T + 5, { n: { integerValue: "0" } }, "b0")]);
    expect(r.counts.stale).toBe(1);

    // observe mode counts the conflict and writes nothing
    r = await apply([ev(B, "upsert", T + 9_000_000_001, { n: { integerValue: "8" } }, "b8")], new Exclusions(), "observe");
    expect(r.counts.conflict).toBe(1);
    expect((await conflictsFor(B)).length).toBe(1);

    // rollback: Firestore is the authority again, the late write applies
    await setAuth("firestore");
    expect(await readAuthority(pool)).toEqual({ authority: "firestore", cutoverVersion: null });
    r = await apply([ev(B, "upsert", T + 9_000_000_002, { n: { integerValue: "7" } }, "b7")]);
    expect(r.counts.applied).toBe(1);
    expect((await row(B))!.data).toEqual({ n: 7 });
  });

  test("a Postgres-side write racing the apply is never overwritten (guard in the upsert)", async () => {
    const P = "fence/race";
    await apply([ev(P, "upsert", T + 10, { n: { integerValue: "1" } })]);
    await setAuth("postgres");
    const other = await pool.connect();
    try {
      // the Postgres side updates the row and holds the row lock; the live copy reads the old (pre-fence) version
      await other.query("begin");
      await other.query(`update docstore_docs set data = '{"ns":"race"}', update_time = now() where path = $1`, [P]);
      const pending = apply([ev(P, "upsert", T + 9_000_000_000, { n: { integerValue: "9" } }, "race9")]);
      await new Promise((res) => setTimeout(res, 300));
      await other.query("commit");
      const r = await pending;
      expect(r.counts.conflict).toBe(1);
      expect((await row(P))!.data).toEqual({ ns: "race" });
      expect((await conflictsFor(P)).length).toBe(1);
    } finally {
      other.release();
      await setAuth("firestore");
    }
  });
});

describe("dual write next to the live copy, and the reverse replay's own events", () => {
  const setAuth = async (a: "firestore" | "postgres") => {
    const c = await pool.connect();
    try {
      return await setAuthority(c, a, "test");
    } finally {
      c.release();
    }
  };

  test("a version the switch's mirror recorded is the baseline: an older live-copy event is stale", async () => {
    // The table @cinderdb/switch keeps next to docstore_docs (same columns).
    await pool.query(`create table if not exists cinder_mirror_versions (
      path text collate "C" primary key, v_seconds bigint not null, v_nanos integer not null,
      doc_exists boolean not null, mirrored_at timestamptz not null default now())`);
    const P = "mirror/a";
    // The mirror copied the state of T + 2 s (its own write to docstore_docs plus its version row).
    await pool.query(
      `insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, 'mirror', 'mirror', 'a', '{"n":2}'::jsonb)`,
      [P]
    );
    const s = Math.floor((T + 2_000_000) / 1e6);
    await pool.query(`insert into cinder_mirror_versions (path, v_seconds, v_nanos, doc_exists) values ($1, $2, $3, true)`, [P, s, ((T + 2_000_000) % 1_000_000) * 1000]);
    await pool.query(`insert into cinder_mirror_versions (path, v_seconds, v_nanos, doc_exists) values ('mirror/placeholder', -1, 0, false)`);

    // A late event of T + 1 s must not overwrite it, the same time neither, a newer one applies.
    let r = await apply([ev(P, "upsert", T + 1_000_000, { n: { integerValue: "1" } })]);
    expect(r.outcomes).toEqual(["stale"]);
    r = await apply([ev(P, "upsert", T + 2_000_000, { n: { integerValue: "2" } })]);
    expect(r.outcomes).toEqual(["stale"]);
    expect((await row(P))!.data).toEqual({ n: 2 });
    r = await apply([ev(P, "delete", T + 1_500_000)]);
    expect(r.outcomes).toEqual(["stale"]);
    r = await apply([ev(P, "upsert", T + 3_000_000, { n: { integerValue: "3" } })]);
    expect(r.outcomes).toEqual(["applied"]);
    expect((await row(P))!.data).toEqual({ n: 3 });
    // A placeholder version row (-1) is no baseline.
    r = await apply([ev("mirror/placeholder", "upsert", T + 10, { n: { integerValue: "1" } })]);
    expect(r.outcomes).toEqual(["applied"]);
  });

  test("events the reverse replay caused are skipped, not refused by the fence, and the ledger takes them as Firestore's", async () => {
    await ensureCdcSchema(pool);
    await pool.query(REVERSE_REPLAY_SQL);
    const A = "replay/a"; // written on Postgres after the fence, replayed, unchanged since
    const B = "replay/b"; // replayed, then written on Postgres again
    const C = "replay/c"; // deleted on Postgres after the fence, the delete replayed
    await apply([ev(A, "upsert", T + 10, { n: { integerValue: "1" } }), ev(B, "upsert", T + 10, { n: { integerValue: "1" } }), ev(C, "upsert", T + 10, { n: { integerValue: "1" } })]);
    await setAuth("postgres");
    try {
      await pool.query(`update docstore_docs set data = '{"pg":1}', update_time = now() where path = any($1::text[])`, [[A, B]]);
      await pool.query(`update docstore_docs set data = '{}', deleted = true, update_time = now() where path = $1`, [C]);
      const vA = Number((await row(A))!.v);
      const vB = Number((await row(B))!.v);
      const vC = Number((await row(C))!.v);
      const replayAt = T + 5_000_000;
      await pool.query(
        `insert into cdc_reverse_replay (path, row_version, action, fs_update_us) values ($1, $2, 'set', $3), ($4, $5, 'set', $3), ($6, $7, 'delete', $3)`,
        [A, vA, replayAt, B, vB, C, vC]
      );
      await pool.query(`update docstore_docs set data = '{"pg":2}', update_time = now() where path = $1`, [B]);

      // The replay's own change events (at its commit time) arrive while the fence is still set.
      const r = await apply([ev(A, "upsert", replayAt, { pg: { integerValue: "1" } }, "echo-a"), ev(B, "upsert", replayAt, { pg: { integerValue: "1" } }, "echo-b")]);
      expect(r.outcomes).toEqual(["skipped", "skipped"]);
      expect(r.counts.skipReasons.reverse_replay).toBe(2);
      expect(r.counts.conflict).toBe(0);
      expect((await pool.query(`select count(*)::int n from cdc_conflicts where path = any($1::text[])`, [[A, B]])).rows[0].n).toBe(0);
      expect((await row(A))!.data).toEqual({ pg: 1 });
      expect((await row(B))!.data).toEqual({ pg: 2 });
      // A is Firestore's again (its state is on Firestore now); B changed after the replay, so it is not.
      const led = (await pool.query(`select path, src_us::text s, row_version::text rv from cdc_ledger where path = any($1::text[]) order by path`, [[A, B]])).rows;
      expect(led[0]).toMatchObject({ path: A, s: String(replayAt), rv: String(vA) });
      expect(Number(led[1].s)).toBe(T + 10);

      // A genuine later Firestore write to B is still refused by the fence.
      const late = await apply([ev(B, "upsert", replayAt + 1, { n: { integerValue: "9" } }, "late-b")]);
      expect(late.outcomes).toEqual(["conflict"]);

      // The emulator's delete events carry whole seconds, so the echo of a replayed delete can be later than the
      // replay's commit time; while the row is still that tombstone it is an echo all the same.
      const del = await apply([ev(C, "delete", replayAt + 900_000, undefined, "echo-c")]);
      expect(del.outcomes).toEqual(["skipped"]);
      expect((await row(C))!).toMatchObject({ deleted: true, v: String(vC) });
    } finally {
      await setAuth("firestore");
    }
    // After the rollback, an older echo for A is stale; a newer Firestore write applies.
    let r = await apply([ev(A, "upsert", T + 4_000_000, { n: { integerValue: "0" } })]);
    expect(r.outcomes).toEqual(["skipped"]);
    r = await apply([ev(A, "upsert", T + 6_000_000, { n: { integerValue: "6" } })]);
    expect(r.outcomes).toEqual(["applied"]);
    expect((await row(A))!.data).toEqual({ n: 6 });
  });
});

describe("sweep: listed Firestore writes vs the received log", () => {
  test("matched, missing, newer-event-only, outside the window, nested paths not counted", async () => {
    const W0 = T + 1_000_000_000; // window [W0, W0 + 60 s)
    const W1 = W0 + 60_000_000;
    await pool.query(
      `insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode) values
        ('sw1', 'sweepc/a', 'upsert', $1, 'applied', 'observe'),
        ('sw2', 'sweepc/c', 'upsert', $2, 'applied', 'observe'),
        ('sw3', 'sweepc/a/sub/x', 'upsert', $1, 'applied', 'observe')`,
      [W0 + 5, W0 + 30]
    );
    const rep = await compareWithReceived(pool, "sweepc", W0, W1, [
      { path: "sweepc/a", updateMicros: W0 + 5 }, // delivered
      { path: "sweepc/b", updateMicros: W0 + 10 }, // never delivered
      { path: "sweepc/c", updateMicros: W0 + 20 }, // only an event with another src time
      { path: "sweepc/d", updateMicros: W1 + 1 }, // written after the window: ignored
    ]);
    expect(rep).toMatchObject({ writtenInWindow: 3, matched: 1, missing: 1, newerEventOnly: 1, eventsForColl: 2 });
    expect(rep.missingIds).toEqual([{ path: "sweepc/b", updateTime: new Date((W0 + 10) / 1000).toISOString() }]);
  });
});

describe("existence check: undelivered deletes", () => {
  test("weighted sampling, exclusions, delivered / late / missed deletes, observe vs apply repair, watch cap", async () => {
    const mk = Array.from({ length: 30 }, (_, i) => `mk/m${i}`);
    const excluded = "workspaces/testWs/mk/x"; // under a protected path (rules protect)
    const rules = new PathRules({ protect: ["workspaces/testWs"] });
    // rows from a trigger-less bulk load (version 1): Firestore origin, so the check samples them
    const nsOnly = "mk/postgresOnly"; // written only by the Postgres side (normal version), not in Firestore
    for (const p of [...mk, excluded]) {
      const segs = p.split("/");
      await pool.query(
        `set session_replication_role = replica;
         insert into docstore_docs (path, parent, coll_id, doc_id, data, version) values ('${p}', '${segs.slice(0, -1).join("/")}', 'mk', '${segs[segs.length - 1]}', '{}', 1);
         set session_replication_role = origin;`
      );
    }
    await pool.query(`insert into docstore_docs (path, parent, coll_id, doc_id, data) values ($1, 'mk', 'mk', 'postgresOnly', '{"ns":1}')`, [nsOnly]);
    // mk gets deletes (one received delete event) so it is weighted
    await pool.query(`insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode) values ('mk-old-del', 'mk/old', 'delete', 1, 'applied', 'observe')`);
    const fs = new Set<string>((await pool.query(`select path from docstore_docs where not deleted`)).rows.map((x) => x.path));
    fs.delete(nsOnly);
    fs.delete("mk/m0"); // already gone before its first check (no baseline)
    const exists = async (ps: string[]) => new Set(ps.filter((p) => fs.has(p)));
    let now = Date.now() * 1000;
    const head = async (us: number, id: string) =>
      pool.query(`insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode) values ($1, 'other/x', 'upsert', $2, 'applied', 'observe')`, [id, us]);
    const run = (mode: "observe" | "apply", extra: Partial<Parameters<typeof runExistCheck>[0]> = {}) =>
      runExistCheck({ pool, exists, mode, rules, nowMicros: () => now, newPerRun: 400, uniformShare: 0, ratePerSec: Infinity, extraWeights: {}, ...extra });
    const status = async (p: string) => (await pool.query(`select status from cdc_exist_watch where path = $1`, [p])).rows[0]?.status;

    // run 1 (room for every candidate): every mk row is sampled (weighted), the excluded one never;
    // m0 is unbaselined in observe. Other tests left delete events too, so mk shares the weight.
    let r = await run("observe", { newPerRun: 5000, maxWatch: 10000 });
    expect(r.weights.mk).toBeGreaterThanOrEqual(1);
    expect(r.unbaselined).toBe(1);
    const watched = new Set((await pool.query(`select path from cdc_exist_watch`)).rows.map((x) => x.path));
    for (const p of mk) expect(watched.has(p)).toBe(true);
    expect(watched.has(excluded)).toBe(false);
    expect(watched.has(nsOnly)).toBe(false); // Postgres-side-only rows are never sampled
    expect(await status("mk/m0")).toBe("unbaselined");

    // m1 deleted and delivered, m2 deleted and never delivered, m3 deleted with the event arriving late
    fs.delete("mk/m1");
    fs.delete("mk/m2");
    fs.delete("mk/m3");
    await pool.query(`insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode) values ('m1-del', 'mk/m1', 'delete', $1, 'applied', 'observe')`, [now + 10_000_000]);
    now += 60_000_000;
    r = await run("observe", { newPerRun: 0 });
    expect(r).toMatchObject({ goneDelivered: 1, gonePending: 2, goneMissed: 0 });

    await pool.query(`insert into cdc_received_events (event_id, path, kind, src_us, outcome, mode) values ('m3-del', 'mk/m3', 'delete', $1, 'applied', 'observe')`, [now - 5_000_000]);
    now += 200_000_000;
    await head(now - 1_000_000, "head-1"); // the received log has caught up past the gone time
    r = await run("observe", { newPerRun: 0 });
    expect(r).toMatchObject({ goneDelivered: 1, goneMissed: 1, repaired: 0 });
    expect(r.missedIds).toEqual(["mk/m2"]);
    expect(r.missedByColl).toEqual({ mk: 1 });
    expect((await row("mk/m2"))!.deleted).toBe(false); // observe: reported, not repaired

    // pending stays pending while the received log has not caught up (consumer stopped)
    fs.delete("mk/m5");
    now += 60_000_000;
    await run("observe", { newPerRun: 0 });
    now += 300_000_000;
    r = await run("observe", { newPerRun: 0 });
    expect(r.gonePending).toBe(1);
    expect(await status("mk/m5")).toBe("gone_pending");

    // apply mode: a missed delete is repaired with a tombstone at the time it was seen gone
    await head(now + 1_000_000, "head-2");
    fs.delete("mk/m4");
    now += 60_000_000;
    r = await run("apply", { newPerRun: 0 });
    // m5: settled and the log has caught up past its gone time -> missed now; m4 just went pending
    expect(r).toMatchObject({ goneMissed: 1, repaired: 1, gonePending: 1 });
    expect(r.missedIds).toEqual(["mk/m5"]);
    expect((await row("mk/m5"))!.deleted).toBe(true);
    now += 200_000_000;
    await head(now, "head-3");
    r = await run("apply", { newPerRun: 0 });
    expect(r).toMatchObject({ goneMissed: 1, repaired: 1, gonePending: 0 });
    expect(r.missedIds).toEqual(["mk/m4"]);
    expect((await row("mk/m4"))!.deleted).toBe(true);
    expect((await row("mk/m2"))!.deleted).toBe(false); // missed in observe earlier: never repaired retroactively
    expect((await pool.query(`select count(*)::int n from cdc_exist_watch where repaired`)).rows[0].n).toBe(2);
    expect((await row(nsOnly))!).toMatchObject({ deleted: false, data: { ns: 1 } }); // apply mode never tombstoned it

    // a watched row the Postgres side rewrites and Firestore then deletes is not the live copy's to delete
    await pool.query(`update docstore_docs set data = '{"ns":2}' where path = 'mk/m6'`);
    fs.delete("mk/m6");
    now += 60_000_000;
    await run("apply", { newPerRun: 0 });
    now += 200_000_000;
    await head(now, "head-4");
    r = await run("apply", { newPerRun: 0 });
    expect(await status("mk/m6")).toBe("gone_postgres");
    expect((await row("mk/m6"))!).toMatchObject({ deleted: false, data: { ns: 2 } });

    // the watch cap bounds new samples
    const watching = (await pool.query(`select count(*)::int n from cdc_exist_watch where status in ('watching', 'gone_pending')`)).rows[0].n;
    r = await run("observe", { maxWatch: watching });
    expect(r.sampledNew).toBe(0);
    expect((await pool.query(`select count(*)::int n from cdc_exist_runs`)).rows[0].n).toBeGreaterThanOrEqual(7);
  });
});
