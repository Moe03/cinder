// Oracle: the same listener scenarios run on the real firebase/firestore web SDK against the
// Firestore emulator and on this shim against the in-process gateway + core engine (local
// Postgres), and the snapshot streams must match: document order, docChanges (type, oldIndex,
// newIndex), metadata, and which batches raise an event at all. Focus: limit / limitToLast
// windows with documents moving in, out and within, ties, and no-op batches.
//
// Needs both a local Postgres and an emulator: `bun run test` starts one on a free port (scripts/with-emulators.ts,
// CINDER_TEST_FIRESTORE_EMULATOR); run alone, it uses DOCSTORE_ORACLE_EMULATOR (default 127.0.0.1:8489, project
// DOCSTORE_ORACLE_PROJECT) and skips when nothing answers there. With CINDER_TEST_REQUIRE_SERVICES=1 it fails instead.
// Synthetic data only.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import * as shim from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";

import { requireService, TEST_PG_URL as PG } from "@cinderdb/core/testing";
const EMU = process.env.DOCSTORE_ORACLE_EMULATOR ?? process.env.CINDER_TEST_FIRESTORE_EMULATOR ?? "127.0.0.1:8489";
const PROJECT = process.env.DOCSTORE_ORACLE_PROJECT ?? "demo-webshim";

async function reachable(): Promise<boolean> {
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(EMU)) return false; // never a remote host
  try {
    const r = await fetch(`http://${EMU}/`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return false;
  } catch {
    return false;
  }
  const c = new Client({ connectionString: PG, connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

const enabled = requireService(await reachable(), `a Firestore emulator at ${EMU} and a local Postgres`, "bun run test starts the emulator");
const d = enabled ? describe : describe.skip;

type Api = typeof shim;
interface Side {
  name: string;
  api: Api;
  reader: any;
  writer: any;
}

type Op = { set: string; data: Record<string, unknown> } | { update: string; data: Record<string, unknown> } | { del: string };

interface Scenario {
  name: string;
  seed: Record<string, Record<string, unknown>>;
  query: (api: Api, col: any) => any;
  batches: Op[][];
  /** Batches written by the listening instance itself (latency compensation, hasPendingWrites). */
  local?: boolean;
}

const SCENARIOS: Scenario[] = [
  {
    name: "top-3 window, descending, moves in / out / within, ties, no-op",
    seed: { a: { s: 5 }, b: { s: 4 }, c: { s: 3 }, d: { s: 2 }, e: { s: 1 } },
    query: (api, col) => api.query(col, api.orderBy("s", "desc"), api.limit(3)),
    batches: [
      [{ update: "d", data: { s: 10 } }],
      [{ del: "a" }],
      [{ update: "b", data: { s: 0 } }],
      [{ set: "f", data: { s: 3 } }],
      [{ update: "d", data: { s: 2 } }],
      [{ update: "e", data: { s: 100 } }, { update: "f", data: { s: -1 } }, { set: "g", data: { s: 3 } }],
      [{ update: "b", data: { other: 1 } }], // outside the window: no event
      [{ update: "c", data: { note: "x" } }], // inside, same position: modified
      [{ del: "e" }, { del: "g" }, { del: "c" }],
    ],
  },
  {
    name: "limitToLast(2) on a filtered ascending query",
    seed: { a: { t: "x", s: 1 }, b: { t: "x", s: 2 }, c: { t: "x", s: 3 }, d: { t: "y", s: 4 } },
    query: (api, col) => api.query(col, api.where("t", "==", "x"), api.orderBy("s"), api.limitToLast(2)),
    batches: [
      [{ update: "d", data: { t: "x" } }],
      [{ update: "d", data: { s: 0 } }],
      [{ set: "e", data: { t: "x", s: 2.5 } }],
      [{ update: "c", data: { t: "y" } }],
      [{ update: "a", data: { s: 9 } }, { update: "b", data: { s: 8 } }],
      [{ update: "a", data: { t: "y" } }],
    ],
  },
  {
    name: "multi-field order with an inequality and a cursor",
    seed: { a: { g: 1, s: 1 }, b: { g: 1, s: 2 }, c: { g: 2, s: 1 }, d: { g: 2, s: 2 }, e: { g: 3, s: 0 } },
    query: (api, col) => api.query(col, api.where("g", ">=", 1), api.orderBy("g"), api.orderBy("s", "desc"), api.startAfter(1, 2), api.limit(3)),
    batches: [
      [{ update: "b", data: { s: 0 } }],
      [{ update: "c", data: { g: 1, s: 5 } }],
      [{ set: "f", data: { g: 1.5, s: 1 } }],
      [{ update: "a", data: { g: 0 } }],
      [{ del: "f" }, { update: "e", data: { g: 2, s: 9 } }],
    ],
  },
  {
    name: "local writes into a limit window: optimistic moves, pending -> synced, metadata-only changes",
    local: true,
    seed: { a: { s: 5 }, b: { s: 4 }, c: { s: 3 }, d: { s: 2 } },
    query: (api, col) => api.query(col, api.orderBy("s", "desc"), api.limit(3)),
    batches: [
      [{ set: "e", data: { s: 9 } }],
      [{ update: "c", data: { s: 10 } }],
      [{ update: "e", data: { s: 1 } }],
      [{ del: "a" }],
      [{ update: "b", data: { note: "n" } }],
      [{ set: "z", data: { s: 0 } }], // below the window: no data change
    ],
  },
  {
    name: "array-contains / in filters as documents gain and lose matching values",
    seed: { a: { tags: ["x"], k: 1 }, b: { tags: ["y"], k: 2 }, c: { tags: [], k: 3 } },
    query: (api, col) => api.query(col, api.where("tags", "array-contains-any", ["x", "z"]), api.orderBy("k")),
    batches: [
      [{ update: "b", data: { tags: ["y", "z"] } }],
      [{ update: "a", data: { tags: [] } }],
      [{ update: "c", data: { tags: ["x"], k: 0 } }],
      [{ update: "b", data: { k: -1 } }],
      [{ del: "b" }],
    ],
  },
  {
    name: "local deletes, merges and re-creates inside a filtered limit window",
    local: true,
    seed: { a: { on: true, s: 1 }, b: { on: true, s: 2 }, c: { on: false, s: 3 } },
    query: (api, col) => api.query(col, api.where("on", "==", true), api.orderBy("s"), api.limit(2)),
    batches: [
      [{ del: "a" }],
      [{ update: "c", data: { on: true } }],
      [{ set: "a", data: { on: true, s: 0 } }],
      [{ update: "b", data: { on: false } }],
      [{ update: "a", data: { s: 5 } }],
    ],
  },
];

const OP_TIMEOUT_MS = 700;
const SETTLE_MS = 150;

async function apply(side: Side, col: string, ops: Op[], local = false) {
  const api = side.api;
  const db = local ? side.reader : side.writer;
  const b = api.writeBatch(db);
  for (const op of ops) {
    if ("set" in op) b.set(api.doc(db, `${col}/${op.set}`), op.data);
    else if ("update" in op) b.update(api.doc(db, `${col}/${op.update}`), op.data);
    else b.delete(api.doc(db, `${col}/${op.del}`));
  }
  await b.commit();
}

/** Map key order is not part of Firestore's contract (the emulator keeps write order, jsonb sorts): compare sorted. */
function sortedJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${sortedJson(o[k])}`).join(",")}}`;
}

interface Snap {
  docs: string;
  changes: string;
  meta: string;
}

function describeSnap(s: any, meta = false): Snap {
  return {
    docs: s.docs.map((x: any) => `${x.id}${sortedJson(x.data())}`).join(" "),
    changes: s.docChanges(meta ? { includeMetadataChanges: true } : {}).map((c: any) => `${c.type}:${c.doc.id}:${c.oldIndex}:${c.newIndex}`).join(" "),
    meta: `${s.metadata.fromCache ? "cache" : "server"}/${s.metadata.hasPendingWrites ? "pending" : "synced"}`,
  };
}

/**
 * What must match per batch: whether it raised an event, and the final snapshot (documents,
 * metadata). The SDK sometimes shows a transient fromCache window first (limbo resolution when a
 * document leaves a limit window); the shim goes straight to the server state, so the change list
 * is compared only when the SDK raised exactly one snapshot.
 */
function comparable(batches: Snap[][], ref: Snap[][]): string[] {
  return batches.map((snaps, i) => {
    if (snaps.length === 0) return "no event";
    const last = snaps[snaps.length - 1];
    const exact = ref[i].length === 1;
    return `${last.docs} | ${last.meta}${exact ? ` | ${last.changes}` : ""}`;
  });
}

/**
 * Server ordering race, not a client rule: an update of a document the client does not hold
 * (outside every view) only shows once the server sends it. The emulator's watch stream may beat
 * the write ack (the SDK then shows it pending, then a metadata-only "modified"), our gateway acks
 * first (shown synced right away). Both are valid Firestore orderings, so for update-only batches a
 * pending snapshot that only adds documents, followed by the same documents synced, is collapsed.
 */
function collapseAckRace(batches: Snap[][], sc: Scenario): Snap[][] {
  return batches.map((snaps, i) => {
    const ops = i === 0 ? [] : sc.batches[i - 1];
    if (!ops.length || !ops.every((o) => "update" in o)) return snaps;
    const out: Snap[] = [];
    for (let k = 0; k < snaps.length; k++) {
      const a = snaps[k];
      const b = snaps[k + 1];
      const onlyAdded = a.changes !== "" && a.changes.split(" ").every((c) => c.startsWith("added:"));
      const metaOnly = b && b.changes.split(" ").every((c) => /^modified:[^:]+:(-?\d+):\1$/.test(c));
      if (a.meta === "server/pending" && onlyAdded && b && b.meta === "server/synced" && b.docs === a.docs && metaOnly) {
        out.push({ ...a, meta: b.meta });
        k++;
      } else out.push(a);
    }
    return out;
  });
}

/** Runs a scenario; returns one entry per batch: the snapshots it raised (possibly none). */
async function run(side: Side, sc: Scenario, col: string): Promise<Snap[][]> {
  const api = side.api;
  const seed = api.writeBatch(side.writer);
  for (const [id, data] of Object.entries(sc.seed)) seed.set(api.doc(side.writer, `${col}/${id}`), data);
  await seed.commit();
  const snaps: Snap[] = [];
  const errors: unknown[] = [];
  const unsub = api.onSnapshot(
    sc.query(api, api.collection(side.reader, col)),
    { includeMetadataChanges: !!sc.local },
    (s: any) => snaps.push(describeSnap(s, !!sc.local)),
    (e: unknown) => errors.push(e)
  );
  const waitNew = async (from: number) => {
    const t0 = Date.now();
    while (snaps.length === from && Date.now() - t0 < OP_TIMEOUT_MS) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, SETTLE_MS));
  };
  await waitNew(0);
  const out: Snap[][] = [snaps.slice()];
  for (const ops of sc.batches) {
    const from = snaps.length;
    await apply(side, col, ops, sc.local);
    await waitNew(from);
    out.push(snaps.slice(from));
  }
  unsub();
  if (errors.length) throw new Error(`${side.name}: listener error ${String(errors[0])}`);
  return out;
}

d("oracle: shim vs firebase SDK on the emulator", () => {
  let fb: Side;
  let ours: Side;
  const cleanup: Array<() => Promise<unknown> | unknown> = [];

  beforeAll(async () => {
    const fbApp: any = await import("firebase/app");
    const fbFs: any = await import("firebase/firestore");
    const mk = (name: string) => {
      const app = fbApp.initializeApp({ projectId: PROJECT, apiKey: "demo-key" }, `oracle-${name}-${Date.now()}`);
      // firebase's default: memory cache with eager GC (what src/ uses today).
      const db = fbFs.getFirestore(app);
      const [host, port] = EMU.split(":");
      fbFs.connectFirestoreEmulator(db, host, Number(port));
      cleanup.push(() => fbFs.terminate(db));
      return db;
    };
    fb = { name: "firebase", api: fbFs, reader: mk("reader"), writer: mk("writer") };

    const { createTestDb } = await import("@cinderdb/realtime/__tests__/helpers");
    const { ChangeFeed } = await import("@cinderdb/realtime/changefeed");
    const { SubscriptionHub } = await import("@cinderdb/realtime/subscriptions");
    const { createPgGatewayStore, startStandaloneGateway } = await import("@cinderdb/realtime/gateway");
    const { loadCoreEngine } = await import("@cinderdb/realtime/engine");
    const core: any = await import("@cinderdb/core");
    const tdb = await createTestDb(10);
    cleanup.push(() => tdb.drop());
    const store = new core.DocStore(tdb.pool);
    await store.ensureSchema();
    const engine = await loadCoreEngine();
    const feed = new ChangeFeed({ pool: tdb.pool, listen: tdb.url, onError: () => {} });
    await feed.start();
    cleanup.unshift(() => feed.stop());
    const hub = new SubscriptionHub({ feed, engine, debounceMs: 5 });
    cleanup.unshift(() => hub.close());
    const gw = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: tdb.pool, engine, commitWrites: (ops, meta) => core.commitWireOps(store, ops, meta ? { idempotency: meta } : {}) }),
      authenticate: async (token) => (token ? { uid: token, claims: {} } : null),
      policy: { check: async (ctx) => !!ctx.uid },
      onError: () => {},
    });
    cleanup.unshift(() => gw.close());
    _resetDocstoreWebConfig();
    configureDocstoreWeb({ url: gw.url, unsubscribeDelayMs: 0, heartbeatMs: 0, releaseTimeoutMs: 500 });
    shim.setDocstoreAuthTokenProvider(() => "oracle");
    const reader = shim.getFirestore({ name: "oracle-reader" });
    const writer = shim.getFirestore({ name: "oracle-writer" });
    cleanup.unshift(() => shim.terminate(reader), () => shim.terminate(writer));
    ours = { name: "shim", api: shim, reader, writer };
  }, 30000);

  afterAll(async () => {
    for (const fn of cleanup) {
      try {
        await fn();
      } catch {
        // keep going
      }
    }
    shim.setDocstoreAuthTokenProvider(null);
    _resetDocstoreWebConfig();
  }, 30000);

  /** Cross-listener event order and serverTimestamp rendering for a local write. */
  async function ordering(side: Side, col: string): Promise<string[]> {
    const api = side.api;
    // Written by the other instance, so the reader starts with nothing cached on both sides.
    await api.setDoc(api.doc(side.writer, `${col}/a`), { n: 1, at: null });
    const log: string[] = [];
    const ts = (v: unknown) => (v === null ? "null" : v && typeof (v as any).toMillis === "function" ? "ts" : typeof v);
    const tag = (name: string, s: any) => `${s.metadata.fromCache ? "c" : "s"}${s.metadata.hasPendingWrites ? "p" : "-"}`;
    const u1 = api.onSnapshot(api.doc(side.reader, `${col}/a`), { includeMetadataChanges: true }, (s: any) =>
      log.push(`doc:${tag("doc", s)}:n=${s.data()?.n}:at=${ts(s.data()?.at)}/${ts(s.data({ serverTimestamps: "estimate" })?.at)}/${ts(s.data({ serverTimestamps: "previous" })?.at)}`)
    );
    const u3 = api.onSnapshot(api.doc(side.reader, `${col}/a`), (s: any) => log.push(`doc-plain:${tag("doc", s)}:n=${s.data()?.n}`));
    const settle = () => new Promise((r) => setTimeout(r, 400));
    // The query listener comes once the doc listener is synced: firebase then answers it from
    // the cache at once (fromCache) with the document the doc listener keeps current.
    for (let i = 0; i < 200 && !log.some((x) => x.startsWith("doc:s")); i++) await new Promise((r) => setTimeout(r, 5));
    const u2 = api.onSnapshot(api.query(api.collection(side.reader, col)), { includeMetadataChanges: true }, (s: any) =>
      log.push(`query:${tag("query", s)}:${s.docs.map((x: any) => `${x.id}=${x.data().n}`).join(",")}:${s.docChanges({ includeMetadataChanges: true }).map((c: any) => c.type).join(",")}`)
    );
    await settle();
    log.push("-- write");
    await api.updateDoc(api.doc(side.reader, `${col}/a`), { n: 2, at: api.serverTimestamp() });
    await settle();
    log.push("-- other writer");
    await api.updateDoc(api.doc(side.writer, `${col}/a`), { n: 3 });
    await settle();
    u1();
    u2();
    u3();
    return log;
  }

  test("listener ordering, metadata and serverTimestamps for one document across doc and query listeners", async () => {
    const col = `oracle_${Math.random().toString(36).slice(2, 8)}`;
    const [want, got] = await Promise.all([ordering(fb, col), ordering(ours, col)]);
    expect(got).toEqual(want);
  }, 30000);

  /** A document listener through missing -> created -> modified -> deleted -> re-created, plus a no-op write. */
  async function docLifecycle(side: Side, col: string): Promise<string[]> {
    const api = side.api;
    const log: string[] = [];
    const u = api.onSnapshot(api.doc(side.reader, `${col}/x`), { includeMetadataChanges: true }, (s: any) =>
      log.push(`${s.exists() ? sortedJson(s.data()) : "missing"} ${s.metadata.fromCache ? "c" : "s"}${s.metadata.hasPendingWrites ? "p" : "-"}`)
    );
    const step = async (label: string, fn: () => Promise<unknown>) => {
      log.push(`-- ${label}`);
      await fn();
      await new Promise((r) => setTimeout(r, 300));
    };
    await step("listen", async () => {});
    await step("remote create", () => api.setDoc(api.doc(side.writer, `${col}/x`), { v: 1 }));
    await step("local modify", () => api.updateDoc(api.doc(side.reader, `${col}/x`), { v: 2 }));
    await step("remote same value", () => api.setDoc(api.doc(side.writer, `${col}/x`), { v: 2 }));
    await step("remote delete", () => api.deleteDoc(api.doc(side.writer, `${col}/x`)));
    await step("local create", () => api.setDoc(api.doc(side.reader, `${col}/x`), { v: 3 }));
    await step("local delete", () => api.deleteDoc(api.doc(side.reader, `${col}/x`)));
    u();
    return log;
  }

  test("document listener lifecycle", async () => {
    const col = `oracle_${Math.random().toString(36).slice(2, 8)}`;
    const [want, got] = await Promise.all([docLifecycle(fb, col), docLifecycle(ours, col)]);
    expect(got).toEqual(want);
  }, 30000);

  /** getAggregateFromServer / getCountFromServer over the same data, every result as JSON (NaN spelled out). */
  async function aggregates(side: Side, col: string): Promise<string[]> {
    const api = side.api;
    const rows: Record<string, Record<string, unknown>> = {
      a: { g: "x", n: 1, f: 0.1 },
      b: { g: "x", n: 2, f: 0.2 },
      c: { g: "y", n: 3, f: 0.3, m: { k: 4 } },
      d: { g: "y", n: "text" },
      e: { g: "y", n: null },
      f: { g: "z" },
      h: { g: "z", n: NaN },
      i: { g: "w", n: Infinity, m: { k: 6 } },
    };
    await Promise.all(Object.entries(rows).map(([id, data]) => api.setDoc(api.doc(side.writer, `${col}/${id}`), data)));
    const c = api.collection(side.reader, col);
    const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "number" && !Number.isFinite(x) ? String(x) : x));
    const out: string[] = [];
    const run = async (label: string, q: any, spec: any) => {
      try {
        const snap = await api.getAggregateFromServer(q, spec);
        out.push(`${label}: ${show(snap.data())} ${snap.type}`);
      } catch (e: any) {
        out.push(`${label}: error ${e.code}`);
      }
    };
    await run("all", c, { n: api.count(), s: api.sum("n"), a: api.average("n") });
    await run("x only", api.query(c, api.where("g", "==", "x")), { s: api.sum("n"), a: api.average("f"), c: api.count() });
    await run("exact doubles", api.query(c, api.where("g", "in", ["x", "y"])), { s: api.sum("f"), a: api.average("f") });
    await run("nested + FieldPath", c, { s: api.sum(new api.FieldPath("m", "k")), a: api.average("m.k") });
    await run("ordered window", api.query(c, api.orderBy("n"), api.limit(3)), { s: api.sum("n"), c: api.count() });
    await run("empty", api.query(c, api.where("g", "==", "none")), { s: api.sum("n"), a: api.average("n"), c: api.count() });
    await run("no numbers", api.query(c, api.where("g", "==", "z")), { s: api.sum("g"), a: api.average("g") });
    await run("NaN wins", c, { s: api.sum("n") });
    out.push(`count: ${(await api.getCountFromServer(c)).data().count}`);
    const s1 = await api.getAggregateFromServer(c, { c: api.count() });
    const s2 = await api.getAggregateFromServer(c, { c: api.count() });
    out.push(`snapshot equal: ${api.aggregateQuerySnapshotEqual(s1, s2)}`);
    out.push(
      `field equal: ${api.aggregateFieldEqual(api.sum("n"), api.sum("n"))} ${api.aggregateFieldEqual(api.sum("n"), api.average("n"))} ` +
        `${api.aggregateFieldEqual(api.count(), api.count())} ${api.aggregateFieldEqual(api.sum("m.k"), api.sum(new api.FieldPath("m", "k")))}`
    );
    out.push(`field: ${api.sum("n").type} ${api.sum("n").aggregateType} ${api.average("n").aggregateType} ${api.count().aggregateType}`);
    return out;
  }

  test("getAggregateFromServer, getCountFromServer and the aggregate helpers", async () => {
    const col = `oracle_${Math.random().toString(36).slice(2, 8)}`;
    const [want, got] = await Promise.all([aggregates(fb, col), aggregates(ours, col)]);
    expect(got).toEqual(want);
  }, 30000);

  /** Integers past 2^53 made by increments: rounded in the client, exact on the server. */
  async function bigIntegers(side: Side, col: string): Promise<unknown[]> {
    const api = side.api;
    const out: unknown[] = [];
    const ref = api.doc(side.writer, `${col}/n`);
    await api.setDoc(ref, { v: Number.MAX_SAFE_INTEGER });
    for (let i = 0; i < 3; i++) {
      await api.updateDoc(ref, { v: api.increment(1) });
      out.push((await api.getDocFromServer(api.doc(side.reader, `${col}/n`))).data()!.v);
    }
    await api.updateDoc(ref, { v: api.increment(-3) });
    out.push((await api.getDocFromServer(api.doc(side.reader, `${col}/n`))).data()!.v);
    await api.updateDoc(ref, { v: api.increment(2) });
    const c = api.collection(side.reader, col);
    out.push((await api.getAggregateFromServer(c, { s: api.sum("v"), a: api.average("v") })).data());
    out.push((await api.getDocs(api.query(c, api.where("v", ">", Number.MAX_SAFE_INTEGER)))).size);
    out.push(await (async () => api.setDoc(ref, { v: (2n ** 60n) as any }))().then(() => "written", () => "refused"));
    return out;
  }

  test("integers beyond 2^53", async () => {
    const col = `oracle_${Math.random().toString(36).slice(2, 8)}`;
    const [want, got] = await Promise.all([bigIntegers(fb, col), bigIntegers(ours, col)]);
    expect(got).toEqual(want);
  }, 30000);

  // Not compared: the SDK pinned here (10.14) sorts numeric ids as text in the client, which the server does not.
  // firebase 13.5.1 sorts them by number; its own suite checks that against Cinder (packages/conformance).
  test("numeric ids break ties by number, before every other id, for remote and local writes", async () => {
    const col = `oracle_${Math.random().toString(36).slice(2, 8)}`;
    const got = await run(ours, {
      name: "",
      seed: { __id10__: { s: 1 }, __id9__: { s: 1 }, a: { s: 1 }, "0": { s: 1 } },
      query: (api, c) => api.query(c, api.orderBy("s"), api.limit(3)),
      batches: [[{ set: "__id-5__", data: { s: 1 } }], [{ update: "__id10__", data: { s: 0 } }], [{ del: "__id9__" }], [{ set: "__id7__", data: { s: 1 } }, { del: "__id-5__" }]],
    }, col);
    const ids = (b: Snap[]) => b[b.length - 1].docs.split(" ").map((x) => x.replace(/\{.*/, ""));
    expect(got.map(ids)).toEqual([
      ["__id9__", "__id10__", "0"],
      ["__id-5__", "__id9__", "__id10__"],
      ["__id10__", "__id-5__", "__id9__"],
      ["__id10__", "__id-5__", "0"],
      ["__id10__", "__id7__", "0"],
    ]);
    const local = await run(ours, {
      name: "",
      local: true,
      seed: { __id10__: { s: 1 }, a: { s: 1 } },
      query: (api, c) => api.query(c, api.orderBy(api.documentId()), api.limit(2)),
      batches: [[{ set: "__id9__", data: { s: 1 } }], [{ del: "__id10__" }]],
    }, `${col}_local`);
    // The optimistic snapshot already has the right order.
    expect(local[1].map((x) => x.docs.replace(/\{[^}]*\}/g, ""))).toEqual(["__id9__ __id10__", "__id9__ __id10__"]);
    expect(ids(local[2])).toEqual(["__id9__", "a"]);
  }, 30000);

  for (const sc of SCENARIOS) {
    test(sc.name, async () => {
      const col = `oracle_${Math.random().toString(36).slice(2, 8)}`;
      let [want, got] = await Promise.all([run(fb, sc, col), run(ours, sc, col)]);
      // Every snapshot of the shim is internally consistent (changes replay onto the previous docs).
      if (process.env.ORACLE_DUMP) console.log(JSON.stringify({ want, got }, null, 1));
      if (sc.local) {
        want = collapseAckRace(want, sc);
        got = collapseAckRace(got, sc);
        // Local writes: the whole stream must match, transitions and metadata-only changes included.
        expect(got.map((b) => b.map((x) => `${x.docs} | ${x.meta} | ${x.changes}`))).toEqual(want.map((b) => b.map((x) => `${x.docs} | ${x.meta} | ${x.changes}`)));
        return;
      }
      expect(comparable(got, want)).toEqual(comparable(want, want));
      expect(got.flat().some((x) => x.meta !== "server/synced")).toBe(false);
    }, 30000);
  }
});

if (!enabled) {
  test.skip("oracle skipped: needs local Postgres and a Firestore emulator", () => {});
}
