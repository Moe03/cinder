// Transactions: read-then-write, contention with retries, aborts, rules on read/write order.
import type { Scenario } from "../lib/types";

export const scenarios: Scenario[] = [
  {
    id: "tx_read_then_write",
    group: "transactions",
    async run({ col, rec, attempt, db, fs }) {
      const c = col();
      await c.doc("acct_a").set({ balance: 100 });
      await c.doc("acct_b").set({ balance: 50 });
      await attempt("transfer", () =>
        db.runTransaction(async (tx) => {
          const [a, b] = await Promise.all([tx.get(c.doc("acct_a")), tx.get(c.doc("acct_b"))]);
          const amt = 30;
          tx.update(c.doc("acct_a"), { balance: a.get("balance") - amt });
          tx.update(c.doc("acct_b"), { balance: b.get("balance") + amt, last: fs.FieldValue.serverTimestamp() });
          return { from: a.get("balance"), to: b.get("balance") };
        })
      );
      rec("after", await c.get());
      await attempt("tx returns value", () => db.runTransaction(async () => 42));
      await attempt("tx get missing then create", () =>
        db.runTransaction(async (tx) => {
          const s = await tx.get(c.doc("new"));
          if (!s.exists) tx.create(c.doc("new"), { made: true });
          return s.exists;
        })
      );
      rec("new", await c.doc("new").get());
      await attempt("tx query + getAll", () =>
        db.runTransaction(async (tx) => {
          const q = await tx.get(c.where("balance", ">", 60));
          const all = await tx.getAll(c.doc("acct_a"), c.doc("acct_b"));
          tx.set(c.doc("summary"), { ids: q.docs.map((d) => d.id), sum: all.reduce((n, s) => n + (s.get("balance") ?? 0), 0) });
          return q.size;
        })
      );
      rec("summary", await c.doc("summary").get());
      await attempt("tx count aggregate", () => db.runTransaction(async (tx) => (await tx.get(c.count())).data().count));
    },
  },
  {
    id: "tx_abort",
    group: "transactions",
    async run({ col, rec, attempt, db }) {
      const c = col();
      await c.doc("x").set({ n: 1 });
      await attempt("throw inside tx", () =>
        db.runTransaction(async (tx) => {
          tx.update(c.doc("x"), { n: 999 });
          tx.set(c.doc("y"), { should: "not exist" });
          throw Object.assign(new Error("user abort"), { code: "aborted-by-user" });
        })
      );
      rec("x unchanged", await c.doc("x").get());
      rec("y absent", (await c.doc("y").get()).exists);
      await attempt("create conflict inside tx", () =>
        db.runTransaction(async (tx) => {
          tx.set(c.doc("z"), { a: 1 });
          tx.create(c.doc("x"), { dup: true });
        })
      );
      rec("z absent", (await c.doc("z").get()).exists);
      await attempt("update missing inside tx", () =>
        db.runTransaction(async (tx) => {
          tx.update(c.doc("missing"), { a: 1 });
        })
      );
      await attempt("read after write (invalid)", () =>
        db.runTransaction(async (tx) => {
          tx.set(c.doc("w"), { a: 1 });
          await tx.get(c.doc("x"));
        })
      );
      rec("w absent", (await c.doc("w").get()).exists);
    },
  },
  {
    id: "tx_contention",
    group: "transactions",
    timeoutMs: 60000,
    async run({ col, rec, attempt, db }) {
      const c = col();
      await c.doc("counter").set({ n: 0, log: [] });
      const N = 8;
      const results = await Promise.allSettled(
        Array.from({ length: N }, (_, i) =>
          db.runTransaction(async (tx) => {
            const s = await tx.get(c.doc("counter"));
            const n = s.get("n") as number;
            await new Promise((r) => setTimeout(r, 5));
            tx.update(c.doc("counter"), { n: n + 1, log: [...(s.get("log") as number[]), i].sort((a, b) => a - b) });
            return n;
          })
        )
      );
      rec("all fulfilled", results.map((r) => r.status));
      rec("returned values are a permutation of 0..N-1", results.map((r) => (r.status === "fulfilled" ? r.value : -1)).sort((a, b) => a - b));
      rec("final", await c.doc("counter").get());
      // A plain write racing a transaction that read the doc: the transaction must see a
      // consistent value and the final state must include both effects.
      await c.doc("race").set({ n: 0, other: 0 });
      let attempts = 0;
      await attempt("tx vs outside write", () =>
        db.runTransaction(async (tx) => {
          attempts++;
          const s = await tx.get(c.doc("race"));
          if (attempts === 1) {
            // Outside write after our read. Firestore emulator (pessimistic) blocks it until
            // commit; optimistic engines retry the transaction instead. Both end consistent.
            void c.doc("race").update({ other: 1 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 50));
          }
          tx.update(c.doc("race"), { n: (s.get("n") as number) + 1 });
        })
      );
      await new Promise((r) => setTimeout(r, 300));
      rec("race final", await c.doc("race").get());
    },
  },
  {
    id: "tx_options",
    group: "transactions",
    async run({ col, attempt, db }) {
      const c = col();
      await c.doc("r").set({ n: 1 });
      await attempt("readOnly tx reads", () =>
        db.runTransaction(async (tx) => (await tx.get(c.doc("r"))).get("n"), { readOnly: true })
      );
      await attempt("readOnly tx write (invalid)", () =>
        db.runTransaction(async (tx) => {
          tx.set(c.doc("r"), { n: 2 });
        }, { readOnly: true })
      );
      await attempt("maxAttempts 1 still succeeds uncontended", () =>
        db.runTransaction(async (tx) => {
          const s = await tx.get(c.doc("r"));
          tx.update(c.doc("r"), { n: (s.get("n") as number) + 1 });
          return "ok";
        }, { maxAttempts: 1 })
      );
      await attempt("final", () => c.doc("r").get());
    },
  },
];
