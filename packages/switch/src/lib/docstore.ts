// The docstore side of the switch: where `postgres` reads and dual-write mirrors go.
//
// By default this is the @cinderdb/admin facade, one Firestore per databaseId, configured by the facade
// itself (its connection settings, see the @cinderdb/admin README). Tests can point it elsewhere with setDocstoreFactory(), for example at a second
// Firestore emulator database, to exercise the mirror mechanics against a second real Firestore.
//
// The switch exports the REAL firebase-admin FieldValue / FieldPath / Filter / AggregateField classes
// (one import serves Firestore and docstore databases at the same time). The facade checks its own
// classes with instanceof, so `installDocstoreCompat()` wraps the facade's write and query methods to
// convert real-SDK arguments into facade objects first. Timestamps, GeoPoints and references are
// already duck-typed by the facade, but they are converted too so that every value is uniform.
// It also links the classes for `instanceof` (./instances.ts), so `snap.get("at") instanceof Timestamp`
// holds for a value read from Postgres.

import { realFirestore } from "../real/firestore";
import { linkInstances } from "./instances";
import { commitOpsOnFirestore, markHandedOut, realDbFor, routesToFirestore, toFacadeRef } from "./route";
import { translateQuery } from "./reads";
import { toTarget, toTargetAggregateField, toTargetFieldPath, toTargetFilter, isFieldPathLike, type SdkModule, type Target } from "./convert";

export interface DocstoreHandle extends Target {
  databaseId: string;
  /**
   * For a target that is not a Postgres docstore (a second real Firestore in tests): keep the mirror's
   * version records as documents in the target's `_cinder_mirror` collection. A Postgres docstore always
   * keeps them in its own table, outside the documents.
   */
  versionsInCollection?: boolean;
}

export type DocstoreFactory = (databaseId: string) => DocstoreHandle;

/** Module loaded for the Postgres side when no factory was registered (override: CINDER_ADMIN_MODULE). */
export const DEFAULT_ADMIN_MODULE = "@cinderdb/admin";

let factory: DocstoreFactory | null = null;
const handles = new Map<string, DocstoreHandle>();
let facade: any = null;

/** Lazily loaded facade module (never loaded in plain firestore mode). */
export { markHandedOut };

export function docstoreFacade(): any {
  if (!facade) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    facade = require(process.env.CINDER_ADMIN_MODULE || DEFAULT_ADMIN_MODULE);
    installDocstoreCompat(facade);
  }
  return facade;
}

/** Override where docstore lives (tests). Pass null to go back to the facade. Clears cached handles. */
export function setDocstoreFactory(f: DocstoreFactory | null): void {
  factory = f;
  handles.clear();
}

/** The docstore Firestore for a databaseId, plus the SDK module its values must use. */
export function docstoreFor(databaseId: string): DocstoreHandle {
  let h = handles.get(databaseId);
  if (!h) {
    if (factory) {
      h = factory(databaseId);
    } else {
      const mod = docstoreFacade();
      h = { databaseId, db: mod.getFirestore(databaseId), mod: mod as SdkModule };
    }
    handles.set(databaseId, h);
  }
  return h;
}

// ---------- facade compatibility with real-SDK arguments ----------

const COMPAT = Symbol.for("cinder-switch.docstore-compat");
const compatInstalled = new WeakSet<object>();

function wrapMethod(proto: any, name: string, convert: (self: any, args: any[]) => any[]): void {
  const orig = proto?.[name];
  if (typeof orig !== "function" || orig[COMPAT]) return;
  const wrapped = function (this: any, ...args: any[]) {
    return orig.apply(this, convert(this, args));
  };
  (wrapped as any)[COMPAT] = true;
  Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true });
}

/**
 * Make the facade accept real firebase-admin objects as arguments. Idempotent.
 * Exported so the coordinator can also call it on a facade loaded elsewhere.
 */
export function installDocstoreCompat(mod: any): void {
  if (!mod || compatInstalled.has(mod)) return;
  compatInstalled.add(mod);
  // `x instanceof Timestamp` (and the other exported classes) also holds for the facade's values.
  linkInstances(realFirestore(), mod);
  const tFor = (self: any): Target => ({ mod, db: self?.firestore ?? self?._firestore ?? self });
  const data = (self: any, a: any) => toTarget(a, tFor(self));
  const field = (a: any) => (isFieldPathLike(a) ? toTargetFieldPath(a, mod) : a);
  // A real reference (kept from before the cutover) becomes the facade reference of the same path.
  const dbOf = (self: any) => self?.firestore ?? self?._firestore ?? self;
  const refArg = (self: any, a: any) => toFacadeRef(a, dbOf(self), mod);
  const withRef = (convert: (self: any, args: any[]) => any[]) => (self: any, args: any[]) => {
    const out = convert(self, args);
    out[0] = refArg(self, out[0]);
    return out;
  };

  // set(ref, data, options) on batch / transaction / bulk writer; set(data, options) on a ref.
  const setLike = (refFirst: boolean) => (self: any, args: any[]) => {
    const out = [...args];
    const i = refFirst ? 1 : 0;
    out[i] = data(self, out[i]);
    const opts = out[i + 1];
    if (opts && Array.isArray(opts.mergeFields)) out[i + 1] = { ...opts, mergeFields: opts.mergeFields.map(field) };
    return out;
  };
  // update(data, precondition?) or update(field, value, field, value, ..., precondition?)
  const updateLike = (refFirst: boolean) => (self: any, args: any[]) => {
    const out = [...args];
    const start = refFirst ? 1 : 0;
    const first = out[start];
    if (first && typeof first === "object" && !isFieldPathLike(first)) {
      out[start] = data(self, first);
      if (out[start + 1]) out[start + 1] = data(self, out[start + 1]);
      return out;
    }
    for (let i = start; i < out.length; i += 2) {
      out[i] = field(out[i]);
      if (i + 1 < out.length) out[i + 1] = data(self, out[i + 1]);
    }
    return out;
  };
  const createLike = (refFirst: boolean) => (self: any, args: any[]) => {
    const out = [...args];
    const i = refFirst ? 1 : 0;
    out[i] = data(self, out[i]);
    return out;
  };
  // delete(ref, precondition?) on batch-like objects: only the precondition's Timestamp needs converting.
  const deleteLike = (self: any, args: any[]) => args.map((a, i) => (i === 0 ? a : data(self, a)));

  for (const cls of ["WriteBatch", "Transaction", "BulkWriter"]) {
    const p = mod[cls]?.prototype;
    wrapMethod(p, "set", withRef(setLike(true)));
    wrapMethod(p, "update", withRef(updateLike(true)));
    wrapMethod(p, "create", withRef(createLike(true)));
    wrapMethod(p, "delete", withRef(deleteLike));
  }
  // Reads in a transaction, and getAll: real references and real queries are translated.
  const readTarget = (self: any, a: any) => {
    if (a && a._queryOptions && typeof a.where === "function") {
      const db = dbOf(self);
      return translateQuery(a, { databaseId: db.databaseId, db, mod });
    }
    return refArg(self, a);
  };
  wrapMethod(mod.Transaction?.prototype, "get", (self, args) => [readTarget(self, args[0]), ...args.slice(1)]);
  wrapMethod(mod.Transaction?.prototype, "getAll", (self, args) => args.map((a) => refArg(self, a)));
  wrapMethod(mod.Firestore?.prototype, "getAll", (self, args) => args.map((a) => refArg(self, a)));
  wrapMethod(mod.Firestore?.prototype, "recursiveDelete", (self, args) => [refArg(self, args[0]), ...args.slice(1)]);

  // A facade Firestore handed out in postgres mode, used after its database went back to dual or firestore mode:
  // its writes go through the real SDK (so the mirror copies them to Postgres), and transactions run there too.
  const FP = mod.Firestore?.prototype;
  const storeDesc = FP ? Object.getOwnPropertyDescriptor(FP, "_store") : undefined;
  if (FP && storeDesc?.get && !(storeDesc.get as any)[COMPAT]) {
    const getStore = storeDesc.get;
    const routedStores = new WeakSet<object>();
    const get = function (this: any) {
      const store = getStore.call(this);
      if (store && typeof store.commit === "function" && !routedStores.has(store)) {
        routedStores.add(store);
        const commit = store.commit;
        const db = this;
        Object.defineProperty(store, "commit", {
          configurable: true,
          writable: true,
          value: function (this: any, ops: any[], ...rest: any[]) {
            if (routesToFirestore(db) && rest.length === 0) return commitOpsOnFirestore(db.databaseId, ops);
            return commit.call(this, ops, ...rest);
          },
        });
      }
      return store;
    };
    (get as any)[COMPAT] = true;
    Object.defineProperty(FP, "_store", { ...storeDesc, get });
  }
  const runTx = FP?.runTransaction;
  if (typeof runTx === "function" && !runTx[COMPAT]) {
    const wrapped = function (this: any, fn: any, opts?: any) {
      if (routesToFirestore(this)) return opts === undefined ? realDbFor(this.databaseId).runTransaction(fn) : realDbFor(this.databaseId).runTransaction(fn, opts);
      return runTx.call(this, fn, opts);
    };
    (wrapped as any)[COMPAT] = true;
    Object.defineProperty(FP, "runTransaction", { value: wrapped, writable: true, configurable: true });
  }
  const ref = mod.DocumentReference?.prototype;
  wrapMethod(ref, "set", setLike(false));
  wrapMethod(ref, "update", updateLike(false));
  wrapMethod(ref, "create", createLike(false));
  wrapMethod(ref, "delete", (self, args) => args.map((a) => data(self, a)));
  wrapMethod(mod.CollectionReference?.prototype, "add", createLike(false));

  const q = mod.Query?.prototype;
  wrapMethod(q, "where", (self, args) => {
    if (args.length === 1) return [toTargetFilter(args[0], tFor(self))];
    return [field(args[0]), args[1], data(self, args[2])];
  });
  wrapMethod(q, "orderBy", (_self, args) => [field(args[0]), ...args.slice(1)]);
  wrapMethod(q, "select", (_self, args) => args.map(field));
  for (const m of ["startAt", "startAfter", "endAt", "endBefore"]) {
    wrapMethod(q, m, (self, args) => args.map((a) => (a && typeof a.data === "function" && a.ref ? a : data(self, a))));
  }
  wrapMethod(q, "aggregate", (_self, args) => {
    const spec = args[0] ?? {};
    const out: Record<string, any> = {};
    for (const k of Object.keys(spec)) out[k] = toTargetAggregateField(spec[k], mod);
    return [out, ...args.slice(1)];
  });
  wrapMethod(mod.DocumentSnapshot?.prototype, "get", (_self, args) => [field(args[0])]);
}
