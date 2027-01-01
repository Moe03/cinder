// Minimal in-memory IndexedDB and Web Locks for the persistence tests (no dependency).
// Covers what web/persistence.ts uses: open/upgrade/versionchange/deleteDatabase, object stores
// with keyPath, indexes (single and compound key paths), get/put/delete/getAll/count/clear,
// openKeyCursor with direction, and transactions that auto-commit once no request is left.
// Transactions on one database run strictly one after another (a valid, stricter schedule than
// the spec's per-scope locking), each request is answered on its own macrotask, and an aborted
// transaction rolls back. Several FakeIDBFactory "tabs" can share one FakeIDBBackend.

type Key = number | string | Key[];
type KeyPath = string | string[];

interface StoreData {
  keyPath: string;
  indexes: Map<string, KeyPath>;
  records: Map<string, { key: Key; value: any }>;
}

interface DbData {
  version: number;
  stores: Map<string, StoreData>;
  connections: Set<FakeDB>;
  queue: FakeTx[];
  running: FakeTx | null;
}

const later = (fn: () => void) => setTimeout(fn, 0);
const keyId = (k: Key) => JSON.stringify(k);

function typeRank(k: Key): number {
  return typeof k === "number" ? 1 : typeof k === "string" ? 2 : 3;
}

export function compareKeys(a: Key, b: Key): number {
  const ta = typeRank(a);
  const tb = typeRank(b);
  if (ta !== tb) return ta - tb;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compareKeys(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function extract(value: any, kp: KeyPath): Key | undefined {
  if (Array.isArray(kp)) {
    const out: Key[] = [];
    for (const p of kp) {
      const v = extract(value, p);
      if (v === undefined) return undefined;
      out.push(v);
    }
    return out;
  }
  const v = value?.[kp];
  return typeof v === "number" || typeof v === "string" || Array.isArray(v) ? v : undefined;
}

function domError(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

/** Shared "disk": one per simulated browser profile. */
export class FakeIDBBackend {
  readonly dbs = new Map<string, DbData>();
  /** When set, puts fail with QuotaExceededError (the transaction aborts). */
  quotaExceeded = false;
}

class FakeRequest<T = any> {
  result: T = undefined as any;
  error: Error | null = null;
  readyState: "pending" | "done" = "pending";
  onsuccess: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  onupgradeneeded: ((ev: any) => void) | null = null;
  onblocked: ((ev: any) => void) | null = null;
  constructor(readonly transaction: FakeTx | null = null) {}
}

class FakeIndex {
  constructor(private readonly store: FakeStore, private readonly kp: KeyPath) {}
  openKeyCursor(_range: null, direction: "next" | "prev" = "next"): FakeRequest {
    const tx = this.store.tx;
    const req = new FakeRequest(tx);
    let entries: Array<{ key: Key; primaryKey: Key }> | null = null;
    let pos = 0;
    const step = () => {
      if (!entries) {
        entries = [];
        for (const r of this.store.data().records.values()) {
          const k = extract(r.value, this.kp);
          if (k !== undefined) entries.push({ key: k, primaryKey: r.key });
        }
        entries.sort((a, b) => compareKeys(a.key, b.key) || compareKeys(a.primaryKey, b.primaryKey));
        if (direction === "prev") entries.reverse();
      }
      const e = entries[pos++];
      req.result = e ? { key: e.key, primaryKey: e.primaryKey, continue: () => tx.enqueue(req, step, true) } : null;
      return req.result;
    };
    tx.enqueue(req, step);
    return req;
  }
}

class FakeStore {
  constructor(readonly tx: FakeTx, readonly name: string) {}
  data(): StoreData {
    const s = this.tx.db.data.stores.get(this.name);
    if (!s) throw domError("NotFoundError");
    return s;
  }
  createIndex(name: string, kp: KeyPath): FakeIndex {
    this.data().indexes.set(name, kp);
    return new FakeIndex(this, kp);
  }
  index(name: string): FakeIndex {
    const kp = this.data().indexes.get(name);
    if (kp === undefined) throw domError("NotFoundError");
    return new FakeIndex(this, kp);
  }
  private req(fn: () => any, write = false): FakeRequest {
    if (write && this.tx.mode === "readonly") throw domError("ReadOnlyError");
    const r = new FakeRequest(this.tx);
    this.tx.enqueue(r, fn);
    return r;
  }
  get(key: Key) {
    return this.req(() => structuredClone(this.data().records.get(keyId(key))?.value));
  }
  getAll() {
    return this.req(() =>
      [...this.data().records.values()].sort((a, b) => compareKeys(a.key, b.key)).map((r) => structuredClone(r.value))
    );
  }
  count() {
    return this.req(() => this.data().records.size);
  }
  put(value: any) {
    const kp = this.data().keyPath;
    const key = extract(value, kp);
    if (key === undefined) throw domError("DataError");
    const copy = structuredClone(value);
    return this.req(() => {
      if (this.tx.db.backend.quotaExceeded) throw domError("QuotaExceededError");
      this.data().records.set(keyId(key), { key, value: copy });
      return key;
    }, true);
  }
  delete(key: Key) {
    return this.req(() => void this.data().records.delete(keyId(key)), true);
  }
  clear() {
    return this.req(() => void this.data().records.clear(), true);
  }
}

class FakeTx {
  oncomplete: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  onabort: ((ev: any) => void) | null = null;
  error: Error | null = null;
  private pending: Array<{ req: FakeRequest; fn: () => any }> = [];
  private state: "waiting" | "active" | "done" = "waiting";
  private backup: Map<string, StoreData> | null = null;
  constructor(readonly db: FakeDB, readonly scope: string[], readonly mode: IDBTransactionMode) {}
  objectStore(name: string): FakeStore {
    if (!this.scope.includes(name)) throw domError("NotFoundError");
    return new FakeStore(this, name);
  }
  enqueue(req: FakeRequest, fn: () => any, front = false): void {
    if (this.state === "done") throw domError("TransactionInactiveError");
    if (front) this.pending.unshift({ req, fn });
    else this.pending.push({ req, fn });
  }
  /** Called by the backend when it is this transaction's turn. */
  start(): void {
    this.state = "active";
    if (this.mode !== "readonly") {
      this.backup = new Map();
      for (const n of this.scope) {
        const s = this.db.data.stores.get(n);
        if (s) this.backup.set(n, { ...s, indexes: new Map(s.indexes), records: new Map(s.records) });
      }
    }
    later(() => this.step());
  }
  abort(err?: Error): void {
    if (this.state === "done") return;
    this.error = err ?? null;
    if (this.backup) for (const [n, s] of this.backup) this.db.data.stores.set(n, s);
    this.finish(() => this.onabort?.({ target: this }));
  }
  private step(): void {
    if (this.state !== "active") return;
    const next = this.pending.shift();
    if (!next) return this.finish(() => this.oncomplete?.({ target: this }));
    const { req, fn } = next;
    let failed: Error | null = null;
    try {
      req.result = fn();
    } catch (e) {
      failed = e as Error;
    }
    req.readyState = "done";
    if (failed) {
      req.error = failed;
      let prevented = false;
      req.onerror?.({ target: req, preventDefault: () => (prevented = true) });
      if (!prevented) {
        this.onerror?.({ target: this });
        return this.abort(failed);
      }
    } else {
      try {
        req.onsuccess?.({ target: req });
      } catch (e) {
        return this.abort(e as Error);
      }
    }
    later(() => this.step());
  }
  private finish(notify: () => void): void {
    this.state = "done";
    later(() => {
      notify();
      this.db.txDone(this);
    });
  }
}

class FakeDB {
  onversionchange: ((ev: any) => void) | null = null;
  closed = false;
  constructor(readonly backend: FakeIDBBackend, readonly name: string, public data: DbData) {}
  get objectStoreNames() {
    return { contains: (n: string) => this.data.stores.has(n) };
  }
  createObjectStore(name: string, opts: { keyPath: string }) {
    this.data.stores.set(name, { keyPath: opts.keyPath, indexes: new Map(), records: new Map() });
    const tx = new FakeTx(this, [name], "versionchange");
    return new FakeStore(tx, name);
  }
  transaction(stores: string | string[], mode: IDBTransactionMode = "readonly"): FakeTx {
    if (this.closed) throw domError("InvalidStateError", "The database connection is closing.");
    const scope = Array.isArray(stores) ? stores : [stores];
    for (const s of scope) if (!this.data.stores.has(s)) throw domError("NotFoundError");
    const tx = new FakeTx(this, scope, mode);
    this.data.queue.push(tx);
    this.pump();
    return tx;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.data.connections.delete(this);
  }
  pump(): void {
    if (this.data.running || this.data.queue.length === 0) return;
    const tx = this.data.queue.shift()!;
    this.data.running = tx;
    tx.start();
  }
  txDone(tx: FakeTx): void {
    if (this.data.running === tx) this.data.running = null;
    this.pump();
  }
}

export class FakeIDBFactory {
  constructor(readonly backend: FakeIDBBackend = new FakeIDBBackend()) {}

  open(name: string, version = 1): FakeRequest {
    const req = new FakeRequest();
    later(() => {
      let data = this.backend.dbs.get(name);
      const fresh = !data;
      if (!data) {
        data = { version: 0, stores: new Map(), connections: new Set(), queue: [], running: null };
        this.backend.dbs.set(name, data);
      }
      if (version < data.version) {
        req.error = domError("VersionError");
        req.onerror?.({ target: req });
        return;
      }
      const db = new FakeDB(this.backend, name, data);
      data.connections.add(db);
      req.result = db;
      if (fresh || version > data.version) {
        const oldVersion = data.version;
        data.version = version;
        req.onupgradeneeded?.({ target: req, oldVersion, newVersion: version });
      }
      later(() => {
        req.readyState = "done";
        req.onsuccess?.({ target: req });
      });
    });
    return req;
  }

  deleteDatabase(name: string): FakeRequest {
    const req = new FakeRequest();
    later(() => {
      const data = this.backend.dbs.get(name);
      const finish = () => {
        this.backend.dbs.delete(name);
        req.readyState = "done";
        req.onsuccess?.({ target: req });
      };
      if (!data) return finish();
      for (const c of [...data.connections]) c.onversionchange?.({ target: c });
      if (data.connections.size === 0) return finish();
      req.onblocked?.({ target: req });
      const poll = setInterval(() => {
        if (data.connections.size > 0) return;
        clearInterval(poll);
        finish();
      }, 5);
    });
    return req;
  }
}

/** Web Locks: exclusive locks held until the callback's promise settles. */
export class FakeLockManager {
  private readonly held = new Map<string, Promise<void>>();
  request(name: string, cb: () => Promise<void>): Promise<void> {
    const prev = this.held.get(name) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.held.set(name, prev.then(() => mine));
    return prev.then(async () => {
      this.active.add(name);
      try {
        await cb();
      } finally {
        this.active.delete(name);
        release();
      }
    });
  }
  private readonly active = new Set<string>();
  async query(): Promise<{ held: Array<{ name: string }> }> {
    return { held: [...this.active].map((name) => ({ name })) };
  }
}

/**
 * Installs the fakes on globalThis (indexedDB, and navigator.locks unless `locks` is false).
 * Returns a restore function.
 */
export function installFakeIndexedDb(factory: FakeIDBFactory, locks: FakeLockManager | false): () => void {
  const g = globalThis as any;
  const hadIdb = Object.getOwnPropertyDescriptor(g, "indexedDB");
  const hadNav = Object.getOwnPropertyDescriptor(g, "navigator");
  Object.defineProperty(g, "indexedDB", { value: factory, configurable: true, writable: true });
  const nav = Object.create(g.navigator ?? null);
  Object.defineProperty(nav, "locks", { value: locks || undefined, configurable: true });
  Object.defineProperty(g, "navigator", { value: nav, configurable: true, writable: true });
  return () => {
    if (hadIdb) Object.defineProperty(g, "indexedDB", hadIdb);
    else delete g.indexedDB;
    if (hadNav) Object.defineProperty(g, "navigator", hadNav);
    else delete g.navigator;
  };
}
