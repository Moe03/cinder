// Live listeners over the change feed.
//
// - Doc listeners are keyed by path.
// - Query listeners with an identical spec share one QueryView, so a change is evaluated once
//   per distinct query, not once per listener.
// - A view keeps its result up to date in memory with core's matches() (filters and cursor
//   bounds) and compareDocs(), the same semantics as the SQL. Windowed queries (limit /
//   limitToLast / offset) hold an exact prefix of the ordered result with extra rows past the
//   window, and re-run their SQL (throttled to one run per `debounceMs`, default 100ms) only when
//   removals leave that prefix shorter than the window. See QueryView.
// Every listener starts from a feed-aligned snapshot (ChangeFeed.snapshot), so the first
// callback is the initial result and later callbacks contain exactly the changes after it,
// with no duplicates and no gaps.
// A snapshot's `version` is a resume cursor: the snapshot reflects every change up to it, and every later snapshot
// of that listener carries a higher one (the gateway replays "version > what the client saw" after a reconnect).
// So a query snapshot's version is the feed position it is complete through, never the highest document version it
// happens to contain: a snapshot can already show a write that committed ahead of a lower version still in flight,
// and that lower version is delivered after it. Changes are Firestore-shaped: removed first, then added,
// then modified, each group in query order, with oldIndex/newIndex applied in sequence.
// A snapshot's `readTime` is the feed's read time for the position it reflects: every change delivered after it has a
// later update time (changefeed.ts "Read times"). It is not tied to the documents in it, which can be newer.

import type { PoolClient } from "pg";
import { readDocRow, type ChangeFeed, type SnapshotResult } from "./changefeed";
import { engineForSchema, inScope, runQuery } from "./engine";
import type { DocChange, DocLike, QuerySpec, RawDoc, RealtimeEngine, TsJson } from "./types";

export interface DocSnapshotEvent {
  path: string;
  /** Current document, or null when it does not exist (never written or deleted). */
  doc: RawDoc | null;
  /** Feed version this snapshot reflects. */
  version: number;
  /** Every later change of this document has a later update time (see header). */
  readTime: TsJson;
  initial: boolean;
  type?: "added" | "modified" | "removed";
}

export interface QuerySnapshotEvent {
  docs: RawDoc[];
  changes: DocChange[];
  /** Feed position this snapshot is complete through; strictly greater than the previous snapshot's (see header). */
  version: number;
  /** Every later change of the result has a later update time (see header). */
  readTime: TsJson;
  initial: boolean;
}

export type Unsubscribe = () => void;
type ErrorFn = (err: unknown) => void;

export interface SubscriptionHubOptions {
  feed: ChangeFeed;
  engine: RealtimeEngine;
  /** Minimum gap between re-runs of one windowed query. */
  debounceMs?: number;
  /**
   * Extra rows a windowed query holds past offset + limit, so documents leaving the window are
   * replaced from memory instead of re-running the query. Default: the limit, at least 20, at most 1,000.
   */
  windowBuffer?: number;
  onError?: (err: unknown) => void;
}

abstract class Listener {
  closed = false;
  ready = false;
  base = -1;
  skip = new Set<number>();
  constructor(protected hub: SubscriptionHub, public onError: ErrorFn | undefined) {}
  abstract onBatch(events: RawDoc[], watermark: number, readTime: TsJson): void;
  isSkipped(e: RawDoc): boolean {
    return e.version <= this.base || this.skip.has(e.version);
  }
  pruneSkip(watermark: number): void {
    if (!this.skip.size) return;
    for (const v of this.skip) if (v <= watermark) this.skip.delete(v);
  }
  fail(err: unknown): void {
    if (this.closed) return;
    this.hub.remove(this);
    this.closed = true;
    if (this.onError) {
      try {
        this.onError(err);
      } catch (e) {
        this.hub.reportError(e);
      }
    } else this.hub.reportError(err);
  }
}

class DocListener extends Listener {
  doc: RawDoc | null = null;
  constructor(hub: SubscriptionHub, public path: string, private onNext: (s: DocSnapshotEvent) => void, onError?: ErrorFn) {
    super(hub, onError);
  }
  start(feed: ChangeFeed): void {
    feed.snapshot(
      (c) => readDocRow(c, this.path, feed.schema),
      (err, res) => {
        if (this.closed) return;
        if (err) return this.fail(err);
        const r = res as SnapshotResult<RawDoc | null>;
        this.base = r.base;
        this.skip = r.skip;
        this.doc = r.result && !r.result.deleted ? r.result : null;
        this.ready = true;
        this.emit({ path: this.path, doc: this.doc, version: Math.max(r.base, r.result?.version ?? 0), readTime: r.readTime, initial: true });
      }
    );
  }
  onBatch(events: RawDoc[], watermark: number, readTime: TsJson): void {
    if (!this.ready || this.closed) return;
    let latest: RawDoc | null | undefined;
    for (const e of events) {
      if (e.path !== this.path || this.isSkipped(e)) continue;
      if (this.doc && e.version <= this.doc.version) continue;
      latest = e;
    }
    this.pruneSkip(watermark);
    if (latest === undefined) return;
    const before = this.doc;
    const after = latest && !latest.deleted ? latest : null;
    this.doc = after;
    if (!before && !after) return;
    const type = !before ? "added" : !after ? "removed" : "modified";
    this.emit({ path: this.path, doc: after, version: latest!.version, readTime, initial: false, type });
  }
  private emit(s: DocSnapshotEvent): void {
    try {
      this.onNext(s);
    } catch (e) {
      this.hub.reportError(e);
    }
  }
}

/** Binary search for the index of `doc` (by path) in a list sorted by cmp. */
function indexOfDoc(list: RawDoc[], doc: RawDoc, cmp: (a: DocLike, b: DocLike) => number): number {
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cmp(list[mid], doc);
    if (c === 0) return list[mid].path === doc.path ? mid : list.findIndex((d) => d.path === doc.path);
    if (c < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  // Comparator disagreement (should not happen): fall back to a scan.
  return list.findIndex((d) => d.path === doc.path);
}

function insertionPoint(list: RawDoc[], doc: RawDoc, cmp: (a: DocLike, b: DocLike) => number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(list[mid], doc) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Computes Firestore-ordered changes from `oldList` to the target state, applying them in
 * sequence so indices are valid for a client replaying them one by one.
 */
export function diffSorted(
  oldList: RawDoc[],
  removed: RawDoc[],
  added: RawDoc[],
  modified: { before: RawDoc; after: RawDoc }[],
  cmp: (a: DocLike, b: DocLike) => number
): { list: RawDoc[]; changes: DocChange[] } {
  const list = oldList.slice();
  const changes: DocChange[] = [];
  removed.sort(cmp);
  added.sort(cmp);
  modified.sort((a, b) => cmp(a.after, b.after));
  for (const d of removed) {
    const i = indexOfDoc(list, d, cmp);
    if (i >= 0) list.splice(i, 1);
    changes.push({ type: "removed", doc: d, oldIndex: i, newIndex: -1 });
  }
  for (const d of added) {
    const j = insertionPoint(list, d, cmp);
    list.splice(j, 0, d);
    changes.push({ type: "added", doc: d, oldIndex: -1, newIndex: j });
  }
  for (const m of modified) {
    const i = indexOfDoc(list, m.before, cmp);
    if (i >= 0) list.splice(i, 1);
    const j = insertionPoint(list, m.after, cmp);
    list.splice(j, 0, m.after);
    changes.push({ type: "modified", doc: m.after, oldIndex: i, newIndex: j });
  }
  return { list, changes };
}

/** Past this many held rows (offset + limit), a view re-runs its SQL on every in-scope change instead. */
const MAX_HELD = 5000;

/** One subscriber of a shared query view. */
class QuerySub {
  closed = false;
  ready = false;
  constructor(
    public view: QueryView,
    private onNext: (s: QuerySnapshotEvent) => void,
    public onError: ErrorFn | undefined
  ) {}
  emit(s: QuerySnapshotEvent): void {
    if (this.closed) return;
    try {
      this.onNext(s);
    } catch (e) {
      this.view.hub.reportError(e);
    }
  }
  fail(err: unknown): void {
    if (this.closed) return;
    this.closed = true;
    if (this.onError) {
      try {
        this.onError(err);
      } catch (e) {
        this.view.hub.reportError(e);
      }
    } else this.view.hub.reportError(err);
  }
}

/**
 * The live result of one query, shared by every listener with an identical spec.
 *
 * The view holds `held`: an exact prefix of the query's matching documents in rank order (query
 * order, reversed for limitToLast), fetched with some extra rows past the visible window. `complete`
 * means `held` is every matching document. A change is applied in memory: the document leaves
 * `held` if it was there, and enters it again when it still matches (filters and cursor bounds,
 * core's matches()) and either `held` is complete or it ranks before the last held row; a row
 * ranking after the last held row of an incomplete prefix is beyond it and ignored. Both steps keep
 * `held` an exact prefix. Only when an incomplete prefix becomes shorter than offset + limit does
 * the view re-run its SQL (throttled to one run per `debounceMs`). Visible window = held[offset,
 * offset + limit), and every subscriber gets the diff of the visible window.
 */
class QueryView {
  subs = new Set<QuerySub>();
  closed = false;
  ready = false;
  base = -1;
  skip = new Set<number>();
  /** Last emitted window, query order. */
  private visible: RawDoc[] = [];
  private held: RawDoc[] = [];
  private heldByPath = new Map<string, RawDoc>();
  private complete = false;
  private readonly rangeSpec: QuerySpec;
  private readonly fetchSpec: QuerySpec;
  private readonly cmp: (a: DocLike, b: DocLike) => number;
  private readonly rank: (a: DocLike, b: DocLike) => number;
  private readonly reverse: boolean;
  private readonly offset: number;
  private readonly size: number | null;
  /** Held rows wanted after a fetch (offset + limit + buffer); null = unlimited. */
  private readonly fetchRows: number | null;
  /** Huge offset windows: no in-memory window, re-run on every in-scope change. */
  private readonly rerun: boolean;
  private runState: "idle" | "scheduled" | "queued" = "idle";
  private lastRunAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(public hub: SubscriptionHub, public key: string, public spec: QuerySpec, private engine: RealtimeEngine) {
    const range: QuerySpec = { ...spec };
    delete range.limit;
    delete range.limitToLast;
    delete range.offset;
    delete range.select;
    this.rangeSpec = range;
    const c = engine.compareDocs(spec);
    // Total order: tie-break on path so binary search is exact even if core's comparator is not total.
    this.cmp = (a, b) => c(a, b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    this.reverse = !!spec.limitToLast;
    this.rank = this.reverse ? (a, b) => this.cmp(b, a) : this.cmp;
    this.offset = spec.offset && spec.offset > 0 ? spec.offset : 0;
    // Like core: limit(0) / limitToLast(0) mean no limit.
    this.size = spec.limit || spec.limitToLast || null;
    const need = this.offset + (this.size ?? 0);
    this.rerun = this.size != null && need > MAX_HELD;
    if (this.rerun) {
      this.fetchRows = null;
      const full: QuerySpec = { ...spec };
      delete full.select;
      this.fetchSpec = full;
    } else if (this.size == null) {
      this.fetchRows = null;
      this.fetchSpec = range;
    } else {
      this.fetchRows = need + Math.max(0, hub.windowBuffer ?? Math.min(Math.max(this.size, 20), 1000));
      this.fetchSpec = this.reverse ? { ...range, limitToLast: this.fetchRows } : { ...range, limit: this.fetchRows };
    }
  }

  start(): void {
    this.run();
  }

  /** Adds a subscriber; its initial snapshot is the view's current state, or the next run's result. */
  add(sub: QuerySub): void {
    this.subs.add(sub);
    if (!this.ready || this.runState !== "idle") return; // the pending run delivers its initial snapshot
    queueMicrotask(() => {
      if (sub.closed || sub.ready || this.closed || !this.ready || this.runState !== "idle") return;
      // The view has applied every event up to the watermark. Not the highest version in the result: a document
      // there may have committed ahead of a lower version still in flight, whose change comes after this snapshot.
      this.sendInitial(sub, this.hub.feed.watermark, this.hub.feed.readTime);
    });
  }

  private sendInitial(sub: QuerySub, version: number, readTime: TsJson): void {
    sub.ready = true;
    const docs = this.visible;
    sub.emit({
      docs: docs.slice(),
      changes: docs.map((d, i) => ({ type: "added", doc: d, oldIndex: -1, newIndex: i })),
      version,
      readTime,
      initial: true,
    });
  }

  private broadcast(changes: DocChange[], version: number, readTime: TsJson): void {
    for (const sub of this.subs) {
      if (!sub.ready) continue;
      sub.emit({ docs: this.visible.slice(), changes: changes.slice(), version, readTime, initial: false });
    }
  }

  private run(): void {
    this.runState = "queued";
    this.hub.feed.snapshot(
      (c: PoolClient) => runQuery(this.engine, c, this.fetchSpec),
      (err, res) => {
        if (this.closed) return;
        this.runState = "idle";
        this.lastRunAt = Date.now();
        if (err) return this.fail(err);
        const r = res as SnapshotResult<RawDoc[]>;
        this.base = r.base;
        this.skip = r.skip;
        const rows = r.result.filter((d) => !d.deleted);
        // Complete through the snapshot's base (see header): rows above it (r.skip) may sit next to a lower version
        // that is still in flight and arrives as a later, lower-numbered change.
        const version = r.base;
        let next: RawDoc[];
        if (this.rerun) {
          next = rows;
        } else {
          this.held = rows.slice().sort(this.rank);
          this.heldByPath = new Map(this.held.map((d) => [d.path, d]));
          this.complete = this.fetchRows == null || rows.length < this.fetchRows;
          next = this.window();
        }
        const wasReady = this.ready;
        this.ready = true;
        if (wasReady) this.applyWindow(next, version, this.rerun, r.readTime);
        else this.visible = next;
        for (const sub of this.subs) if (!sub.ready) this.sendInitial(sub, version, r.readTime);
      }
    );
  }

  /** Visible window from `held`, in query order. */
  private window(): RawDoc[] {
    const end = this.size == null ? undefined : this.offset + this.size;
    const w = this.held.slice(this.offset, end);
    return this.reverse ? w.reverse() : w;
  }

  /** Diffs the last emitted window against `next` and broadcasts the change, if any. */
  private applyWindow(next: RawDoc[], version: number, sqlOrder: boolean, readTime: TsJson): void {
    const old = new Map(this.visible.map((d) => [d.path, d]));
    const nextBy = new Map(next.map((d) => [d.path, d]));
    const removed: RawDoc[] = [];
    const added: RawDoc[] = [];
    const modified: { before: RawDoc; after: RawDoc }[] = [];
    for (const d of this.visible) if (!nextBy.has(d.path)) removed.push(d);
    for (const d of next) {
      const before = old.get(d.path);
      if (!before) added.push(d);
      else if (before.version !== d.version) modified.push({ before, after: d });
    }
    if (!removed.length && !added.length && !modified.length) {
      if (sqlOrder) this.visible = next;
      return;
    }
    const { list, changes } = diffSorted(this.visible, removed, added, modified, this.cmp);
    // For a SQL re-run of a huge offset window the SQL order is authoritative.
    this.visible = sqlOrder && !sameOrder(list, next) ? next : list;
    this.broadcast(changes, version, readTime);
  }

  private schedule(): void {
    if (this.runState !== "idle" || this.closed) return;
    const wait = this.lastRunAt + this.hub.debounceMs - Date.now();
    if (wait <= 0) {
      this.run();
      return;
    }
    this.runState = "scheduled";
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.closed) this.run();
    }, wait);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  fail(err: unknown): void {
    if (this.closed) return;
    this.hub.dropView(this);
    for (const sub of [...this.subs]) sub.fail(err);
    this.subs.clear();
  }

  private isSkipped(e: RawDoc): boolean {
    return e.version <= this.base || this.skip.has(e.version);
  }

  private pruneSkip(watermark: number): void {
    if (!this.skip.size) return;
    for (const v of this.skip) if (v <= watermark) this.skip.delete(v);
  }

  onBatch(events: RawDoc[], watermark: number, readTime: TsJson): void {
    if (!this.ready || this.closed) return;
    // While a re-run is scheduled or queued, its snapshot will include these events.
    if (this.runState !== "idle") {
      this.pruneSkip(watermark);
      return;
    }
    // Net change per path across the batch.
    const touched = new Map<string, RawDoc>();
    for (const e of events) {
      if (!inScope(this.spec, e) || this.isSkipped(e)) continue;
      const cur = this.heldByPath.get(e.path);
      if (cur && e.version <= cur.version) continue;
      touched.set(e.path, e);
    }
    this.pruneSkip(watermark);
    if (!touched.size) return;
    if (this.rerun) {
      this.schedule();
      return;
    }
    let version = 0;
    for (const e of touched.values()) {
      const after = !e.deleted && this.matches(e) ? e : null;
      if (this.closed) return;
      const before = this.heldByPath.get(e.path);
      if (!before && !after) continue;
      version = Math.max(version, e.version);
      if (before) {
        this.held.splice(indexOfDoc(this.held, before, this.rank), 1);
        this.heldByPath.delete(before.path);
      }
      if (after) {
        const n = this.held.length;
        if (this.complete || (n > 0 && this.rank(after, this.held[n - 1]) < 0)) {
          this.held.splice(insertionPoint(this.held, after, this.rank), 0, after);
          this.heldByPath.set(after.path, after);
        }
      }
    }
    if (!version) return;
    if (this.fetchRows != null && this.held.length > this.fetchRows) {
      for (const d of this.held.splice(this.fetchRows)) this.heldByPath.delete(d.path);
      this.complete = false;
    }
    if (!this.complete && this.held.length < this.offset + (this.size ?? 0)) {
      // The window has rows past the held prefix that only SQL knows: re-run.
      this.schedule();
      return;
    }
    this.applyWindow(this.window(), version, false, readTime);
  }

  private matches(e: RawDoc): boolean {
    try {
      return this.engine.matches(this.rangeSpec, e.path, e.data);
    } catch (err) {
      this.fail(err);
      return false;
    }
  }
}

function sameOrder(a: RawDoc[], b: RawDoc[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].path !== b[i].path) return false;
  return true;
}

/** Identity of a query for sharing a view. `select` is applied by the caller, so it is not part of it. */
function viewKey(spec: QuerySpec): string {
  return JSON.stringify([
    spec.parent,
    spec.collectionId ?? null,
    !!spec.allDescendants,
    spec.where,
    spec.orderBy,
    spec.limit ?? null,
    spec.limitToLast ?? null,
    spec.offset ?? null,
    spec.startAt ?? null,
    spec.startAfter ?? null,
    spec.endAt ?? null,
    spec.endBefore ?? null,
  ]);
}

export class SubscriptionHub {
  readonly feed: ChangeFeed;
  readonly engine: RealtimeEngine;
  readonly debounceMs: number;
  readonly windowBuffer: number | undefined;
  private readonly onError: (err: unknown) => void;
  private docs = new Map<string, Set<DocListener>>();
  /** Query views by identical spec; each view serves all of its listeners. */
  private views = new Map<string, QueryView>();
  private byParent = new Map<string, Set<QueryView>>();
  private groups = new Map<string, Set<QueryView>>();
  private unsubFeed: () => void;

  constructor(opts: SubscriptionHubOptions) {
    this.feed = opts.feed;
    this.engine = engineForSchema(opts.engine, opts.feed.schema);
    this.debounceMs = opts.debounceMs ?? 100;
    this.windowBuffer = opts.windowBuffer;
    this.onError = opts.onError ?? ((e) => console.error("[docstore/realtime] listener:", e));
    this.unsubFeed = this.feed.onChanges((events, wm, readTime) => this.dispatch(events, wm, readTime));
  }

  listenDoc(path: string, onNext: (s: DocSnapshotEvent) => void, onError?: ErrorFn): Unsubscribe {
    const l = new DocListener(this, path, onNext, onError);
    addTo(this.docs, path, l);
    l.start(this.feed);
    return () => this.remove(l);
  }

  listenQuery(spec: QuerySpec, onNext: (s: QuerySnapshotEvent) => void, onError?: ErrorFn): Unsubscribe {
    const norm: QuerySpec = { ...spec, where: spec.where ?? [], orderBy: spec.orderBy ?? [] };
    const key = viewKey(norm);
    let view = this.views.get(key);
    let fresh = false;
    if (!view) {
      view = new QueryView(this, key, norm, this.engine);
      this.views.set(key, view);
      if (norm.allDescendants) addTo(this.groups, norm.collectionId ?? "", view);
      else addTo(this.byParent, norm.parent, view);
      fresh = true;
    }
    const sub = new QuerySub(view, onNext, onError);
    view.add(sub);
    if (fresh) view.start();
    return () => this.removeSub(sub);
  }

  /** @internal */
  remove(l: Listener): void {
    l.closed = true;
    if (l instanceof DocListener) delOf(this.docs, l.path, l);
  }

  private removeSub(sub: QuerySub): void {
    sub.closed = true;
    const view = sub.view;
    view.subs.delete(sub);
    if (!view.subs.size) this.dropView(view);
  }

  /** @internal */
  dropView(view: QueryView): void {
    view.close();
    if (this.views.get(view.key) === view) this.views.delete(view.key);
    if (view.spec.allDescendants) delOf(this.groups, view.spec.collectionId ?? "", view);
    else delOf(this.byParent, view.spec.parent, view);
  }

  /** @internal */
  reportError(e: unknown): void {
    this.onError(e);
  }

  get listenerCount(): number {
    let n = 0;
    for (const s of this.docs.values()) n += s.size;
    for (const v of this.views.values()) n += v.subs.size;
    return n;
  }

  /** Number of distinct live queries (identical query listeners share one). */
  get queryViewCount(): number {
    return this.views.size;
  }

  close(): void {
    this.unsubFeed();
    for (const s of this.docs.values()) for (const l of s) this.remove(l);
    for (const v of [...this.views.values()]) {
      for (const sub of v.subs) sub.closed = true;
      v.subs.clear();
      this.dropView(v);
    }
  }

  private dispatch(events: RawDoc[], watermark: number, readTime: TsJson): void {
    const docTargets = new Map<DocListener, RawDoc[]>();
    const viewTargets = new Map<QueryView, RawDoc[]>();
    const push = <K>(m: Map<K, RawDoc[]>, l: K, e: RawDoc) => {
      const arr = m.get(l);
      if (arr) arr.push(e);
      else m.set(l, [e]);
    };
    for (const e of events) {
      const d = this.docs.get(e.path);
      if (d) for (const l of d) push(docTargets, l, e);
      const q = this.byParent.get(e.parent);
      if (q) for (const v of q) push(viewTargets, v, e);
      for (const key of [e.collId, ""]) {
        const g = this.groups.get(key);
        if (g) for (const v of g) push(viewTargets, v, e);
      }
    }
    for (const [l, evs] of docTargets) {
      try {
        l.onBatch(evs, watermark, readTime);
      } catch (e) {
        l.fail(e);
      }
    }
    for (const [v, evs] of viewTargets) {
      try {
        v.onBatch(evs, watermark, readTime);
      } catch (e) {
        v.fail(e);
      }
    }
  }
}

function addTo<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  const s = m.get(k);
  if (s) s.add(v);
  else m.set(k, new Set([v]));
}

function delOf<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  const s = m.get(k);
  if (!s) return;
  s.delete(v);
  if (!s.size) m.delete(k);
}
