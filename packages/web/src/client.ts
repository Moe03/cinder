// The per-database engine behind the firebase/firestore facade:
// - document cache and query-result cache (instant repeat reads and re-mounts),
// - latency compensation (pending writes overlay the cache and live listeners),
// - shared server subscriptions with resume after reconnect,
// - request routing, offline write queue and read retries.

import { getConfig, onAuthChanged, resolveUrl } from "./config";
import { logDebug, logWarn } from "./log";
import { FirestoreError, toFirestoreError } from "./errors";
import { LocalDoc, LocalOp, applyOp, localFromWire } from "./mutation";
import { QueryState, inCollection, runQuery, toWireSpec } from "./query";
import { Connection, backoffDelay } from "./transport";
import { DocData, Timestamp, decodeValue, resolvePending } from "./values";
import type { DiskDoc, DiskMutation, DocWrite, Persistence } from "./persistence";

export interface PersistenceSettings {
  /** Soft cap on the IndexedDB document cache. -1 = unlimited. */
  cacheSizeBytes: number;
  /**
   * Documents-only mode: only documents whose path passes this test are stored and served from disk. Query results
   * and pending writes stay in memory (as without persistence), and writes are never held while the store opens.
   * For a page that wants one or two documents on screen at once on reload without changing anything else.
   */
  include?: (path: string) => boolean;
}

/** Error codes after which a write or listen is retried instead of failed (as firebase does). */
const TRANSIENT = new Set(["unavailable", "internal", "deadline-exceeded", "unknown", "cancelled", "unauthenticated"]);

/** IndexedDB database name for one client (app, database, gateway). */
export function persistenceName(appName: string, databaseId: string): string {
  let url = "";
  try {
    url = resolveUrl(databaseId, appName);
  } catch {
    url = "";
  }
  return `docstore|${appName}|${databaseId}|${url}`;
}

export interface DocView {
  path: string;
  exists: boolean;
  data: DocData | null;
  pending: boolean;
  fromCache: boolean;
  version: number;
}

export interface QueryView {
  docs: DocView[];
  fromCache: boolean;
  pending: boolean;
}

interface RemoteDoc {
  exists: boolean;
  data: DocData | null;
  version: number;
  estimated?: boolean;
  /** Loaded from persistence: any server state replaces it, whatever its version. */
  disk?: boolean;
}

interface Mutation {
  batchId: number;
  key: string;
  ops: LocalOp[];
  wireOps: unknown[];
  optimistic: boolean;
  writeTime: Timestamp;
  state: "queued" | "sent" | "acked";
  /** Signed-in user the write was made under ("" = unknown). */
  user: string;
  /** Persistence record id, when stored. */
  diskId?: string;
  order: number;
  reqId?: string;
  ackVersion?: number;
  ackedAt?: number;
  /** Transient failures so far (drives the retry backoff). */
  tries: number;
  retryTimer?: ReturnType<typeof setTimeout> | null;
  resolve: (version: number) => void;
  reject: (err: FirestoreError) => void;
}

interface PendingRequest {
  msg: Record<string, unknown>;
  /** Went out on the current socket (false while offline or held for an auth change). */
  sent?: boolean;
  resolve: (msg: Record<string, any>) => void;
  reject: (err: FirestoreError) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

type ViewCallback = (view: any) => void;
type ErrorCallback = (err: FirestoreError) => void;

interface ListenerEntry {
  onView: ViewCallback;
  onError: ErrorCallback;
}

interface Target {
  /** The sub message went out on the current socket. */
  sent?: boolean;
  id: string;
  key: string;
  kind: "doc" | "query";
  path?: string;
  query?: QueryState;
  spec?: unknown;
  serverPaths: string[];
  hasData: boolean;
  synced: boolean;
  version: number;
  listeners: Set<ListenerEntry>;
  teardown: ReturnType<typeof setTimeout> | null;
  /** serverPaths were computed locally (no server or stored result yet), as firebase does. */
  localOnly?: boolean;
  /** Transient listen failures so far, and the pending re-listen. */
  tries: number;
  retry: ReturnType<typeof setTimeout> | null;
}

let mutationKeySeq = 0;
function newMutationKey(): string {
  const rnd = Math.random().toString(36).slice(2, 10);
  return `m${Date.now().toString(36)}${rnd}${(mutationKeySeq++).toString(36)}`;
}

function parseWireVersion(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

export class DocstoreClient {
  readonly connection: Connection;
  private readonly remote = new Map<string, RemoteDoc>();
  /**
   * Server updates for documents that have unacknowledged local writes. They are held back
   * until the write is acknowledged: the server state may already include the write, and
   * applying the overlay on top of it would double-apply transforms like increment().
   */
  private readonly held = new Map<string, RemoteDoc>();
  private readonly queryCache = new Map<string, string[]>();
  private mutations: Mutation[] = [];
  private batchSeq = 0;
  private reqSeq = 0;
  private subSeq = 0;
  private readonly requests = new Map<string, PendingRequest>();
  private readonly writeReqs = new Map<string, Mutation>();
  private readonly targets = new Map<string, Target>(); // by key
  private readonly targetsById = new Map<string, Target>();
  private dirty = new Set<Target>();
  private flushScheduled = false;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingWriteWaiters: Array<{ upTo: number; resolve: () => void }> = [];
  private readonly offAuth: () => void;
  private terminated = false;
  /** IndexedDB persistence, once open. */
  private persist: Persistence | null = null;
  /** Settles when persistence has opened (or failed); null when persistence is off. */
  private persistOpening: Promise<boolean> | null = null;
  /** While persistence opens, writes are not sent (stored writes from a previous page go first). */
  private gated = false;
  /** Documents-only persistence (PersistenceSettings.include); null = every document, query and write. */
  private persistInclude: ((path: string) => boolean) | null = null;
  /** Signed-in user the current writes belong to ("" = unknown). */
  private user = "";
  /** Writes of a different user than the current one: kept (and stored) but not sent or shown. */
  private parked: Mutation[] = [];
  /** An auth change is not yet confirmed by the server: new writes get user "" and are adopted by the next user. */
  private identityPending = false;

  constructor(
    readonly appName: string,
    readonly databaseId: string,
    private readonly makeRef: (path: string) => unknown,
    persistence?: PersistenceSettings | null
  ) {
    this.connection = new Connection({
      appName,
      databaseId,
      resume: () => {
        const out: Record<string, number> = {};
        for (const t of this.targets.values()) if (t.version > 0) out[t.id] = t.version;
        return out;
      },
      onReady: (_sid, resumed, sessionResumed, user) => this.onReady(resumed, sessionResumed, user),
      onMessage: (m) => this.onMessage(m),
      onDisconnect: () => this.onDisconnect(),
      onAuthError: () => {},
      onAuthRefreshed: (user) => this.onAuthRefreshed(user),
      canSuspend: () => this.requests.size === 0 && !this.gated && !this.mutations.some((m) => m.state !== "acked"),
    });
    // Same user with a new token: sent on the open socket. Another user (or none): reconnect.
    // Writes made from now until the socket speaks for the new identity belong to whoever that is (as in Firebase,
    // the user signed in when the write is made), not to the previous user.
    this.offAuth = onAuthChanged(() => {
      if (this.terminated) return;
      this.identityPending = true;
      void this.connection.refreshAuth();
    });
    if (persistence) {
      this.persistInclude = persistence.include ?? null;
      this.gated = !this.persistInclude;
      this.persistOpening = this.openPersistence(persistence);
    }
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  /** Resolves true when IndexedDB persistence is active, false when it is unavailable. */
  persistenceReady(): Promise<boolean> {
    return this.persistOpening ?? Promise.resolve(false);
  }

  private async openPersistence(settings: PersistenceSettings): Promise<boolean> {
    let p: Persistence | null = null;
    try {
      const mod = await import("./persistence");
      p = await mod.openPersistence({
        name: persistenceName(this.appName, this.databaseId),
        cacheSizeBytes: settings.cacheSizeBytes,
        maxQueries: getConfig().maxCachedQueries,
      });
      if (p && this.terminated) {
        p.close();
        p = null;
      }
      if (p) {
        this.persist = p;
        p.onLost = () => {
          if (this.persist === p) this.persist = null;
        };
        if (!this.persistInclude) {
          this.user = p.user;
          // Writes made before persistence opened belong to the stored user.
          for (const m of this.mutations) if (m.user === "") m.user = this.user;
          for (const m of this.mutations) this.storeMutation(m);
          await this.claimStoredWrites();
          p.every(p.claimIntervalMs, () => void this.claimStoredWrites());
        } else if (this.user) {
          // The gateway already said who is signed in: a store left by someone else is cleared now.
          void p.setUser(this.user);
        }
      }
    } catch {
      if (p) p.close();
      this.persist = null;
    }
    this.gated = false;
    for (const m of this.mutations) if (m.state === "queued") this.sendMutation(m);
    return !!this.persist;
  }

  /** Adopts stored writes of this user that no live tab owns (a reload, a closed tab). */
  private async claimStoredWrites(): Promise<void> {
    const p = this.persist;
    if (!p || this.terminated) return;
    const have = new Set<string>();
    for (const m of [...this.mutations, ...this.parked]) if (m.diskId) have.add(m.diskId);
    let claimed: DiskMutation[];
    try {
      claimed = await p.claimMutations(have);
    } catch {
      return;
    }
    if (claimed.length === 0 || this.terminated) return;
    const nothingSent = this.mutations.every((m) => m.state === "queued");
    for (const d of claimed) {
      if (this.mutations.some((m) => m.diskId === d.id)) continue;
      const m: Mutation = {
        batchId: ++this.batchSeq,
        key: d.key,
        ops: (d.ops as Record<string, any>[]).map((op) => localFromWire(op, this.makeRef)),
        wireOps: d.ops,
        optimistic: true,
        writeTime: Timestamp.fromMillis(d.t),
        state: "queued",
        user: d.user,
        diskId: d.id,
        order: d.order,
        tries: 0,
        resolve: () => {},
        reject: (e) => {
          if (e.code !== "cancelled") logWarn("a write restored from a previous session was rejected:", e.code, e.message);
        },
      };
      this.mutations.push(m);
      for (const op of m.ops) this.markAffected(op.path);
      if (!this.gated) this.sendMutation(m);
    }
    // Adopted writes must go out even if this page never reads or listens.
    this.connection.ensureStarted();
    // Restored writes are older than anything made on this page: keep creation order while
    // nothing has been sent yet.
    if (nothingSent) this.mutations.sort((a, b) => a.order - b.order);
  }

  private storeMutation(m: Mutation): void {
    if (!this.persist || this.persistInclude || !m.optimistic || m.diskId || m.state === "acked") return;
    m.diskId = this.persist.newMutationId();
    this.persist.putMutation({ id: m.diskId, user: m.user, order: m.order, key: m.key, ops: m.wireOps, t: m.writeTime.toMillis() });
  }

  private unstoreMutation(m: Mutation): void {
    if (m.diskId && this.persist) this.persist.deleteMutation(m.diskId, m.wireOps);
  }

  private persistDoc(path: string, doc: RemoteDoc, force = false): void {
    if (!this.persist || doc.disk) return;
    if (this.persistInclude && !this.persistInclude(path)) return;
    const w: DocWrite = { exists: doc.exists, data: doc.data, version: doc.version, estimated: doc.estimated, force };
    this.persist.putDoc(path, w);
  }

  private adoptDisk(path: string, rec: DiskDoc | DocWrite): void {
    if (this.remote.has(path)) return;
    const isDisk = "p" in rec;
    const exists = isDisk ? rec.e === 1 : rec.exists;
    const data = isDisk ? (exists ? (decodeValue(rec.d, this.makeRef) as DocData) : null) : rec.data;
    this.remote.set(path, { exists, data, version: isDisk ? rec.v : rec.version, disk: true });
  }

  /** Loads one document from persistence into the memory cache (if not there yet). */
  private async hydrateDoc(path: string): Promise<void> {
    if (!this.persistOpening || this.remote.has(path)) return;
    if (this.persistInclude && !this.persistInclude(path)) return;
    await this.persistOpening;
    const p = this.persist;
    if (!p || this.remote.has(path)) return;
    try {
      const rec = await p.readDoc(path);
      if (rec) this.adoptDisk(path, rec);
    } catch {
      // cache miss
    }
  }

  /** Loads a query result from persistence. Returns the paths when every document is available. */
  private async hydrateQuery(key: string): Promise<string[] | undefined> {
    if (!this.persistOpening || this.persistInclude) return undefined;
    await this.persistOpening;
    const p = this.persist;
    if (!p) return undefined;
    try {
      const r = await p.readQuery(key);
      if (!r) return undefined;
      for (const [path, rec] of r.docs) this.adoptDisk(path, rec);
      return r.paths.every((x) => this.remote.has(x)) ? r.paths : undefined;
    } catch {
      return undefined;
    }
  }

  /** Shows the persisted state of a new listener's target while the server answers. */
  private async hydrateTarget(t: Target): Promise<void> {
    if (t.kind === "doc") {
      await this.hydrateDoc(t.path!);
      if (this.targets.get(t.key) !== t || t.synced) return;
      if (this.localDoc(t.path!) !== undefined) {
        t.hasData = true;
        this.markDirty(t);
      }
      return;
    }
    const paths = await this.hydrateQuery(t.key.slice(2));
    if (!paths || this.targets.get(t.key) !== t || t.synced || (t.hasData && !t.localOnly)) return;
    t.serverPaths = [...paths];
    t.hasData = true;
    t.localOnly = false;
    this.markDirty(t);
  }

  /** A different signed-in user: their stored cache is dropped and other users' writes parked. */
  private setUser(user: string): void {
    // Writes made while the identity was unknown (before persistence opened, or since an auth change) are this user's.
    for (const m of this.mutations) {
      if (m.user === "") {
        m.user = user;
        this.storeMutation(m);
      }
    }
    if (user === this.user) return;
    this.user = user;
    void this.persist?.setUser(user);
    const keep: Mutation[] = [];
    const park: Mutation[] = [];
    for (const m of [...this.mutations, ...this.parked]) {
      if (m.state === "acked" || m.user === user || m.user === "") keep.push(m);
      else park.push(m);
    }
    const changed = new Set<string>();
    for (const m of [...this.mutations, ...this.parked]) for (const op of m.ops) changed.add(op.path);
    this.mutations = keep.sort((a, b) => a.order - b.order);
    this.parked = park;
    for (const p of changed) this.markAffected(p);
    void this.claimStoredWrites();
    this.notifyWriteWaiters();
  }

  // -------------------------------------------------------------------------
  // Connection events
  // -------------------------------------------------------------------------

  private onReady(resumed: Set<string>, sessionResumed: boolean, user?: string): void {
    this.identityPending = false;
    if (user !== undefined) this.setUser(user);
    else if (this.user) this.setUser(this.user);
    for (const t of this.targets.values()) {
      if (resumed.has(t.id)) {
        // Server kept this subscription and replays every snapshot newer than our version. It counts as sent on this
        // socket: sending it again (e.g. after a same-user token refresh) would be refused as an id already in use.
        t.sent = true;
        t.synced = true;
        this.markDirty(t);
      } else {
        this.sendSub(t);
      }
    }
    // Reads are idempotent: always re-send (a duplicate answer for a settled id is ignored).
    for (const [id, r] of this.requests) r.sent = this.connection.send({ ...r.msg, id });
    // Every unacknowledged write is re-sent now, in order, with its original key: the gateway
    // answers a key it has already committed with the original result instead of applying it
    // again (docs/PROTOCOL.md: write de-dup). A resumed session may also replay the first answer; the
    // write settles on whichever answer comes first.
    if (!sessionResumed) this.writeReqs.clear();
    for (const m of this.mutations) {
      if (m.state === "acked" || m.retryTimer) continue;
      this.sendMutation(m);
    }
    void this.claimStoredWrites();
  }

  private onDisconnect(): void {
    for (const r of this.requests.values()) r.sent = false;
    for (const t of this.targets.values()) {
      t.sent = false;
      if (t.synced) {
        t.synced = false;
        this.markDirty(t);
      }
    }
  }

  private onMessage(msg: Record<string, any>): void {
    if (msg.t === "res") return this.onResponse(msg);
    if (msg.t === "snap") return this.onSnap(msg);
  }

  private onResponse(msg: Record<string, any>): void {
    const id = String(msg.id);
    const req = this.requests.get(id);
    if (req) {
      this.requests.delete(id);
      if (req.timer) clearTimeout(req.timer);
      if (msg.ok) req.resolve(msg);
      else req.reject(toFirestoreError(msg.code, msg.message));
      return;
    }
    const m = this.writeReqs.get(id);
    if (m) {
      this.writeReqs.delete(id);
      if (m.state === "acked" || !this.mutations.includes(m)) return; // answer to an earlier resend
      if (msg.ok) this.onWriteAck(m, parseWireVersion(msg.version));
      else if (TRANSIENT.has(String(msg.code))) this.retryMutation(m);
      else this.onWriteRejected(m, toFirestoreError(msg.code, msg.message));
      return;
    }
    const t = this.targetsById.get(id);
    if (t && !msg.ok) {
      if (TRANSIENT.has(String(msg.code))) this.retryTarget(t);
      else this.failTarget(t, toFirestoreError(msg.code, msg.message));
    }
  }

  private backoff(tries: number): number {
    const cfg = getConfig();
    return backoffDelay(tries, cfg.reconnectInitialMs, cfg.reconnectMaxMs);
  }

  /** Transient write failure (server busy, database restarting): same key, after a backoff. */
  private retryMutation(m: Mutation): void {
    m.state = "queued";
    m.reqId = undefined;
    if (m.retryTimer) return;
    m.retryTimer = setTimeout(() => {
      m.retryTimer = null;
      if (this.mutations.includes(m) && m.state === "queued") this.sendMutation(m);
    }, this.backoff(m.tries++));
  }

  /** Transient listen failure: re-subscribe after a backoff (the listener stays attached). */
  private retryTarget(t: Target): void {
    t.synced = false;
    this.markDirty(t);
    if (t.retry) return;
    t.retry = setTimeout(() => {
      t.retry = null;
      if (this.targets.get(t.key) !== t) return;
      this.targetsById.delete(t.id);
      t.id = "s" + ++this.subSeq;
      this.targetsById.set(t.id, t);
      t.version = 0;
      this.sendSub(t);
    }, this.backoff(t.tries++));
  }

  private onSnap(msg: Record<string, any>): void {
    const t = this.targetsById.get(String(msg.id));
    if (!t) return;
    const version = parseWireVersion(msg.version);
    const changes: any[] = Array.isArray(msg.changes) ? msg.changes : [];
    if (t.kind === "doc" && "doc" in msg) {
      // Full current state of the document (null = missing).
      const d = this.decodeWireDoc(msg.doc);
      if (d) this.updateRemote(t.path!, d);
      else this.updateRemote(t.path!, { exists: false, data: null, version });
    } else if (t.kind === "doc") {
      if (msg.initial && changes.length === 0) {
        this.updateRemote(t.path!, { exists: false, data: null, version });
      }
      for (const c of changes) {
        const d = this.decodeWireDoc(c.doc);
        if (c.type === "removed") this.updateRemote(t.path!, { exists: false, data: null, version: d?.version || version });
        else if (d) this.updateRemote(t.path!, d);
      }
    } else {
      let paths = msg.initial ? [] : [...t.serverPaths];
      for (const c of changes) {
        const d = this.decodeWireDoc(c.doc);
        const path: string | undefined = c.doc?.path;
        if (!path) continue;
        const cur = paths.indexOf(path);
        if (cur >= 0) paths.splice(cur, 1);
        if (c.type === "removed") continue; // left the query; doc listeners carry its new state
        if (d) this.updateRemote(path, d);
        const at = typeof c.newIndex === "number" && c.newIndex >= 0 ? Math.min(c.newIndex, paths.length) : paths.length;
        paths.splice(at, 0, path);
      }
      t.serverPaths = paths;
      t.localOnly = false;
      if (!this.persistInclude) this.persist?.putQuery(t.key.slice(2), paths);
    }
    t.version = Math.max(t.version, version);
    t.synced = true;
    t.hasData = true;
    t.tries = 0;
    this.markDirty(t);
    this.tryRelease();
  }

  private decodeWireDoc(doc: any): (RemoteDoc & { path: string }) | null {
    if (!doc || typeof doc.path !== "string") return null;
    const data = doc.data && typeof doc.data === "object" ? (decodeValue(doc.data, this.makeRef) as DocData) : {};
    return { path: doc.path, exists: true, data, version: parseWireVersion(doc.version) };
  }

  // -------------------------------------------------------------------------
  // Cache
  // -------------------------------------------------------------------------

  private hasUnackedWrite(path: string): boolean {
    for (const m of this.mutations) {
      if (m.optimistic && m.state !== "acked" && m.ops.some((op) => op.path === path)) return true;
    }
    return false;
  }

  private flushHeld(paths: Iterable<string>): void {
    for (const p of paths) {
      const h = this.held.get(p);
      if (!h || this.hasUnackedWrite(p)) continue;
      this.held.delete(p);
      this.updateRemote(p, h);
    }
  }

  private updateRemote(path: string, doc: RemoteDoc, missingFromGet = false): void {
    if (this.hasUnackedWrite(path)) {
      const h = this.held.get(path);
      if (!h || doc.version >= h.version || missingFromGet) {
        this.held.set(path, doc);
        if (!this.remote.has(path)) this.markAffected(path); // it is the local base (see localDoc)
      }
      return;
    }
    const cur = this.remote.get(path);
    if (cur && !cur.disk && doc.version < cur.version) {
      // A plain get() saying "missing" is authoritative even though it carries no version.
      if (!missingFromGet) return;
      doc = { ...doc, version: cur.version };
    }
    this.remote.delete(path);
    const rec: RemoteDoc = { exists: doc.exists, data: doc.data, version: doc.version, estimated: doc.estimated };
    this.remote.set(path, rec);
    this.persistDoc(path, rec, missingFromGet || !!cur?.disk);
    this.markAffected(path);
    this.maybeEvict();
  }

  private touch(path: string): void {
    const cur = this.remote.get(path);
    if (cur) {
      this.remote.delete(path);
      this.remote.set(path, cur);
    }
  }

  private maybeEvict(): void {
    const cfg = getConfig();
    if (this.remote.size > cfg.maxCachedDocs * 1.1) {
      const pinned = new Set<string>();
      for (const t of this.targets.values()) {
        if (t.path) pinned.add(t.path);
        for (const p of t.serverPaths) pinned.add(p);
      }
      for (const m of this.mutations) for (const op of m.ops) pinned.add(op.path);
      for (const p of this.remote.keys()) {
        if (this.remote.size <= cfg.maxCachedDocs) break;
        if (!pinned.has(p)) this.remote.delete(p);
      }
    }
    while (this.queryCache.size > cfg.maxCachedQueries) {
      const first = this.queryCache.keys().next().value as string;
      this.queryCache.delete(first);
    }
  }

  private rememberQuery(key: string, paths: string[]): void {
    this.queryCache.delete(key);
    this.queryCache.set(key, paths);
    if (!this.persistInclude) this.persist?.putQuery(key, paths);
    this.maybeEvict();
  }

  /** Local view of one document: remote cache plus pending writes. undefined = unknown. */
  private localDoc(path: string): (LocalDoc & { pending: boolean; version: number }) | undefined {
    // A document the client did not hold whose server state arrived before the write's ack
    // (held back): firebase applies the pending writes on top of it, so do we. A known document
    // keeps its pre-write base, so transforms like increment() are not applied twice.
    const r = this.remote.get(path) ?? this.held.get(path);
    let doc: LocalDoc | undefined = r ? { exists: r.exists, data: r.data } : undefined;
    let pending = false;
    for (const m of this.mutations) {
      if (!m.optimistic) continue;
      for (const op of m.ops) {
        if (op.path !== path || op.type === "verify") continue;
        doc = applyOp(doc, op, m.writeTime);
        pending = true;
      }
    }
    if (!doc) return undefined;
    return { ...doc, pending, version: r?.version ?? 0 };
  }

  private docView(path: string, fromCache: boolean): DocView | undefined {
    const d = this.localDoc(path);
    if (!d) return undefined;
    // Like firebase (mutatedKeys only holds docs in the view): a missing doc never has pending writes.
    return { path, exists: d.exists, data: d.exists ? d.data : null, pending: d.exists && d.pending, fromCache, version: d.version };
  }

  private overlayPathsFor(q: QueryState): Set<string> {
    const out = new Set<string>();
    for (const m of this.mutations) {
      if (!m.optimistic) continue;
      for (const op of m.ops) if (op.type !== "verify" && inCollection(q, op.path)) out.add(op.path);
    }
    return out;
  }

  private queryViewFromPaths(q: QueryState, paths: string[], fromCache: boolean): QueryView | undefined {
    const overlay = this.overlayPathsFor(q);
    let docs: DocView[] = [];
    if (overlay.size === 0) {
      for (const p of paths) {
        const r = this.remote.get(p);
        if (!r) return undefined; // evicted: cannot serve from cache
        if (r.exists) docs.push({ path: p, exists: true, data: r.data, pending: false, fromCache, version: r.version });
      }
    } else {
      const candidates = new Map<string, DocView>();
      for (const p of [...paths, ...overlay]) {
        if (candidates.has(p)) continue;
        const v = this.docView(p, fromCache);
        if (v && v.exists && v.data) candidates.set(p, v);
      }
      const matched = runQuery(
        q,
        [...candidates.values()].map((v) => ({ path: v.path, data: v.data as DocData }))
      );
      docs = matched.map((m) => candidates.get(m.path)!);
    }
    return { docs, fromCache, pending: docs.some((d) => d.pending) };
  }

  // -------------------------------------------------------------------------
  // Listeners
  // -------------------------------------------------------------------------

  listenDoc(path: string, onView: (v: DocView) => void, onError: ErrorCallback): () => void {
    return this.listen("d:" + path, () => ({ kind: "doc", path }), onView, onError);
  }

  listenQuery(q: QueryState, onView: (v: QueryView) => void, onError: ErrorCallback): () => void {
    const spec = toWireSpec(q);
    return this.listen("q:" + JSON.stringify(spec), () => ({ kind: "query", query: q, spec }), onView, onError);
  }

  private listen(
    key: string,
    make: () => { kind: "doc" | "query"; path?: string; query?: QueryState; spec?: unknown },
    onView: ViewCallback,
    onError: ErrorCallback
  ): () => void {
    this.assertAlive();
    let t = this.targets.get(key);
    if (!t) {
      const m = make();
      t = {
        id: "s" + ++this.subSeq,
        key,
        ...m,
        serverPaths: [],
        hasData: false,
        synced: false,
        version: 0,
        listeners: new Set(),
        teardown: null,
        tries: 0,
        retry: null,
      };
      if (t.kind === "doc") {
        t.hasData = this.localDoc(t.path!) !== undefined;
      } else {
        const cached = this.queryCache.get(key.slice(2));
        if (cached && cached.every((p) => this.remote.has(p))) {
          t.serverPaths = [...cached];
          t.hasData = true;
        } else {
          // firebase runs a new query over its cache at once (fromCache) when that finds
          // documents. Only documents kept current by an active listener are used: that is what
          // firebase's default memory cache holds (eager GC), so nothing stale is shown.
          const local = this.runLocally(t.query!);
          const pendingOnly = local.length === 0 && this.overlayPathsFor(t.query!).size > 0 && !!this.queryViewFromPaths(t.query!, [], true)?.docs.length;
          if (local.length || pendingOnly) {
            t.serverPaths = local;
            t.hasData = true;
            t.localOnly = true;
          }
        }
      }
      this.targets.set(key, t);
      this.targetsById.set(t.id, t);
      this.connection.ensureStarted();
      this.sendSub(t);
      if ((!t.hasData || t.localOnly) && this.persistOpening) void this.hydrateTarget(t);
    } else if (t.teardown) {
      clearTimeout(t.teardown);
      t.teardown = null;
    }
    const entry: ListenerEntry = { onView, onError };
    t.listeners.add(entry);
    if (t.hasData) this.markDirty(t);
    const target = t;
    return () => {
      if (!target.listeners.delete(entry)) return;
      if (target.listeners.size === 0) this.scheduleTeardown(target);
    };
  }

  /** The query over documents that active, synced listeners keep current (paths in query order). */
  private runLocally(q: QueryState): string[] {
    const live = new Set<string>();
    for (const t of this.targets.values()) {
      if (!t.synced || t.listeners.size === 0) continue;
      if (t.kind === "doc") {
        if (inCollection(q, t.path!)) live.add(t.path!);
      } else for (const p of t.serverPaths) if (inCollection(q, p)) live.add(p);
    }
    const docs: Array<{ path: string; data: DocData }> = [];
    for (const p of live) {
      const r = this.remote.get(p);
      if (r?.exists && r.data) docs.push({ path: p, data: r.data });
    }
    return docs.length ? runQuery(q, docs).map((d) => d.path) : [];
  }

  private sendSub(t: Target): void {
    if (t.kind === "doc") t.sent = this.connection.send({ t: "sub", id: t.id, kind: "doc", path: t.path });
    else t.sent = this.connection.send({ t: "sub", id: t.id, kind: "query", spec: t.spec });
  }

  /**
   * A refreshed token of the same user was accepted on the open socket: everything held since the auth change
   * goes out now (subscriptions, reads and writes that did not), in the order they were made.
   */
  private onAuthRefreshed(user?: string): void {
    this.identityPending = false;
    if (user !== undefined) this.setUser(user);
    else if (this.user) this.setUser(this.user);
    for (const t of this.targets.values()) if (!t.sent) this.sendSub(t);
    for (const [id, r] of this.requests) if (!r.sent) r.sent = this.connection.send({ ...r.msg, id });
    for (const m of this.mutations) if (m.state === "queued" && !m.retryTimer) this.sendMutation(m);
  }

  private scheduleTeardown(t: Target): void {
    const delay = getConfig().unsubscribeDelayMs;
    const run = () => {
      t.teardown = null;
      if (t.listeners.size > 0) return;
      this.dropTarget(t, true);
    };
    if (delay <= 0) run();
    else t.teardown = setTimeout(run, delay);
  }

  private dropTarget(t: Target, sendUnsub: boolean, remember = true): void {
    if (this.targets.get(t.key) !== t) return;
    this.targets.delete(t.key);
    this.targetsById.delete(t.id);
    this.dirty.delete(t);
    if (t.teardown) clearTimeout(t.teardown);
    if (t.retry) clearTimeout(t.retry);
    if (sendUnsub) this.connection.send({ t: "unsub", id: t.id });
    if (t.kind === "query" && t.synced && remember) this.rememberQuery(t.key.slice(2), t.serverPaths);
    this.tryRelease();
  }

  private failTarget(t: Target, err: FirestoreError): void {
    const ls = [...t.listeners];
    t.listeners.clear();
    this.dropTarget(t, false, false);
    if (err.code === "permission-denied") {
      // Access was refused or revoked: do not serve this target from cache again.
      if (t.kind === "query") {
        this.queryCache.delete(t.key.slice(2));
        this.persist?.deleteQuery(t.key.slice(2));
      } else if (!this.hasUnackedWrite(t.path!)) {
        this.remote.delete(t.path!);
        this.persist?.deleteDoc(t.path!);
      }
    }
    for (const l of ls) l.onError(err);
  }

  private markDirty(t: Target): void {
    this.dirty.add(t);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  private markAffected(path: string): void {
    for (const t of this.targets.values()) {
      if (t.kind === "doc" ? t.path === path : inCollection(t.query!, path)) this.markDirty(t);
    }
  }

  private flush(): void {
    this.flushScheduled = false;
    const ts = [...this.dirty];
    this.dirty.clear();
    for (const t of ts) {
      if (this.targets.get(t.key) !== t || t.listeners.size === 0) continue;
      const fromCache = !(t.synced && this.connection.isOnline());
      let view: DocView | QueryView | undefined;
      if (t.kind === "doc") {
        view = this.docView(t.path!, fromCache);
        if (!view && t.synced) view = { path: t.path!, exists: false, data: null, pending: false, fromCache, version: t.version };
      } else if (t.hasData) {
        view = this.queryViewFromPaths(t.query!, t.serverPaths, fromCache);
      }
      if (!view) continue;
      if (t.kind === "doc") this.touch(t.path!);
      for (const l of [...t.listeners]) {
        try {
          l.onView(view);
        } catch (e) {
          setTimeout(() => {
            throw e;
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  private request(msg: Record<string, unknown>): Promise<Record<string, any>> {
    this.assertAlive();
    const id = "r" + ++this.reqSeq;
    logDebug("request", id, msg.t);
    return new Promise((resolve, reject) => {
      const timeoutMs = getConfig().requestTimeoutMs;
      const req: PendingRequest = { msg, resolve, reject, timer: null };
      if (timeoutMs > 0) {
        req.timer = setTimeout(() => {
          this.requests.delete(id);
          reject(new FirestoreError("unavailable", "Failed to get a response because the client is offline or the server did not answer in time."));
        }, timeoutMs);
      }
      this.requests.set(id, req);
      this.connection.ensureStarted();
      req.sent = this.connection.send({ ...msg, id });
    });
  }

  async getDoc(path: string, source: "default" | "server" | "cache"): Promise<DocView> {
    if (source === "cache") {
      if (!this.docView(path, true)) await this.hydrateDoc(path);
      const v = this.docView(path, true);
      if (!v) throw new FirestoreError("unavailable", "Failed to get document from cache. (However, this document may exist on the server. Run again without setting 'source' in the GetOptions to attempt to retrieve the document from the server.)");
      return v;
    }
    if (source === "default") {
      const t = this.targets.get("d:" + path);
      if (t && t.synced && this.connection.isOnline()) {
        const v = this.docView(path, false);
        if (v) return v;
      }
      if (this.servesFromCacheWhileOffline()) {
        if (!this.docView(path, true)) await this.hydrateDoc(path);
        const v = this.docView(path, true);
        if (v) return v;
      }
    }
    const res = await this.request({ t: "get", path });
    const d = this.decodeWireDoc(res.doc);
    if (d) this.updateRemote(path, d);
    else this.updateRemote(path, { exists: false, data: null, version: 0 }, true);
    if (source === "server") {
      return d
        ? { path, exists: true, data: d.data, pending: false, fromCache: false, version: d.version }
        : { path, exists: false, data: null, pending: false, fromCache: false, version: 0 };
    }
    return this.docView(path, false) ?? { path, exists: false, data: null, pending: false, fromCache: false, version: 0 };
  }

  /**
   * Offline after having been online (or between reconnect attempts): answer from cache like
   * firebase. With persistence, a failed first connection attempt also counts as offline, so a
   * page opened without network serves its stored data.
   */
  private servesFromCacheWhileOffline(): boolean {
    const st = this.connection.state;
    if (st === "online" || st === "closed") return false;
    // Closed only because the page is hidden: the read reconnects and asks the server (the cache may be stale).
    if (this.connection.suspended) return false;
    if (st === "offline" && this.connection.everOnline) return true;
    return !!this.persistOpening && this.connection.failedAttempts > 0;
  }

  async getQuery(q: QueryState, source: "default" | "server" | "cache"): Promise<QueryView> {
    const spec = toWireSpec(q);
    const key = JSON.stringify(spec);
    if (source === "cache") {
      const t = this.targets.get("q:" + key);
      const paths = t?.hasData ? t.serverPaths : this.queryCache.get(key) ?? (await this.hydrateQuery(key));
      const v = paths ? this.queryViewFromPaths(q, paths, true) : undefined;
      if (!v) throw new FirestoreError("unavailable", "Failed to get documents from cache.");
      return v;
    }
    if (source === "default") {
      const t = this.targets.get("q:" + key);
      if (t && t.synced && this.connection.isOnline()) {
        const v = this.queryViewFromPaths(q, t.serverPaths, false);
        if (v) return v;
      }
      if (this.servesFromCacheWhileOffline()) {
        const paths = this.queryCache.get(key) ?? (await this.hydrateQuery(key));
        const v = paths ? this.queryViewFromPaths(q, paths, true) : undefined;
        if (v) return v;
      }
    }
    const res = await this.request({ t: "query", spec });
    const paths: string[] = [];
    const serverDocs: DocView[] = [];
    for (const raw of Array.isArray(res.docs) ? res.docs : []) {
      const d = this.decodeWireDoc(raw);
      if (!d) continue;
      this.updateRemote(d.path, d);
      paths.push(d.path);
      serverDocs.push({ path: d.path, exists: true, data: d.data, pending: false, fromCache: false, version: d.version });
    }
    this.rememberQuery(key, paths);
    if (source === "server") return { docs: serverDocs, fromCache: false, pending: false };
    return this.queryViewFromPaths(q, paths, false) ?? { docs: serverDocs, fromCache: false, pending: false };
  }

  // -------------------------------------------------------------------------
  // Bundles (bundle.ts parses; this applies)
  // -------------------------------------------------------------------------

  private readonly namedQueries = new Map<string, { state: QueryState; readTime: number }>();
  private readonly loadedBundles = new Map<string, number>();

  /** Whether a bundle with this id and a create time at least as new was already loaded. */
  bundleLoaded(id: string, createTimeMs: number): boolean {
    const t = this.loadedBundles.get(id);
    return t !== undefined && t >= createTimeMs;
  }

  /**
   * Put bundled documents in the cache (a document the client already holds from the server wins: it is at
   * least as fresh as a bundle) and remember every named query with its documents, so getDocsFromCache and
   * listeners answer from them, offline too.
   */
  applyBundle(id: string, createTimeMs: number, docs: { path: string; exists: boolean; data?: DocData; queries: string[] }[], queries: { name: string; state: QueryState; readTimeMs: number }[]): void {
    for (const d of docs) {
      this.updateRemote(d.path, d.exists ? { exists: true, data: d.data ?? {}, version: 0 } : { exists: false, data: null, version: 0 });
    }
    for (const q of queries) {
      const prev = this.namedQueries.get(q.name);
      if (prev && prev.readTime > q.readTimeMs) continue;
      this.namedQueries.set(q.name, { state: q.state, readTime: q.readTimeMs });
      const paths = docs.filter((d) => d.exists && d.queries.includes(q.name)).map((d) => d.path);
      this.rememberQuery(JSON.stringify(toWireSpec(q.state)), paths);
    }
    this.loadedBundles.set(id, createTimeMs);
  }

  namedQuery(name: string): QueryState | null {
    return this.namedQueries.get(name)?.state ?? null;
  }

  async count(q: QueryState): Promise<number> {
    const res = await this.request({ t: "count", spec: toWireSpec(q) });
    return Number(res.count ?? 0);
  }

  /** Server-side count / sum / average. Values come in the value encoding (NaN and the infinities are tagged). */
  async aggregate(q: QueryState, aggs: { alias: string; op: "count" | "sum" | "avg"; field?: string }[]): Promise<Record<string, number | null>> {
    const res = await this.request({ t: "aggregate", spec: toWireSpec(q), aggs });
    const out: Record<string, number | null> = {};
    const raw = (res.result ?? {}) as Record<string, unknown>;
    for (const a of aggs) out[a.alias] = (decodeValue(raw[a.alias] ?? null, this.makeRef) as number | null) ?? null;
    return out;
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  write(ops: LocalOp[], wireOps: unknown[], optimistic = true): Promise<number> {
    this.assertAlive();
    return new Promise<number>((resolve, reject) => {
      const m: Mutation = {
        batchId: ++this.batchSeq,
        key: newMutationKey(),
        ops,
        wireOps,
        optimistic,
        writeTime: Timestamp.now(),
        state: "queued",
        user: this.identityPending ? "" : this.user,
        order: Date.now() * 1000 + (this.batchSeq % 1000),
        tries: 0,
        resolve,
        reject,
      };
      this.mutations.push(m);
      this.storeMutation(m);
      if (optimistic) for (const op of ops) this.markAffected(op.path);
      this.connection.ensureStarted();
      this.sendMutation(m);
    });
  }

  private sendMutation(m: Mutation): void {
    if (this.gated) return;
    const id = "w" + ++this.reqSeq;
    if (this.connection.send({ t: "write", id, ops: m.wireOps, key: m.key })) {
      m.reqId = id;
      m.state = "sent";
      this.writeReqs.set(id, m);
    }
  }

  private onWriteAck(m: Mutation, version: number): void {
    this.unstoreMutation(m);
    m.state = "acked";
    m.ackVersion = version;
    m.ackedAt = Date.now();
    m.resolve(version);
    this.flushHeld(m.ops.map((op) => op.path));
    this.tryRelease();
  }

  private onWriteRejected(m: Mutation, err: FirestoreError): void {
    this.unstoreMutation(m);
    this.mutations = this.mutations.filter((x) => x !== m);
    if (m.optimistic) for (const op of m.ops) this.markAffected(op.path);
    this.flushHeld(m.ops.map((op) => op.path));
    m.reject(err);
    this.tryRelease();
    this.notifyWriteWaiters();
  }

  private releasable(m: Mutation): boolean {
    const v = m.ackVersion ?? 0;
    for (const op of m.ops) {
      for (const t of this.targets.values()) {
        if (!t.synced || t.listeners.size === 0) continue;
        const covers = t.kind === "doc" ? t.path === op.path : inCollection(t.query!, op.path);
        if (covers && t.version < v) return false;
      }
    }
    return true;
  }

  private isCovered(path: string): boolean {
    for (const t of this.targets.values()) {
      if (t.kind === "doc" ? t.path === path : inCollection(t.query!, path)) return true;
    }
    return false;
  }

  private tryRelease(): void {
    const timeout = getConfig().releaseTimeoutMs;
    while (this.mutations.length > 0 && this.mutations[0].state === "acked") {
      const m = this.mutations[0];
      if (!this.releasable(m) && Date.now() < (m.ackedAt ?? 0) + timeout) {
        if (!this.releaseTimer) {
          this.releaseTimer = setTimeout(() => {
            this.releaseTimer = null;
            this.tryRelease();
          }, Math.max(1, (m.ackedAt ?? 0) + timeout - Date.now()));
        }
        break;
      }
      this.mutations.shift();
      this.releaseIntoCache(m);
    }
    this.notifyWriteWaiters();
  }

  /** The server has (or must have) applied m: fold it into the cache as an estimate if newer. */
  private releaseIntoCache(m: Mutation): void {
    const v = m.ackVersion ?? 0;
    const touched = new Set<string>();
    for (const op of m.ops) touched.add(op.path);
    for (const path of touched) {
      const r = this.remote.get(path);
      if (r && r.version >= v) {
        this.markAffected(path);
        continue;
      }
      if (!m.optimistic) {
        // No local estimate for transaction writes: drop the stale entry unless a live
        // listener still shows it (its snapshot will bring the new data).
        if (!this.isCovered(path)) {
          this.remote.delete(path);
          this.persist?.deleteDoc(path);
        }
        continue;
      }
      let doc: LocalDoc | undefined = r ? { exists: r.exists, data: r.data } : undefined;
      for (const op of m.ops) if (op.path === path) doc = applyOp(doc, op, m.writeTime);
      if (doc) {
        this.remote.delete(path);
        const rec: RemoteDoc = {
          exists: doc.exists,
          data: doc.exists ? (resolvePending(doc.data, "estimate") as DocData) : null,
          version: v,
          estimated: true,
        };
        this.remote.set(path, rec);
        this.persistDoc(path, rec);
      } else {
        this.remote.delete(path);
        this.persist?.deleteDoc(path);
      }
      this.markAffected(path);
    }
  }

  waitForPendingWrites(): Promise<void> {
    const upTo = this.batchSeq;
    return new Promise((resolve) => {
      this.pendingWriteWaiters.push({ upTo, resolve });
      this.notifyWriteWaiters();
    });
  }

  private notifyWriteWaiters(): void {
    if (this.pendingWriteWaiters.length === 0) return;
    let oldestOpen = Infinity;
    for (const m of this.mutations) if (m.state !== "acked" && m.batchId < oldestOpen) oldestOpen = m.batchId;
    this.pendingWriteWaiters = this.pendingWriteWaiters.filter((w) => {
      if (oldestOpen > w.upTo) {
        w.resolve();
        return false;
      }
      return true;
    });
  }

  hasPendingWrites(): boolean {
    return this.mutations.some((m) => m.state !== "acked");
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  disableNetwork(): void {
    this.connection.pause();
  }

  enableNetwork(): void {
    this.connection.resume();
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.offAuth();
    this.connection.close();
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    for (const t of this.targets.values()) if (t.teardown) clearTimeout(t.teardown);
    for (const t of this.targets.values()) if (t.retry) clearTimeout(t.retry);
    this.targets.clear();
    this.targetsById.clear();
    for (const m of this.mutations) if (m.retryTimer) clearTimeout(m.retryTimer);
    // Stored writes stay in IndexedDB; closing releases this tab's claim so the next page sends them.
    this.persist?.close();
    this.persist = null;
    const err = new FirestoreError("cancelled", "The client has been terminated.");
    for (const r of this.requests.values()) {
      if (r.timer) clearTimeout(r.timer);
      r.reject(err);
    }
    this.requests.clear();
    for (const m of this.mutations) if (m.state !== "acked") m.reject(err);
    this.mutations = [];
  }

  private assertAlive(): void {
    if (this.terminated) throw new FirestoreError("failed-precondition", "The client has already been terminated.");
  }

  /** @internal diagnostics for tests */
  _debug() {
    return {
      cachedDocs: this.remote.size,
      cachedQueries: this.queryCache.size,
      targets: this.targets.size,
      mutations: this.mutations.length,
      online: this.connection.isOnline(),
      persistence: this.persist,
    };
  }
}
