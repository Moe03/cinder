// Server-side onSnapshot follows the admin store's configuration: a pool passed to configureDocstore() or
// createFirestore(), or CINDER_DATABASE_URL (with DOCSTORE_DATABASE_URL as the older fallback), with no
// configureRealtime() call. Also type-checks the onSnapshot overloads (callbacks are not implicit any).
import { afterAll as _afterAll, afterEach as _afterEach, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import pg from "pg";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { closeDocstore, configureDocstore, createFirestore, getFirestore, type DocumentSnapshot, type QuerySnapshot } from "..";

const { afterAll, afterEach, beforeAll, describe, test } = await pgGate({
  afterAll: _afterAll,
  afterEach: _afterEach,
  beforeAll: _beforeAll,
  describe: _describe,
  test: _test,
});

let db: TestDb;
const ENV = ["CINDER_DATABASE_URL", "DOCSTORE_DATABASE_URL"] as const;
const saved: Record<string, string | undefined> = {};

async function waitFor(fn: () => boolean, ms = 4000, what = "condition") {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  db = await createTestDb();
  for (const k of ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  await createFirestore({ pool: db.pool }).ensureSchema();
});

afterEach(async () => {
  await closeDocstore();
  configureDocstore({});
  for (const k of ENV) delete process.env[k];
});

afterAll(async () => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await db?.drop();
});

describe("admin onSnapshot without configureRealtime()", () => {
  test("configureDocstore({ pool }) serves document and query listeners from that pool", async () => {
    const pool = new pg.Pool({ connectionString: db.url, max: 5 });
    try {
      configureDocstore({ pool });
      const fs = getFirestore();
      const docs: (Record<string, unknown> | undefined)[] = [];
      const sizes: number[] = [];
      // No annotations: the overloads type the snapshot parameters.
      const offDoc = fs.doc("cfg1/a").onSnapshot((s) => docs.push(s.exists ? s.data() : undefined));
      const offQuery = fs.collection("cfg1").onSnapshot({ next: (s) => sizes.push(s.size), error: (e) => sizes.push(-1 - e.message.length) });
      await waitFor(() => docs.length === 1 && sizes.length === 1, 4000, "initial snapshots");
      expect(docs[0]).toBeUndefined();
      expect(sizes[0]).toBe(0);
      await fs.doc("cfg1/a").set({ v: 1 });
      await waitFor(() => docs.length === 2 && sizes.length === 2, 4000, "update");
      expect(docs[1]).toEqual({ v: 1 });
      expect(sizes[1]).toBe(1);
      offDoc();
      offQuery();
    } finally {
      await closeDocstore();
      await pool.end();
    }
  });

  test("CINDER_DATABASE_URL alone is enough", async () => {
    process.env.CINDER_DATABASE_URL = db.url;
    const fs = getFirestore();
    const seen: unknown[] = [];
    const errors: Error[] = [];
    const off = fs.doc("cfg2/a").onSnapshot(
      (s: DocumentSnapshot) => seen.push(s.data()),
      (e: Error) => errors.push(e)
    );
    await waitFor(() => seen.length === 1 || errors.length > 0, 4000, "initial snapshot");
    expect(errors).toEqual([]);
    await fs.doc("cfg2/a").set({ v: 2 });
    await waitFor(() => seen.length === 2, 4000, "update");
    expect(seen[1]).toEqual({ v: 2 });
    off();
  });

  test("the older DOCSTORE_DATABASE_URL still works", async () => {
    process.env.DOCSTORE_DATABASE_URL = db.url;
    const seen: number[] = [];
    const off = getFirestore()
      .collection("cfg3")
      .onSnapshot((s: QuerySnapshot) => seen.push(s.size));
    await waitFor(() => seen.length === 1, 4000, "initial snapshot");
    await getFirestore().doc("cfg3/x").set({ v: 3 });
    await waitFor(() => seen.length === 2, 4000, "update");
    expect(seen).toEqual([0, 1]);
    off();
  });

  test("createFirestore({ pool }) listeners use that instance's pool", async () => {
    const fs = createFirestore({ pool: db.pool });
    const seen: unknown[] = [];
    const off = fs.doc("cfg4/a").onSnapshot((s) => seen.push(s.get("v")));
    await waitFor(() => seen.length === 1, 4000, "initial snapshot");
    await fs.doc("cfg4/a").set({ v: 4 });
    await waitFor(() => seen.length === 2, 4000, "update");
    expect(seen).toEqual([undefined, 4]);
    off();
  });

  test("with nothing configured the error names CINDER_DATABASE_URL and configureDocstore", async () => {
    const errors: Error[] = [];
    getFirestore().doc("cfg5/a").onSnapshot(
      () => {},
      (e) => errors.push(e)
    );
    await waitFor(() => errors.length === 1, 4000, "error");
    expect(errors[0].message).toContain("CINDER_DATABASE_URL");
    expect(errors[0].message).toContain("configureDocstore({ pool })");
  });
});
