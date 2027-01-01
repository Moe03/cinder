// Indexes that Firestore gives for free and cinder must create explicitly.
//
// Firestore keeps an automatic single-field index (asc, desc, array-contains) on every field, so
// firestore.indexes.json only lists composites. In cinder, equality on any field is served by the
// GIN index on data (jsonb_path_ops), but a GIN index cannot return rows in order, its posting lists
// for common values (`enabled == true`) are huge, and it needs a recheck per row. So every hot
// (collection, field) that you order by, range over, or filter by equality on a large collection should get
// a btree expression index. Pass them as `extraIndexes` to planDocstoreIndexes / ensureDocstoreIndexes,
// in the same Firestore index format (planCompositeIndexes turns each into
// `(parent, docstore_key(field), doc_id) where coll_id = ... and not deleted`).
//
//   import { singleFieldIndex as one, ensureDocstoreIndexes } from "@cinderdb/core";
//   const extraIndexes = [one("posts", "createdAt", "DESCENDING"), one("users", "email")];
//   await ensureDocstoreIndexes(pool, readFileSync("firestore.indexes.json", "utf8"), { extraIndexes });
//
// Mirrors (all directions flipped) and duplicates of firestore.indexes.json entries are removed by
// planCompositeIndexes, so listing an index twice is harmless.

import type { FirestoreIndex } from "./schema";

export type IndexOrder = "ASCENDING" | "DESCENDING";

/** A single-field index on one collection (queries under one parent), ordered by `fieldPath` then document id. */
export function singleFieldIndex(collectionGroup: string, fieldPath: string, order: IndexOrder = "ASCENDING"): FirestoreIndex {
  return { collectionGroup, queryScope: "COLLECTION", fields: [{ fieldPath, order }, { fieldPath: "__name__", order }] };
}

/** A collection-group index (queries across every parent) on one or more fields. */
export function collectionGroupIndex(collectionGroup: string, ...fields: [string, IndexOrder][]): FirestoreIndex {
  if (!fields.length) throw new Error("collectionGroupIndex: at least one field is required");
  const last = fields[fields.length - 1]![1];
  return {
    collectionGroup,
    queryScope: "COLLECTION_GROUP",
    fields: [...fields.map(([fieldPath, order]) => ({ fieldPath, order })), { fieldPath: "__name__", order: last }],
  };
}
