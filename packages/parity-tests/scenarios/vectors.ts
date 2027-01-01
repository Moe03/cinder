// Vector search: Query.findNearest with every distance measure, thresholds, result fields and pre-filters.
import type { Scenario } from "../lib/types";

const near = async (q: any) => {
  const s = await q.get();
  return s.docs.map((d: any) => ({ id: d.id, dist: d.get("dist") }));
};

export const scenarios: Scenario[] = [
  {
    id: "vec_find_nearest",
    group: "vectors",
    async run({ col, attempt, fs }) {
      const vec = (fs as any).FieldValue.vector as (v: number[]) => unknown;
      const c = col();
      await Promise.all([
        c.doc("a").set({ k: "x", e: vec([1, 0, 0]) }),
        c.doc("b").set({ k: "x", e: vec([0, 1, 0]) }),
        c.doc("c").set({ k: "y", e: vec([0.9, 0.1, 0]) }),
        c.doc("d").set({ k: "y", e: vec([-1, -1, 0.5]) }),
        c.doc("e").set({ k: "y", e: vec([2, 2, 2]) }),
        c.doc("f").set({ k: "z", e: vec([1, 2]) }), // other dimension: never a candidate
        c.doc("g").set({ k: "z", e: [1, 0, 0] }), // a plain array is not a vector
        c.doc("h").set({ k: "z" }),
      ]);
      const opts = (measure: string, extra: Record<string, unknown> = {}) => ({
        vectorField: "e",
        queryVector: [1, 0, 0],
        limit: 10,
        distanceMeasure: measure,
        distanceResultField: "dist",
        ...extra,
      });
      await attempt("euclidean", () => near(c.findNearest(opts("EUCLIDEAN") as any)));
      await attempt("cosine", () => near(c.findNearest(opts("COSINE") as any)));
      await attempt("dot product", () => near(c.findNearest(opts("DOT_PRODUCT") as any)));
      await attempt("limit 2", () => near(c.findNearest(opts("EUCLIDEAN", { limit: 2 }) as any)));
      await attempt("euclidean threshold", () => near(c.findNearest(opts("EUCLIDEAN", { distanceThreshold: 1.5 }) as any)));
      await attempt("cosine threshold", () => near(c.findNearest(opts("COSINE", { distanceThreshold: 0.5 }) as any)));
      await attempt("dot product threshold", () => near(c.findNearest(opts("DOT_PRODUCT", { distanceThreshold: 0.5 }) as any)));
      await attempt("pre-filter", () => near(c.where("k", "==", "y").findNearest(opts("EUCLIDEAN") as any)));
      await attempt("VectorValue query vector", () => near(c.findNearest(opts("EUCLIDEAN", { queryVector: vec([0, 1, 0]) }) as any)));
      await attempt("positional form", () => near((c as any).findNearest("e", [0, 0, 1], { limit: 3, distanceMeasure: "EUCLIDEAN", distanceResultField: "dist" })));
      await attempt("no result field", async () => (await c.findNearest(opts("EUCLIDEAN", { distanceResultField: undefined, limit: 2 }) as any).get()).docs.map((d: any) => [d.id, d.get("dist") ?? null]));
      await attempt("limit 0", () => near(c.findNearest(opts("EUCLIDEAN", { limit: 0 }) as any)));
      await attempt("empty query vector", () => near(c.findNearest(opts("EUCLIDEAN", { queryVector: [] }) as any)));
    },
  },
  {
    // Server-side rejections take seconds each on the emulator.
    id: "vec_errors",
    group: "vectors",
    slow: true,
    async run({ col, attempt, fs }) {
      const vec = (fs as any).FieldValue.vector as (v: number[]) => unknown;
      const c = col();
      await c.doc("a").set({ e: vec([1, 0]) });
      const o = { vectorField: "e", queryVector: [1, 0], limit: 5, distanceMeasure: "EUCLIDEAN" };
      await attempt("limit 1001", () => near(c.findNearest({ ...o, limit: 1001 } as any)));
      await attempt("unknown measure", () => near(c.findNearest({ ...o, distanceMeasure: "MANHATTAN" } as any)));
      await attempt("limit 1000 is fine", async () => (await c.findNearest({ ...o, limit: 1000 } as any).get()).size);
    },
  },
];
