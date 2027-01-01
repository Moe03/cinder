// Randomized differential test for live query listeners on the real engine (core DocStore writes, core
// compileQuery / matches / compareDocs). Random write batches go to a few collections while many random
// queries listen (filters incl. in / not-in / array-contains(-any) / OR, multi-field order, limit,
// limitToLast, offset, cursors, collection groups). After every batch each listener's replayed state
// (initial + docChanges, oldIndex/newIndex checked) must equal a fresh SQL run of its query, documents
// and versions both, and a listener whose result did not change must not get a snapshot.
// Two hubs run side by side: the default window buffer and none at all, so every document leaving a full
// window forces a re-run there.
//
// CINDER_DIFF_ITERATIONS (default 2000) sets the number of write batches; CINDER_DIFF_SEED the seed.

import { afterAll as _afterAll, beforeAll as _beforeAll, expect, test as _test } from "bun:test";
import * as core from "@cinderdb/core";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { ChangeFeed } from "../changefeed";
import { runQuery } from "../engine";
import { SubscriptionHub, type QuerySnapshotEvent } from "../subscriptions";
import type { Filter, QuerySpec, RawDoc, RealtimeEngine } from "../types";
import { applyChanges } from "./helpers";

const { afterAll, beforeAll, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, test: _test });

const ITERATIONS = Number(process.env.CINDER_DIFF_ITERATIONS ?? 2000);
const SEED = Number(process.env.CINDER_DIFF_SEED ?? Date.now() % 1_000_000);
const QUERIES = 48;

const engine = { matches: core.matches, compareDocs: core.compareDocs, compileQuery: core.compileQuery } as unknown as RealtimeEngine;

let db: TestDb;
let store: core.DocStore;
let feed: ChangeFeed;
const hubs: SubscriptionHub[] = [];

beforeAll(async () => {
  db = await createTestDb();
  store = new core.DocStore(db.pool);
  await store.ensureSchema();
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hubs.push(new SubscriptionHub({ feed, engine, debounceMs: 0 }));
  hubs.push(new SubscriptionHub({ feed, engine, debounceMs: 0, windowBuffer: 0 }));
});

afterAll(async () => {
  for (const h of hubs) h.close();
  await feed?.stop();
  await db?.drop();
});

// mulberry32
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const R = rng(SEED);
const int = (n: number) => Math.floor(R() * n);
const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
const chance = (p: number) => R() < p;

const COLLS = ["dq/root/items", "dq/g1/items", "dq/g2/items", "dq/root/other"];
const DOCS_PER_COLL = 40;
const TAGS = ["p", "q", "r", "s"];
const BS = ["x", "y", "z"];

function randomValue(): unknown {
  // Mostly small ints; sometimes a string, null or nothing, so type ordering and missing fields are exercised.
  const r = R();
  if (r < 0.75) return int(8);
  if (r < 0.85) return pick(["a", "b", "c"]);
  if (r < 0.9) return null;
  return undefined;
}

function randomData(): Record<string, unknown> {
  const d: Record<string, unknown> = {};
  for (const f of ["a", "n"]) {
    const v = randomValue();
    if (v !== undefined) d[f] = v;
  }
  if (chance(0.9)) d.b = pick(BS);
  if (chance(0.85)) d.tags = TAGS.filter(() => chance(0.35));
  return d;
}

function randomFieldFilter(): Filter {
  const field = pick(["a", "n", "b", "tags"]);
  if (field === "tags") {
    return chance(0.5)
      ? { field, op: "array-contains", value: pick(TAGS) }
      : { field, op: "array-contains-any", value: TAGS.filter(() => chance(0.4)).concat(pick(TAGS)) };
  }
  if (field === "b") {
    const op = pick(["==", "!=", "in", "not-in"] as const);
    if (op === "in" || op === "not-in") return { field, op, value: BS.filter(() => chance(0.5)).concat(pick(BS)) };
    return { field, op, value: pick(BS) };
  }
  const op = pick(["==", "<", "<=", ">", ">=", "in", "!="] as const);
  if (op === "in") return { field, op, value: [int(8), int(8), int(8)] };
  return { field, op, value: int(8) };
}

function randomSpec(): QuerySpec {
  const group = chance(0.25);
  const spec: QuerySpec = group
    ? { parent: chance(0.5) ? "" : "dq", collectionId: "items", allDescendants: true, where: [], orderBy: [] }
    : { parent: chance(0.85) ? "dq/root/items" : "dq/g1/items", where: [], orderBy: [] };
  const nf = int(3);
  for (let i = 0; i < nf; i++) {
    if (chance(0.2)) spec.where.push({ op: "or", filters: [randomFieldFilter(), randomFieldFilter()] });
    else spec.where.push(randomFieldFilter());
  }
  const no = int(3);
  const fields = ["n", "a", "b"].sort(() => R() - 0.5);
  for (let i = 0; i < no; i++) spec.orderBy.push({ field: fields[i], dir: chance(0.5) ? "asc" : "desc" });
  if (chance(0.1)) spec.orderBy.push({ field: "__name__", dir: chance(0.5) ? "asc" : "desc" });
  const w = R();
  if (w < 0.45) spec.limit = 1 + int(6);
  else if (w < 0.7 && spec.orderBy.length) spec.limitToLast = 1 + int(6);
  if (chance(0.1)) spec.offset = int(4);
  if (spec.orderBy.length && chance(0.3)) {
    const vals = spec.orderBy.slice(0, 1 + int(spec.orderBy.length)).map((o) => (o.field === "__name__" ? `d${int(DOCS_PER_COLL)}` : o.field === "b" ? pick(BS) : int(8)));
    const k = pick(["startAt", "startAfter", "endAt", "endBefore"] as const);
    spec[k] = vals;
    if (chance(0.3)) spec[k === "startAt" || k === "startAfter" ? "endAt" : "startAt"] = vals;
  }
  return spec;
}

function validSpec(spec: QuerySpec): boolean {
  try {
    engine.compileQuery(spec);
    engine.matches(spec, `${spec.allDescendants ? "dq/root/items" : spec.parent}/d0`, { a: 1, n: 1, b: "x", tags: [] });
    return true;
  } catch {
    return false;
  }
}

interface Tracked {
  spec: QuerySpec;
  hub: SubscriptionHub;
  state: { path: string; version: number }[] | null;
  snaps: number;
  last: string;
  errors: unknown[];
  unsub: () => void;
}

function track(spec: QuerySpec, hub: SubscriptionHub): Tracked {
  const t: Tracked = { spec, hub, state: null, snaps: 0, last: "", errors: [], unsub: () => {} };
  let paths: string[] = [];
  t.unsub = hub.listenQuery(
    spec,
    (s: QuerySnapshotEvent) => {
      paths = applyChanges(s.initial ? [] : paths, s.changes);
      const docPaths = s.docs.map((d) => d.path);
      if (paths.join("|") !== docPaths.join("|")) t.errors.push(new Error(`replayed changes ${paths} != docs ${docPaths}`));
      t.state = s.docs.map((d) => ({ path: d.path, version: d.version }));
      t.snaps++;
      t.last = `v${s.version} ${s.initial ? "initial " : ""}${s.changes.map((c) => `${c.type} ${c.doc.path}@${c.doc.version} ${c.oldIndex}->${c.newIndex}`).join(", ")}`;
    },
    (e) => t.errors.push(e)
  );
  return t;
}

const sig = (xs: { path: string; version: number }[] | null) => (xs ? xs.map((d) => `${d.path}@${d.version}`).join(",") : "null");

async function truth(spec: QuerySpec): Promise<{ path: string; version: number }[]> {
  const rows: RawDoc[] = await runQuery(engine, db.pool, spec);
  return rows.map((d) => ({ path: d.path, version: d.version }));
}

/** Concurrent multi-document commits can deadlock in Postgres (rows locked in different orders): retry those. */
async function commitRetrying(ops: core.WriteOp[]): Promise<Awaited<ReturnType<core.DocStore["commit"]>>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await store.commit(ops);
    } catch (e: any) {
      const code = e?.code ?? e?.cause?.code;
      if (attempt < 5 && (code === "40P01" || code === "40001" || /deadlock|could not serialize/i.test(String(e?.message)))) continue;
      throw e;
    }
  }
}

async function waitFor(fn: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 2));
  }
  return true;
}

test(
  `random writes against random live queries match a fresh re-query after every batch (seed ${SEED})`,
  async () => {
    // Seed data.
    const seed: core.WriteOp[] = [];
    for (const c of COLLS) for (let i = 0; i < DOCS_PER_COLL; i++) if (chance(0.7)) seed.push({ op: "set", path: `${c}/d${i}`, data: randomData() } as core.WriteOp);
    await store.commit(seed);

    const specs: QuerySpec[] = [];
    while (specs.length < QUERIES) {
      const s = randomSpec();
      if (validSpec(s)) specs.push(s);
    }
    // Every query on both hubs, and some twice (shared views).
    const tracked: Tracked[] = [];
    for (const hub of hubs)
      for (const s of specs) {
        tracked.push(track(s, hub));
        if (chance(0.3)) tracked.push(track(structuredClone(s), hub));
      }
    const truths = new Map<Tracked, string>();
    const check = async (iteration: number, label: string) => {
      const ts = await Promise.allSettled(tracked.map((t) => truth(t.spec)));
      for (let i = 0; i < tracked.length; i++) {
        const t = tracked[i];
        const r = ts[i];
        if (r.status === "rejected") throw r.reason;
        const want = sig(r.value);
        if (sig(t.state) !== want) await waitFor(() => sig(t.state) === want, 1500);
        if (t.errors.length || sig(t.state) !== want) {
          throw new Error(
            `seed ${SEED}, iteration ${iteration} (${label}), spec ${JSON.stringify(t.spec)}, windowBuffer ${t.hub.windowBuffer}\n` +
              `  listener: ${sig(t.state)}\n  re-query: ${want}\n  errors: ${t.errors.map(String).join("; ")}`
          );
        }
        truths.set(t, want);
      }
    };
    await waitFor(() => tracked.every((t) => t.state !== null), 10_000);
    await check(0, "initial");

    for (let it = 1; it <= ITERATIONS; it++) {
      const before = new Map(tracked.map((t) => [t, t.snaps]));
      // 1-3 concurrent commits of 1-3 ops each, so feed batches carry several changes.
      const commits = Array.from({ length: 1 + int(3) }, () =>
        Array.from({ length: 1 + int(3) }, () => {
          const path = `${pick(COLLS)}/d${int(DOCS_PER_COLL)}`;
          const r = R();
          if (r < 0.2) return { op: "delete", path };
          if (r < 0.4) return { op: "set", path, data: randomData(), merge: true };
          return { op: "set", path, data: randomData() };
        }) as core.WriteOp[]
      );
      const results = await Promise.allSettled(commits.map((ops) => commitRetrying(ops)));
      let top = 0;
      for (const r of results) {
        if (r.status === "rejected") throw r.reason;
        for (const w of r.value.results ?? []) top = Math.max(top, Number((w as any).version ?? 0));
      }
      top = Math.max(top, Number((await db.pool.query("select max(version) as v from docstore_docs")).rows[0].v));
      if (!(await waitFor(() => feed.watermark >= top, 5000))) throw new Error(`feed did not reach version ${top}`);
      const prev = new Map(truths);
      await check(it, JSON.stringify(commits));
      // No snapshot for listeners whose result did not change. Only for a single commit: separate commits can
      // reach the feed in separate batches, and a state between them is a real (if short-lived) result.
      for (const t of commits.length === 1 ? tracked : []) {
        if (prev.get(t) === truths.get(t) && t.snaps !== before.get(t)) {
          throw new Error(`seed ${SEED}, iteration ${it}: spurious snapshot for ${JSON.stringify(t.spec)} (windowBuffer ${t.hub.windowBuffer}): ${t.last}; result ${truths.get(t)}`);
        }
      }
      // Now and then a listener leaves and a new one joins (often an existing shared view).
      if (it % 25 === 0) {
        const i = int(tracked.length);
        const old = tracked[i];
        old.unsub();
        const t = track(structuredClone(chance(0.5) ? old.spec : pick(specs)), old.hub);
        tracked[i] = t;
        truths.delete(old);
        await waitFor(() => t.state !== null, 5000);
        const want = sig(await truth(t.spec));
        if (sig(t.state) !== want) throw new Error(`seed ${SEED}, iteration ${it}: joined listener initial ${sig(t.state)} != ${want} for ${JSON.stringify(t.spec)}`);
        truths.set(t, want);
      }
    }
    for (const t of tracked) t.unsub();
    expect(hubs.every((h) => h.listenerCount === 0)).toBe(true);
  },
  600_000
);
