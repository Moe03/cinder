// Field transforms: increment, arrayUnion, arrayRemove, serverTimestamp, delete.
import type { Scenario } from "../lib/types";

export const scenarios: Scenario[] = [
  {
    id: "fv_increment",
    group: "transforms",
    async run({ col, rec, attempt, fs }) {
      const { FieldValue } = fs;
      const ref = col().doc("i");
      await ref.set({ n: 1, f: 1.5, s: "str", m: { c: 1 } });
      await attempt("inc int", () => ref.update({ n: FieldValue.increment(2) }));
      await attempt("inc float", () => ref.update({ f: FieldValue.increment(0.25) }));
      await attempt("inc negative", () => ref.update({ n: FieldValue.increment(-10) }));
      await attempt("inc missing field", () => ref.update({ fresh: FieldValue.increment(5) }));
      await attempt("inc non-number field", () => ref.update({ s: FieldValue.increment(1) }));
      await attempt("inc nested dotted", () => ref.update({ "m.c": FieldValue.increment(1), "m.new": FieldValue.increment(3) }));
      rec("after", await ref.get());
      await attempt("inc via set merge", () => ref.set({ n: FieldValue.increment(100), m: { c: FieldValue.increment(1) } }, { merge: true }));
      await attempt("inc via set (no merge) on fresh doc", () => col().doc("j").set({ n: FieldValue.increment(7) }));
      rec("after set", await ref.get());
      rec("j", await col().doc("j").get());
      const par = col().doc("par");
      await par.set({ n: 0 });
      await Promise.all(Array.from({ length: 20 }, () => par.update({ n: FieldValue.increment(1) })));
      rec("20 concurrent increments", (await par.get()).get("n"));
    },
  },
  {
    id: "fv_arrays",
    group: "transforms",
    async run({ col, rec, attempt, fs }) {
      const { FieldValue } = fs;
      const ref = col().doc("a");
      await ref.set({ arr: [1, 2, 2, "x", { k: 1 }], s: "not array" });
      await attempt("arrayUnion new + existing", () => ref.update({ arr: FieldValue.arrayUnion(2, 3, "x", { k: 1 }, { k: 2 }) }));
      rec("after union", await ref.get());
      await attempt("arrayRemove (all copies)", () => ref.update({ arr: FieldValue.arrayRemove(2, { k: 1 }, "nope") }));
      rec("after remove", await ref.get());
      await attempt("arrayUnion on missing field", () => ref.update({ fresh: FieldValue.arrayUnion("a", "a", "b") }));
      await attempt("arrayRemove on missing field", () => ref.update({ fresh2: FieldValue.arrayRemove("a") }));
      await attempt("arrayUnion on non-array", () => ref.update({ s: FieldValue.arrayUnion("z") }));
      await attempt("arrayUnion in set merge", () => ref.set({ arr: FieldValue.arrayUnion(99) }, { merge: true }));
      await attempt("arrayUnion with nested array (invalid)", () => ref.update({ arr: FieldValue.arrayUnion([1]) }));
      rec("final", await ref.get());
    },
  },
  {
    id: "fv_serverTimestamp",
    group: "transforms",
    async run({ col, rec, attempt, fs }) {
      const { FieldValue } = fs;
      const ref = col().doc("t");
      await attempt("set with serverTimestamp", () => ref.set({ at: FieldValue.serverTimestamp(), m: { at: FieldValue.serverTimestamp() } }));
      const s = await ref.get();
      rec("doc", s);
      rec("is Timestamp", typeof s.get("at")?.toMillis === "function");
      rec("nested equals top", s.get("at")?.isEqual?.(s.get("m.at")));
      await attempt("update serverTimestamp", () => ref.update({ later: FieldValue.serverTimestamp() }));
      rec("after update", await ref.get());
      await attempt("serverTimestamp inside array (invalid)", () => ref.set({ arr: [FieldValue.serverTimestamp()] }));
    },
  },
  {
    id: "fv_delete",
    group: "transforms",
    async run({ col, rec, attempt, fs }) {
      const { FieldValue } = fs;
      const ref = col().doc("d");
      await ref.set({ a: 1, b: 2, m: { x: 1, y: 2 } });
      await attempt("update delete", () => ref.update({ a: FieldValue.delete(), "m.x": FieldValue.delete() }));
      rec("after update delete", await ref.get());
      await attempt("set merge delete", () => ref.set({ b: FieldValue.delete(), m: { y: FieldValue.delete() } }, { merge: true }));
      rec("after merge delete", await ref.get());
      await attempt("set (no merge) delete is invalid", () => ref.set({ z: FieldValue.delete() }));
      await attempt("delete missing field", () => ref.update({ never: FieldValue.delete() }));
      await attempt("delete inside array (invalid)", () => ref.update({ arr: [FieldValue.delete()] }));
      rec("final", await ref.get());
    },
  },
  {
    id: "fv_mixed_in_one_write",
    group: "transforms",
    async run({ col, rec, attempt, fs }) {
      const { FieldValue } = fs;
      const ref = col().doc("x");
      await ref.set({ n: 1, tags: ["a"], gone: true });
      await attempt("all transforms in one update", () =>
        ref.update({
          n: FieldValue.increment(1),
          tags: FieldValue.arrayUnion("b"),
          gone: FieldValue.delete(),
          at: FieldValue.serverTimestamp(),
          plain: "v",
        })
      );
      rec("after", await ref.get());
      await attempt("same field twice via varargs (invalid)", () =>
        (ref.update as any)("n", FieldValue.increment(1), "n", FieldValue.increment(2))
      );
      await attempt("transform and parent path conflict (invalid)", () => ref.update({ m: { a: 1 }, "m.a": 2 }));
    },
  },
];
