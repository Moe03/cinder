// onSnapshot: doc and query listeners, added / modified / removed sequences, limit windows.
// Server-side onSnapshot (admin listeners).
// Each write is awaited and followed by next(), so every write yields exactly one snapshot.
import type { Scenario } from "../lib/types";

export const scenarios: Scenario[] = [
  {
    id: "rt_doc_listener",
    group: "realtime",
    realtime: true,
    async run({ col, rec, listen, fs }) {
      const ref = col().doc("d");
      const l = listen(ref);
      rec("initial (missing)", await l.next());
      await ref.set({ n: 1 });
      rec("after create", await l.next());
      await ref.update({ n: fs.FieldValue.increment(1), m: { a: 1 } });
      rec("after update", await l.next());
      await ref.set({ n: 2, m: { a: 1 } }, { merge: true });
      rec("no-op write (expect no event)", await l.next(800));
      await ref.delete();
      rec("after delete", await l.next());
      await ref.set({ back: true });
      rec("after recreate", await l.next());
      l.stop();
      await ref.set({ after: "stop" });
      rec("after stop (no event)", await l.drain(500));
    },
  },
  {
    id: "rt_query_listener",
    group: "realtime",
    realtime: true,
    async run({ col, rec, listen }) {
      const c = col();
      await c.doc("a").set({ city: "Cairo", n: 1 });
      await c.doc("b").set({ city: "Dubai", n: 2 });
      const l = listen(c.where("city", "==", "Cairo"));
      rec("initial", await l.next());
      await c.doc("c").set({ city: "Cairo", n: 3 });
      rec("added", await l.next());
      await c.doc("a").update({ n: 10 });
      rec("modified", await l.next());
      await c.doc("b").update({ city: "Cairo" });
      rec("moved into query", await l.next());
      await c.doc("c").update({ city: "Riyadh" });
      rec("moved out of query (removed)", await l.next());
      await c.doc("a").delete();
      rec("deleted (removed)", await l.next());
      await c.doc("zz").set({ city: "Doha" });
      rec("unrelated write (no event)", await l.next(800));
    },
  },
  {
    id: "rt_query_ordered_limit",
    group: "realtime",
    realtime: true,
    async run({ col, rec, listen }) {
      const c = col();
      await Promise.all([1, 3, 5, 7].map((n) => c.doc(`n${n}`).set({ n })));
      const l = listen(c.orderBy("n", "desc").limit(3));
      rec("initial top 3", await l.next());
      await c.doc("n6").set({ n: 6 });
      rec("insert into window pushes one out", await l.next());
      await c.doc("n0").set({ n: 0 });
      rec("insert below window (no event)", await l.next(800));
      await c.doc("n3").update({ n: 8 });
      rec("reorder: n3 jumps to top", await l.next());
      await c.doc("n7").delete();
      rec("delete from window pulls next in", await l.next());
      await c.doc("n6").update({ n: 4 });
      rec("move within window", await l.next());
    },
  },
  {
    id: "rt_collection_listener_bulk",
    group: "realtime",
    realtime: true,
    async run({ col, rec, listen, db }) {
      const c = col();
      const l = listen(c);
      rec("initial empty", await l.next());
      const b = db.batch();
      for (let i = 0; i < 5; i++) b.set(c.doc(`b${i}`), { i });
      await b.commit();
      rec("batch arrives as one snapshot", await l.next());
      const b2 = db.batch();
      b2.delete(c.doc("b0"));
      b2.update(c.doc("b1"), { i: 100 });
      b2.set(c.doc("b9"), { i: 9 });
      await b2.commit();
      rec("mixed batch", await l.next());
    },
  },
  {
    id: "rt_listener_error_and_multi",
    group: "realtime",
    realtime: true,
    async run({ col, rec, listen }) {
      const c = col();
      await c.doc("x").set({ n: 1 });
      const l1 = listen(c.doc("x"));
      const l2 = listen(c.doc("x"));
      rec("l1 initial", await l1.next());
      rec("l2 initial", await l2.next());
      await c.doc("x").update({ n: 2 });
      rec("l1 update", await l1.next());
      rec("l2 update", await l2.next());
      l1.stop();
      await c.doc("x").update({ n: 3 });
      rec("l2 still live", await l2.next());
      rec("l1 silent", await l1.drain(400));
    },
  },
];
