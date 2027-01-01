// WriteBatch: atomic multi-doc writes, all-or-nothing on failure.
import type { Scenario } from "../lib/types";

export const scenarios: Scenario[] = [
  {
    id: "batch_basic",
    group: "batches",
    async run({ col, rec, attempt, db, fs }) {
      const c = col();
      await c.doc("upd").set({ n: 1 });
      await c.doc("del").set({ n: 1 });
      const b = db.batch();
      b.set(c.doc("s1"), { a: 1 });
      b.set(c.doc("s2"), { m: { x: 1 } }, { merge: true });
      b.update(c.doc("upd"), { n: fs.FieldValue.increment(5), "m.k": "v" });
      b.delete(c.doc("del"));
      b.create(c.doc("cr"), { created: true });
      await attempt("commit", async () => (await b.commit()).length);
      rec("state", await c.get());
      await attempt("empty batch commit", async () => (await db.batch().commit()).length);
    },
  },
  {
    id: "batch_atomic_failure",
    group: "batches",
    async run({ col, rec, attempt, db }) {
      const c = col();
      await c.doc("exists").set({ n: 1 });
      const b = db.batch();
      b.set(c.doc("new1"), { a: 1 });
      b.set(c.doc("new1b"), { b: 1 });
      b.create(c.doc("exists"), { conflict: true });
      await attempt("commit with create conflict", () => b.commit());
      rec("state after failed batch", await c.get());
      const b2 = db.batch();
      b2.set(c.doc("new2"), { a: 1 });
      b2.update(c.doc("missing"), { a: 1 });
      await attempt("commit with update on missing", () => b2.commit());
      rec("state after second failed batch", await c.get());
    },
  },
  {
    id: "batch_same_doc_twice",
    group: "batches",
    async run({ col, rec, attempt, db, fs }) {
      const c = col();
      const b = db.batch();
      b.set(c.doc("x"), { a: 1, b: 1 });
      b.update(c.doc("x"), { b: 2, n: fs.FieldValue.increment(1) });
      b.set(c.doc("x"), { c: 3 }, { merge: true });
      await attempt("commit", async () => (await b.commit()).length);
      rec("x", await c.doc("x").get());
      const b2 = db.batch();
      b2.set(c.doc("y"), { a: 1 });
      b2.delete(c.doc("y"));
      await attempt("set then delete", async () => (await b2.commit()).length);
      rec("y", await c.doc("y").get());
    },
  },
  {
    id: "batch_large",
    group: "batches",
    timeoutMs: 45000,
    async run({ col, rec, attempt, db }) {
      const c = col();
      const b = db.batch();
      for (let i = 0; i < 500; i++) b.set(c.doc(`d${String(i).padStart(3, "0")}`), { i });
      await attempt("500 writes", async () => (await b.commit()).length);
      rec("count", await c.count().get());
      rec("last", await c.doc("d499").get());
    },
  },
];
