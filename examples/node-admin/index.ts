// A tour of @cinderdb/admin: the same calls you would make with firebase-admin/firestore,
// stored in PostgreSQL.
//
//   CINDER_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cinder bun index.ts

import {
  FieldValue,
  Filter,
  closeDocstore,
  closeRealtime,
  ensureSchema,
  getFirestore,
} from "@cinderdb/admin";

// The older name DOCSTORE_DATABASE_URL is still read as a fallback.
if (!process.env.CINDER_DATABASE_URL && !process.env.DOCSTORE_DATABASE_URL) {
  console.error("Set CINDER_DATABASE_URL to a PostgreSQL connection string (see README.md).");
  process.exit(1);
}

const db = getFirestore();

// Creates the docstore table, its indexes and SQL helpers. Safe to run on every start.
await ensureSchema(db);

// Start from an empty collection, so every run prints the same thing.
await db.recursiveDelete(db.collection("tasks"));

// 1. A live listener on a query. The first callback is the current state, later ones are changes.
let resolveSeen: () => void;
const seenThree = new Promise<void>((r) => (resolveSeen = r));
const unsubscribe = db
  .collection("tasks")
  .where("done", "==", false)
  .onSnapshot((snap) => {
    const changes = snap.docChanges().map((c) => `${c.type} ${c.doc.id}`);
    console.log(`[listener] ${snap.size} open task(s)`, changes.length ? changes.join(", ") : "");
    if (snap.size === 3) resolveSeen();
  });

// 2. Writes: set, add, update with a transform, batched writes.
const tasks = db.collection("tasks");
await tasks.doc("write-docs").set({ title: "Write the docs", done: false, priority: 2, votes: 0 });
const added = await tasks.add({ title: "Ship 0.1", done: false, priority: 1, votes: 0 });
await tasks.doc("write-docs").update({ votes: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });

const batch = db.batch();
batch.set(tasks.doc("try-the-example"), { title: "Try the example", done: false, priority: 3, votes: 0 });
batch.set(tasks.doc("old-task"), { title: "Something already done", done: true, priority: 9, votes: 5 });
await batch.commit();

await seenThree;

// 3. Queries: filters, OR, ordering, limits, count.
const top = await tasks.where("done", "==", false).orderBy("priority").limit(2).get();
console.log("top two:", top.docs.map((d) => d.get("title")));

const either = await tasks.where(Filter.or(Filter.where("priority", "==", 1), Filter.where("votes", ">=", 5))).get();
console.log("priority 1 or 5+ votes:", either.docs.map((d) => d.id).sort());

const open = await tasks.where("done", "==", false).count().get();
console.log("open count:", open.data().count);

// 4. A transaction: read, then write, retried on conflict.
await db.runTransaction(async (tx) => {
  const ref = tasks.doc(added.id);
  const snap = await tx.get(ref);
  tx.update(ref, { done: true, votes: (snap.get("votes") ?? 0) + 1 });
});

const after = await tasks.doc(added.id).get();
console.log("after transaction:", after.data());

// Let the listener print the change from the transaction, then shut down cleanly.
await new Promise((r) => setTimeout(r, 500));
unsubscribe();
await closeRealtime();
await closeDocstore();
