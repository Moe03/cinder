// Aggregations: count(), sum(), average() through Query.aggregate(), count(), and inside transactions.
import type { Scenario } from "../lib/types";

const agg = async (q: any, spec: Record<string, any>) => (await q.aggregate(spec).get()).data();

export const scenarios: Scenario[] = [
  {
    id: "agg_basic",
    group: "aggregates",
    async run({ col, attempt, fs }) {
      const AF = fs.AggregateField!;
      const c = col();
      await Promise.all([
        c.doc("a").set({ g: "x", n: 1, d: 1.5 }),
        c.doc("b").set({ g: "x", n: 2, d: 2.25 }),
        c.doc("c").set({ g: "y", n: 3 }),
        c.doc("d").set({ g: "y", n: "not a number" }),
        c.doc("e").set({ g: "y", n: null, d: true }),
        c.doc("f").set({ g: "z", other: 1 }),
        c.doc("g").set({ g: "z", n: { nested: 5 }, m: { k: 10 } }),
        c.doc("h").set({ g: "z", n: [1, 2], m: { k: 20 } }),
      ]);
      await attempt("count all", () => agg(c, { c: AF.count() }));
      await attempt("sum n", () => agg(c, { s: AF.sum("n") }));
      await attempt("avg n", () => agg(c, { a: AF.average("n") }));
      await attempt("sum d (doubles)", () => agg(c, { s: AF.sum("d") }));
      await attempt("avg d", () => agg(c, { a: AF.average("d") }));
      await attempt("sum + avg + count", () => agg(c, { c: AF.count(), s: AF.sum("n"), a: AF.average("n") }));
      await attempt("sum missing field", () => agg(c, { s: AF.sum("nope"), a: AF.average("nope") }));
      await attempt("nested field path", () => agg(c, { s: AF.sum("m.k"), a: AF.average(new fs.FieldPath("m", "k")) }));
      await attempt("filtered", () => agg(c.where("g", "==", "x"), { s: AF.sum("n"), a: AF.average("d"), c: AF.count() }));
      await attempt("filtered empty", () => agg(c.where("g", "==", "none"), { s: AF.sum("n"), a: AF.average("n"), c: AF.count() }));
      // The emulator picks the window of a limited sum over a partly missing field by its own plan (here the docs
      // first by n, not by g); Cinder applies orderBy, then the existence filter, then the limit.
      await attempt("with limit [emulator-quirk]", () => agg(c.orderBy("g").limit(3), { s: AF.sum("n"), c: AF.count() }));
      await attempt("orderBy aggregated field + limit", () => agg(c.orderBy("n").limit(3), { s: AF.sum("n"), c: AF.count() }));
      await attempt("orderBy aggregated field desc + limit", () => agg(c.orderBy("n", "desc").limit(4), { s: AF.sum("m.k"), c: AF.count() }));
      await attempt("offset", () => agg(c.orderBy("n").offset(2), { s: AF.sum("n"), c: AF.count() }));

      await attempt("with orderBy on aggregated field", () => agg(c.orderBy("n"), { s: AF.sum("n"), c: AF.count() }));
      await attempt("with cursor", () => agg(c.orderBy("g").startAfter("x"), { s: AF.sum("n"), c: AF.count() }));
      await attempt("with limitToLast", () => agg(c.orderBy("g").limitToLast(2), { c: AF.count(), s: AF.sum("m.k") }));
      await attempt("same field twice", () => agg(c, { s1: AF.sum("n"), s2: AF.sum("n"), a: AF.average("n") }));
      await attempt("five aggregations", () =>
        agg(c, { a: AF.count(), b: AF.sum("n"), c: AF.average("n"), d: AF.sum("d"), e: AF.average("d") })
      );
      await attempt("count() shortcut", async () => (await c.count().get()).data());
      await attempt("count() filtered", async () => (await c.where("g", "in", ["x", "z"]).count().get()).data());
      await attempt("aggregateFieldEqual", () => [
        AF.sum("n").isEqual(AF.sum("n")),
        AF.sum("n").isEqual(AF.average("n")),
        AF.count().isEqual(AF.count()),
        AF.sum("n").isEqual(AF.sum("d")),
      ]);
    },
  },
  {
    id: "agg_errors",
    group: "aggregates",
    description: "server-rejected aggregations (the SDK retries them for a few seconds)",
    slow: true,
    async run({ col, attempt, fs }) {
      const AF = fs.AggregateField!;
      const c = col();
      await c.doc("a").set({ n: 1 });
      await attempt("six aggregations", () =>
        agg(c, { a: AF.count(), b: AF.count(), c: AF.count(), d: AF.count(), e: AF.count(), f: AF.count() })
      );
      await attempt("sum of documentId", () => agg(c, { s: AF.sum(fs.FieldPath.documentId()) }));
    },
  },
  {
    id: "agg_numbers",
    group: "aggregates",
    async run({ col, attempt, fs }) {
      const AF = fs.AggregateField!;
      const c = col();
      await Promise.all([
        c.doc("i1").set({ k: "int", v: 9007199254740991 }),
        c.doc("i2").set({ k: "int", v: 1 }),
        c.doc("i3").set({ k: "neg", v: -5 }),
        c.doc("i4").set({ k: "neg", v: -0.5 }),
        c.doc("f1").set({ k: "frac", v: 0.1 }),
        c.doc("f2").set({ k: "frac", v: 0.2 }),
        c.doc("f3").set({ k: "frac", v: 0.3 }),
        c.doc("n1").set({ k: "nan", v: NaN }),
        c.doc("n2").set({ k: "nan", v: 4 }),
        c.doc("p1").set({ k: "inf", v: Infinity }),
        c.doc("p2").set({ k: "inf", v: 3 }),
        c.doc("m1").set({ k: "infs", v: Infinity }),
        c.doc("m2").set({ k: "infs", v: -Infinity }),
        c.doc("z1").set({ k: "negzero", v: -0 }),
        c.doc("z2").set({ k: "negzero", v: 0 }),
        c.doc("t1").set({ k: "ints", v: 10 }),
        c.doc("t2").set({ k: "ints", v: 20 }),
        c.doc("t3").set({ k: "ints", v: 31 }),
      ]);
      for (const k of ["int", "neg", "frac", "nan", "inf", "infs", "negzero", "ints"]) {
        await attempt(`sum/avg ${k}`, () => agg(c.where("k", "==", k), { s: AF.sum("v"), a: AF.average("v"), c: AF.count() }));
      }
    },
  },
  {
    id: "agg_group_and_tx",
    group: "aggregates",
    async run({ col, attempt, id, db, fs }) {
      const AF = fs.AggregateField!;
      const sub = id("items");
      const a = col().doc("a");
      const b = col().doc("b");
      await Promise.all([
        a.collection(sub).doc("1").set({ p: 10, t: "k" }),
        a.collection(sub).doc("2").set({ p: 5, t: "j" }),
        b.collection(sub).doc("3").set({ p: 2.5, t: "k" }),
      ]);
      await attempt("collection group sum/avg", () => agg(db.collectionGroup(sub), { s: AF.sum("p"), a: AF.average("p"), c: AF.count() }));
      await attempt("collection group filtered", () => agg(db.collectionGroup(sub).where("t", "==", "k"), { s: AF.sum("p") }));
      await attempt("transaction aggregate", () =>
        db.runTransaction(async (tx) => (await tx.get(db.collectionGroup(sub).aggregate({ s: AF.sum("p"), c: AF.count() }))).data())
      );
      await attempt("read-only transaction aggregate", () =>
        db.runTransaction(async (tx) => (await tx.get(a.collection(sub).aggregate({ a: AF.average("p") }))).data(), { readOnly: true })
      );
    },
  },
];
