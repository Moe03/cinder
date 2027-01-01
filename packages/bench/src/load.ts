// Load generator for a cinder server: many WebSocket clients holding live subscriptions, plus server reads and
// writes over REST, at fixed open-loop rates. Ported from the harness that took a production deployment to
// 6,272 connections, 9,112 subscriptions, 8,346 doc reads/s and 899 doc writes/s for ten minutes (see README).
//
// Data model (synthetic, created by `seed`):
//   <collection>/g<N>               N = 0..groups-1   { lt, n, ts, bench: true }
//   <collection>/g<N>/messages/m<k> k = 0..messagesPerGroup-1
//
// Workload parts:
//   rt     WebSocket clients: each subscribes to one group doc, and a share of them also to the group's newest
//          10 messages (a query). Measures connect and first-snapshot time, and fan-out latency: the write's
//          wall-clock stamp `lt` to the moment the client parses the snapshot carrying it.
//   write  REST commits of 2 docs each (update the group doc with an increment, set one message), atomic.
//   sread  REST reads: newest-20 list query (indexed), a range query no index covers, batchGet of 10, single get.
//   cread  reads over the WebSockets (get one group doc, or query 5 messages).
//
// Fan-out latency compares clocks of the writer and the subscriber; run both in one process (the default) or on
// machines with synced clocks.

import { runAtRate } from "./lib/rate";
import { Metrics, sleep, wallMs, type Summary } from "./lib/stats";
import { GatewaySocket, RestClient, wsUrlOf, type TargetConfig } from "./lib/target";

export type Part = "rt" | "write" | "sread" | "cread";
export const ALL_PARTS: readonly Part[] = ["rt", "write", "sread", "cread"];

export interface DataConfig {
  /** Root collection for the synthetic data. Default "bench_groups". */
  collection?: string;
  /** Group documents. Default 2000. */
  groups?: number;
  /** Messages per group. Default 5. */
  messagesPerGroup?: number;
}

export interface LoadConfig extends DataConfig {
  target: TargetConfig;
  /** WebSocket connections to hold. */
  connections: number;
  /** Share of connections that also hold a query subscription (0..1). */
  querySubShare: number;
  /** Seconds over which connections are opened. */
  rampSeconds: number;
  /** Seconds the measured phase runs after the ramp. */
  durationSeconds: number;
  /** Documents written per second over REST (2 per commit). */
  writeDocsPerSec: number;
  /** Documents read per second over REST, split 57/3/25/15 over list query, unindexed query, batchGet, get. */
  readDocsPerSec: number;
  /** Reads per second over the WebSockets. */
  clientReadsPerSec: number;
  /** Parts to run. Default all. */
  parts?: readonly Part[];
  /** Client-side cap on concurrent calls per operation kind. Default 400. */
  maxInflight?: number;
  /** Shard i of n: offsets connection numbers and divides every rate and count by n. Default 0/1. */
  shard?: { index: number; count: number };
  /** Called every `tickSeconds` with a progress line. */
  onTick?: (line: Record<string, unknown>) => void;
  tickSeconds?: number;
}

export interface LoadResult {
  startedAt: string;
  endedAt: string;
  seconds: number;
  shard: string;
  config: Omit<LoadConfig, "target" | "onTick"> & { target: { url: string; wsUrl: string; database: string } };
  realtime: { connections: number; open: number; subscriptions: number; closedEarly: number };
  docReadsPerSec: number;
  docWritesPerSec: number;
  ops: Record<string, Summary>;
}

/** Named starting points. `--scale` multiplies connections and rates. */
export const PROFILES: Record<string, Omit<LoadConfig, "target">> = {
  // A minute-long check that everything works end to end; fits a laptop with a default Postgres. 500 groups so
  // every written group has subscribers and fan-out gets plenty of samples.
  smoke: { connections: 1000, querySubShare: 0.5, rampSeconds: 10, durationSeconds: 60, writeDocsPerSec: 100, readDocsPerSec: 1000, clientReadsPerSec: 20, groups: 500 },
  // The traffic mix of the reference production run: 6,270 connections, ~45% with a query subscription,
  // ~910 doc writes/s, ~8,450 doc reads/s, for ten minutes after a one-minute ramp.
  reference: { connections: 6270, querySubShare: 0.45, rampSeconds: 60, durationSeconds: 600, writeDocsPerSec: 910, readDocsPerSec: 8450, clientReadsPerSec: 50 },
};

export function scaleProfile(p: Omit<LoadConfig, "target">, scale: number): Omit<LoadConfig, "target"> {
  return {
    ...p,
    connections: Math.round(p.connections * scale),
    writeDocsPerSec: p.writeDocsPerSec * scale,
    readDocsPerSec: p.readDocsPerSec * scale,
    clientReadsPerSec: p.clientReadsPerSec * scale,
  };
}

const dataDefaults = (c: DataConfig) => ({
  collection: c.collection ?? "bench_groups",
  groups: c.groups ?? 2000,
  messagesPerGroup: c.messagesPerGroup ?? 5,
});

const MESSAGE_TEXT = "synthetic load-test message ".repeat(5);

// ------------------------------------------------------------------ seed / cleanup

/** Writes the synthetic data set (idempotent: sets overwrite). Returns the number of documents written. */
export async function seed(target: TargetConfig, data: DataConfig = {}): Promise<number> {
  const { collection, groups, messagesPerGroup } = dataDefaults(data);
  const rest = new RestClient(target);
  const ops: unknown[] = [];
  for (let g = 0; g < groups; g++) {
    ops.push({ op: "set", path: `${collection}/g${g}`, data: { lt: 0, n: 0, ts: g, bench: true } });
    for (let m = 0; m < messagesPerGroup; m++) {
      ops.push({ op: "set", path: `${collection}/g${g}/messages/m${m}`, data: { lt: 0, k: m, text: MESSAGE_TEXT } });
    }
  }
  const chunks: unknown[][] = [];
  for (let i = 0; i < ops.length; i += 400) chunks.push(ops.slice(i, i + 400));
  // A few commits in parallel; each one is atomic on its own.
  const width = 4;
  for (let i = 0; i < chunks.length; i += width) {
    const rs = await Promise.allSettled(chunks.slice(i, i + width).map((c) => rest.commit(c)));
    const bad = rs.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) throw bad.reason;
  }
  return ops.length;
}

/** Deletes what `seed` and `run` wrote (only paths under the bench collection). */
export async function cleanup(target: TargetConfig, data: DataConfig = {}): Promise<number> {
  const { collection, groups, messagesPerGroup } = dataDefaults(data);
  const rest = new RestClient(target);
  const paths: string[] = [];
  for (let g = 0; g < groups; g++) {
    for (let m = 0; m < messagesPerGroup; m++) paths.push(`${collection}/g${g}/messages/m${m}`);
    paths.push(`${collection}/g${g}`);
  }
  for (let i = 0; i < paths.length; i += 400) await rest.commit(paths.slice(i, i + 400).map((path) => ({ op: "delete", path })));
  return paths.length;
}

// ------------------------------------------------------------------ run

export async function runLoad(cfg: LoadConfig): Promise<LoadResult> {
  const { collection, groups, messagesPerGroup } = dataDefaults(cfg);
  const parts = new Set(cfg.parts ?? ALL_PARTS);
  const shard = cfg.shard ?? { index: 0, count: 1 };
  const f = 1 / shard.count;
  const cap = cfg.maxInflight ?? 400;
  const database = cfg.target.database ?? "(default)";
  const wsUrl = wsUrlOf(cfg.target);
  const rest = new RestClient(cfg.target);
  const M = new Metrics();
  const groupPath = (g: number) => `${collection}/g${g}`;
  const pick = () => Math.floor(Math.random() * groups);
  const startedAt = new Date().toISOString();

  let stop = false;
  const until = () => stop;
  const sockets: GatewaySocket[] = [];
  let open = 0;
  let subs = 0;
  let closedEarly = 0;
  let docReads = 0;
  let docWrites = 0;

  const openOne = async (i: number) => {
    const g = i % groups;
    const withQuery = Math.random() < cfg.querySubShare;
    const t0 = performance.now();
    const s = new GatewaySocket(wsUrl, database, cfg.target.wsHeaders, {
      onSnap: (m) => {
        if (m.t === "subError") {
          M.h("rt.subscribe").fail(m.code || "sub-error");
          return;
        }
        if (m.initial) {
          subs++;
          M.h("rt.subscribe").add(performance.now() - t0);
          return;
        }
        const now = wallMs();
        const docs = m.doc ? [m.doc] : (m.changes ?? []).map((x: any) => x.doc);
        for (const d of docs) {
          const lt = Number(d?.data?.lt);
          if (lt > 0) M.h(m.id === "q" ? "fanout.query" : "fanout.doc").add(now - lt);
        }
      },
      onClose: () => {
        open--;
        if (!stop) closedEarly++;
        const k = sockets.indexOf(s);
        if (k >= 0) sockets.splice(k, 1);
      },
    });
    try {
      const token = await cfg.target.token?.(i);
      await s.open(token);
    } catch (e: any) {
      M.h("rt.connect").fail(String(e?.message ?? e).slice(0, 100));
      return;
    }
    open++;
    M.h("rt.connect").add(performance.now() - t0);
    sockets.push(s);
    s.subDoc("d", groupPath(g));
    if (withQuery) {
      s.subQuery("q", { parent: `${groupPath(g)}/messages`, where: [], orderBy: [{ field: "lt", dir: "desc" }], limit: 10 });
    }
  };

  // Ramp: open connections evenly over rampSeconds, without waiting for each one.
  const conns = parts.has("rt") ? Math.round(cfg.connections * f) : 0;
  const opening: Promise<void>[] = [];
  const base = shard.index * 1_000_000;
  const rampMs = cfg.rampSeconds * 1000;
  const rampStart = performance.now();
  for (let i = 0; i < conns; i++) {
    opening.push(openOne(base + i));
    const due = rampStart + ((i + 1) * rampMs) / conns;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
  }
  await Promise.allSettled(opening);
  if (parts.has("cread") && !sockets.length) {
    for (let i = 0; i < 8; i++) await openOne(base + 900_000 + i);
  }

  const t0 = Date.now();
  const tickMs = (cfg.tickSeconds ?? 10) * 1000;
  const tick = setInterval(() => {
    const line: Record<string, unknown> = { t: Math.round((Date.now() - t0) / 1000), open, subs, closedEarly };
    for (const [k, h] of Object.entries(M.hists)) {
      if (k.startsWith("rt.")) continue;
      const s = h.summary();
      line[k] = `${s.ok}/${s.err} p50=${s.p50} p95=${s.p95}`;
    }
    cfg.onTick?.(line);
  }, tickMs);
  const stopTimer = setTimeout(() => (stop = true), cfg.durationSeconds * 1000);

  const at = (rate: number, label: string, fn: () => Promise<void>, max = cap) =>
    runAtRate({ rate, maxInflight: max, until, metrics: M, label }, fn);
  const jobs: Promise<void>[] = [];
  let wseq = 0;

  if (parts.has("write")) {
    jobs.push(
      at((cfg.writeDocsPerSec * f) / 2, "write", () =>
        M.timed("write.commit", async () => {
          const g = pick();
          const lt = wallMs();
          const k = ++wseq % messagesPerGroup;
          await rest.commit([
            { op: "update", path: groupPath(g), data: { lt, ts: lt, n: { __fv: "increment", v: 1 } } },
            { op: "set", path: `${groupPath(g)}/messages/m${k}`, data: { lt, k, text: MESSAGE_TEXT } },
          ]);
          docWrites += 2;
        })
      )
    );
  }

  if (parts.has("sread")) {
    const docs = cfg.readDocsPerSec * f;
    // Newest 20 groups: ordered by an indexed field (the bench server creates the index).
    jobs.push(
      at((docs * 0.57) / 20, "sread.query", () =>
        M.timed("sread.query", async () => {
          const j = await rest.post("/query", { spec: { parent: collection, where: [], orderBy: [{ field: "ts", dir: "desc" }], limit: 20 } });
          docReads += j.docs.length;
        })
      )
    );
    // A range plus order on a field no index covers: scans the collection. Kept small on purpose.
    jobs.push(
      at(
        (docs * 0.03) / 20,
        "sread.queryUnindexed",
        () =>
          M.timed("sread.queryUnindexed", async () => {
            const spec = { parent: collection, where: [{ field: "n", op: ">=", value: Math.floor(Math.random() * 5) }], orderBy: [{ field: "n", dir: "desc" }], limit: 20 };
            const j = await rest.post("/query", { spec });
            docReads += j.docs.length;
          }),
        100
      )
    );
    jobs.push(
      at((docs * 0.25) / 10, "sread.batchGet", () =>
        M.timed("sread.batchGet", async () => {
          const b = Math.floor(Math.random() * Math.max(1, groups - 10));
          const j = await rest.post("/batchGet", { paths: Array.from({ length: Math.min(10, groups) }, (_, i) => groupPath(b + i)) });
          docReads += j.docs.length;
        })
      )
    );
    jobs.push(
      at(docs * 0.15, "sread.get", () =>
        M.timed("sread.get", async () => {
          await rest.get(groupPath(pick()));
          docReads++;
        })
      )
    );
  }

  if (parts.has("cread")) {
    jobs.push(
      at(
        cfg.clientReadsPerSec * f,
        "cread",
        () =>
          M.timed("cread", async () => {
            const s = sockets[Math.floor(Math.random() * sockets.length)];
            if (!s) throw new Error("no socket");
            if (Math.random() < 0.5) await s.call({ t: "get", path: groupPath(pick()) });
            else {
              await s.call({ t: "query", spec: { parent: `${groupPath(pick())}/messages`, where: [], orderBy: [{ field: "lt", dir: "desc" }], limit: 5 } });
            }
          }),
        200
      )
    );
  }

  await sleep(cfg.durationSeconds * 1000);
  stop = true;
  clearTimeout(stopTimer);
  await Promise.allSettled(jobs);
  await sleep(2000); // late fan-out snapshots
  clearInterval(tick);
  const stillOpen = open;
  for (const s of sockets.splice(0)) s.close();

  const secs = cfg.durationSeconds;
  const { onTick: _t, target, ...rest_ } = cfg;
  return {
    startedAt,
    endedAt: new Date().toISOString(),
    seconds: secs,
    shard: `${shard.index}/${shard.count}`,
    config: { ...rest_, target: { url: target.url, wsUrl, database } },
    realtime: { connections: conns, open: stillOpen, subscriptions: subs, closedEarly },
    docReadsPerSec: +(docReads / secs).toFixed(1),
    docWritesPerSec: +(docWrites / secs).toFixed(1),
    ops: M.summaries(),
  };
}

/**
 * Merges shard results of one run. Counts and rates are summed; latency percentiles take the worst shard
 * (conservative: each shard is an equal sample of the same mix).
 */
export function mergeResults(rs: LoadResult[]): Omit<LoadResult, "config"> & { shards: number } {
  const ops: Record<string, Summary> = {};
  for (const r of rs) {
    for (const [k, v] of Object.entries(r.ops)) {
      const o = (ops[k] ??= { ok: 0, err: 0, errRate: 0, p50: 0, p95: 0, p99: 0, max: 0, errs: {} });
      o.ok += v.ok;
      o.err += v.err;
      for (const p of ["p50", "p95", "p99", "max"] as const) o[p] = Math.max(o[p] ?? 0, v[p] ?? 0);
      for (const [e, n] of Object.entries(v.errs)) o.errs[e] = (o.errs[e] ?? 0) + n;
    }
  }
  for (const o of Object.values(ops)) o.errRate = o.ok + o.err ? +(o.err / (o.ok + o.err)).toFixed(5) : 0;
  const sum = (fn: (r: LoadResult) => number) => rs.reduce((a, r) => a + (fn(r) || 0), 0);
  return {
    shards: rs.length,
    shard: `merged ${rs.length}`,
    startedAt: rs.map((r) => r.startedAt).sort()[0] ?? "",
    endedAt: rs.map((r) => r.endedAt).sort().pop() ?? "",
    seconds: rs[0]?.seconds ?? 0,
    realtime: {
      connections: sum((r) => r.realtime.connections),
      open: sum((r) => r.realtime.open),
      subscriptions: sum((r) => r.realtime.subscriptions),
      closedEarly: sum((r) => r.realtime.closedEarly),
    },
    docReadsPerSec: +sum((r) => r.docReadsPerSec).toFixed(1),
    docWritesPerSec: +sum((r) => r.docWritesPerSec).toFixed(1),
    ops,
  };
}
