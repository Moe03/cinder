// cinder backup / restore: a Cinder database out to Firestore's export format and back.
//
// 1. Round trip: backup -> restore into an empty database -> every row is identical, and the built-in verify passes.
// 2. The export is read back by @cinderdb/backfill's reader (the format cinder-backfill load understands).
// 3. Parity: the Firestore emulator imports the backup, and every document it then serves equals what Cinder's REST
//    API serves for the same document. `bun run test` starts the emulator (scripts/with-emulators.ts); run alone,
//    it uses CINDER_TEST_FIRESTORE_EMULATOR (default 127.0.0.1:18880, project demo-wp8) and skips when nothing
//    answers there, or fails with CINDER_TEST_REQUIRE_SERVICES=1.
// Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocStore } from "@cinderdb/core";
import { createTestDb, pgGate, requireService, type TestDb } from "@cinderdb/core/testing";
import { ExportSource } from "@cinderdb/backfill/export-reader";
import { fromTypedFields, toFirestoreDoc } from "@cinderdb/rest/firestore-json";
import { runBackup, runRestore } from "../backup/backup";
import { LogEncoder } from "../backup/leveldb-writer";
import { readLogRecords } from "@cinderdb/backfill/leveldb-log";
import { migrate } from "../server";
import pg from "pg";
import { createAuthServer } from "@cinderdb/auth/server";
import { Auth } from "@cinderdb/auth/admin";
import { createStorage, fsAdapter } from "@cinderdb/storage";
import { AUTH_TABLES } from "../backup/extras";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const EMU = process.env.CINDER_TEST_FIRESTORE_EMULATOR ?? "127.0.0.1:18880";
const PROJECT = process.env.CINDER_TEST_FIRESTORE_PROJECT ?? process.env.CINDER_TEST_EMULATOR_PROJECT ?? "demo-wp8";
const quiet = () => {};

// Every Firestore value type, nested maps and arrays, odd field names and ids.
const DOCS: Record<string, Record<string, unknown>> = {
  "types/all": {
    n: { nullValue: null },
    b: { booleanValue: true },
    f: { booleanValue: false },
    i: { integerValue: "-42" },
    zero: { integerValue: "0" },
    maxSafe: { integerValue: String(Number.MAX_SAFE_INTEGER) },
    maxInt: { integerValue: "9223372036854775807" },
    minInt: { integerValue: "-9223372036854775808" },
    int53: { integerValue: "9007199254740993" },
    ints: { arrayValue: { values: [{ integerValue: "9007199254740992" }, { doubleValue: 9007199254740992 }] } },
    d: { doubleValue: 1.5 },
    negZero: { doubleValue: -0 },
    nan: { doubleValue: "NaN" },
    inf: { doubleValue: "Infinity" },
    ninf: { doubleValue: "-Infinity" },
    s: { stringValue: "héllo wörld ✓" },
    empty: { stringValue: "" },
    nul: { stringValue: "a\u0000b" },
    long: { stringValue: "x".repeat(70_000) },
    ts: { timestampValue: "2026-01-02T03:04:05.123456Z" },
    tsOld: { timestampValue: "1901-06-01T00:00:00Z" },
    by: { bytesValue: "AAEC/w==" },
    ref: { referenceValue: `projects/${PROJECT}/databases/(default)/documents/users/u1/posts/p1` },
    geo: { geoPointValue: { latitude: 52.52, longitude: -13.4 } },
    arr: { arrayValue: { values: [{ integerValue: "1" }, { stringValue: "a" }, { nullValue: null }, { mapValue: { fields: { k: { integerValue: "2" } } } }] } },
    emptyArr: { arrayValue: {} },
    emptyMap: { mapValue: {} },
    m: { mapValue: { fields: { "a.b": { stringValue: "dot" }, inner: { mapValue: { fields: { z: { booleanValue: false }, list: { arrayValue: { values: [{ doubleValue: 0.25 }] } } } } } } } },
    vec: { mapValue: { fields: { __type__: { stringValue: "__vector__" }, value: { arrayValue: { values: [{ doubleValue: 1 }, { doubleValue: 2.5 }] } } } } },
    "weird key/with slash": { stringValue: "ok" },
    __t: { stringValue: "reserved-looking key" },
  },
  "types/empty-doc": {},
  "users/u1": { name: { stringValue: "Ada" } },
  "users/u1/posts/p1": { title: { stringValue: "nested" }, tags: { arrayValue: { values: [{ stringValue: "x" }, { stringValue: "y" }] } } },
  "users/u1/posts/p1/comments/c1": { body: { stringValue: "deep" } },
  "users/ü n i c ø d e": { ok: { booleanValue: true } },
  "users/__id7__": { ref: { referenceValue: `projects/${PROJECT}/databases/(default)/documents/users/__id-9223372036854775808__` } },
  "users/__id-9223372036854775808__": { ok: { booleanValue: true } },
  "users/__id7__/posts/__id10__": { title: { stringValue: "below a numeric id" } },
};

let a: TestDb;
let b: TestDb;
let src: TestDb;
let dst: TestDb;
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

beforeAll(async () => {
  [a, b, src, dst] = await Promise.all([createTestDb(), createTestDb(), createTestDb(), createTestDb()]);
  await Promise.all([a, b, src, dst].map((d) => migrate(d.pool, { log: quiet })));
  const store = new DocStore(a.pool);
  for (const [path, fields] of Object.entries(DOCS)) await store.set(path, fromTypedFields(fields));
  // Plenty of small documents, so the backup spans several fetches and output files.
  await store.commit(
    Array.from({ length: 1500 }, (_, i) => ({ op: "set", path: `bulk/d${String(i).padStart(5, "0")}`, data: { i, label: `doc ${i}`, at: { __t: "ts", s: 1767225600 + i, n: 0 } } }) as any)
  );
  // A tombstone is not part of a backup.
  await store.set("gone/x", { a: 1 });
  await store.delete("gone/x");
});

afterAll(async () => {
  await Promise.allSettled([a?.drop(), b?.drop(), src?.drop(), dst?.drop()]);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function rows(db: TestDb) {
  const r = await db.pool.query(`select path, data from docstore_docs where not deleted order by path`);
  return r.rows.map((x) => ({ path: x.path as string, data: x.data }));
}

describe("leveldb log writer", () => {
  test("records of every size split across blocks and read back intact", async () => {
    const enc = new LogEncoder();
    const sizes = [0, 1, 32761, 32762, 32768, 70_000, 5, 100_000];
    const records = sizes.map((n, k) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + k) & 0xff));
    for (const r of records) enc.add(r);
    const dir = tmp("cinder-log-");
    const file = join(dir, "output-0");
    await Bun.write(file, enc.take());
    const back: Uint8Array[] = [];
    for await (const rec of readLogRecords(file)) back.push(rec.data);
    expect(back.length).toBe(records.length);
    for (let i = 0; i < records.length; i++) expect(Buffer.from(back[i]).equals(Buffer.from(records[i]))).toBe(true);
  });
});

describe("cinder backup and restore", () => {
  let dir = "";

  test("backup writes a Firestore export folder of every live document", async () => {
    dir = join(tmp("cinder-backup-"), "2026-12-26T00-00-00_test");
    const report = await runBackup({ pool: a.pool, out: dir, batch: 400, maxFileBytes: 64 * 1024 });
    const live = await rows(a);
    expect(report.documents).toBe(live.length);
    expect(report.collections.bulk).toBe(1500);
    expect(report.collections.gone).toBeUndefined();
    expect(report.files.length).toBeGreaterThan(1);
    const top = readdirSync(dir).sort();
    expect(top).toEqual(["2026-12-26T00-00-00_test.overall_export_metadata", "all_namespaces", "cinder", "cinder-backup.json"]);
  });

  test("the backfill export reader reads it back to the same stored data", async () => {
    const src = new ExportSource(dir);
    const got = new Map<string, unknown>();
    for (const shard of await src.listShards()) for await (const item of src.readShard(shard, null)) got.set(item.doc.path, item.doc.data);
    const live = await rows(a);
    expect(got.size).toBe(live.length);
    for (const r of live) expect({ path: r.path, data: got.get(r.path) }).toEqual({ path: r.path, data: r.data });
  });

  test("restore into an empty database gives identical rows, and verify passes", async () => {
    const report = await runRestore({ url: b.url, from: dir });
    expect(report.ok).toBe(true);
    expect(report.verify?.ok).toBe(true);
    expect(report.verify?.totals.mismatched).toBe(0);
    expect(report.verify?.totals.missing).toBe(0);
    expect(await rows(b)).toEqual(await rows(a));
  });

  test("restore refuses a database that already has documents", async () => {
    await expect(runRestore({ url: b.url, from: dir, verify: false })).rejects.toThrow(/already has documents/);
  });

  test("a backup of some collection ids only", async () => {
    const d = join(tmp("cinder-backup-"), "posts-only");
    const report = await runBackup({ pool: a.pool, out: d, collectionIds: ["posts", "comments"] });
    expect(report.documents).toBe(3);
    expect(Object.keys(report.collections).sort()).toEqual(["comments", "posts"]);
  });

  test("backup refuses a folder that is not empty", async () => {
    await expect(runBackup({ pool: a.pool, out: dir })).rejects.toThrow(/not empty/);
  });
});

async function emulatorUp(): Promise<boolean> {
  try {
    return (await fetch(`http://${EMU}/`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

const emu = requireService(await emulatorUp(), `a Firestore emulator at ${EMU}`);
const ADMIN = { authorization: "Bearer owner", "content-type": "application/json" };

/** Sorted keys everywhere, so map order does not matter. */
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as any)[k])]));
  return v;
}

(emu ? describe : describe.skip)("parity: the Firestore emulator imports a cinder backup", () => {
  test("every document the emulator serves after import equals Cinder's REST document", async () => {
    const dir = join(tmp("cinder-backup-"), "emulator-import");
    // Small files: the import must follow every output file the metadata lists.
    await runBackup({ pool: a.pool, out: dir, maxFileBytes: 48 * 1024, projectId: PROJECT });
    const db = `projects/${PROJECT}/databases/(default)`;
    expect((await fetch(`http://${EMU}/emulator/v1/${db}/documents`, { method: "DELETE" })).ok).toBe(true);
    const imp = await fetch(`http://${EMU}/emulator/v1/projects/${PROJECT}:import`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ database: db, export_directory: join(dir, "emulator-import.overall_export_metadata") }),
    });
    expect(imp.status).toBe(200);
    const ctx = { projectId: PROJECT, database: "(default)" };
    const store = new DocStore(a.pool);
    const live = await rows(a);
    for (const { path } of live) {
      const r = await fetch(`http://${EMU}/v1/${db}/documents/${path.split("/").map(encodeURIComponent).join("/")}`, { headers: ADMIN });
      expect({ path, status: r.status }).toEqual({ path, status: 200 });
      const theirs = (await r.json()) as any;
      const ours = toFirestoreDoc((await store.get(path))!, ctx);
      expect({ path, fields: canon(theirs.fields ?? {}) }).toEqual({ path, fields: canon(ours.fields ?? {}) });
    }
  }, 60_000);
});

describe("what the export format leaves out: document times, auth users, storage metadata", () => {
  const SECRET = "backup-auth-secret-" + "z".repeat(32);
  let fullDir = "";
  const authOf = async (db: TestDb) => {
    const pool = new pg.Pool({ connectionString: db.url, max: 3 });
    const server = createAuthServer({ pool, secret: SECRET, baseURL: "http://auth.test", rateLimit: false, firebaseBridge: null });
    await server.migrate();
    return { pool, admin: new Auth({ pool, secret: SECRET, issuer: server.issuer, audience: server.audience }) };
  };
  const times = async (db: TestDb) =>
    (await db.pool.query(`select path, create_time::text as c, update_time::text as u from docstore_docs where not deleted order by path`)).rows;
  const authRows = async (pool: pg.Pool) => {
    const out: Record<string, unknown[]> = {};
    for (const t of AUTH_TABLES) out[t] = (await pool.query(`select * from "${t}" order by 1`)).rows;
    return out;
  };

  test("a round trip keeps createTime and updateTime, every auth user (with password and claims) and object metadata", async () => {
    const [from, to] = await Promise.all([authOf(src), authOf(dst)]);
    const storeDir = tmp("cinder-backup-storage-");
    const adapter = fsAdapter({ root: storeDir });
    const storage = createStorage({ adapter, defaultBucket: "default" });
    try {
      // Documents created, then some updated later: create and update times differ, and differ between documents.
      const store = new DocStore(src.pool);
      await store.commit([
        { op: "set", path: "orders/o1", data: { n: 1 } },
        { op: "set", path: "orders/o2", data: { n: 2 } },
      ] as any);
      await Bun.sleep(20);
      await store.commit([{ op: "set", path: "orders/o1", data: { n: 10 } }, { op: "set", path: "orders/o1/lines/l1", data: { sku: "x" } }] as any);
      // An old document, as a migrated one would be.
      await src.pool.query(`update docstore_docs set create_time = '2019-03-04 05:06:07.123456+00', update_time = '2021-08-09 10:11:12.654321+00' where path = 'orders/o2'`);
      const before = await times(src);
      expect(before.find((r) => r.path === "orders/o1")!.c).not.toBe(before.find((r) => r.path === "orders/o1")!.u);

      await from.admin.createUser({ uid: "u-ada", email: "ada@example.com", password: "correct horse 1", displayName: "Ada" });
      await from.admin.createUser({ uid: "u-grace", email: "grace@example.com", emailVerified: true, disabled: true });
      await from.admin.setCustomUserClaims("u-ada", { role: "admin" });

      const bucket = storage.bucket("default");
      await bucket.file("avatars/ada.png").save(new Uint8Array([1, 2, 3]), { contentType: "image/png", metadata: { cacheControl: "public, max-age=60", metadata: { owner: "u-ada" } } } as any);
      await bucket.file("docs/readme.txt").save("hello", { contentType: "text/plain" } as any);

      const dir = (fullDir = join(tmp("cinder-backup-"), "full"));
      const report = await runBackup({ pool: src.pool, out: dir, storage: adapter });
      expect(report.documents).toBe(3);
      expect(report.auth).toEqual({ user: 2, account: 1, twoFactor: 0, cinder_mfa_factor: 0 });
      expect(report.storageObjects).toBe(2);
      expect(readdirSync(join(dir, "cinder")).sort()).toEqual(["auth", "document-times.ndjson.gz", "storage-objects.ndjson.gz"]);

      // The metadata of the restored store's copies was lost (as a plain byte copy of a bucket loses it).
      const copyDir = tmp("cinder-restore-storage-");
      const target = fsAdapter({ root: copyDir });
      for (const key of ["default/avatars/ada.png", "default/docs/readme.txt"]) {
        const got = (await adapter.get(key))!;
        await target.put(key, got.body, {});
      }

      const restored = await runRestore({ url: dst.url, from: dir, storage: target });
      expect(restored.ok).toBe(true);
      expect(restored.documentTimes).toBe(true);
      expect(restored.auth).toEqual({ user: 2, account: 1, twoFactor: 0, cinder_mfa_factor: 0 });
      expect(restored.storage).toMatchObject({ objects: 2, updated: 2, unchanged: 0, missing: [], sizeMismatch: [] });

      expect(await times(dst)).toEqual(before);
      expect(await authRows(to.pool)).toEqual(await authRows(from.pool));
      const ada = await to.admin.getUser("u-ada");
      expect(ada).toMatchObject({ email: "ada@example.com", displayName: "Ada", customClaims: { role: "admin" } });
      expect((await to.admin.getUser("u-grace")).disabled).toBe(true);
      const png = (await target.head("default/avatars/ada.png"))!;
      expect(png).toMatchObject({ contentType: "image/png", cacheControl: "public, max-age=60", metadata: { owner: "u-ada" }, size: 3 });
      expect((await target.head("default/docs/readme.txt"))!.contentType).toBe("text/plain");

      // Restoring again: documents and users are refused, so nothing is half-applied.
      await expect(runRestore({ url: dst.url, from: dir, verify: false })).rejects.toThrow(/already has documents/);
    } finally {
      await Promise.allSettled([from.pool.end(), to.pool.end()]);
    }
  });

  test("restore into a database without the auth tables says what to run; --no-auth restores documents only", async () => {
    const dir = fullDir;
    const empty = await createTestDb();
    try {
      await migrate(empty.pool, { log: quiet });
      await expect(runRestore({ url: empty.url, from: dir, verify: false })).rejects.toThrow(/no auth tables.*cinder db migrate/);
      const r = await runRestore({ url: empty.url, from: dir, auth: false });
      expect(r.ok).toBe(true);
      expect(r.auth).toBeUndefined();
      expect((await empty.pool.query(`select count(*)::int as n from docstore_docs`)).rows[0].n).toBe(3);
    } finally {
      await empty.drop();
    }
  });

  test("a plain Firestore export (no cinder/ folder) still restores, with the snapshot time", async () => {
    const d = join(tmp("cinder-backup-"), "plain");
    await runBackup({ pool: a.pool, out: d, collectionIds: ["posts"], auth: false });
    rmSync(join(d, "cinder"), { recursive: true });
    const empty = await createTestDb();
    try {
      await migrate(empty.pool, { log: quiet });
      const r = await runRestore({ url: empty.url, from: d });
      expect(r).toMatchObject({ ok: true, documentTimes: false });
    } finally {
      await empty.drop();
    }
  });
});
