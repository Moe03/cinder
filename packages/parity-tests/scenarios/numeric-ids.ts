// Numeric document ids (`__id7__`): what is accepted, and their order before every string id, by number.
import type { Scenario } from "../lib/types";

const IDS = ["__id7__", "__id-7__", "__id10__", "__id1__", "__id9223372036854775807__", "__id-9223372036854775808__", "A", "a", "0", "\u0001", "\u0001\u0001x", "\u0002", "_", "__id7", "é", "\u{1F600}"];

export const scenarios: Scenario[] = [
  {
    id: "nid_accepted",
    group: "numeric-ids",
    async run({ col, attempt, rec }) {
      const c = col();
      const all = [...IDS, "__id0__", "__id007__", "__id-0__", "__id+7__", "__id9223372036854775808__", "__id1.5__", "__id 7__", "__id__", "__idx__", "__ID7__", "__foo__", "__id7_"];
      for (const id of all) await attempt(`set ${JSON.stringify(id)}`, () => c.doc(id).set({ id }));
      await attempt("create", () => c.doc("__id7__").create({ a: 1 }));
      await attempt("update", () => c.doc("__id7__").update({ b: 2 }));
      rec("get", await c.doc("__id7__").get());
      await attempt("delete", () => c.doc("__id10__").delete());
      rec("deleted", await c.doc("__id10__").get());
      await attempt("in a path", () => c.doc("__id7__").collection("s").doc("__id2__").set({ a: 1 }));
      await attempt("collection id", () => c.doc("x").collection("__id2__").doc("a").set({ a: 1 }));
      await attempt("field name", () => c.doc("x").set({ __id2__: 1 }));
    },
  },
  {
    id: "nid_order_and_ranges",
    group: "numeric-ids",
    async run({ col, rec, attempt, fs }) {
      const c = col();
      await Promise.all(IDS.map((id) => c.doc(id).set({ id, k: 1, ref: c.doc(id) })));
      const N = fs.FieldPath.documentId();
      const ids = (q: any) => q.get().then((s: any) => s.docs.map((d: any) => d.id));
      rec("unordered", await ids(c));
      rec("by a tie", await ids(c.orderBy("k")));
      rec("by a tie, desc", await ids(c.orderBy("k", "desc")));
      rec("by reference value", await ids(c.orderBy("ref")));
      for (const id of [...IDS, "__id8__", "__id-1__"]) {
        for (const op of ["==", "<", "<=", ">", ">=", "!="] as const) await attempt(`name ${op} ${JSON.stringify(id)}`, () => ids(c.where(N, op, id)));
        await attempt(`ref < ${JSON.stringify(id)}`, () => ids(c.where("ref", "<", c.doc(id))));
        await attempt(`ref == ${JSON.stringify(id)}`, () => ids(c.where("ref", "==", c.doc(id))));
        await attempt(`start at ${JSON.stringify(id)}`, () => ids(c.orderBy(N).startAt(id).limit(3)));
        await attempt(`start after ${JSON.stringify(id)}`, () => ids(c.orderBy(N).startAfter(id).limit(3)));
        await attempt(`end before ${JSON.stringify(id)}`, () => ids(c.orderBy(N).endBefore(id)));
      }
      rec("in", await ids(c.where(N, "in", ["a", "__id10__", "__id-7__"])));
      rec("not-in", await ids(c.where(N, "not-in", ["a", "__id10__", "__id-7__"])));
      const pages: string[][] = [];
      let q: any = c.orderBy("k").limit(5);
      for (;;) {
        const s = await q.get();
        if (!s.size) break;
        pages.push(s.docs.map((d: any) => d.id));
        q = c.orderBy("k").limit(5).startAfter(s.docs[s.size - 1]);
      }
      rec("pages by snapshot", pages);
      rec("listDocuments", (await c.listDocuments()).map((d) => d.id));
    },
  },
  {
    id: "nid_collection_group",
    group: "numeric-ids",
    async run({ db, col, id, rec }) {
      const g = id("sub");
      const parents = ["__id5__", "__id40__", "__id-1__", "A", "__id5"];
      const paths = parents.flatMap((p) => ["x", "__id3__", "__id20__", "B"].map((d) => col().doc(p).collection(g).doc(d)));
      await Promise.all(paths.map((r) => r.set({ k: 1, id: r.id })));
      const list = (q: any) => q.get().then((s: any) => s.docs.map((d: any) => d.ref.path));
      const group = db.collectionGroup(g);
      rec("all", await list(group));
      rec("by a tie", await list(group.orderBy("k").limit(7)));
      const cur = await col().doc("__id5__").collection(g).doc("__id20__").get();
      rec("after a numeric id", await list(group.orderBy("k").startAfter(cur).limit(6)));
      rec("before a numeric id", await list(group.orderBy("k").endBefore(cur)));
      rec("equality", await list(group.where("id", "==", "__id3__")));
      rec("under one parent", await list(col().doc("__id40__").collection(g)));
      rec("listCollections", (await col().doc("__id40__").listCollections()).map((c) => c.id));
    },
  },
  {
    id: "nid_listen",
    group: "numeric-ids",
    realtime: true,
    async run({ col, rec, listen }) {
      const c = col();
      await Promise.all(["__id10__", "a"].map((id) => c.doc(id).set({ k: 1 })));
      const l = listen(c.orderBy("k").limit(3));
      const one = listen(c.doc("__id7__"));
      rec("first", await l.next());
      rec("doc first", await one.next());
      await c.doc("__id7__").set({ k: 1 });
      rec("added in front", await l.next());
      rec("doc created", await one.next());
      await c.doc("__id-2__").set({ k: 1 });
      rec("pushes the last one out", await l.next());
      await c.doc("__id7__").delete();
      rec("removed, refilled", await l.next());
      rec("doc deleted", await one.next());
    },
  },
  {
    id: "nid_recursive_delete",
    group: "numeric-ids",
    async run({ db, col, rec }) {
      const c = col();
      await Promise.all(["__id7__", "__id70__", "a"].flatMap((id) => [c.doc(id).set({ a: 1 }), c.doc(id).collection("s").doc("__id1__").set({ a: 1 }), c.doc(id).collection("s").doc("b").set({ a: 1 })]));
      await db.recursiveDelete(c.doc("__id7__"));
      rec("left", (await c.get()).docs.map((d) => d.id));
      rec("below the deleted one", (await c.doc("__id7__").collection("s").get()).size);
      rec("below its neighbour", (await c.doc("__id70__").collection("s").get()).docs.map((d) => d.id));
      await db.recursiveDelete(c);
      rec("all gone", (await c.get()).size);
      rec("subcollections gone", (await c.doc("__id70__").collection("s").get()).size);
    },
  },
];
