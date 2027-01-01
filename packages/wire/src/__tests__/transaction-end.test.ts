// A server transaction that is ended from outside (its idle timer, a shutdown, a retry that names it) while one of its
// requests is still running. The connection must only be rolled back and given back once that request is done.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import pg from "pg";
import { ensureSchema } from "@cinderdb/core";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { FirestoreService } from "../firestore";
import { ADMIN_TOKEN, allowAll, startCinder } from "./harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

const database = "projects/p/databases/(default)";
const doc = (path: string) => `${database}/documents/${path}`;
const set = (path: string, n: number, extra: object = {}) => ({ update: { name: doc(path), fields: { n: { integerValue: String(n) } } }, ...extra });
const admin = { admin: true, owner: "admin", uid: null, info: { headers: {}, transport: "grpc" } } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  await ensureSchema(db.pool);
});
afterAll(() => db?.drop());

function service(over: Partial<ConstructorParameters<typeof FirestoreService>[0]> = {}, max = 4) {
  const pool = new pg.Pool({ connectionString: db.url, max });
  const svc = new FirestoreService({ pool, policy: allowAll, authenticate: async () => null, ...over });
  return { pool, svc };
}

/** Holds a document's lock on a connection of its own. */
async function hold(path: string) {
  const c = new pg.Client({ connectionString: db.url });
  await c.connect();
  await c.query("begin");
  await c.query("select 1 from docstore_docs where path = $1 for update", [path]);
  return async () => {
    await c.query("rollback");
    await c.end();
  };
}

const value = async (path: string) => (await db.pool.query("select data->>'n' as n from docstore_docs where path = $1 and not deleted", [path])).rows[0]?.n;
const openTransactions = async () =>
  (await db.pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'")).rows[0].n;

describe("a transaction ended while it is in use", () => {
  for (const how of ["retry", "idle timer", "shutdown"] as const) {
    test(`${how}: a running commit is all or nothing`, async () => {
      const { pool, svc } = service(how === "idle timer" ? { transactionIdleMs: 250 } : {});
      const [a, b, missing] = ["a", "b", "missing"].map((x) => `end/${how.replace(" ", "-")}-${x}`);
      await svc.commit(admin, { database, writes: [set(a, 1), set(b, 1)] });
      const release = await hold(b);
      const { transaction } = (await svc.beginTransaction(admin, svc.database(database), {}).then((t) => ({ transaction: t.id })));
      // Fails at its last write, so nothing of it may stay.
      const commit = svc.commit(admin, { database, transaction, writes: [set(a, 2), set(b, 2), set(missing, 2, { currentDocument: { exists: true } })] }).then(
        () => "ok",
        (e) => e.code
      );
      await sleep(100);
      const other = how === "retry" ? svc.beginTransaction(admin, svc.database(database), { readWrite: { retryTransaction: transaction } }) : how === "shutdown" ? svc.close() : sleep(400);
      await sleep(400);
      await release();
      expect(await commit).toBe("not-found");
      await other;
      expect([await value(a), await value(b), await value(missing)]).toEqual(["1", "1", undefined]);
      await svc.close();
      await pool.end();
      expect(await openTransactions()).toBe(0);
    }, 20_000);
  }

  test("a read that waits for a lock leaves no open transaction on the connection", async () => {
    const { pool, svc } = service({ transactionLockWaitMs: 400 }, 1);
    await svc.commit(admin, { database, writes: [set("end/r", 1)] });
    const release = await hold("end/r");
    const t = await svc.beginTransaction(admin, svc.database(database), {});
    const read = svc.getDocument(admin, { name: doc("end/r"), transaction: t.id }).then(
      () => "ok",
      (e) => e.code
    );
    await sleep(100);
    await svc.rollback(admin, { database, transaction: t.id });
    await read;
    await release();
    // The pool's only connection: a write on it must be stored for everyone at once.
    await pool.query("update docstore_docs set data = '{\"n\":7}' where path = 'end/r'");
    expect(await value("end/r")).toBe("7");
    await svc.close();
    await pool.end();
  }, 20_000);

  test("a transaction that waits for a connection when the server shuts down is not opened", async () => {
    const { pool, svc } = service({}, 1);
    const only = await pool.connect();
    const begin = svc.beginTransaction(admin, svc.database(database), {}).then(
      () => "ok",
      (e) => e.code
    );
    await sleep(50);
    await svc.close();
    only.release();
    expect(await begin).toBe("unavailable");
    expect(await Promise.race([pool.end().then(() => "ended"), sleep(3000)])).toBe("ended");
  }, 20_000);

  test("firebase-admin runs a transaction the server has ended again", async () => {
    const c = await startCinder({ transactionIdleMs: 300 });
    const app = initializeApp({ projectId: "demo-wire" }, "transaction-end");
    const fs = getFirestore(app);
    fs.settings({ host: `127.0.0.1:${c.port}`, ssl: false, customHeaders: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    const ref = fs.doc("end/admin");
    await ref.set({ n: 1 });
    let attempts = 0;
    await fs.runTransaction(async (tx) => {
      const n = (await tx.get(ref)).data()!.n;
      if (++attempts === 1) await sleep(700);
      tx.update(ref, { n: n + 1 });
    });
    expect([attempts, (await ref.get()).data()!.n]).toEqual([2, 2]);
    await fs.terminate();
    await deleteApp(app);
    await c.close();
  }, 20_000);
});
