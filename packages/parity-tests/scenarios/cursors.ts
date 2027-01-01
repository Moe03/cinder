// Cursors: startAt / startAfter / endAt / endBefore by snapshot and by values, pagination.
import type { Scenario } from "../lib/types";

const ids = (s: any) => s.docs.map((d: any) => d.id);

export const scenarios: Scenario[] = [
  {
    id: "cur_values",
    group: "cursors",
    async run({ col, attempt, fs }) {
      const c = col();
      const rows = [
        ["r1", "a", 1],
        ["r2", "a", 2],
        ["r3", "b", 1],
        ["r4", "b", 2],
        ["r5", "b", 2],
        ["r6", "c", 3],
      ] as const;
      await Promise.all(rows.map(([id, g, n]) => c.doc(id).set({ g, n })));
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("startAt value", () => c.orderBy("g").startAt("b"));
      await q("startAfter value", () => c.orderBy("g").startAfter("a"));
      await q("endAt value", () => c.orderBy("g").endAt("b"));
      await q("endBefore value", () => c.orderBy("g").endBefore("b"));
      await q("two fields startAfter", () => c.orderBy("g").orderBy("n").startAfter("b", 1));
      await q("two fields + docId", () => c.orderBy("g").orderBy("n").orderBy(fs.FieldPath.documentId()).startAfter("b", 2, "r4"));
      await q("desc startAfter", () => c.orderBy("g", "desc").orderBy("n", "desc").startAfter("b", 2));
      await q("startAt + endAt", () => c.orderBy("n").startAt(2).endAt(2));
      await q("startAfter + limit", () => c.orderBy("n").startAfter(1).limit(2));
      await q("documentId cursor", () => c.orderBy(fs.FieldPath.documentId()).startAfter("r3"));
      await q("no orderBy, docId cursor", () => c.startAfter("r4"));
      await q("cursor with fewer values than orderBy", () => c.orderBy("g").orderBy("n").startAt("b"));
      await q("too many cursor values", () => c.orderBy("g").startAt("b", 1));
      await q("limitToLast + endBefore", () => c.orderBy("n").endBefore(3).limitToLast(2));
    },
  },
  {
    id: "cur_snapshot",
    group: "cursors",
    async run({ col, attempt, rec }) {
      const c = col();
      await Promise.all(
        Array.from({ length: 7 }, (_, i) => c.doc(`s${i}`).set({ n: i % 3, label: `L${i}` }))
      );
      const anchor = await c.doc("s4").get();
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("startAfter snapshot (orderBy n)", () => c.orderBy("n").startAfter(anchor));
      await q("startAt snapshot (orderBy n)", () => c.orderBy("n").startAt(anchor));
      await q("endBefore snapshot", () => c.orderBy("n").endBefore(anchor));
      await q("startAfter snapshot no orderBy", () => c.startAfter(anchor));
      await q("startAfter snapshot desc", () => c.orderBy("n", "desc").startAfter(anchor));
      // Pagination loop, the most common pattern in the codebase.
      const pages: string[][] = [];
      let last: any = null;
      for (let i = 0; i < 5; i++) {
        let qq: any = c.orderBy("n").orderBy("label").limit(3);
        if (last) qq = qq.startAfter(last);
        const s = await qq.get();
        if (s.empty) break;
        pages.push(ids(s));
        last = s.docs[s.docs.length - 1];
      }
      rec("pagination pages", pages);
      const missing = await c.doc("nope").get();
      await q("startAfter missing snapshot", () => c.orderBy("n").startAfter(missing));
    },
  },
];
