// IndexedDB persistence for the browser client, the docstore counterpart of Firestore's
// persistentLocalCache / enableIndexedDbPersistence. Loaded with a dynamic import only when
// persistence is enabled, so memory-only pages do not pay for it.
//
// What is stored (one IndexedDB database per app + database id + gateway URL):
// - `docs`: the last server state of each document seen (wire encoding, version, LRU time, size).
//   Several tabs write here; a record is only replaced by a newer version (compare-and-set
//   inside one readwrite transaction), so tabs never move a document backwards.
// - `queries`: the ordered result paths of each query (keyed by its canonical wire spec).
// - `mutations`: unacknowledged optimistic writes (wire ops + idempotency key). Each record has
//   an owner tab. A tab only sends its own records; records of a tab that is gone (closed or
//   reloaded) are claimed by exactly one live tab with a compare-and-set on `owner`, and sent
//   with their original key, so the gateway de-duplicates a write that already reached it.
// - `meta`: the last signed-in user (records are scoped to it) and, where Web Locks are
//   missing, tab leases.
//
// Tab liveness: every client holds a Web Lock named after its tab id for its lifetime (released
// by the browser the moment the page goes away). Without Web Locks, tabs renew a lease in `meta`
// and a lease older than LEASE_STALE_MS counts as gone.
//
// Size cap: documents carry their encoded size and last write time. Once the total passes
// cacheSizeBytes, the least recently written documents are deleted down to 75% of the cap
// (documents with pending writes are kept). Queries are capped by count the same way.
//
// Everything degrades to "no persistence" (the client keeps its memory cache) when IndexedDB
// is missing (SSR, some private modes), fails to open in time, or is deleted by another tab.

import { DocData, encodeValue } from "./values";

export interface DiskDoc {
  p: string;
  e: 0 | 1;
  d: unknown;
  v: number;
  /** 1 = local estimate (acknowledged write folded in), replaced by any server state. */
  x?: 0 | 1;
  a: number;
  s: number;
}

export interface DiskQuery {
  k: string;
  paths: string[];
  a: number;
}

export interface DiskMutation {
  id: string;
  owner: string;
  /** "" = signed-in user unknown; else "u:<uid>" or "anon". */
  user: string;
  order: number;
  key: string;
  ops: unknown[];
  t: number;
}

export interface PersistenceOptions {
  name: string;
  /** -1 = unlimited. */
  cacheSizeBytes: number;
  maxQueries: number;
}

export interface DocWrite {
  exists: boolean;
  data: DocData | null;
  version: number;
  estimated?: boolean;
  /** Replace whatever is stored (a get() that found the document missing carries no version). */
  force?: boolean;
  /** Use time (LRU order), set by putDoc. */
  at?: number;
}

const DB_VERSION = 1;
const OPEN_TIMEOUT_MS = 4000;
const FLUSH_DELAY_MS = 200;
const LEASE_MS = 4000;
const LEASE_STALE_MS = 12000;
const CLAIM_INTERVAL_MS = 15000;
const TOUCH_MS = 10 * 60 * 1000;
const GC_EVERY_BYTES = 2 << 20;
const GC_INTERVAL_MS = 5 * 60 * 1000;
const LOCK_PREFIX = "docstore-tab:";
const ENC = { fn: "persistence", allowSentinels: false, allowDelete: false, ignoreUndefined: false };

type IDB = IDBDatabase;

function idbFactory(): IDBFactory | undefined {
  try {
    return (globalThis as { indexedDB?: IDBFactory }).indexedDB ?? undefined;
  } catch {
    return undefined; // some sandboxes throw on access
  }
}

interface LockManagerLike {
  request(name: string, cb: () => Promise<void>): Promise<void>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
}

function locks(): LockManagerLike | undefined {
  const l = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  return l && typeof l.request === "function" && typeof l.query === "function" ? l : undefined;
}

function done<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function openDb(name: string): Promise<IDB | null> {
  const f = idbFactory();
  if (!f) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDB | null) => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    const timer = setTimeout(() => finish(null), OPEN_TIMEOUT_MS);
    let req: IDBOpenDBRequest;
    try {
      req = f.open(name, DB_VERSION);
    } catch {
      finish(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "p" }).createIndex("lru", ["a", "s"]);
      if (!db.objectStoreNames.contains("queries")) db.createObjectStore("queries", { keyPath: "k" }).createIndex("lru", "a");
      if (!db.objectStoreNames.contains("mutations")) db.createObjectStore("mutations", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "k" });
    };
    req.onsuccess = () => finish(req.result);
    req.onerror = () => finish(null);
    (req as { onblocked?: unknown }).onblocked = () => finish(null);
  });
}

export async function deletePersistence(name: string): Promise<void> {
  const f = idbFactory();
  if (!f) return;
  await new Promise<void>((resolve, reject) => {
    const r = f.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
    (r as { onblocked?: unknown }).onblocked = () => resolve(); // finishes once other tabs close
  });
}

export async function openPersistence(opts: PersistenceOptions): Promise<Persistence | null> {
  const db = await openDb(opts.name);
  if (!db) return null;
  const p = new Persistence(db, opts);
  try {
    await p.start();
  } catch {
    p.close();
    return null;
  }
  return p;
}

export class Persistence {
  readonly tabId = randomId();
  user = "";
  private closed = false;
  private pendingDocs = new Map<string, DocWrite | null>();
  private pendingQueries = new Map<string, string[] | null>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private releaseLock: (() => void) | null = null;
  private bytesSinceGc = 0;
  private gcRun: Promise<number> | null = null;
  private gcAgain = false;
  private lastAt = 0;
  /** Paths touched by stored writes (path -> count): never evicted, the overlay needs the base. */
  private readonly pinned = new Map<string, number>();
  private removeListeners: (() => void) | null = null;
  /** Called when the store stops working (deleted by another tab, quota errors). */
  onLost: (() => void) | null = null;

  constructor(private db: IDB, private readonly opts: PersistenceOptions) {
    db.onversionchange = () => this.lose();
  }

  async start(): Promise<void> {
    const lm = locks();
    if (lm) {
      await new Promise<void>((acquired) => {
        void lm
          .request(LOCK_PREFIX + this.tabId, () => {
            acquired();
            return new Promise<void>((release) => (this.releaseLock = release));
          })
          .catch(() => acquired());
      });
    } else {
      await this.renewLease();
      this.every(LEASE_MS, () => void this.renewLease().catch(() => {}));
    }
    const meta = this.db.transaction(["meta"], "readonly").objectStore("meta");
    const u = (await done(meta.get("user"))) as { v?: string } | undefined;
    this.user = typeof u?.v === "string" ? u.v : "";
    this.every(GC_INTERVAL_MS, () => {
      if (this.bytesSinceGc > 0) void this.gc();
    });
    setTimeout(() => void this.gc(), 3000);
    const w = (globalThis as { addEventListener?: any; removeEventListener?: any; document?: any }).document
      ? (globalThis as any)
      : null;
    if (w?.addEventListener) {
      const onHide = () => this.flush();
      const onVis = () => {
        if (w.document?.visibilityState === "hidden") this.flush();
      };
      w.addEventListener("pagehide", onHide);
      w.document.addEventListener?.("visibilitychange", onVis);
      this.removeListeners = () => {
        w.removeEventListener("pagehide", onHide);
        w.document.removeEventListener?.("visibilitychange", onVis);
      };
    }
  }

  /** Timer helper; `fn` is also how claim polling is installed by the client. */
  every(ms: number, fn: () => void): void {
    const t = setInterval(fn, ms);
    (t as { unref?: () => void }).unref?.();
    this.timers.push(t);
  }

  get claimIntervalMs(): number {
    return CLAIM_INTERVAL_MS;
  }

  isOpen(): boolean {
    return !this.closed;
  }

  private lose(): void {
    if (this.closed) return;
    this.close();
    this.onLost?.();
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flush();
    } catch {
      // ignore
    }
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.removeListeners?.();
    if (this.releaseLock) this.releaseLock();
    else {
      try {
        this.db.transaction(["meta"], "readwrite").objectStore("meta").delete("lease:" + this.tabId);
      } catch {
        // ignore
      }
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private tx(stores: string[], mode: IDBTransactionMode): IDBTransaction | null {
    if (this.closed) return null;
    try {
      return this.db.transaction(stores, mode);
    } catch {
      this.lose();
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  private async renewLease(): Promise<void> {
    const tx = this.tx(["meta"], "readwrite");
    if (!tx) return;
    tx.objectStore("meta").put({ k: "lease:" + this.tabId, t: Date.now() });
    await txDone(tx);
  }

  /** Owner ids of live tabs (always includes this one). */
  private async liveOwners(): Promise<Set<string>> {
    const out = new Set<string>([this.tabId]);
    const lm = locks();
    if (lm && this.releaseLock) {
      const st = await lm.query();
      for (const l of st.held ?? []) if (l.name?.startsWith(LOCK_PREFIX)) out.add(l.name.slice(LOCK_PREFIX.length));
      return out;
    }
    const tx = this.tx(["meta"], "readonly");
    if (!tx) return out;
    const all = (await done(tx.objectStore("meta").getAll())) as Array<{ k: string; t?: number }>;
    const fresh = Date.now() - LEASE_STALE_MS;
    for (const r of all) if (r.k.startsWith("lease:") && (r.t ?? 0) > fresh) out.add(r.k.slice(6));
    return out;
  }

  // ---------------------------------------------------------------------------
  // User scope
  // ---------------------------------------------------------------------------

  /** Records the signed-in user. A different known user clears the cached documents and queries. */
  async setUser(user: string): Promise<void> {
    if (user === this.user) return;
    const prev = this.user;
    this.user = user;
    const tx = this.tx(["meta", "docs", "queries", "mutations"], "readwrite");
    if (!tx) return;
    tx.objectStore("meta").put({ k: "user", v: user });
    if (prev !== "") {
      this.pendingDocs.clear();
      this.pendingQueries.clear();
      tx.objectStore("docs").clear();
      tx.objectStore("queries").clear();
    } else {
      // Writes made before the user was known belong to the first user we learn about.
      const st = tx.objectStore("mutations");
      const r = st.getAll();
      r.onsuccess = () => {
        for (const m of r.result as DiskMutation[]) if (m.user === "" && m.owner === this.tabId) st.put({ ...m, user });
      };
    }
    await txDone(tx).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Mutations (written immediately so they survive an instant reload)
  // ---------------------------------------------------------------------------

  newMutationId(): string {
    return this.tabId + "-" + randomId();
  }

  putMutation(m: Omit<DiskMutation, "owner">): void {
    const rec: DiskMutation = { ...m, owner: this.tabId };
    this.pin(m.ops, 1);
    const tx = this.tx(["mutations"], "readwrite");
    tx?.objectStore("mutations").put(rec);
  }

  deleteMutation(id: string, ops: unknown[]): void {
    this.pin(ops, -1);
    const tx = this.tx(["mutations"], "readwrite");
    tx?.objectStore("mutations").delete(id);
  }

  /**
   * Takes ownership of the stored writes this tab should send: its own, and those of tabs that
   * are gone, for the current user. `skip` lists ids already loaded.
   */
  async claimMutations(skip: Set<string>): Promise<DiskMutation[]> {
    if (this.closed) return [];
    const alive = await this.liveOwners();
    const tx = this.tx(["mutations"], "readwrite");
    if (!tx) return [];
    const st = tx.objectStore("mutations");
    const out: DiskMutation[] = [];
    const r = st.getAll();
    r.onsuccess = () => {
      for (const m of r.result as DiskMutation[]) {
        if (skip.has(m.id)) continue;
        if (m.user !== this.user && m.user !== "") continue;
        if (m.owner !== this.tabId && alive.has(m.owner)) continue;
        // Compare-and-set inside this transaction: another tab claiming the same record
        // runs its transaction before or after ours, never interleaved.
        const mine = { ...m, owner: this.tabId };
        st.put(mine);
        out.push(mine);
      }
    };
    await txDone(tx);
    for (const m of out) this.pin(m.ops, 1);
    return out.sort((a, b) => a.order - b.order);
  }

  // ---------------------------------------------------------------------------
  // Documents and queries (batched)
  // ---------------------------------------------------------------------------

  putDoc(path: string, w: DocWrite): void {
    if (this.closed) return;
    const cur = this.pendingDocs.get(path);
    if (cur && !w.force && !cur.estimated && w.version < cur.version) return;
    this.pendingDocs.set(path, { ...w, at: this.stamp() });
    this.scheduleFlush();
  }

  deleteDoc(path: string): void {
    if (this.closed) return;
    this.pendingDocs.set(path, null);
    this.scheduleFlush();
  }

  putQuery(key: string, paths: string[]): void {
    if (this.closed) return;
    this.pendingQueries.set(key, [...paths]);
    this.scheduleFlush();
  }

  deleteQuery(key: string): void {
    if (this.closed) return;
    this.pendingQueries.set(key, null);
    this.scheduleFlush();
  }

  /** Strictly increasing use time, so documents used one after another have a stable LRU order. */
  private stamp(): number {
    const t = Math.max(Date.now(), this.lastAt + 0.001);
    this.lastAt = t;
    return t;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_DELAY_MS);
  }

  /** Writes batched documents and queries in one transaction. */
  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.pendingDocs.size === 0 && this.pendingQueries.size === 0) return;
    const docs = this.pendingDocs;
    const queries = this.pendingQueries;
    this.pendingDocs = new Map();
    this.pendingQueries = new Map();
    const tx = this.tx(["docs", "queries"], "readwrite");
    if (!tx) return;
    const now = Date.now();
    const ds = tx.objectStore("docs");
    for (const [path, w] of docs) {
      if (w === null) {
        ds.delete(path);
        continue;
      }
      let rec: DiskDoc;
      try {
        const d = w.exists && w.data ? encodeValue(w.data, ENC) : null;
        rec = { p: path, e: w.exists ? 1 : 0, d, v: w.version, a: w.at ?? now, s: 0 };
        if (w.estimated) rec.x = 1;
        rec.s = path.length + (d ? JSON.stringify(d).length : 0) + 32;
      } catch {
        continue;
      }
      const r = ds.get(path);
      r.onsuccess = () => {
        const cur = r.result as DiskDoc | undefined;
        if (cur && !w.force) {
          if (rec.v < cur.v) return;
          if (rec.v === cur.v && !(cur.x && !rec.x) && now - cur.a < TOUCH_MS) return;
        }
        ds.put(rec);
        this.bytesSinceGc += rec.s;
      };
    }
    const qs = tx.objectStore("queries");
    for (const [k, paths] of queries) {
      if (paths === null) qs.delete(k);
      else qs.put({ k, paths, a: now });
    }
    tx.oncomplete = () => {
      if (this.opts.cacheSizeBytes > 0 && this.bytesSinceGc > Math.min(GC_EVERY_BYTES, this.opts.cacheSizeBytes / 4)) void this.gc();
    };
    tx.onabort = tx.onerror = () => {
      // Quota or a broken store: run GC once, keep going without the lost batch.
      void this.gc();
    };
  }

  async readDoc(path: string): Promise<DiskDoc | DocWrite | undefined> {
    if (this.pendingDocs.has(path)) return this.pendingDocs.get(path) ?? undefined;
    const tx = this.tx(["docs"], "readonly");
    if (!tx) return undefined;
    return (await done(tx.objectStore("docs").get(path))) as DiskDoc | undefined;
  }

  async readQuery(key: string): Promise<{ paths: string[]; docs: Array<[string, DiskDoc | DocWrite]> } | undefined> {
    const tx = this.tx(["docs", "queries"], "readonly");
    if (!tx) return undefined;
    const pending = this.pendingQueries.get(key);
    const paths = pending !== undefined ? pending : ((await done(tx.objectStore("queries").get(key))) as DiskQuery | undefined)?.paths;
    if (!paths) return undefined;
    const ds = tx.objectStore("docs");
    const docs = await Promise.all(
      paths.map(async (p): Promise<[string, DiskDoc | DocWrite | undefined]> => {
        if (this.pendingDocs.has(p)) return [p, this.pendingDocs.get(p) ?? undefined];
        return [p, (await done(ds.get(p))) as DiskDoc | undefined];
      })
    );
    return { paths, docs: docs.filter((d): d is [string, DiskDoc | DocWrite] => !!d[1]) };
  }

  // ---------------------------------------------------------------------------
  // Size cap
  // ---------------------------------------------------------------------------

  /**
   * LRU eviction down to 75% of the cap; returns the number of documents deleted. A call made
   * while a pass is running waits for it and then runs one more pass.
   */
  gc(): Promise<number> {
    if (this.closed) return Promise.resolve(0);
    if (this.gcRun) {
      this.gcAgain = true;
      return this.gcRun;
    }
    const run = this.runGc().then(async (n) => {
      this.gcRun = null;
      if (!this.gcAgain) return n;
      this.gcAgain = false;
      return n + (await this.gc());
    });
    this.gcRun = run;
    return run;
  }

  private async runGc(): Promise<number> {
    this.bytesSinceGc = 0;
    try {
      let deleted = 0;
      const cap = this.opts.cacheSizeBytes;
      if (cap > 0) {
        const entries: Array<[string, number]> = [];
        let total = 0;
        const tx = this.tx(["docs", "mutations"], "readonly");
        if (!tx) return 0;
        // Documents under any stored write (of any tab) are kept: the overlay needs its base.
        const pinned = new Set<string>(this.pinned.keys());
        for (const m of (await done(tx.objectStore("mutations").getAll())) as DiskMutation[]) {
          for (const op of m.ops as Array<{ path?: string }>) if (op?.path) pinned.add(op.path);
        }
        await new Promise<void>((resolve, reject) => {
          const c = tx.objectStore("docs").index("lru").openKeyCursor(null, "prev");
          c.onsuccess = () => {
            const cur = c.result;
            if (!cur) return resolve();
            const size = Number((cur.key as number[])[1]) || 0;
            total += size;
            entries.push([String(cur.primaryKey), size]);
            cur.continue();
          };
          c.onerror = () => reject(c.error);
        });
        if (total > cap) {
          const keep = cap * 0.75;
          let kept = 0;
          const victims: string[] = [];
          for (const [p, s] of entries) {
            if (kept + s <= keep || pinned.has(p)) kept += s;
            else victims.push(p);
          }
          const wtx = this.tx(["docs"], "readwrite");
          if (wtx) {
            const st = wtx.objectStore("docs");
            for (const p of victims) st.delete(p);
            await txDone(wtx);
            deleted = victims.length;
          }
        }
      }
      const qtx = this.tx(["queries"], "readwrite");
      if (qtx) {
        const keys: string[] = [];
        await new Promise<void>((resolve, reject) => {
          const c = qtx.objectStore("queries").index("lru").openKeyCursor(null, "prev");
          c.onsuccess = () => {
            const cur = c.result;
            if (!cur) return resolve();
            keys.push(String(cur.primaryKey));
            cur.continue();
          };
          c.onerror = () => reject(c.error);
        });
        const st = qtx.objectStore("queries");
        for (const k of keys.slice(this.opts.maxQueries)) st.delete(k);
        await txDone(qtx);
      }
      return deleted;
    } catch {
      return 0;
    }
  }

  private pin(ops: unknown[], delta: number): void {
    for (const op of ops as Array<{ path?: string }>) {
      if (!op?.path) continue;
      const n = (this.pinned.get(op.path) ?? 0) + delta;
      if (n > 0) this.pinned.set(op.path, n);
      else this.pinned.delete(op.path);
    }
  }

  /** @internal test helper */
  async _stats(): Promise<{ docs: number; queries: number; mutations: number; bytes: number }> {
    const tx = this.tx(["docs", "queries", "mutations"], "readonly");
    if (!tx) return { docs: 0, queries: 0, mutations: 0, bytes: 0 };
    const docs = (await done(tx.objectStore("docs").getAll())) as DiskDoc[];
    const queries = await done(tx.objectStore("queries").count());
    const mutations = await done(tx.objectStore("mutations").count());
    return { docs: docs.length, queries, mutations, bytes: docs.reduce((n, d) => n + d.s, 0) };
  }
}
