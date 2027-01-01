// Queries: every where operator, composite filters, orderBy, limit, offset, select, count,
// collection groups.
import type { Ctx, Scenario } from "../lib/types";

async function seedPeople({ col }: Ctx) {
  const people: Record<string, Record<string, unknown>> = {
    p01: { name: "Ann", age: 30, city: "Cairo", tags: ["a", "b"], score: 9.5, active: true, team: { id: 1 } },
    p02: { name: "Bob", age: 25, city: "Dubai", tags: ["b"], score: 7, active: false, team: { id: 2 } },
    p03: { name: "Cid", age: 35, city: "Cairo", tags: [], score: 8, active: true, team: { id: 1 } },
    p04: { name: "Dee", age: 25, city: "Riyadh", tags: ["c", "a"], score: null, active: true },
    p05: { name: "Eve", city: "Dubai", tags: ["a"], score: 6, active: false, team: { id: 3 } },
    p06: { name: "Fay", age: 40, city: null, score: 10, active: true, team: { id: 2 } },
    p07: { name: "Gus", age: "41", city: "Cairo", tags: ["d"], score: 5, team: { id: 1 } },
    p08: { name: "Hal", age: 30.5, city: "Doha", tags: ["a", "d"], score: 9, active: true, team: { id: 3 } },
  };
  const batch = col().firestore.batch();
  for (const [id, d] of Object.entries(people)) batch.set(col().doc(id), d);
  await batch.commit();
}

const ids = (s: any) => s.docs.map((d: any) => d.id);

export const scenarios: Scenario[] = [
  {
    id: "q_where_operators",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, rec, attempt } = ctx;
      const c = col();
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("== string", () => c.where("city", "==", "Cairo"));
      await q("== number", () => c.where("age", "==", 25));
      await q("== null", () => c.where("city", "==", null));
      await q("== bool", () => c.where("active", "==", false));
      await q("== map", () => c.where("team", "==", { id: 1 }));
      await q("== nested field", () => c.where("team.id", "==", 2));
      await q("!= string (excludes missing)", () => c.where("city", "!=", "Cairo"));
      await q("!= null", () => c.where("score", "!=", null));
      await q("< number", () => c.where("age", "<", 30));
      await q("<= number", () => c.where("age", "<=", 30));
      await q("> number (numbers only, not '41')", () => c.where("age", ">", 30));
      await q(">= number", () => c.where("age", ">=", 35));
      await q("> string", () => c.where("name", ">", "Dee"));
      await q("range on two bounds", () => c.where("age", ">", 25).where("age", "<", 40));
      await q("in", () => c.where("city", "in", ["Cairo", "Doha"]));
      await q("in with null", () => c.where("city", "in", [null, "Riyadh"]));
      await q("not-in (excludes missing and null)", () => c.where("city", "not-in", ["Cairo", "Dubai"]));
      await q("array-contains", () => c.where("tags", "array-contains", "a"));
      await q("array-contains-any", () => c.where("tags", "array-contains-any", ["c", "d"]));
      await q("array == exact", () => c.where("tags", "==", ["a", "b"]));
      await q("array-contains + ==", () => c.where("tags", "array-contains", "a").where("active", "==", true));
      await q("in on __name__", () => c.where("__name__" as any, "in", [c.doc("p02"), c.doc("p05")]));
      rec("note", "ids only; full docs checked in other scenarios");
    },
  },
  {
    id: "q_where_invalid",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt } = ctx;
      const c = col();
      // Client-side validation errors only (fast). Server-side ones are in q_server_errors.
      await attempt("bad operator", async () => ids(await c.where("city", "like" as any, "x").get()));
      await attempt("undefined value", async () => ids(await c.where("city", "==", undefined).get()));
      await attempt("limitToLast without orderBy", async () => ids(await c.limitToLast(2).get()));
    },
  },
  {
    // The admin SDK retries a failed runQuery stream for about 7 s before surfacing the error,
    // so every server-rejected query costs ~7 s on the emulator. Run with --slow.
    id: "q_server_errors",
    group: "queries",
    slow: true,
    timeoutMs: 90000,
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt, fs } = ctx;
      const c = col();
      await attempt("in empty array", async () => ids(await c.where("city", "in", []).get()));
      await attempt("array-contains-any not array", async () => ids(await c.where("tags", "array-contains-any", "a" as any).get()));
      await attempt("in more than 30", async () =>
        ids(await c.where("age", "in", Array.from({ length: 31 }, (_, i) => i)).get())
      );
      await attempt("two array-contains", async () =>
        ids(await c.where("tags", "array-contains", "a").where("tags", "array-contains", "b").get())
      );
      await attempt("negative limit", async () => ids(await c.limit(-1).get()));
      await attempt("orderBy documentId desc [emulator-quirk] (emulator rejects, prod allows)", async () =>
        ids(await c.orderBy(fs.FieldPath.documentId(), "desc").get())
      );
    },
  },
  {
    id: "q_composite_filters",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt, fs } = ctx;
      const { Filter } = fs;
      const c = col();
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("or", () => c.where(Filter.or(Filter.where("city", "==", "Dubai"), Filter.where("age", ">=", 40))));
      await q("and", () => c.where(Filter.and(Filter.where("city", "==", "Cairo"), Filter.where("active", "==", true))));
      await q(
        "and(or, ==)",
        () => c.where(
          Filter.and(
            Filter.where("active", "==", true),
            Filter.or(Filter.where("city", "==", "Cairo"), Filter.where("city", "==", "Doha"))
          )
        )
      );
      await q(
        "or(and, and)",
        () => c.where(
          Filter.or(
            Filter.and(Filter.where("city", "==", "Cairo"), Filter.where("age", "==", 30)),
            Filter.and(Filter.where("city", "==", "Dubai"), Filter.where("active", "==", false))
          )
        )
      );
      await q("or with array-contains", () => c.where(Filter.or(Filter.where("tags", "array-contains", "d"), Filter.where("score", "==", 10))));
      await q("or + orderBy + limit", () => c.where(Filter.or(Filter.where("city", "==", "Cairo"), Filter.where("city", "==", "Dubai"))).orderBy("name", "desc").limit(3));
      await q("Filter.where chained with where", () => c.where(Filter.where("city", "==", "Cairo")).where("age", "<", 40));
    },
  },
  {
    id: "q_orderBy",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt, fs } = ctx;
      const c = col();
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("default order (by id)", () => c);
      await q("orderBy age asc (drops docs missing age)", () => c.orderBy("age"));
      await q("orderBy age desc", () => c.orderBy("age", "desc"));
      await q("orderBy city asc (null first)", () => c.orderBy("city"));
      await q("orderBy city, age desc", () => c.orderBy("city").orderBy("age", "desc"));
      await q("orderBy score desc, name", () => c.orderBy("score", "desc").orderBy("name"));
      await q("orderBy nested", () => c.orderBy("team.id").orderBy("name", "desc"));
      // Pure orderBy(documentId(), "desc") is left out: the emulator rejects it ("does not support
      // descending key scans") while production Firestore serves it, so it is not a parity truth.
      await q("orderBy age, documentId desc", () => c.orderBy("age").orderBy(fs.FieldPath.documentId(), "desc"));
      await q("inequality then orderBy same field", () => c.where("age", ">", 20).orderBy("age", "desc"));
      await q("inequality implicit order", () => c.where("age", ">=", 30));
      await q("== then orderBy other field", () => c.where("city", "==", "Cairo").orderBy("score"));
      await q("orderBy array field", () => c.orderBy("tags"));
      await q("orderBy map field", () => c.orderBy("team", "desc"));
      await q("where documentId >", () => c.where(fs.FieldPath.documentId(), ">", "p05"));
      await q("where documentId in", () => c.where(fs.FieldPath.documentId(), "in", ["p01", "p08", "zz"]));
      await q("multiple inequalities", () => c.where("age", ">", 20).where("score", "<", 9));
    },
  },
  {
    id: "q_limit_offset",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt } = ctx;
      const c = col();
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("limit 3", () => c.limit(3));
      await q("limit 0", () => c.limit(0));
      await q("orderBy + limit", () => c.orderBy("name", "desc").limit(2));
      await q("limitToLast", () => c.orderBy("name").limitToLast(3));
      await q("limitToLast desc", () => c.orderBy("age", "desc").limitToLast(2));
      await q("offset", () => c.orderBy("name").offset(2).limit(3));
      await q("offset past end", () => c.offset(100));
      await q("offset only", () => c.offset(5));
      await q("where + limit", () => c.where("city", "==", "Cairo").limit(2));
    },
  },
  {
    id: "q_select",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt, fs } = ctx;
      const c = col();
      await attempt("select fields", () => c.select("name", "team.id").orderBy("name").limit(3).get());
      await attempt("select none (ids only)", () => c.select().limit(2).get());
      await attempt("select missing field", () => c.select("nope").limit(2).get());
      await attempt("select + where on unselected field", () => c.where("city", "==", "Cairo").select("name").get());
      await attempt("select FieldPath", () => c.select(new fs.FieldPath("team", "id")).limit(2).get());
    },
  },
  {
    id: "q_count",
    group: "queries",
    async run(ctx) {
      await seedPeople(ctx);
      const { col, attempt, fs } = ctx;
      const c = col();
      await attempt("count all", () => c.count().get());
      await attempt("count where", () => c.where("city", "==", "Cairo").count().get());
      await attempt("count limit", () => c.limit(3).count().get());
      await attempt("count empty", () => c.where("city", "==", "Nowhere").count().get());
      await attempt("count or", () =>
        c.where(fs.Filter.or(fs.Filter.where("city", "==", "Cairo"), fs.Filter.where("age", "==", 25))).count().get()
      );
      await attempt("count orderBy drops missing", () => c.orderBy("age").count().get());
      if (fs.AggregateField) {
        const AF = fs.AggregateField;
        await attempt("aggregate sum/avg/count", () =>
          c.where("score", ">=", 0).aggregate({ total: AF.sum("score"), avg: AF.average("score"), n: AF.count() }).get()
        );
      }
    },
  },
  {
    id: "q_collection_group",
    group: "queries",
    async run({ db, col, id, attempt, fs }) {
      const sub = id("items");
      await db.collection(`${col().id}`).doc("a").collection(sub).doc("i1").set({ n: 1, kind: "x" });
      await db.collection(`${col().id}`).doc("b").collection(sub).doc("i2").set({ n: 2, kind: "y" });
      await db.collection(`${col().id}`).doc("b").collection("other").doc("o1").collection(sub).doc("i3").set({ n: 3, kind: "x" });
      await db.collection(sub).doc("top").set({ n: 4, kind: "x" });
      const paths = (s: any) => s.docs.map((d: any) => d.ref.path);
      await attempt("all", async () => paths(await db.collectionGroup(sub).get()));
      await attempt("where", async () => paths(await db.collectionGroup(sub).where("kind", "==", "x").get()));
      await attempt("orderBy desc limit", async () => paths(await db.collectionGroup(sub).orderBy("n", "desc").limit(2).get()));
      await attempt("count", () => db.collectionGroup(sub).count().get());
      await attempt("documentId order", async () =>
        paths(await db.collectionGroup(sub).orderBy(fs.FieldPath.documentId()).get())
      );
      await attempt("unknown group", async () => paths(await db.collectionGroup(id("none")).get()));
    },
  },
];
