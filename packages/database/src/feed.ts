// The per-process change feed of the Realtime Database: one ordered stream of committed writes per namespace,
// read from rtdb_log, the same way @cinderdb/realtime's ChangeFeed reads docstore_docs.
//
// - One dedicated LISTEN connection per process; notifications ("ns|version") are only a wake-up signal.
// - A catch-up read (version > lastSeen, in order) runs on every notification, after every reconnect of the LISTEN
//   connection, after every local commit and on a safety poll, so a lost notification delays an event, never loses it.
// - Versions have no gaps (storage.ts: writes to a namespace are serialized), so the feed knows it missed nothing
//   when each batch starts at lastSeen + 1. A jump means the log was pruned past this process (it was paused for
//   longer than the retention): every subscriber then resyncs from a fresh snapshot.
// - attach() runs a subscriber's initial read in a REPEATABLE READ snapshot between two feed batches and records the
//   namespace version of that snapshot; the subscriber then applies exactly the events above it, with no duplicate
//   and no gap.

import { Client, type Pool, type PoolClient } from "pg";
import { namespaceVersion, readLog, storageNames, type LogEntry, type StorageNames } from "./storage";

export interface FeedSubscriber {
  /** Namespace version of the snapshot this subscriber was built from: events at or below it are already reflected. */
  base: number;
  onEvent(e: LogEntry): void;
  /** The log was pruned past this process: rebuild from a fresh snapshot. */
  onResync(): void;
}

interface Attach {
  load?: (c: PoolClient) => Promise<unknown>;
  /** A single-statement read returning its own snapshot version (no transaction needed). */
  snapshot?: () => Promise<{ value: unknown; version: number }>;
  make: (result: any, base: number) => FeedSubscriber | null;
  done: (err: unknown, sub?: FeedSubscriber | null) => void;
}

interface NsState {
  lastSeen: number | null;
  subs: Set<FeedSubscriber>;
  pending: Attach[];
  waiters: Array<{ v: number; resolve: () => void }>;
  ticking: boolean;
  dirty: boolean;
}

export interface FeedOptions {
  pool: Pool;
  /** Connection string for the LISTEN client (a direct connection, not PgBouncer transaction mode). */
  listen: string;
  schema?: string;
  pollIntervalMs?: number;
  batchSize?: number;
  onError?: (e: unknown) => void;
  /** Called for "ns|rules" notifications: the rules of a namespace changed (in any process). */
  onRulesChanged?: (ns: string) => void;
}

export class RtdbFeed {
  readonly names: StorageNames;
  private readonly pool: Pool;
  private readonly states = new Map<string, NsState>();
  private listenClient: Client | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 100;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private started = false;
  private stopped = false;
  private readonly batchSize: number;
  private readonly onError: (e: unknown) => void;
  readonly stats = { fetches: 0, events: 0, notifications: 0, resyncs: 0 };

  constructor(private readonly opts: FeedOptions) {
    this.pool = opts.pool;
    this.names = storageNames(opts.schema);
    this.batchSize = opts.batchSize ?? 1000;
    this.onError = opts.onError ?? ((e) => console.error("[cinder/database] feed:", e));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.connectListener();
    this.pollTimer = setInterval(() => {
      for (const [ns, s] of this.states) if (s.subs.size || s.waiters.length) this.requestTick(ns);
    }, this.opts.pollIntervalMs ?? 2000);
    this.pollTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const t of this.retryTimers.values()) clearTimeout(t);
    const c = this.listenClient;
    this.listenClient = null;
    if (c) await c.end().catch(() => {});
    for (const s of this.states.values()) {
      for (const a of s.pending.splice(0)) a.done(new Error("feed stopped"));
      for (const w of s.waiters.splice(0)) w.resolve();
    }
    for (let i = 0; i < 200 && [...this.states.values()].some((s) => s.ticking); i++) await new Promise((r) => setTimeout(r, 10));
  }

  private state(ns: string): NsState {
    let s = this.states.get(ns);
    if (!s) this.states.set(ns, (s = { lastSeen: null, subs: new Set(), pending: [], waiters: [], ticking: false, dirty: false }));
    return s;
  }

  /**
   * Builds a subscriber from a snapshot aligned with the feed: `load` reads the initial data, `make` turns it into
   * the subscriber (called before any later event is delivered). `make` may return null to subscribe nothing.
   */
  attach<T>(ns: string, load: (c: PoolClient) => Promise<T>, make: (result: T, base: number) => FeedSubscriber | null): Promise<FeedSubscriber | null> {
    if (this.stopped) return Promise.reject(new Error("feed stopped"));
    return new Promise((resolve, reject) => {
      this.state(ns).pending.push({ load, make, done: (err, sub) => (err ? reject(err) : resolve(sub ?? null)) });
      this.requestTick(ns);
    });
  }

  /**
   * attach() for a read that is one statement and reports the namespace version of its own snapshot (storage.ts
   * readValueAt): one round trip instead of a transaction.
   */
  attachSnapshot<T>(ns: string, snapshot: () => Promise<{ value: T; version: number }>, make: (result: T, base: number) => FeedSubscriber | null): Promise<FeedSubscriber | null> {
    if (this.stopped) return Promise.reject(new Error("feed stopped"));
    return new Promise((resolve, reject) => {
      this.state(ns).pending.push({ snapshot, make, done: (err, sub) => (err ? reject(err) : resolve(sub ?? null)) });
      this.requestTick(ns);
    });
  }

  detach(ns: string, sub: FeedSubscriber): void {
    const s = this.states.get(ns);
    if (!s) return;
    s.subs.delete(sub);
    this.maybeDrop(ns, s);
  }

  /** Resolves once every event up to `version` was delivered to this process's subscribers. */
  waitFor(ns: string, version: number): Promise<void> {
    const s = this.states.get(ns);
    if (!s || !s.subs.size || this.stopped) return Promise.resolve();
    if (s.lastSeen !== null && s.lastSeen >= version) return Promise.resolve();
    return new Promise((resolve) => {
      s.waiters.push({ v: version, resolve });
      this.requestTick(ns);
    });
  }

  /** A local commit: read the log now instead of waiting for the notification. */
  poke(ns: string): void {
    if (this.states.get(ns)?.subs.size) this.requestTick(ns);
  }

  private maybeDrop(ns: string, s: NsState): void {
    if (!s.subs.size && !s.pending.length && !s.waiters.length && !s.ticking) this.states.delete(ns);
  }

  requestTick(ns: string): void {
    if (this.stopped) return;
    const s = this.states.get(ns);
    if (!s) return;
    if (s.ticking) {
      s.dirty = true;
      return;
    }
    void this.run(ns, s);
  }

  private async run(ns: string, s: NsState): Promise<void> {
    s.ticking = true;
    try {
      do {
        s.dirty = false;
        if (s.lastSeen === null && s.pending.length && s.pending.every((p) => p.snapshot)) {
          // A namespace nobody here followed yet: the snapshots' own versions are the starting point, which saves a
          // round trip on the first listen (each subscriber skips events at or below its base).
          const bases = await this.serveAttaches(ns, s);
          s.lastSeen = bases.length ? Math.min(...bases) : await namespaceVersion(this.pool, this.names, ns);
        } else {
          if (s.lastSeen === null) s.lastSeen = await namespaceVersion(this.pool, this.names, ns);
          await this.serveAttaches(ns, s);
        }
        if (await this.fetch(ns, s)) s.dirty = true;
      } while (s.dirty && !this.stopped);
    } catch (e) {
      if (!this.stopped) {
        this.onError(e);
        if (!this.retryTimers.has(ns)) {
          const t = setTimeout(() => {
            this.retryTimers.delete(ns);
            this.requestTick(ns);
          }, 200);
          t.unref?.();
          this.retryTimers.set(ns, t);
        }
      }
    } finally {
      s.ticking = false;
      this.maybeDrop(ns, s);
    }
  }

  /** Runs the pending attaches; returns the snapshot versions that were read. */
  private async serveAttaches(ns: string, s: NsState): Promise<number[]> {
    if (!s.pending.length) return [];
    const reqs = s.pending.splice(0);
    const results = await Promise.allSettled(
      reqs.map(async (req) => {
        if (req.snapshot) {
          const { value, version } = await req.snapshot();
          return { result: value, base: version };
        }
        const c = await this.pool.connect();
        try {
          await c.query("begin isolation level repeatable read read only");
          const r = await c.query(`select version from ${this.names.meta} where ns = $1`, [ns]);
          const base = r.rows.length ? Number(r.rows[0].version) : 0;
          const result = await req.load!(c);
          await c.query("commit");
          return { result, base };
        } catch (e) {
          await c.query("rollback").catch(() => {});
          throw e;
        } finally {
          c.release();
        }
      })
    );
    const bases: number[] = [];
    results.forEach((r, i) => {
      const req = reqs[i];
      if (r.status === "rejected") return req.done(r.reason);
      bases.push(r.value.base);
      try {
        const sub = req.make(r.value.result, r.value.base);
        if (sub) s.subs.add(sub);
        req.done(null, sub);
      } catch (e) {
        req.done(e);
      }
    });
    return bases;
  }

  /** One catch-up read. True when there may be more right away. */
  private async fetch(ns: string, s: NsState): Promise<boolean> {
    if (!s.subs.size) {
      // Nobody listens: just move the position (waiters resolve at once).
      s.lastSeen = await namespaceVersion(this.pool, this.names, ns);
      this.resolveWaiters(s);
      return false;
    }
    this.stats.fetches++;
    const rows = await readLog(this.pool, this.names, ns, s.lastSeen!, this.batchSize);
    if (rows.length && rows[0].version !== s.lastSeen! + 1) {
      // Pruned past us: everyone rebuilds from a fresh snapshot.
      this.stats.resyncs++;
      s.lastSeen = rows[rows.length - 1].version;
      for (const sub of [...s.subs]) {
        s.subs.delete(sub);
        try {
          sub.onResync();
        } catch (e) {
          this.onError(e);
        }
      }
      this.resolveWaiters(s);
      return true;
    }
    for (const e of rows) {
      this.stats.events++;
      for (const sub of [...s.subs]) {
        if (e.version <= sub.base) continue;
        try {
          sub.onEvent(e);
        } catch (err) {
          this.onError(err);
        }
      }
      s.lastSeen = e.version;
    }
    this.resolveWaiters(s);
    return rows.length >= this.batchSize;
  }

  private resolveWaiters(s: NsState): void {
    if (!s.waiters.length) return;
    const keep: NsState["waiters"] = [];
    for (const w of s.waiters) (s.lastSeen !== null && s.lastSeen >= w.v ? w.resolve() : keep.push(w));
    s.waiters = keep;
  }

  private async connectListener(): Promise<void> {
    if (this.stopped) return;
    const client = new Client({ connectionString: this.opts.listen });
    const lost = (err?: unknown) => {
      if (this.listenClient !== client) return;
      this.listenClient = null;
      client.end().catch(() => {});
      if (err) this.onError(err);
      this.scheduleReconnect();
    };
    client.on("error", lost);
    client.on("end", () => lost());
    client.on("notification", (msg) => {
      if (msg.channel !== this.names.channel || !msg.payload) return;
      this.stats.notifications++;
      const i = msg.payload.lastIndexOf("|");
      const ns = msg.payload.slice(0, i);
      const what = msg.payload.slice(i + 1);
      if (what === "rules") {
        try {
          this.opts.onRulesChanged?.(ns);
        } catch (e) {
          this.onError(e);
        }
        return;
      }
      const s = this.states.get(ns);
      if (!s || (s.lastSeen !== null && Number(what) <= s.lastSeen)) return;
      this.requestTick(ns);
    });
    try {
      await client.connect();
      await client.query(`listen ${this.names.channel}`);
      this.listenClient = client;
      this.reconnectDelay = 100;
      for (const ns of this.states.keys()) this.requestTick(ns);
    } catch (e) {
      client.end().catch(() => {});
      this.onError(e);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const d = this.reconnectDelay;
    this.reconnectDelay = Math.min(d * 2, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectListener();
    }, d);
    this.reconnectTimer.unref?.();
  }
}
