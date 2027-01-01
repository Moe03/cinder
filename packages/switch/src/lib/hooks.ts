// Hooks on the real firebase-admin Firestore classes, installed only when some database is not in
// plain `firestore` mode. In `firestore` mode nothing here runs and the SDK is untouched.
//
// Writes: every write path of the SDK (DocumentReference.set/update/create/delete, CollectionReference.add,
// WriteBatch, Transaction, BulkWriter, recursiveDelete) ends in WriteBatch.prototype._commit. We wrap it:
// the Firestore commit runs unchanged, then the written paths are mirrored (lib/mirror.ts).
//
// Reads: Firestore.getAll (DocumentReference.get goes through it), Query.get, AggregateQuery.get and
// onSnapshot are wrapped for per-collection routing and shadow reads. Transaction reads use internal
// readers and are deliberately not routed.
//
// Hooks are keyed by instance: a Firestore in `excluded` or whose database is in `firestore` mode
// takes the original code path with one Map lookup of overhead.
//
// Postgres mode: a real instance kept from before the cutover (`const db = getFirestore()` at startup) must not
// write to Firestore while its reads come from Postgres. Its writes are replayed on the facade database
// (WriteBatch calls are recorded for that), and transactions, recursiveDelete, listCollections,
// listDocuments and stream() run on the facade. See ./route.ts.

import { realFirestore } from "../real/firestore";
import { configuredMode, getConfig, modeFor, readSourceFor, rootCollection } from "./config";
import { mirrorAfterCommit, startRetryWorker } from "./mirror";
import {
  maybeShadowGetAll,
  maybeShadowQuery,
  querySource,
  refsSource,
  routedAggregateGet,
  routedDocOnSnapshot,
  routedGetAll,
  routedQueryGet,
  routedQueryOnSnapshot,
  withFallback,
} from "./reads";
import { assertSingleProject, excluded, originals, projectOf, registerRealDb } from "./state";
import { docstoreFor } from "./docstore";
import { clearBatchCalls, commitBatchOnPostgres, convertWriteRest, recordBatchCall, setHooksInstaller, toFacadeRef, toRealRef } from "./route";
import { translateQuery } from "./reads";

let installed = false;

export function hooksInstalled(): boolean {
  return installed;
}

function switched(db: any): boolean {
  const on = !!db && !excluded.has(db) && configuredMode(db.databaseId ?? "(default)") !== "firestore";
  if (on) assertSingleProject(projectOf(db));
  return on;
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  if (!ms || ms <= 0) return p;
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    p.finally(() => {
      clearTimeout(t);
      resolve();
    });
  });
}

function shouldAwait(databaseId: string, paths: string[]): boolean {
  const c = getConfig();
  if (c.mirrorAwait === "always") return true;
  if (c.mirrorAwait === "never") return false;
  return paths.some((p) => readSourceFor(databaseId, rootCollection(p), c) === "postgres");
}

function patchAggregatePrototype(AQ: any): void {
  if (!AQ || originals.aggregateGet) return;
  originals.aggregateGet = AQ.get;
  AQ.get = function (this: any) {
    try {
      switched(this._query?.firestore);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!switched(this._query?.firestore) || querySource(this._query) !== "postgres") return originals.aggregateGet!.call(this);
    return withFallback("aggregate", { databaseId: this._query.firestore.databaseId }, () => routedAggregateGet(this), () => originals.aggregateGet!.call(this));
  };
}

/** Install the hooks once. Safe to call many times. */
export function installHooks(): void {
  if (installed) return;
  installed = true;
  const R: any = realFirestore();

  // ---- writes ----
  const WB = R.WriteBatch.prototype;
  // Every write method records its call (for a replay on Postgres) and takes references of the facade too.
  for (const m of ["set", "create", "update", "delete"]) {
    const orig = WB[m];
    WB[m] = function (this: any, ref: any, ...rest: any[]) {
      const real = toRealRef(ref, this._firestore);
      const out = orig.call(this, real, ...convertWriteRest(m, rest, { mod: R, db: this._firestore }));
      recordBatchCall(this, m, real, rest);
      return out;
    };
  }
  const reset = WB._reset;
  if (typeof reset === "function") {
    WB._reset = function (this: any, ...args: any[]) {
      clearBatchCalls(this);
      return reset.apply(this, args);
    };
  }
  originals.commit = WB._commit;
  WB._commit = async function (this: any, commitOptions?: any) {
    const db = this._firestore;
    if (switched(db) && modeFor(db.databaseId) === "postgres") {
      const h = docstoreFor(db.databaseId);
      this._committed = true;
      return commitBatchOnPostgres(this, h.db, h.mod);
    }
    if (!switched(db) || modeFor(db.databaseId) !== "dual") return originals.commit!.call(this, commitOptions);
    const paths: string[] = this._ops.map((o: any) => o.docPath);
    const res = await originals.commit!.call(this, commitOptions);
    let ok = paths;
    if (commitOptions?.methodName === "batchWrite" && Array.isArray(res?.status)) {
      ok = paths.filter((_, i) => (res.status[i]?.code ?? 0) === 0);
    }
    registerRealDb(db);
    startRetryWorker();
    const mirrored = mirrorAfterCommit(db, ok);
    if (shouldAwait(db.databaseId, ok)) await withTimeout(mirrored, getConfig().mirrorTimeoutMs);
    return res;
  };

  // ---- getAll (and DocumentReference.get) ----
  const FS = R.Firestore.prototype;
  originals.getAll = FS.getAll;
  FS.getAll = function (this: any, ...rawArgs: any[]) {
    const args = rawArgs.map((a) => toRealRef(a, this));
    try {
      switched(this);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!switched(this)) return originals.getAll!.apply(this, args);
    const refs = args.filter((a) => a && typeof a.path === "string" && typeof a.collection === "function");
    if (refsSource(this, refs) === "postgres") {
      return withFallback("get", { databaseId: this.databaseId, path: refs[0]?.path }, () => routedGetAll(this, args), () => originals.getAll!.apply(this, args));
    }
    const p = originals.getAll!.apply(this, args);
    return p.then((res: any[]) => {
      maybeShadowGetAll(this, args, res);
      return res;
    });
  };

  // ---- postgres mode on a real instance: whole operations that run on the facade ----
  const onPostgres = (db: any): boolean => {
    try {
      return switched(db) && modeFor(db.databaseId) === "postgres";
    } catch {
      return false;
    }
  };
  const facade = (db: any) => docstoreFor(db.databaseId);
  const redirect = (proto: any, name: string, dbOf: (self: any) => any, run: (self: any, args: any[]) => any) => {
    const orig = proto?.[name];
    if (typeof orig !== "function") return;
    proto[name] = function (this: any, ...args: any[]) {
      return onPostgres(dbOf(this)) ? run(this, args) : orig.apply(this, args);
    };
  };
  redirect(FS, "runTransaction", (self) => self, (self, args) => facade(self).db.runTransaction(...args));
  redirect(FS, "recursiveDelete", (self) => self, (self, [ref, ...rest]) => {
    const h = facade(self);
    const target = typeof ref?.listDocuments === "function" && typeof ref?.doc === "function" ? h.db.collection(ref.path) : toFacadeRef(ref, h.db, h.mod);
    return h.db.recursiveDelete(target, ...rest);
  });
  redirect(FS, "listCollections", (self) => self, (self) => facade(self).db.listCollections());
  redirect(R.DocumentReference.prototype, "listCollections", (self) => self.firestore, (self) => facade(self.firestore).db.doc(self.path).listCollections());
  redirect(R.CollectionReference.prototype, "listDocuments", (self) => self.firestore, (self) => facade(self.firestore).db.collection(self.path).listDocuments());
  redirect(R.Query.prototype, "stream", (self) => self.firestore, (self) => translateQuery(self, facade(self.firestore)).stream());

  // ---- transactions: references of the facade (kept from postgres mode) are rebound ----
  const TX = R.Transaction?.prototype;
  if (TX) {
    const txGet = TX.get;
    TX.get = function (this: any, refOrQuery: any, ...rest: any[]) {
      return txGet.call(this, toRealRef(refOrQuery, this._firestore), ...rest);
    };
    const txGetAll = TX.getAll;
    TX.getAll = function (this: any, ...args: any[]) {
      return txGetAll.apply(this, args.map((a) => toRealRef(a, this._firestore)));
    };
  }

  // ---- Query.get ----
  const Q = R.Query.prototype;
  originals.queryGet = Q.get;
  Q.get = function (this: any) {
    try {
      switched(this.firestore);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!switched(this.firestore)) return originals.queryGet!.call(this);
    if (querySource(this) === "postgres") {
      return withFallback("query", { databaseId: this.firestore.databaseId }, () => routedQueryGet(this), () => originals.queryGet!.call(this));
    }
    return originals.queryGet!.call(this).then((res: any) => {
      maybeShadowQuery(this, res);
      return res;
    });
  };

  // ---- AggregateQuery.get (count / sum / average) ----
  // firebase-admin does not export AggregateQuery at runtime, so its prototype is patched the first
  // time Query.aggregate() (which count() also uses) hands one out.
  originals.aggregate = Q.aggregate;
  Q.aggregate = function (this: any, ...args: any[]) {
    const aq = originals.aggregate!.apply(this, args);
    patchAggregatePrototype(Object.getPrototypeOf(aq));
    return aq;
  };

  // ---- onSnapshot ----
  const DR = R.DocumentReference.prototype;
  originals.docOnSnapshot = DR.onSnapshot;
  DR.onSnapshot = function (this: any, ...args: any[]) {
    if (!switched(this.firestore) || refsSource(this.firestore, [this]) !== "postgres") return originals.docOnSnapshot!.apply(this, args);
    return routedDocOnSnapshot(this, args);
  };
  originals.queryOnSnapshot = Q.onSnapshot;
  Q.onSnapshot = function (this: any, ...args: any[]) {
    if (!switched(this.firestore) || querySource(this) !== "postgres") return originals.queryOnSnapshot!.apply(this, args);
    return routedQueryOnSnapshot(this, args);
  };
}

setHooksInstaller(installHooks);
