// Basic document CRUD: set, get, add, create, update, delete, set merge, mergeFields.
import type { Scenario } from "../lib/types";

export const scenarios: Scenario[] = [
  {
    id: "crud_set_get",
    group: "crud",
    async run({ col, rec, attempt }) {
      const ref = col().doc("a");
      await attempt("set", () => ref.set({ name: "Alice", age: 30, tags: ["x", "y"], nested: { k: 1 } }));
      rec("get", await ref.get());
      await attempt("set overwrite", () => ref.set({ only: true }));
      rec("after overwrite", await ref.get());
      rec("missing doc", await col().doc("nope").get());
      rec("ref fields", { id: ref.id, path: ref.path, parentId: ref.parent.id, parentPath: ref.parent.path });
    },
  },
  {
    id: "crud_add_autoid",
    group: "crud",
    async run({ col, rec }) {
      const ref = await col().add({ v: 1 });
      rec("auto id shape", { len: ref.id.length, alnum: /^[A-Za-z0-9]{20}$/.test(ref.id) });
      const snap = await ref.get();
      rec("data", snap.data());
      const ref2 = col().doc();
      rec("doc() id shape", { len: ref2.id.length, alnum: /^[A-Za-z0-9]{20}$/.test(ref2.id) });
      rec("distinct", ref.id !== ref2.id);
    },
  },
  {
    id: "crud_create_conflict",
    group: "crud",
    async run({ col, rec, attempt }) {
      const ref = col().doc("c1");
      await attempt("create first", () => ref.create({ n: 1 }));
      await attempt("create again", () => ref.create({ n: 2 }));
      rec("data stays first", await ref.get());
    },
  },
  {
    id: "crud_update",
    group: "crud",
    async run({ col, rec, attempt, fs }) {
      const ref = col().doc("u1");
      await ref.set({ a: 1, m: { x: 1, y: { deep: 1 } }, keep: "k" });
      await attempt("update top level", () => ref.update({ a: 2, b: "new" }));
      await attempt("update dotted", () => ref.update({ "m.x": 10, "m.y.deep": 20, "m.z": "added" }));
      rec("after dotted", await ref.get());
      await attempt("update replaces map", () => ref.update({ m: { only: 1 } }));
      rec("after map replace", await ref.get());
      await attempt("update varargs", () => (ref.update as any)("a", 3, "c", 4));
      await attempt("update FieldPath with dot in name", () => ref.update(new fs.FieldPath("we.ird", "k"), 5));
      rec("after fieldpath", await ref.get());
      await attempt("update through non-map", () => ref.update({ "keep.sub": 1 }));
      rec("after through non-map", await ref.get());
      await attempt("update missing doc", () => col().doc("missing").update({ a: 1 }));
      rec("missing still missing", (await col().doc("missing").get()).exists);
    },
  },
  {
    id: "crud_delete",
    group: "crud",
    async run({ col, rec, attempt }) {
      const ref = col().doc("d1");
      await ref.set({ a: 1 });
      await attempt("delete", () => ref.delete());
      rec("after delete", await ref.get());
      await attempt("delete missing (no-op)", () => col().doc("never").delete());
      await attempt("delete with exists precondition on missing", () => col().doc("never").delete({ exists: true }));
      await ref.set({ again: true });
      rec("recreate after delete", await ref.get());
    },
  },
  {
    id: "crud_set_merge",
    group: "crud",
    async run({ col, rec, attempt }) {
      const ref = col().doc("m1");
      await ref.set({ a: 1, m: { x: 1, y: 2 }, arr: [1, 2] });
      await attempt("merge", () => ref.set({ b: 2, m: { y: 20, z: 30 }, arr: [9] }, { merge: true }));
      rec("after merge", await ref.get());
      await attempt("merge on missing doc creates", () => col().doc("m2").set({ n: { d: 1 } }, { merge: true }));
      rec("m2", await col().doc("m2").get());
      await attempt("merge empty map", () => ref.set({ m: {} }, { merge: true }));
      rec("after empty map merge", await ref.get());
    },
  },
  {
    id: "crud_set_mergeFields",
    group: "crud",
    async run({ col, rec, attempt, fs }) {
      const ref = col().doc("mf");
      await ref.set({ a: 1, b: 1, m: { x: 1, y: 1 } });
      await attempt("mergeFields subset", () =>
        ref.set({ a: 2, b: 2, m: { x: 2, y: 2 } }, { mergeFields: ["a", "m.x"] })
      );
      rec("after", await ref.get());
      await attempt("mergeFields with FieldPath", () =>
        ref.set({ m: { y: 3 } }, { mergeFields: [new fs.FieldPath("m", "y")] })
      );
      rec("after fieldpath", await ref.get());
      await attempt("mergeFields field not in data", () => ref.set({ a: 5 }, { mergeFields: ["zzz"] }));
      rec("after bad mergeFields", await ref.get());
    },
  },
  {
    id: "crud_subcollections_and_listing",
    group: "crud",
    async run({ col, rec, attempt }) {
      const parent = col().doc("p1");
      await parent.set({ name: "parent" });
      await parent.collection("kids").doc("k1").set({ n: 1 });
      await parent.collection("kids").doc("k2").set({ n: 2 });
      await parent.collection("pets").doc("x").set({ n: 3 });
      // Document with a subcollection but no fields of its own (a "missing" parent).
      await col().doc("ghost").collection("kids").doc("g1").set({ n: 4 });
      rec("kids", await parent.collection("kids").get());
      rec("ghost parent exists", (await col().doc("ghost").get()).exists);
      const cols = await parent.listCollections();
      rec("listCollections", cols.map((c) => c.id).sort());
      const docs = await col().listDocuments();
      rec("listDocuments (includes missing parents)", docs.map((d) => d.id).sort());
      rec("deep path", { path: parent.collection("kids").doc("k1").path, parent: parent.collection("kids").doc("k1").parent.parent?.path });
      await attempt("deleting parent does not delete children", () => parent.delete());
      rec("kids after parent delete", await parent.collection("kids").get());
    },
  },
  {
    id: "crud_unicode_ids",
    group: "crud",
    async run({ col, rec }) {
      const ids = ["日本語", "emoji-😀", "with space", "ünïcödé", "UPPER", "lower", "_under", "123", "a-b.c", "~tilde"];
      await Promise.all(ids.map((id) => col().doc(id).set({ id })));
      for (const id of ids) rec(`get ${id}`, await col().doc(id).get());
      rec("listing order", (await col().get()).docs.map((d) => d.id));
    },
  },
  {
    id: "crud_getAll",
    group: "crud",
    async run({ col, rec, attempt, db, fs }) {
      await col().doc("g1").set({ n: 1, m: { a: 1, b: 2 } });
      await col().doc("g2").set({ n: 2, m: { a: 3, b: 4 } });
      const refs = [col().doc("g2"), col().doc("missing"), col().doc("g1")];
      await attempt("getAll order + missing", () => db.getAll(...refs));
      await attempt("getAll duplicates", () => db.getAll(col().doc("g1"), col().doc("g1")));
      await attempt("getAll fieldMask", () =>
        db.getAll(col().doc("g1"), col().doc("g2"), { fieldMask: ["m.a", new fs.FieldPath("n")] })
      );
      await attempt("getAll empty", () => (db.getAll as any)());
    },
  },
];
