// Apply readiness: catch-up from a queued backlog onto a bulk-loaded docstore, checked against a model of Firestore.
// Synthetic data only, a throwaway local Postgres database (pg.ts), Pub/Sub emulator for the consumer path (skipped
// if it is down).
//
// The model: every path has a random history of creates, updates (resolved transforms: increments, server
// timestamps, array unions), deletes and re-creates. The docstore starts as the dump at time D (version 1 rows),
// plus rows the Postgres side wrote (Postgres-side-only, mirrored rows edited on the Postgres side, a protected
// subtree). The backlog holds every event from time B on, with duplicates, delivered in random order and in
// random batch sizes. After catch-up every mirrored path must equal Firestore's final state; Postgres-side rows must
// survive (Postgres-side-only and excluded untouched, overwritten ones copied to cdc_overwritten).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { ensureSchema } from "@cinderdb/core";
import { installChangeFeed } from "@cinderdb/realtime";
import { applyEvents, setAuthority } from "../apply";
import { CdcConsumer } from "../consumer";
import { decodeMessage, type CdcEvent } from "../event-decode";
import { synthMessage, microsToRfc3339 } from "../event-encode";
import { audit } from "../ownership";
import { PubsubRest } from "../pubsub-rest";
import { runReconcile } from "../reconcile";
import { Exclusions, PathRules } from "../rules";
import { ensureCdcSchema } from "../schema";
import type { SourceDoc } from "@cinderdb/backfill/types";
import { canonicalJson } from "@cinderdb/backfill/canonical";

import { requireService } from "@cinderdb/core/testing";
import { createTestDb, type TestDb } from "./pg";

// `bun run test` starts a Pub/Sub emulator (CINDER_TEST_PUBSUB_EMULATOR); run alone, PUBSUB_EMULATOR_HOST.
const EMU = process.env.CINDER_TEST_PUBSUB_EMULATOR ?? process.env.PUBSUB_EMULATOR_HOST ?? "localhost:8085";
const T = 1_765_000_000_000_000;
const SEC = 1_000_000;

let db: TestDb;
let pool: pg.Pool;
// A protected subtree (rules protect) and a dropped collection, the way an app configures its target.
const RULES = new PathRules({ protect: ["workspaces/testWs", "users/testWs"], exclude: ["internal"] });

async function freshDb() {
  db = await createTestDb("cinder_sync_catchup");
  pool = new pg.Pool({ connectionString: db.url, max: 8 });
  pool.on("error", () => {});
  await ensureSchema(pool);
  await installChangeFeed(pool);
  await ensureCdcSchema(pool);
}

async function dropDb() {
  await pool.end().catch(() => {});
  await db.drop();
}

beforeAll(freshDb);
afterAll(dropDb);

// ---------- deterministic random ----------
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- Firestore model ----------
interface Op {
  path: string;
  kind: "upsert" | "delete";
  at: number;
  createAt?: number;
  fields?: Record<string, any>;
  id: string;
}

/** Random histories. Upserts carry the after-state Firestore emits, i.e. transforms already resolved. */
function histories(rand: () => number, paths: string[], from: number, to: number): Op[] {
  const ops: Op[] = [];
  for (const path of paths) {
    let t = from + Math.floor(rand() * (to - from) * 0.3);
    let exists = false;
    let createAt = 0;
    let n = 0;
    let tags: string[] = [];
    const steps = 1 + Math.floor(rand() * 6);
    for (let k = 0; k < steps && t < to; k++) {
      const del = exists && rand() < 0.25;
      if (del) {
        ops.push({ path, kind: "delete", at: t, id: `${path}#${k}` });
        exists = false;
        n = 0;
        tags = [];
      } else {
        if (!exists) createAt = t;
        exists = true;
        n += 1 + Math.floor(rand() * 5); // FieldValue.increment
        if (rand() < 0.5) tags = [...new Set([...tags, `t${Math.floor(rand() * 4)}`])]; // arrayUnion
        ops.push({
          path,
          kind: "upsert",
          at: t,
          createAt,
          id: `${path}#${k}`,
          fields: {
            n: { integerValue: String(n) },
            at: { timestampValue: microsToRfc3339(t) }, // serverTimestamp resolves to the commit time
            tags: { arrayValue: { values: tags.map((x) => ({ stringValue: x })) } },
            nested: { mapValue: { fields: { k: { stringValue: `v${k}` }, big: { integerValue: "9007199254740993" } } } },
          },
        });
      }
      t += 1 + Math.floor(rand() * ((to - from) / 6));
    }
  }
  return ops;
}

const toEvent = (o: Op): CdcEvent =>
  decodeMessage(synthMessage({ path: o.path, kind: o.kind, srcMicros: o.at, createMicros: o.createAt, fields: o.fields, id: o.id, oldUpdateMicros: o.kind === "delete" ? o.at - 1 : undefined }));

/** Firestore state at time t: path -> last upsert (live) or null (deleted / never existed). */
function stateAt(ops: Op[], t: number): Map<string, Op | null> {
  const m = new Map<string, Op | null>();
  for (const o of [...ops].sort((a, b) => a.at - b.at)) if (o.at <= t) m.set(o.path, o.kind === "upsert" ? o : null);
  return m;
}

async function loadDump(state: Map<string, Op | null>) {
  const c = await pool.connect();
  try {
    await c.query("set session_replication_role = replica");
    for (const [path, o] of state) {
      if (!o) continue;
      const e = toEvent(o);
      const segs = path.split("/");
      await c.query(
        `insert into docstore_docs (path, parent, coll_id, doc_id, data, create_time, update_time, version)
         values ($1, $2, $3, $4, $5::jsonb, timestamptz 'epoch' + $6::bigint * interval '1 microsecond', timestamptz 'epoch' + $7::bigint * interval '1 microsecond', 1)`,
        [path, segs.slice(0, -1).join("/"), segs[segs.length - 2], segs[segs.length - 1], JSON.stringify(e.data), o.createAt, o.at]
      );
    }
  } finally {
    await c.query("set session_replication_role = origin").catch(() => {});
    c.release();
  }
}

const nsWrite = (path: string, data: object, deleted = false) => {
  const segs = path.split("/");
  return pool.query(
    `insert into docstore_docs (path, parent, coll_id, doc_id, data, deleted) values ($1, $2, $3, $4, $5::jsonb, $6)
     on conflict (path) do update set data = excluded.data, deleted = excluded.deleted, update_time = now()`,
    [path, segs.slice(0, -1).join("/"), segs[segs.length - 2], segs[segs.length - 1], JSON.stringify(data), deleted]
  );
};

async function docs(paths: string[]) {
  const r = await pool.query(`select path, data, deleted, ((extract(epoch from update_time) * 1000000)::bigint)::text u from docstore_docs where path = any($1::text[])`, [paths]);
  return new Map(r.rows.map((x) => [x.path as string, x as { data: any; deleted: boolean; u: string }]));
}

/** Paths whose docstore row differs from Firestore's final state (data, deleted flag, update time). */
async function diffAgainst(final: Map<string, Op | null>): Promise<string[]> {
  const ds = await docs([...final.keys()]);
  const bad: string[] = [];
  for (const [p, o] of final) {
    const d = ds.get(p);
    if (!o) {
      if (d && !d.deleted) bad.push(p);
      continue;
    }
    if (!d || d.deleted || canonicalJson(d.data) !== canonicalJson(toEvent(o).data) || d.u !== String(o.at)) bad.push(p);
  }
  return bad;
}

function backlogFrom(rand: () => number, ops: Op[], b: number): CdcEvent[] {
  const evs = ops.filter((o) => o.at >= b).map(toEvent);
  const dups = evs.filter(() => rand() < 0.15); // at-least-once redelivery
  const all = [...evs, ...dups];
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

async function applyInRandomBatches(rand: () => number, evs: CdcEvent[], ex: Exclusions) {
  const totals = { applied: 0, stale: 0, conflict: 0, skipped: 0 };
  for (let i = 0; i < evs.length; ) {
    const n = 1 + Math.floor(rand() * 60);
    const c = await pool.connect();
    try {
      const r = await applyEvents(c, evs.slice(i, i + n), { exclusions: ex, rules: RULES, mode: "apply" });
      for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += r.counts[k];
    } finally {
      c.release();
    }
    i += n;
  }
  return totals;
}

const reconcileFetch = (final: Map<string, Op | null>) => async (paths: string[]) => {
  const m = new Map<string, SourceDoc>();
  for (const p of paths) {
    const o = final.get(p);
    if (o) m.set(p, { path: p, data: toEvent(o).data as any, createMicros: o.createAt, updateMicros: o.at });
  }
  return m;
};

const mirrored = (n: number) =>
  Array.from({ length: n }, (_, i) => (i % 3 === 0 ? `teams/a${i}` : i % 3 === 1 ? `rooms/r${i % 7}/messages/m${i}` : `users/u${i}`));

describe("catch-up from the backlog onto the dump", () => {
  for (const seed of [1, 2, 3]) {
    test(`seed ${seed}: full backlog (B <= D), out of order, duplicates, deletes, re-creates`, async () => {
      await dropDb();
      await freshDb();
      const rand = rng(seed);
      const paths = mirrored(150);
      const ops = histories(rand, paths, T, T + 3000 * SEC);
      const D = T + 1200 * SEC;
      const B = T + 900 * SEC; // backlog starts before the dump: no gap
      await loadDump(stateAt(ops, D));

      // Postgres-side rows
      const nsOnly = ["translations/en", "variables/v1", "rooms/postgresOnly1"];
      for (const p of nsOnly) await nsWrite(p, { ns: p });
      const excluded = ["workspaces/testWs/agents/x", "users/testWs"];
      for (const p of excluded) await nsWrite(p, { mine: true });
      const liveAtD = [...stateAt(ops, D)].filter(([, o]) => o).map(([p]) => p);
      const edited = liveAtD.slice(0, 5); // mirrored rows the Postgres side edited after the dump
      for (const p of edited) await nsWrite(p, { nsEdit: p });

      // protected paths get Firestore events too; they must be skipped
      const exOps: Op[] = excluded.map((p, i) => ({ path: p, kind: "upsert", at: D + (i + 1) * SEC, createAt: D, id: `ex${i}`, fields: { prod: { booleanValue: true } } }));
      const backlog = [...backlogFrom(rand, ops, B), ...exOps.map(toEvent)];

      const ex = await Exclusions.load(pool, RULES);
      const totals = await applyInRandomBatches(rand, backlog, ex);
      expect(totals.conflict).toBe(0);
      expect(totals.skipped).toBe(excluded.length);

      const final = stateAt(ops, Infinity);
      // every path equals Firestore, except Postgres-side edits of mirrored rows that no later event has replaced yet
      // any backlog event (time >= B) replaces a Postgres-side edit: the edit removed the dump baseline (version 1)
      const later = edited.filter((p) => ops.some((o) => o.path === p && o.at >= B));
      const notYet = edited.filter((p) => !later.includes(p));
      expect((await diffAgainst(final)).sort()).toEqual([...notYet].sort());

      // Postgres-side rows: only-Postgres-side and excluded untouched
      const ds = await docs([...nsOnly, ...excluded]);
      for (const p of nsOnly) expect(ds.get(p)!).toMatchObject({ deleted: false, data: { ns: p } });
      for (const p of excluded) expect(ds.get(p)!).toMatchObject({ deleted: false, data: { mine: true } });
      // edited mirrored rows that got a later event were replaced, and their Postgres-side version kept in cdc_overwritten
      const kept = (await pool.query(`select path, data from cdc_overwritten where path = any($1::text[]) order by path`, [edited])).rows;
      expect(kept.map((r) => r.path).sort()).toEqual([...later].sort());
      for (const r of kept) expect(r.data).toEqual({ nsEdit: r.path });
      // the live copy's own rows and bulk-loaded rows were never copied
      expect(Number((await pool.query(`select count(*) n from cdc_overwritten`)).rows[0].n)).toBe(later.length);

      // replaying the whole backlog again changes nothing (idempotent): no new versions
      const vBefore = (await pool.query(`select max(version)::text v from docstore_docs`)).rows[0].v;
      const again = await applyInRandomBatches(rand, backlog, ex);
      expect(again.applied).toBe(0);
      expect((await pool.query(`select max(version)::text v from docstore_docs`)).rows[0].v).toBe(vBefore);

      // apply-mode reconcile against the model: the remaining Postgres-side edits of mirrored rows are replaced (and
      // copied first), Postgres-side-only rows are reported and never tombstoned
      const rec = await runReconcile({ pool, fetch: reconcileFetch(final), mode: "apply", paths: [...final.keys(), ...nsOnly], nowMicros: () => T + 10_000 * SEC });
      expect(rec).toMatchObject({ mismatched: notYet.length, repaired: notYet.length, postgresOnly: nsOnly.length });
      expect(await diffAgainst(final)).toEqual([]);
      expect(Number((await pool.query(`select count(*) n from cdc_overwritten`)).rows[0].n)).toBe(edited.length);
      const after = await docs(nsOnly);
      for (const p of nsOnly) expect(after.get(p)!).toMatchObject({ deleted: false, data: { ns: p } });
    }, 60_000);
  }

  test("gap between the dump and the backlog start (B > D): reconcile (or a second backfill run) closes it", async () => {
    await dropDb();
    await freshDb();
    const rand = rng(42);
    const paths = mirrored(200);
    const ops = histories(rand, paths, T, T + 3000 * SEC);
    const D = T + 1000 * SEC;
    const B = T + 1600 * SEC;
    await loadDump(stateAt(ops, D));
    const ex = await Exclusions.load(pool, RULES);
    await applyInRandomBatches(rand, backlogFrom(rand, ops, B), ex);
    const final = stateAt(ops, Infinity);
    // exactly the paths whose last change fell in (D, B) are behind
    const atD = stateAt(ops, D);
    const expectBehind = [...final.keys()].filter((p) => {
      const last = Math.max(...ops.filter((o) => o.path === p).map((o) => o.at));
      return last > D && last < B && !(final.get(p) === null && !atD.get(p)); // never existed in docstore and gone now: nothing to fix
    });
    const behind = await diffAgainst(final);
    expect(behind.sort()).toEqual(expectBehind.sort());
    expect(behind.length).toBeGreaterThan(0);
    // apply-mode reconcile over those paths repairs every one (missing-in-Firestore ones become tombstones,
    // because they have Firestore origin: version 1 bulk-loaded rows or rows of the live copy)
    const rec = await runReconcile({ pool, fetch: reconcileFetch(final), mode: "apply", paths: [...final.keys()], nowMicros: () => T + 10_000 * SEC });
    expect(rec.repaired).toBe(behind.length);
    expect(await diffAgainst(final)).toEqual([]);
  }, 60_000);

  test("fence in the middle of the catch-up: rows the Postgres side wrote after it are never overwritten", async () => {
    await dropDb();
    await freshDb();
    const rand = rng(7);
    const paths = mirrored(120);
    const ops = histories(rand, paths, T, T + 3000 * SEC);
    const D = T + 800 * SEC;
    await loadDump(stateAt(ops, D));
    const ex = await Exclusions.load(pool, RULES);
    const backlog = backlogFrom(rand, ops, T);
    const half = Math.floor(backlog.length / 2);
    await applyInRandomBatches(rand, backlog.slice(0, half), ex);
    const c = await pool.connect();
    try {
      await setAuthority(c, "postgres", "test");
    } finally {
      c.release();
    }
    // the Postgres side writes a few paths that still have Firestore events in the second half
    const pending = [...new Set(backlog.slice(half).map((e) => e.path))].slice(0, 6);
    for (const p of pending) await nsWrite(p, { owner: "postgres" });
    const created = "teams/createdOnPostgres";
    await nsWrite(created, { owner: "postgres" });
    const tot = await applyInRandomBatches(rand, backlog.slice(half), ex);
    expect(tot.conflict).toBeGreaterThan(0);
    const ds = await docs([...pending, created]);
    for (const p of [...pending, created]) expect(ds.get(p)!).toMatchObject({ deleted: false, data: { owner: "postgres" } });
    // every refused event is stored for review, nothing was copied to cdc_overwritten for fenced rows
    const conf = (await pool.query(`select distinct path from cdc_conflicts`)).rows.map((r) => r.path).sort();
    expect(conf.every((p) => pending.includes(p))).toBe(true);
    expect(Number((await pool.query(`select count(*) n from cdc_overwritten where path = any($1::text[])`, [pending])).rows[0].n)).toBe(0);
    // every other path equals Firestore
    const final = stateAt(ops, Infinity);
    for (const p of pending) final.delete(p);
    expect(await diffAgainst(final)).toEqual([]);
    const cc = await pool.connect();
    try {
      await setAuthority(cc, "firestore", "test");
    } finally {
      cc.release();
    }
  }, 60_000);

  test("audit classifies every row without Firestore origin", async () => {
    await dropDb();
    await freshDb();
    await loadDump(new Map([["users/dumped", { path: "users/dumped", kind: "upsert", at: T, createAt: T, id: "d", fields: {} }]]));
    await nsWrite("workspaces/testWs/x/y", {});
    await nsWrite("rooms/a/messages/c/internal/lock", {});
    await nsWrite("users/dumped", { edited: true }); // mirrored, Firestore has it
    await nsWrite("translations/en", {});
    const c = await pool.connect();
    try {
      await applyEvents(c, [toEvent({ path: "users/cdc", kind: "upsert", at: T, createAt: T, id: "c", fields: {} })], { exclusions: new Exclusions(), mode: "apply" });
    } finally {
      c.release();
    }
    const calls: string[][] = [];
    const rep = await audit(
      pool,
      async (ps) => {
        calls.push(ps);
        return new Set(ps.filter((p) => p === "users/dumped"));
      },
      { rules: RULES }
    );
    expect(rep.rows).toBe(4); // the bulk-loaded row (edited) counts, the live copy's row does not
    expect(rep.byClass).toEqual({ excluded: 1, not_mirrored: 1, mirrored_will_be_replaced: 1, postgres_only: 1 });
    expect(calls.flat().sort()).toEqual(["translations/en", "users/dumped"]);
  });
});

describe("consumer catch-up through the apply subscription (Pub/Sub emulator)", async () => {
  const up = requireService(await fetch(`http://${EMU}/v1/projects/x/topics`).then(() => true, () => false), `a Pub/Sub emulator at ${EMU}`);
  test.skipIf(!up)("observe drained its own subscription; apply drains the queued backlog to the model state", async () => {
    await dropDb();
    await freshDb();
    const rand = rng(11);
    const paths = mirrored(100);
    const ops = histories(rand, paths, T, T + 3000 * SEC);
    const D = T + 1000 * SEC;
    await loadDump(stateAt(ops, D));
    const proj = `projects/catchup-${Math.random().toString(16).slice(2, 8)}`;
    const topic = `${proj}/topics/cinder-events`;
    const subApply = `${proj}/subscriptions/cinder-apply`;
    const subObs = `${proj}/subscriptions/cinder-observe`;
    const admin = new PubsubRest({ subscription: subApply, emulatorHost: EMU, pullTimeoutMs: 1500 });
    await admin.call("PUT", topic, {});
    await admin.call("PUT", subApply, { topic, ackDeadlineSeconds: 10 });
    await admin.call("PUT", subObs, { topic, ackDeadlineSeconds: 10 });
    const evOps = ops.filter((o) => o.at >= T + 500 * SEC);
    const msgs = evOps.map((o) => synthMessage({ path: o.path, kind: o.kind, srcMicros: o.at, createMicros: o.createAt, fields: o.fields, id: o.id, oldUpdateMicros: o.kind === "delete" ? o.at - 1 : undefined }));
    for (let i = msgs.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [msgs[i], msgs[j]] = [msgs[j], msgs[i]];
    }
    for (let i = 0; i < msgs.length; i += 100) await admin.publish(topic, msgs.slice(i, i + 100));
    const apply = new PubsubRest({ subscription: subApply, emulatorHost: EMU, pullTimeoutMs: 1500 });
    const observe = new PubsubRest({ subscription: subObs, emulatorHost: EMU, pullTimeoutMs: 1500 });

    let mode: "observe" | "apply" = "observe";
    const c1 = new CdcConsumer({ pool, apply, observe, batch: 37, readMode: () => mode, stopAfterIdlePulls: 2, log: () => {} });
    await c1.run();
    expect(c1.status.totals.received).toBe(msgs.length);
    const before = await diffAgainst(stateAt(ops, Infinity));
    expect(before.length).toBeGreaterThan(0); // observe wrote nothing

    mode = "apply"; // the switch: the apply subscription still holds every event
    const c2 = new CdcConsumer({ pool, apply, observe, batch: 37, readMode: () => mode, stopAfterIdlePulls: 3, log: () => {} });
    await c2.run();
    expect(c2.status.totals.received).toBe(msgs.length);
    expect(c2.status.totals.failedBatches).toBe(0);
    expect(await diffAgainst(stateAt(ops, Infinity))).toEqual([]);
    // rollback to observe is just the mode: nothing more is written
    mode = "observe";
    const vBefore = (await pool.query(`select max(version)::text v from docstore_docs`)).rows[0].v;
    await admin.publish(topic, [synthMessage({ path: "teams/afterRollback", kind: "upsert", srcMicros: T + 9000 * SEC, fields: {} })]);
    const c3 = new CdcConsumer({ pool, apply, observe, batch: 37, readMode: () => mode, stopAfterIdlePulls: 2, log: () => {} });
    await c3.run();
    expect((await pool.query(`select max(version)::text v from docstore_docs`)).rows[0].v).toBe(vBefore);
  }, 60_000);
});
