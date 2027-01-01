// Dual-write mirror: after Firestore accepts a commit, copy the final state of every written document
// to docstore.
//
// Why final state instead of replaying the write: serverTimestamp(), increment(), arrayUnion() and
// merges resolve on the Firestore server. Re-reading the written documents from Firestore gives the
// exact resolved values, so both sides end byte-identical without re-implementing transforms twice.
//
// Ordering: two commits to the same document can finish their mirrors in either order, also across
// processes. Each mirrored document has a source version (the Firestore updateTime, or the read time for a
// deleted document) in the table `cinder_mirror_versions` of the docstore schema, next to docstore_docs
// but outside of it: the versions are never documents, so listCollections(), queries, collection group
// queries, verify, exports and realtime feeds never see them. The document writes and the version check
// run in one Postgres transaction (row locks on the version rows), and an older state never overwrites a
// newer one. Inside one process the mirrors of a path are additionally serialised.
//
// Earlier versions kept these records as documents in a `_cinder_mirror` collection. The first mirror
// into a schema moves any such documents into the table and deletes them (migrateMirrorVersions()).

import { docstoreFor, type DocstoreHandle } from "./docstore";
import { compareTimes, exactData, toTarget, toTargetTimestamp } from "./convert";
import { getConfig, mirrorEnabledFor, modeFor } from "./config";
import { claimDue, failRows, importLocalFailures, recordFailure, resolveRows } from "./failures";
import { log, originals, realDbs, registerRealDb, stats } from "./state";

/** Postgres table (in each docstore schema) holding the source version of every mirrored document. */
export const MIRROR_VERSIONS_TABLE = "cinder_mirror_versions";
/**
 * Collection the version records lived in before they moved to MIRROR_VERSIONS_TABLE. Still used as the
 * version store when the mirror target is not a Postgres docstore (a second Firestore in tests).
 */
export const LEGACY_MIRROR_COLLECTION = "_cinder_mirror";
/** @deprecated the versions are no longer documents; kept for code that names the legacy collection. */
export const MIRROR_META_COLLECTION = LEGACY_MIRROR_COLLECTION;
const CHUNK = 100;

export function metaDocId(path: string): string {
  return Buffer.from(path, "utf8").toString("base64url");
}

// ---------- version store ----------

/** The local core DocStore behind a facade Firestore, or null (remote docstore, real Firestore target). */
function pgStore(h: DocstoreHandle): any | null {
  let s: any;
  try {
    s = (h.db as any)?._store;
  } catch {
    return null;
  }
  return s && s.pool && typeof s.schema === "string" && typeof s._apply === "function" && typeof s._prepare === "function" ? s : null;
}

function qi(id: string): string {
  return '"' + id.replace(/"/g, '""') + '"';
}

export function mirrorVersionsDdl(schema: string): string {
  const S = qi(schema);
  return `
create schema if not exists ${S};
create table if not exists ${S}.${MIRROR_VERSIONS_TABLE} (
  path       text collate "C" primary key,
  v_seconds  bigint not null,
  v_nanos    integer not null,
  doc_exists boolean not null,
  mirrored_at timestamptz not null default now()
);`;
}

const prepared = new WeakMap<object, Promise<void>>();

/** Create the version table in the store's schema and move legacy records into it, once per store. */
function ensureVersions(store: any): Promise<void> {
  let p = prepared.get(store);
  if (!p) {
    p = (async () => {
      await store.ensureSchema?.();
      await store.pool.query(mirrorVersionsDdl(store.schema));
      await migrateLegacy(store);
    })();
    p.catch(() => prepared.delete(store));
    prepared.set(store, p);
  }
  return p;
}

/**
 * Move `_cinder_mirror/<id>` documents (written by earlier versions of the switch) into the version table
 * and delete them from docstore_docs. Idempotent; returns how many were moved.
 */
async function migrateLegacy(store: any): Promise<number> {
  const S = qi(store.schema);
  const T = `${S}.docstore_docs`;
  let moved = 0;
  for (;;) {
    const c = await store.pool.connect();
    let n = 0;
    try {
      await c.query("begin");
      const r = await c.query(
        `select path, data from ${T} where parent = $1 and not deleted order by path limit 500 for update`,
        [LEGACY_MIRROR_COLLECTION]
      );
      n = r.rows.length;
      if (n) {
        const rows = r.rows
          .map((x: any) => ({ docPath: x.path as string, path: x.data?.path, v: x.data?.v, exists: x.data?.exists }))
          .filter((x: any) => typeof x.path === "string" && x.v && typeof x.v.s === "number");
        if (rows.length) {
          await c.query(
            `insert into ${S}.${MIRROR_VERSIONS_TABLE} (path, v_seconds, v_nanos, doc_exists)
             select * from unnest($1::text[], $2::bigint[], $3::int[], $4::bool[])
             on conflict (path) do update set v_seconds = excluded.v_seconds, v_nanos = excluded.v_nanos, doc_exists = excluded.doc_exists
             where (excluded.v_seconds, excluded.v_nanos) > (${MIRROR_VERSIONS_TABLE}.v_seconds, ${MIRROR_VERSIONS_TABLE}.v_nanos)`,
            [rows.map((x: any) => x.path), rows.map((x: any) => x.v.s), rows.map((x: any) => x.v.n ?? 0), rows.map((x: any) => x.exists !== false)]
          );
        }
        // Delete through the store, so the removal is an ordinary versioned tombstone for change feeds.
        await store._apply(c, store._prepare(r.rows.map((x: any) => ({ op: "delete", path: x.path }))));
      }
      await c.query("commit");
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    moved += n;
    if (n < 500) break;
  }
  if (moved) log("mirror", { msg: "moved legacy version records out of the documents", collection: LEGACY_MIRROR_COLLECTION, schema: store.schema, moved });
  return moved;
}

/**
 * Move the version records of one databaseId out of the legacy `_cinder_mirror` collection into the
 * version table (also done automatically by the first mirror). Use it for a database that was already
 * cut over to Postgres. Returns the number of records moved.
 */
export async function migrateMirrorVersions(databaseId: string): Promise<number> {
  const store = pgStore(docstoreFor(databaseId));
  if (!store) throw new Error(`cinder-switch: the docstore for ${databaseId} is not a Postgres docstore; nothing to migrate`);
  await store.ensureSchema?.();
  await store.pool.query(mirrorVersionsDdl(store.schema));
  const n = await migrateLegacy(store);
  prepared.set(store, Promise.resolve());
  return n;
}

export interface MirrorVersion {
  path: string;
  seconds: number;
  nanoseconds: number;
  exists: boolean;
}

/** The recorded source version of a mirrored document, or null (tests, debugging). */
export async function readMirrorVersion(databaseId: string, path: string): Promise<MirrorVersion | null> {
  const h = docstoreFor(databaseId);
  const store = pgStore(h);
  if (store) {
    await ensureVersions(store);
    const r = await store.pool.query(`select v_seconds, v_nanos, doc_exists from ${qi(store.schema)}.${MIRROR_VERSIONS_TABLE} where path = $1`, [path]);
    const row = r.rows[0];
    return row ? { path, seconds: Number(row.v_seconds), nanoseconds: row.v_nanos, exists: row.doc_exists } : null;
  }
  const s = await h.db.collection(LEGACY_MIRROR_COLLECTION).doc(metaDocId(path)).get();
  if (!s.exists) return null;
  const v = s.get("v");
  return { path, seconds: v.seconds, nanoseconds: v.nanoseconds, exists: s.get("exists") };
}

// ---------- per-path serialisation ----------

const locks = new Map<string, Promise<void>>();

function withLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const prev = keys.map((k) => locks.get(k)).filter(Boolean) as Promise<void>[];
  const run = Promise.allSettled(prev).then(fn);
  const done = run.then(
    () => undefined,
    () => undefined
  );
  for (const k of keys) locks.set(k, done);
  done.then(() => {
    for (const k of keys) if (locks.get(k) === done) locks.delete(k);
  });
  return run;
}

// ---------- in-flight tracking + fault injection (tests) ----------

const inflight = new Set<Promise<unknown>>();

function track<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  p.finally(() => inflight.delete(p)).catch(() => {});
  return p;
}

/** Wait until every mirror started so far has finished (tests, graceful shutdown). */
export async function flushMirrors(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight]);
}

type Fault = (databaseId: string, paths: string[]) => void | Promise<void>;
let fault: Fault | null = null;

/** Make mirror applies throw (tests). The function runs before each docstore apply; throw to fail it. */
export function setMirrorFault(f: Fault | null): void {
  fault = f;
}

// ---------- core ----------

function isRetryable(e: any): boolean {
  return e?.code === "40001" || e?.code === "40P01";
}

const ledgerSeen = new Map<string, number>();

/**
 * Whether the schema has the live copy's origin ledger (@cinderdb/sync's cdc_ledger). When dual write and the live
 * copy run together, a row the live copy applied from a newer Firestore event must not be overwritten by an older
 * state the mirror read back. A missing table is looked for again at most every 10 seconds.
 */
async function hasLedger(c: any, schema: string): Promise<boolean> {
  const at = ledgerSeen.get(schema);
  if (at === Infinity) return true;
  if (at !== undefined && Date.now() - at < 10_000) return false;
  const r = await c.query(`select to_regclass($1) is not null as ok`, [`${qi(schema)}.cdc_ledger`]);
  ledgerSeen.set(schema, r.rows[0].ok ? Infinity : Date.now());
  return !!r.rows[0].ok;
}

/** Postgres docstore: documents and version rows in one transaction, version rows locked first. */
async function applyPg(store: any, h: DocstoreHandle, snaps: any[]): Promise<{ applied: number; stale: number }> {
  await ensureVersions(store);
  const V = `${qi(store.schema)}.${MIRROR_VERSIONS_TABLE}`;
  // One entry per path (the last snapshot wins), in path order so concurrent mirrors lock in the same order.
  const byPath = new Map<string, any>();
  for (const s of snaps) byPath.set(s.ref.path, s);
  const paths = [...byPath.keys()].sort();
  for (let attempt = 1; ; attempt++) {
    const c = await store.pool.connect();
    let broken = false;
    try {
      await c.query("begin");
      await c.query(
        `insert into ${V} (path, v_seconds, v_nanos, doc_exists) select p, -1, 0, false from unnest($1::text[]) as u(p) order by p on conflict (path) do nothing`,
        [paths]
      );
      const r = await c.query(`select path, v_seconds, v_nanos from ${V} where path = any($1::text[]) order by path for update`, [paths]);
      const prev = new Map<string, { s: number; n: number }>(r.rows.map((x: any) => [x.path, { s: Number(x.v_seconds), n: x.v_nanos }]));
      const ledger = new Map<string, number>();
      if (await hasLedger(c, store.schema)) {
        const l = await c.query(`select path, src_us::text us from ${qi(store.schema)}.cdc_ledger where path = any($1::text[])`, [paths]);
        for (const x of l.rows) ledger.set(x.path, Number(x.us));
      }
      const ops: any[] = [];
      const upd: { path: string; s: number; n: number; exists: boolean }[] = [];
      let stale = 0;
      for (const path of paths) {
        const s = byPath.get(path);
        const version = s.exists ? s.updateTime : s.readTime;
        const p = prev.get(path);
        if (p && p.s >= 0 && compareTimes(p, version) > 0) {
          stale++;
          continue;
        }
        const copied = ledger.get(path);
        if (copied !== undefined && copied > version.seconds * 1_000_000 + Math.floor(version.nanoseconds / 1000)) {
          // The live copy already applied a newer Firestore state of this document.
          stale++;
          continue;
        }
        ops.push(s.exists ? { op: "set", path, data: toTarget(exactData(s), h) } : { op: "delete", path });
        upd.push({ path, s: version.seconds, n: version.nanoseconds, exists: !!s.exists });
      }
      if (ops.length) {
        await store._apply(c, store._prepare(ops));
        await c.query(
          `update ${V} as v set v_seconds = u.s, v_nanos = u.n, doc_exists = u.e, mirrored_at = now()
           from unnest($1::text[], $2::bigint[], $3::int[], $4::bool[]) as u(p, s, n, e) where v.path = u.p`,
          [upd.map((x) => x.path), upd.map((x) => x.s), upd.map((x) => x.n), upd.map((x) => x.exists)]
        );
      }
      await c.query("commit");
      return { applied: ops.length, stale };
    } catch (e: any) {
      await c.query("rollback").catch(() => {
        broken = true;
      });
      if (isRetryable(e) && attempt < 5) continue;
      throw e;
    } finally {
      c.release(broken || undefined);
    }
  }
}

/** Any other target (a second real Firestore in tests): versions in the legacy collection of that target. */
async function applyCollection(h: DocstoreHandle, snaps: any[]): Promise<{ applied: number; stale: number }> {
  let applied = 0;
  let stale = 0;
  await h.db.runTransaction(async (t: any) => {
    applied = 0;
    stale = 0;
    const metaRefs = snaps.map((s) => h.db.collection(LEGACY_MIRROR_COLLECTION).doc(metaDocId(s.ref.path)));
    const metas: any[] = await t.getAll(...metaRefs);
    snaps.forEach((s, i) => {
      const version = s.exists ? s.updateTime : s.readTime;
      const prev = metas[i].exists ? metas[i].get("v") : undefined;
      if (prev && compareTimes(prev, version) > 0) {
        stale++;
        return;
      }
      const ref = h.db.doc(s.ref.path);
      if (s.exists) t.set(ref, toTarget(exactData(s), h));
      else t.delete(ref);
      t.set(metaRefs[i], { path: s.ref.path, v: toTargetTimestamp(version, h.mod), exists: s.exists });
      applied++;
    });
  });
  return { applied, stale };
}

async function applySnapshots(h: DocstoreHandle, snaps: any[]): Promise<{ applied: number; stale: number }> {
  const store = pgStore(h);
  if (store) return applyPg(store, h, snaps);
  if (h.versionsInCollection) return applyCollection(h, snaps);
  throw new Error(
    `cinder-switch: the dual-write mirror for ${h.databaseId} needs a Postgres docstore (configureDocstore({ pool }) or CINDER_DATABASE_URL); a remote docstore cannot keep the mirror's version records`
  );
}

/** Copy the current Firestore state of `paths` to docstore. Throws on failure. */
export async function syncPaths(realDb: any, databaseId: string, paths: string[]): Promise<void> {
  const getAll = originals.getAll ?? realDb.getAll;
  for (let i = 0; i < paths.length; i += CHUNK) {
    const chunk = paths.slice(i, i + CHUNK);
    const snaps = await getAll.apply(
      realDb,
      chunk.map((p) => realDb.doc(p))
    );
    if (fault) await fault(databaseId, chunk);
    const r = await applySnapshots(docstoreFor(databaseId), snaps);
    stats.mirroredDocs += r.applied;
    stats.skippedStale += r.stale;
  }
}

/**
 * Mirror the documents a successful commit wrote. Never rejects: failures go to the retry queue.
 * Returns a promise the caller may await (CINDER_MIRROR_AWAIT) or ignore.
 */
export function mirrorAfterCommit(realDb: any, paths: string[]): Promise<void> {
  const databaseId: string = realDb.databaseId ?? "(default)";
  const cfg = getConfig();
  const list = [...new Set(paths)].filter((p) => mirrorEnabledFor(databaseId, p, cfg));
  if (list.length === 0) return Promise.resolve();
  registerRealDb(realDb);
  const p = withLocks(
    list.map((x) => `${databaseId}|${x}`),
    () => syncPaths(realDb, databaseId, list)
  ).then(
    () => {
      stats.mirroredCommits++;
    },
    async (e) => {
      stats.mirrorFailures++;
      await recordFailure(databaseId, list, e);
    }
  );
  return track(p);
}

// ---------- retries ----------

export interface RetryResult {
  imported: number;
  claimed: number;
  succeeded: number;
  failed: number;
}

let retrying: Promise<RetryResult> | null = null;

/** Retry due queue entries for the databases this process has a real Firestore for. */
export function retryMirrorFailures(opts: { limit?: number } = {}): Promise<RetryResult> {
  if (retrying) return retrying;
  retrying = (async () => {
    const out: RetryResult = { imported: 0, claimed: 0, succeeded: 0, failed: 0 };
    try {
      out.imported = await importLocalFailures();
    } catch (e) {
      log("mirror", { msg: "could not import local failures", error: (e as Error).message });
    }
    const dbs = [...realDbs.keys()].filter((id) => modeFor(id) === "dual");
    const rows = await claimDue(dbs, opts.limit ?? 200);
    out.claimed = rows.length;
    const byDb = new Map<string, typeof rows>();
    for (const r of rows) byDb.set(r.database_id, [...(byDb.get(r.database_id) ?? []), r]);
    for (const [databaseId, list] of byDb) {
      const realDb = realDbs.get(databaseId);
      const paths = list.map((r) => r.path);
      const ids = list.map((r) => r.id);
      stats.retried += list.length;
      try {
        await track(
          withLocks(
            paths.map((x) => `${databaseId}|${x}`),
            () => syncPaths(realDb, databaseId, paths)
          )
        );
        await resolveRows(ids);
        out.succeeded += ids.length;
        stats.retrySucceeded += ids.length;
      } catch (e) {
        out.failed += ids.length;
        await failRows(ids, e).catch(() => {});
        log("mirror", { msg: "retry failed", databaseId, paths: paths.length, error: (e as Error).message });
      }
    }
    return out;
  })().finally(() => {
    retrying = null;
  });
  return retrying;
}

let worker: ReturnType<typeof setInterval> | null = null;

/** Start the background retry loop once (no-op when CINDER_MIRROR_RETRY_MS is 0). */
export function startRetryWorker(): void {
  if (worker) return;
  const ms = getConfig().retryIntervalMs;
  if (!ms || ms <= 0) return;
  worker = setInterval(() => {
    retryMirrorFailures().catch((e) => log("mirror", { msg: "retry loop error", error: (e as Error).message }));
  }, ms);
  (worker as any).unref?.();
}

export function stopRetryWorker(): void {
  if (worker) clearInterval(worker);
  worker = null;
}
