// `instanceof` across the two SDKs.
//
// The switch exports the REAL firebase-admin classes, but in `postgres` mode the values come from the
// @cinderdb/admin facade (its Timestamp, GeoPoint, DocumentReference, snapshots, ...). Without help,
// `snap.get("createdAt") instanceof Timestamp` is false there. `linkInstances()` gives each real class a
// `Symbol.hasInstance` that also accepts instances of the facade class of the same name, so app code
// sees one set of classes whichever backend served the value.
//
// Value classes (Timestamp, GeoPoint, VectorValue) are linked both ways: the facade classes also accept
// real instances, which the facade already encodes by their public fields. Classes bound to a database
// (references, queries, snapshots, Firestore) are linked one way only, so the facade never mistakes a
// real reference for one of its own.
//
// Subclasses keep the ordinary semantics; only the linked class itself widens. The switch's own
// conversion code uses `isExactInstance()`, which ignores the links, to decide what must be converted.
//
// Nothing here runs in `firestore` mode: the facade, and so this module's effect, is loaded only when a
// database is switched.

const ordinary = Function.prototype[Symbol.hasInstance];

/** `v instanceof C` with ordinary prototype-chain semantics, ignoring any linked classes. */
export function isExactInstance(v: unknown, C: unknown): boolean {
  return typeof C === "function" && ordinary.call(C, v);
}

const LINKED = Symbol.for("cinder-switch.linked-classes");

/** Make `x instanceof target` also true for instances of `other`. Idempotent. */
export function acceptInstancesOf(target: any, other: any): void {
  if (typeof target !== "function" || typeof other !== "function" || target === other) return;
  let linked: Set<Function> | undefined = Object.prototype.hasOwnProperty.call(target, LINKED) ? target[LINKED] : undefined;
  if (!linked) {
    const set = new Set<Function>();
    linked = set;
    const previous: (this: any, v: unknown) => boolean = target[Symbol.hasInstance] ?? ordinary;
    Object.defineProperty(target, LINKED, { value: set });
    Object.defineProperty(target, Symbol.hasInstance, {
      configurable: true,
      value: function (this: any, v: unknown): boolean {
        if (previous.call(this, v)) return true;
        if (this !== target) return false;
        for (const C of set) if (ordinary.call(C, v)) return true;
        return false;
      },
    });
  }
  linked.add(other);
}

/** Linked both ways: plain values with the same public fields in both SDKs. */
export const VALUE_CLASSES = ["Timestamp", "GeoPoint", "VectorValue"] as const;

/** Linked one way (real accepts facade): objects bound to one database. */
export const BOUND_CLASSES = [
  "Firestore",
  "DocumentReference",
  "CollectionReference",
  "CollectionGroup",
  "Query",
  "DocumentSnapshot",
  "QueryDocumentSnapshot",
  "QuerySnapshot",
  "AggregateQuery",
  "AggregateQuerySnapshot",
  "WriteBatch",
  "WriteResult",
  "Transaction",
  "BulkWriter",
] as const;

/** Link the classes of the real firebase-admin Firestore module and a facade module. Idempotent. */
export function linkInstances(real: any, facade: any): void {
  if (!real || !facade || real === facade) return;
  for (const name of VALUE_CLASSES) {
    acceptInstancesOf(real[name], facade[name]);
    acceptInstancesOf(facade[name], real[name]);
  }
  for (const name of BOUND_CLASSES) acceptInstancesOf(real[name], facade[name]);
}
