// Integers beyond 2^53: exact through a client with useBigInt, rounded for one without, compared exactly by queries.
import type { Scenario } from "../lib/types";

const M = 2n ** 53n;
const MAX = 2n ** 63n - 1n;
const MIN = -(2n ** 63n);

/** Integers and doubles around every edge. Doubles are whole only past 2^53, where the two kinds stay apart. */
const VALUES: Record<string, bigint | number> = {
  min: MIN, min1: MIN + 1n, neg: -M - 1n, negM: -M, zero: 0n, one: 1n, half: 1.5, safe: M - 1n,
  m: M, m1: M + 1n, m2: M + 2n, dm: 2 ** 53, dm2: 2 ** 53 + 2, p60: 2n ** 60n, d60: 2 ** 60, max1: MAX - 1n, max: MAX,
  d63: 2 ** 63, dn63: -(2 ** 63), dbig: 1e300,
};

export const scenarios: Scenario[] = [
  {
    id: "int64_round_trip",
    group: "int64",
    async run({ db, exact, id, rec, attempt }) {
      const c = exact.collection(id("n"));
      await Promise.all(Object.entries(VALUES).map(([k, v]) => c.doc(k).set({ v, nested: { l: [v, { v }] } })));
      rec("useBigInt", await c.get());
      rec("numbers", await db.collection(id("n")).get());
      // firebase-admin wraps these around without an error (2^63 is stored as -2^63); Cinder refuses them.
      await attempt("past int64 max [emulator-quirk]", () => c.doc("bad").set({ v: MAX + 1n }));
      await attempt("past int64 min [emulator-quirk]", () => c.doc("bad").set({ v: MIN - 1n }));
      // A number outside the safe range is written as a double.
      await db.collection(id("n")).doc("js").set({ v: 2 ** 53, w: -(2 ** 60) });
      rec("number written, read exactly", await c.doc("js").get());
      const d = await c.doc("m1").get();
      await c.doc("copy").set(d.data()!);
      rec("copied", await c.doc("copy").get());
    },
  },
  {
    id: "int64_queries",
    group: "int64",
    async run({ exact, id, rec }) {
      const c = exact.collection(id("n"));
      await Promise.all(Object.entries(VALUES).map(([k, v]) => c.doc(k).set({ v, l: [v, "x"], g: 1 })));
      const ids = (q: any) => q.get().then((s: any) => s.docs.map((d: any) => d.id));
      rec("order asc", await ids(c.orderBy("v")));
      rec("order desc", await ids(c.orderBy("v", "desc")));
      for (const [k, v] of Object.entries(VALUES)) {
        for (const op of ["==", "<", "<=", ">", ">=", "!="] as const) rec(`v ${op} ${k}`, await ids(c.where("v", op, v)));
        rec(`l contains ${k}`, await ids(c.where("l", "array-contains", v)));
        rec(`start at ${k}`, await ids(c.orderBy("v").startAt(v).limit(3)));
        rec(`start after ${k}`, await ids(c.orderBy("v").startAfter(v).limit(3)));
        rec(`desc end before ${k}`, await ids(c.orderBy("v", "desc").endBefore(v)));
      }
      rec("in", await ids(c.where("v", "in", [M + 1n, 2 ** 60, MAX])));
      rec("not-in", await ids(c.where("v", "not-in", [M + 1n, 2 ** 60, MAX])));
      rec("contains any", await ids(c.where("l", "array-contains-any", [M, MIN])));
      rec("== and range", await ids(c.where("g", "==", 1).where("v", ">", M).orderBy("v").limitToLast(4)));
      const page = await c.orderBy("v").startAfter(await c.doc("m1").get()).limit(2).get();
      rec("snapshot cursor", page.docs.map((d) => d.id));
    },
  },
  {
    id: "int64_increment",
    group: "int64",
    async run({ exact, id, rec, attempt, fs }) {
      const c = exact.collection(id("n"));
      const cases: [bigint | number | string | null, number][] = [
        [M - 1n, 1], [M - 1n, 2], [M, 1], [M + 1n, -2], [MAX, 1], [MAX - 1n, 1], [MIN, -1], [MIN + 1n, -5], [MAX, 0.5], [2 ** 53, 1], [2 ** 60, -1],
        [M + 1n, 0.5], [-M, -1], [-M + 1n, -1], ["text", 5], [null, 5], [MAX, -Number.MAX_SAFE_INTEGER], [MAX, 2 ** 53],
      ];
      for (const [i, [from, by]] of cases.entries()) {
        const ref = c.doc(`i${i}`);
        await ref.set({ v: from });
        await attempt(`${from} + ${by}`, async () => {
          await ref.update({ v: fs.FieldValue.increment(by) });
          return (await ref.get()).get("v");
        });
      }
      await c.doc("hot").set({ v: M - 5n });
      await Promise.all(Array.from({ length: 10 }, () => c.doc("hot").update({ v: fs.FieldValue.increment(1) })));
      rec("ten at once across 2^53", (await c.doc("hot").get()).get("v"));
    },
  },
  {
    id: "int64_array_transforms",
    group: "int64",
    async run({ exact, id, rec, fs }) {
      const ref = exact.collection(id("n")).doc("a");
      await ref.set({ l: [M, 5n] });
      await ref.update({ l: fs.FieldValue.arrayUnion(M + 1n, 2 ** 53, M, MAX) });
      rec("union", (await ref.get()).get("l"));
      await ref.update({ l: fs.FieldValue.arrayRemove(M, MAX - 1n) });
      rec("remove", (await ref.get()).get("l"));
    },
  },
  {
    id: "int64_aggregates",
    group: "int64",
    async run({ db, exact, id, rec, fs }) {
      if (!fs.AggregateField) return rec("aggregates", "not available");
      const sets: Record<string, (bigint | number)[]> = {
        exact: [M, 1n], over: [MAX, 1n], under: [MIN, -1n], at_max: [MAX], cancels: [MAX, 1n, -1n], mixed: [M + 1n, 0.5], small: [1n, 2n], three: [M + 1n, M + 1n, M + 1n], double: [2 ** 53, 1n],
        whole_double: [22.5, 0.5], whole_mixed: [1.5, 0.5, 1n],
      };
      for (const [name, vals] of Object.entries(sets)) {
        const c = exact.collection(id(name));
        await Promise.all(vals.map((v, i) => c.doc(`d${i}`).set({ v })));
        const spec = { s: fs.AggregateField.sum("v"), a: fs.AggregateField.average("v"), n: fs.AggregateField.count() };
        rec(`${name} exact`, (await c.aggregate(spec).get()).data());
        rec(`${name} numbers`, (await db.collection(id(name)).aggregate(spec).get()).data());
      }
    },
  },
  {
    id: "int64_listen",
    group: "int64",
    realtime: true,
    async run({ exact, id, rec, listen, fs }) {
      const c = exact.collection(id("n"));
      await c.doc("a").set({ v: M });
      const l = listen(c.where("v", ">", M).orderBy("v"));
      rec("first", await l.next());
      await c.doc("b").set({ v: M + 1n });
      rec("added", await l.next());
      await c.doc("a").update({ v: fs.FieldValue.increment(2) });
      rec("incremented into the range", await l.next());
      await c.doc("b").update({ v: 2 ** 53 });
      rec("left the range", await l.next());
    },
  },
  {
    id: "int64_transaction",
    group: "int64",
    async run({ exact, id, rec }) {
      const ref = exact.collection(id("n")).doc("t");
      await ref.set({ v: MAX - 2n });
      await exact.runTransaction(async (tx) => {
        const v = (await tx.get(ref)).get("v") as bigint;
        tx.update(ref, { v: v + 1n });
      });
      rec("after", (await ref.get()).get("v"));
    },
  },
];
