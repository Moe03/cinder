// Server transactions that wait for each other. Firestore lets both read (its readers share the lock), and one of the
// commits fails and is retried. Here the second read waits lockWaitMs, then goes on without locks (store.ts header).
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import pg from "pg";
import { DocStore, lockWaitFor, type Transaction } from "..";
import { createTestDb, pgGate, type TestDb } from "../testing";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
let db: TestDb;
let store: DocStore;
beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
});
afterAll(() => db?.drop());

const WAIT = 200;

/** Runs the bodies at once; in its first attempts each waits after `reads` until every other one got there too. */
async function together(bodies: ((tx: Transaction, meet: () => Promise<void>) => Promise<void>)[], opts: { lockWaitMs?: number } = { lockWaitMs: WAIT }) {
  let attempts = 0;
  const gates = bodies.map(() => Promise.withResolvers<void>());
  await Promise.all(
    bodies.map((body, i) =>
      store.runTransaction(async (tx) => {
        attempts++;
        await body(tx, async () => {
          gates[i].resolve();
          await Promise.all(gates.map((g) => g.promise));
        });
      }, opts)
    )
  );
  return attempts;
}
const n = async (path: string) => (await store.get(path))?.data.n;

describe("transactions that wait for each other", () => {
  for (const exists of [true, false]) {
    test(`two hold the same ${exists ? "document" : "missing document"}: both succeed, one after a retry`, async () => {
      const path = `tc/same-${exists}`;
      if (exists) await store.set(path, { n: 0 });
      const add = async (tx: Transaction, meet: () => Promise<void>) => {
        const d = await tx.get(path);
        await meet();
        tx.set(path, { n: ((d?.data.n as number) ?? 0) + 1 });
      };
      expect(await together([add, add])).toBe(3);
      expect(await n(path)).toBe(2);
      expect(await together([add, add, add])).toBeGreaterThanOrEqual(5);
      expect(await n(path)).toBe(5);
    });
  }

  test("a shared read with writes elsewhere needs no retry", async () => {
    await store.set("tc/shared", { n: 1 });
    const to = (id: string) => async (tx: Transaction, meet: () => Promise<void>) => {
      await tx.get("tc/shared");
      await meet();
      tx.set(`tc/${id}`, { n: 1 });
    };
    expect(await together([to("o1"), to("o2")])).toBe(2);
  });

  test("the same through a query", async () => {
    await store.set("tcq/a", { n: 1 });
    const spec = { parent: "tcq", collectionId: "tcq", allDescendants: false, where: [], orderBy: [] } as any;
    const add = async (tx: Transaction, meet: () => Promise<void>) => {
      const [d] = await tx.query(spec);
      await meet();
      tx.set("tcq/a", { n: (d.data.n as number) + 1 });
    };
    expect(await together([add, add])).toBe(3);
    expect(await n("tcq/a")).toBe(3);
  });

  for (const exists of [true, false]) {
    test(`crossed reads of ${exists ? "documents" : "missing documents"}: no write skew`, async () => {
      const [a, b] = [`tc/skew-a-${exists}`, `tc/skew-b-${exists}`];
      if (exists) await Promise.all([store.set(a, { n: 0 }), store.set(b, { n: 0 })]);
      // Each takes its own document only while neither is taken: exactly one may.
      const take = (own: string, other: string) => async (tx: Transaction, meet: () => Promise<void>) => {
        const mine = await tx.get(own);
        await meet();
        const theirs = await tx.get(other);
        if (!mine?.data.n && !theirs?.data.n) tx.set(own, { n: 1 });
      };
      await together([take(a, b), take(b, a)]);
      expect(((await n(a)) ?? 0) as number + (((await n(b)) ?? 0) as number)).toBe(1);
    });
  }

  test("a transaction without locks never sees half of another one", async () => {
    await Promise.all([store.set("tc/h1", { n: 1 }), store.set("tc/h2", { n: 1 })]);
    const seen: unknown[] = [];
    const read = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const writer = store.runTransaction(async (tx) => {
      await tx.get("tc/h1");
      held.resolve();
      await read.promise;
      tx.set("tc/h1", { n: 2 });
      tx.set("tc/h2", { n: 2 });
    });
    await held.promise;
    let attempts = 0;
    await store.runTransaction(
      async (tx) => {
        attempts++;
        const one = await tx.get("tc/h1");
        read.resolve();
        await writer;
        const two = await tx.get("tc/h2");
        seen.push([one!.data.n, two!.data.n]);
      },
      { lockWaitMs: WAIT }
    );
    expect(seen).toEqual([[2, 2]]);
    expect(attempts).toBe(2);
  });

  test("a write to a document the transaction did not read waits as long as it takes", async () => {
    await store.set("tc/blind", { n: 1 });
    const held = Promise.withResolvers<void>();
    const holder = store.runTransaction(async (tx) => {
      await tx.get("tc/blind");
      held.resolve();
      await Bun.sleep(WAIT * 3);
      tx.set("tc/blind", { n: 2 });
    });
    await held.promise;
    let attempts = 0;
    await store.runTransaction(
      async (tx) => {
        attempts++;
        tx.update("tc/blind", { m: 1 });
      },
      { lockWaitMs: WAIT }
    );
    await holder;
    expect(attempts).toBe(1);
    expect((await store.get("tc/blind"))!.data).toEqual({ n: 2, m: 1 });
  });

  test("a queue that moves is no reason to give up: 40 at once, one attempt each", async () => {
    await store.set("tc/hot", { n: 0 });
    let attempts = 0;
    await Promise.all(
      Array.from({ length: 40 }, () =>
        store.runTransaction(
          async (tx) => {
            attempts++;
            const d = await tx.get("tc/hot");
            await Bun.sleep(15);
            tx.set("tc/hot", { n: (d!.data.n as number) + 1 });
          },
          { lockWaitMs: 400 }
        )
      )
    );
    expect(await n("tc/hot")).toBe(40);
    expect(attempts).toBe(40);
  }, 15_000);

  test("retries wait longer, up to 8 s", () => {
    expect([0, 1, 2, 3, 200].map((i) => lockWaitFor(i))).toEqual([2000, 4000, 8000, 8000, 8000]);
    expect(lockWaitFor(3, 0)).toBe(0);
  });

  test("a callback that fails while its reads run leaves no open transaction on the connection", async () => {
    await store.set("tc/left", { n: 1 });
    const pool = new pg.Pool({ connectionString: db.url, max: 1 });
    const one = new DocStore(pool);
    const holder = await db.pool.connect();
    await holder.query("begin");
    await holder.query("select 1 from docstore_docs where path = 'tc/left' for update");
    const reads: Promise<unknown>[] = [];
    const run = one.runTransaction(
      async (tx) => {
        reads.push(tx.get("tc/left").catch(() => {}), tx.get("tc/left").catch(() => {}));
        await new Promise((r) => setTimeout(r, 50));
        throw new Error("no");
      },
      { lockWaitMs: WAIT }
    );
    await expect(run).rejects.toThrow("no");
    await Promise.all(reads);
    await holder.query("rollback");
    holder.release();
    // The pool's only connection: this write must be stored for everyone at once.
    await one.set("tc/left", { n: 2 });
    await pool.query("update docstore_docs set data = '{\"n\":3}' where path = 'tc/left'");
    expect(await n("tc/left")).toBe(3);
    await pool.end();
  });
});
