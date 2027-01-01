// Server-side onSnapshot for the admin/ facade (workstream A).
//
// A's DocumentReference.onSnapshot and Query.onSnapshot delegate here:
//
//   onSnapshot(onNext, onError) { return onDocumentSnapshot(this, onNext, onError); }
//   onSnapshot(onNext, onError) { return onQuerySnapshot(this, onNext, onError); }
//
// and register their snapshot classes once with registerAdminSnapshotFactories(), so callers
// get real DocumentSnapshot / QuerySnapshot objects with decoded data.
//
// firebase-admin behaviour reproduced:
// - the first callback is the full current state (query: every doc as an "added" change);
// - later callbacks only fire when something changed;
// - callbacks are always asynchronous (never inside the onSnapshot() call);
// - on error the listener stops and onError is called once (logged if no onError);
// - the returned function unsubscribes and is safe to call more than once.

import type { Pool } from "pg";
import { ChangeFeed, type ChangeFeedOptions } from "./changefeed";
import { loadCoreEngine } from "./engine";
import { SubscriptionHub, type DocSnapshotEvent, type QuerySnapshotEvent } from "./subscriptions";
import type { DocChange, QuerySpec, RawDoc, RealtimeEngine, TsJson } from "./types";
import { schemaForDatabaseId } from "@cinderdb/core/schema";
import { cinderEnv, isLocalDatabase, localDatabasesFromEnv } from "@cinderdb/core";

export interface AdminSnapshotFactories {
  /** Build A's DocumentSnapshot. `doc` is null when the document does not exist. */
  documentSnapshot(ref: any, doc: RawDoc | null, readTime: TsJson): unknown;
  /** Build A's QuerySnapshot (docChanges() must return `changes` in order). */
  querySnapshot(query: any, docs: RawDoc[], changes: DocChange[], readTime: TsJson): unknown;
  /** Extract the QuerySpec from A's Query object. Default: query._spec ?? query.spec ?? query.toSpec(). */
  specOf?(query: any): QuerySpec;
  /** Whether a ref / query belongs to these factories (others get the plain shapes). Default: all. */
  accepts?(target: any): boolean;
}

function factoriesFor(target: any): AdminSnapshotFactories {
  if (factories && (!factories.accepts || factories.accepts(target))) return factories;
  return plainFactories;
}

let factories: AdminSnapshotFactories | null = null;
let defaultHub: SubscriptionHub | null = null;
let defaultHubPromise: Promise<SubscriptionHub> | null = null;
let activeFeed: ChangeFeed | null = null;
let ownedPool: Pool | null = null;

export function registerAdminSnapshotFactories(f: AdminSnapshotFactories): void {
  factories = f;
}

/**
 * Where a listener's database lives when no hub was configured: the same pool (and schema) the admin store of the
 * ref / query uses, or null when that store is not Postgres. @cinderdb/admin registers one, so configureDocstore({ pool })
 * and createFirestore({ pool }) serve onSnapshot from that pool without a configureRealtime() call.
 */
export type RealtimeConnectionResolver = (databaseId: string, target: any) => { pool: Pool; schema?: string } | null;

let connectionResolver: RealtimeConnectionResolver | null = null;

export function setRealtimeConnectionResolver(fn: RealtimeConnectionResolver | null): void {
  connectionResolver = fn;
}

function resolveConnection(databaseId: string, target: any): { pool: Pool; schema?: string } | null {
  if (!connectionResolver) return null;
  try {
    return connectionResolver(databaseId, target);
  } catch {
    return null;
  }
}

/** CINDER_* env names with their older DOCSTORE_* names as fallback (read through the DOCSTORE_* keys). */
const env = () => cinderEnv();

const NOT_CONFIGURED =
  "docstore/realtime: no database for onSnapshot. Set CINDER_DATABASE_URL, call configureDocstore({ pool }) " +
  "from @cinderdb/admin, or call configureRealtime()";

export function setDefaultRealtimeHub(hub: SubscriptionHub | null): void {
  defaultHub = hub;
  defaultHubPromise = hub ? Promise.resolve(hub) : null;
}

export interface ConfigureRealtimeOptions extends Omit<ChangeFeedOptions, "listen"> {
  /**
   * Firestore database id whose listeners this hub serves (default "(default)"). Its schema follows the id
   * ("eu-data" -> docstore_eu_data) unless `schema` is given.
   */
  databaseId?: string;
  pool: Pool;
  /** Direct connection for LISTEN. Default: the pool's own connection settings. */
  listen?: ChangeFeedOptions["listen"];
  engine?: RealtimeEngine;
  debounceMs?: number;
}

/**
 * Starts the process-wide change feed + hub used by admin onSnapshot (call once at boot) for one database
 * (default "(default)"). Hubs of other databases are started on their first listener from the same pool and
 * LISTEN connection settings (see getHub).
 */
export async function configureRealtime(opts: ConfigureRealtimeOptions): Promise<SubscriptionHub> {
  const databaseId = opts.databaseId || DEFAULT_DATABASE;
  const engine = opts.engine ?? (await loadCoreEngine());
  const listen = opts.listen ?? ((opts.pool as any).options as ChangeFeedOptions["listen"]);
  const schema = opts.schema ?? schemaForDatabaseId(databaseId);
  const feed = new ChangeFeed({ ...opts, schema, listen });
  await feed.start();
  const hub = new SubscriptionHub({ feed, engine, debounceMs: opts.debounceMs });
  if (databaseId !== DEFAULT_DATABASE) {
    const prev = otherHubs.get(databaseId);
    otherHubs.set(databaseId, { hub, promise: Promise.resolve(hub), feed });
    if (prev && prev.feed !== feed) {
      prev.hub?.close();
      await prev.feed?.stop().catch(() => {});
    }
    return hub;
  }
  lastConnection = { pool: opts.pool, listen, engine: opts.engine };
  if (activeFeed && activeFeed !== feed) await activeFeed.stop().catch(() => {});
  activeFeed = feed;
  setDefaultRealtimeHub(hub);
  return hub;
}

/** Stop the process-wide hub and its LISTEN connection (tests, shutdown). Safe to call repeatedly. */
export async function closeRealtime(): Promise<void> {
  const pending = defaultHubPromise;
  const hub = defaultHub ?? (pending ? await pending.catch(() => null) : null);
  defaultHub = null;
  defaultHubPromise = null;
  hub?.close();
  const feed = activeFeed;
  activeFeed = null;
  if (feed) await feed.stop().catch(() => {});
  const others = [...otherHubs.values()];
  otherHubs.clear();
  lastConnection = null;
  for (const o of others) {
    const h = o.hub ?? (await o.promise.catch(() => null));
    h?.close();
    const f = o.feed ?? h?.feed;
    if (f) await f.stop().catch(() => {});
  }
  const pool = ownedPool;
  ownedPool = null;
  if (pool) await pool.end().catch(() => {});
  const extraPools = [...ownedOtherPools];
  ownedOtherPools.clear();
  await Promise.allSettled(extraPools.map((p) => p.end()));
}

const DEFAULT_DATABASE = "(default)";

/** Hubs of databases other than "(default)", started on first use (or by configureRealtime({ databaseId })). */
const otherHubs = new Map<string, { hub: SubscriptionHub | null; promise: Promise<SubscriptionHub>; feed: ChangeFeed | null }>();
/** Pool + LISTEN settings of the last configureRealtime() for "(default)", reused by the other databases' hubs. */
let lastConnection: { pool: Pool; listen: ChangeFeedOptions["listen"]; engine?: RealtimeEngine } | null = null;

/** Firestore database id of an admin/ ref or query (default "(default)"). */
function databaseIdOf(target: any): string {
  const id = target?.firestore?.databaseId;
  return typeof id === "string" && id ? id : DEFAULT_DATABASE;
}

function notLocalError(databaseId: string): Error {
  const e = new Error(
    `docstore/realtime: database ${databaseId} is not local on this server (CINDER_LOCAL_DATABASES); ` +
      `server-side onSnapshot needs the database in this server's own Postgres`
  );
  (e as any).code = "failed-precondition";
  return e;
}

/**
 * Per-database hubs are on when this server declares the databases it owns (CINDER_LOCAL_DATABASES) or
 * a hub for the database was configured explicitly. Without either, every database's listeners stay on the
 * "(default)" hub. Known gap of that mode: a listener on another database id reads the public schema, so its first
 * snapshot says the document does not exist. With more than one database, set CINDER_LOCAL_DATABASES (for example
 * "(default),eu-data") and install the change feed for each schema.
 */
function usesOwnHub(databaseId: string): boolean {
  return databaseId !== DEFAULT_DATABASE && (localDatabasesFromEnv() !== null || otherHubs.has(databaseId));
}

async function getHub(databaseId: string = DEFAULT_DATABASE, target?: any): Promise<SubscriptionHub> {
  if (usesOwnHub(databaseId)) return getOtherHub(databaseId, target);
  if (defaultHub) return defaultHub;
  if (!isLocalDatabase(DEFAULT_DATABASE)) return Promise.reject(notLocalError(DEFAULT_DATABASE));
  if (!defaultHubPromise) {
    // The admin store's own pool first (configureDocstore / createFirestore, which itself falls back to the env URL).
    const resolved = resolveConnection(DEFAULT_DATABASE, target);
    const url = env().DOCSTORE_DATABASE_URL;
    if (!resolved && !url) return Promise.reject(new Error(NOT_CONFIGURED));
    defaultHubPromise = (async () => {
      if (resolved) return configureRealtime({ pool: resolved.pool, schema: resolved.schema, listen: env().DOCSTORE_LISTEN_URL || undefined });
      const { Pool } = await import("pg");
      ownedPool = new Pool({ connectionString: url, max: 5 });
      ownedPool.on("error", () => {});
      return configureRealtime({ pool: ownedPool, listen: env().DOCSTORE_LISTEN_URL || url });
    })();
    defaultHubPromise.catch(() => {
      defaultHubPromise = null;
    });
  }
  return defaultHubPromise;
}

/**
 * Hub for a database other than "(default)": its own change feed on that database's schema, through
 * CINDER_DATABASE_URL_<DB> when set, else the pool of the admin store (configureDocstore / createFirestore), else the "(default)"
 * connection (configureRealtime, else CINDER_DATABASE_URL). Each CINDER_* name falls back to its older DOCSTORE_* name.
 */
function getOtherHub(databaseId: string, target?: any): Promise<SubscriptionHub> {
  const have = otherHubs.get(databaseId);
  if (have) return have.hub ? Promise.resolve(have.hub) : have.promise;
  if (!isLocalDatabase(databaseId)) return Promise.reject(notLocalError(databaseId));
  const e = env();
  const envUrl = e["DOCSTORE_DATABASE_URL_" + databaseId.toUpperCase().replace(/[^A-Z0-9]/g, "_")];
  const url = envUrl || e.DOCSTORE_DATABASE_URL;
  const resolved = envUrl ? null : resolveConnection(databaseId, target);
  if (!envUrl && !resolved && !lastConnection && !url) return Promise.reject(new Error(NOT_CONFIGURED));
  const entry: { hub: SubscriptionHub | null; promise: Promise<SubscriptionHub>; feed: ChangeFeed | null } = { hub: null, promise: null as any, feed: null };
  entry.promise = (async () => {
    let pool: Pool;
    let listen: ChangeFeedOptions["listen"];
    if (resolved) {
      pool = resolved.pool;
      listen = e.DOCSTORE_LISTEN_URL || ((pool as any).options as ChangeFeedOptions["listen"]);
    } else if (!envUrl && lastConnection) {
      ({ pool, listen } = lastConnection);
    } else {
      const { Pool } = await import("pg");
      pool = new Pool({ connectionString: (envUrl || url)!, max: 5 });
      pool.on("error", () => {});
      listen = (envUrl ? envUrl : e.DOCSTORE_LISTEN_URL || url)!;
      ownedOtherPools.add(pool);
    }
    const engine = lastConnection?.engine ?? (await loadCoreEngine());
    // install: false: the deploy's docstore --migrate installs the feed triggers on each served schema; an app
    // process never runs DDL on a schema by itself (a listener fails, and callers fall back to reads, until then).
    const feed = new ChangeFeed({ pool, listen, schema: resolved?.schema ?? schemaForDatabaseId(databaseId), install: false });
    entry.feed = feed;
    await feed.start();
    const hub = new SubscriptionHub({ feed, engine });
    if (otherHubs.get(databaseId) !== entry) {
      // closeRealtime() ran meanwhile.
      hub.close();
      await feed.stop().catch(() => {});
      throw new Error("docstore/realtime: closed");
    }
    entry.hub = hub;
    return hub;
  })();
  entry.promise.catch(() => {
    if (otherHubs.get(databaseId) === entry) otherHubs.delete(databaseId);
  });
  otherHubs.set(databaseId, entry);
  return entry.promise;
}

const ownedOtherPools = new Set<Pool>();

function specOf(query: any): QuerySpec {
  const f = factoriesFor(query);
  if (f !== plainFactories && f.specOf) return f.specOf(query);
  const s = query?._spec ?? query?.spec ?? (typeof query?.toSpec === "function" ? query.toSpec() : undefined);
  if (!s) throw new Error("docstore/realtime: cannot read QuerySpec from query object");
  return s;
}

/** Minimal snapshot shapes used until A registers its classes (tests, early boot). */
const plainFactories: AdminSnapshotFactories = {
  documentSnapshot(ref, doc, readTime) {
    return {
      ref,
      id: doc?.docId ?? String(ref?.path ?? "").split("/").pop(),
      exists: !!doc,
      readTime,
      createTime: doc?.createTime,
      updateTime: doc?.updateTime,
      data: () => (doc ? doc.data : undefined),
      get: (f: string) => f.split(".").reduce((o: any, k) => (o == null ? undefined : o[k]), doc?.data),
    };
  },
  querySnapshot(query, docs, changes, readTime) {
    const wrap = (d: RawDoc) => plainFactories.documentSnapshot({ path: d.path }, d, readTime) as any;
    const snaps = docs.map(wrap);
    return {
      query,
      docs: snaps,
      size: snaps.length,
      empty: snaps.length === 0,
      readTime,
      forEach: (cb: (s: unknown) => void) => snaps.forEach(cb),
      docChanges: () => changes.map((c) => ({ type: c.type, doc: wrap(c.doc), oldIndex: c.oldIndex, newIndex: c.newIndex })),
    };
  },
};

function makeListener<E>(
  databaseId: string,
  target: any,
  subscribe: (hub: SubscriptionHub, onEvent: (e: E) => void, onErr: (err: unknown) => void) => () => void,
  deliver: (e: E) => void,
  onError?: (err: Error) => void
): () => void {
  let stopped = false;
  let unsub: (() => void) | null = null;
  const fail = (err: unknown) => {
    if (stopped) return;
    stopped = true;
    unsub?.();
    if (onError) onError(err instanceof Error ? err : new Error(String(err)));
    else console.error("[docstore] onSnapshot listener error:", err);
  };
  getHub(databaseId, target).then(
    (hub) => {
      if (stopped) return;
      unsub = subscribe(
        hub,
        (e) => {
          if (stopped) return;
          // Hub callbacks run inside the feed loop; hop to a macrotask like firebase-admin.
          setImmediate(() => {
            if (!stopped) deliver(e);
          });
        },
        (err) => setImmediate(() => fail(err))
      );
    },
    (err) => setImmediate(() => fail(err))
  );
  return () => {
    if (stopped) return;
    stopped = true;
    unsub?.();
  };
}

/** DocumentReference.onSnapshot(onNext, onError). `ref.path` is the document path. */
export function onDocumentSnapshot(ref: { path: string; firestore?: unknown }, onNext: (snap: any) => void, onError?: (err: Error) => void): () => void {
  const path = String(ref.path).replace(/^\/+/, "");
  return makeListener<DocSnapshotEvent>(
    databaseIdOf(ref),
    ref,
    (hub, onEvent, onErr) => hub.listenDoc(path, onEvent, onErr),
    (e) => onNext(factoriesFor(ref).documentSnapshot(ref, e.doc, e.readTime)),
    onError
  );
}

/** Query.onSnapshot(onNext, onError). */
export function onQuerySnapshot(query: any, onNext: (snap: any) => void, onError?: (err: Error) => void): () => void {
  let spec: QuerySpec;
  try {
    spec = specOf(query);
  } catch (e) {
    setImmediate(() => (onError ? onError(e as Error) : console.error(e)));
    return () => {};
  }
  return makeListener<QuerySnapshotEvent>(
    databaseIdOf(query),
    query,
    (hub, onEvent, onErr) => hub.listenQuery(spec, onEvent, onErr),
    (e) => onNext(factoriesFor(query).querySnapshot(query, e.docs, e.changes, e.readTime)),
    onError
  );
}
