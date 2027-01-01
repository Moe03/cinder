// Error codes the codebase catches: not-found, already-exists, failed-precondition, invalid-argument.
import type { Scenario } from "../lib/types";

export const scenarios: Scenario[] = [
  {
    id: "err_codes",
    group: "errors",
    async run({ col, attempt, fs, db }) {
      const c = col();
      await c.doc("e").set({ a: 1 });
      await attempt("not-found: update missing", () => c.doc("missing").update({ a: 1 }));
      await attempt("not-found: delete exists precondition", () => c.doc("missing").delete({ exists: true }));
      await attempt("already-exists: create", () => c.doc("e").create({ a: 2 }));
      const snap = await c.doc("e").get();
      const stale = fs.Timestamp.fromDate(new Date("2001-01-01T00:00:00Z"));
      await attempt("failed-precondition: update lastUpdateTime stale", () =>
        c.doc("e").update({ a: 3 }, { lastUpdateTime: stale })
      );
      await attempt("ok: update lastUpdateTime current", () =>
        c.doc("e").update({ a: 4 }, { lastUpdateTime: snap.updateTime! })
      );
      await attempt("failed-precondition: delete lastUpdateTime stale", () =>
        c.doc("e").delete({ lastUpdateTime: stale })
      );
      await attempt("invalid-argument: doc path with odd segments", () => db.doc("onlyCollection"));
      await attempt("invalid-argument: collection path with even segments", () => db.collection("a/b"));
      await attempt("invalid-argument: empty doc id", () => c.doc(""));
      await attempt("invalid-argument: id with slash via doc()", async () => (await c.doc("x/y").get()).exists);
      await attempt("invalid-argument: reserved __id__", () => c.doc("__reserved__").set({ a: 1 }));
      await attempt("invalid-argument: id '.'", () => c.doc(".").set({ a: 1 }));
      await attempt("invalid-argument: field name __x__", () => c.doc("f").set({ __x__: 1 }));
      await attempt("invalid-argument: update with empty object", () => c.doc("e").update({}));
      await attempt("invalid-argument: orderBy invalid direction", async () => (await c.orderBy("a", "sideways" as any).get()).size);
      await attempt("invalid-argument: limit not number", async () => (await c.limit("3" as any).get()).size);
      await attempt("invalid-argument: set non-object", () => c.doc("n").set("string" as any));
      await attempt("invalid-argument: set array", () => c.doc("n").set([1, 2] as any));
      await attempt("invalid-argument: startAfter before orderBy count mismatch", async () => (await c.orderBy("a").startAfter(1, 2, 3).get()).size);
    },
  },
];
