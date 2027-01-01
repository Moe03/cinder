// End to end: a sample Firebase app and the Firebase emulator suite (Firestore, Auth, Storage, on free ports),
// seeded with nested subcollections, 1,000 password users, 500 storage objects, firestore.indexes.json and rules,
// taken through `cinder migrate init && cinder migrate run --to-emulator-rehearsal` to Cinder. The CLI is killed
// at every step and run again; the result must have zero differences and no duplicates. Then: users sign in with
// their old passwords, a stored file URL resolves, and `cinder migrate rollback` brings post-fence writes back to
// Firestore.
//
// Needs the firebase CLI and Java (for the emulators) and Postgres at CINDER_TEST_PG (default postgres://localhost:5432).
// Without them the test is skipped, saying why; with CINDER_TEST_REQUIRE_SERVICES=1 (scripts/test-all.ts) it fails.
// The emulators get a private TMPDIR: the Storage emulator keeps blobs under $TMPDIR/firebase/storage, which every
// emulator on the machine shares, and another one stopping deletes them.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, scrypt as scryptCb } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";

const HERE = import.meta.dir;
const PKG = resolve(HERE, "..");
const BIN = join(PKG, "src", "migrate-bin.ts");
const FIXTURE = join(HERE, "fixtures", "sample-app");
// The database name in CINDER_TEST_PG, if any, is ignored: other packages want it there (see .github/workflows).
const PG_ROOT = (process.env.CINDER_TEST_PG ?? "postgres://localhost:5432").replace(/^(\w+:\/\/[^/]*)\/[^/?]*/, "$1");
const PROJECT = "demo-cinder-wp7";
const BUCKET = `${PROJECT}.appspot.com`;
const usedPorts = new Set<number>();
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => (usedPorts.has(port) ? freePort().then(res, rej) : (usedPorts.add(port), res(port))));
    });
  });
}
const PORTS = { firestore: await freePort(), firestoreWs: await freePort(), auth: await freePort(), storage: await freePort(), hub: await freePort(), logging: await freePort() };
const HOSTS = { firestore: `127.0.0.1:${PORTS.firestore}`, auth: `127.0.0.1:${PORTS.auth}`, storage: `127.0.0.1:${PORTS.storage}` };
const USERS = 1000;
const OBJECTS = 500;
// The hash parameters of the "project": the same shape the console shows.
const HASH = { signerKey: "jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==", saltSeparator: "Bw==", rounds: 8, memCost: 14 };

function missingTools(): string | null {
  for (const t of ["firebase", "java"]) if (spawnSync("which", [t]).status !== 0) return `${t} not on PATH`;
  return null;
}
const SKIP = process.env.CINDER_SKIP_EMULATOR_E2E ? "CINDER_SKIP_EMULATOR_E2E is set" : missingTools();
if (SKIP && process.env.CINDER_TEST_REQUIRE_SERVICES === "1") throw new Error(`[cli e2e] cannot run (${SKIP}) and CINDER_TEST_REQUIRE_SERVICES=1`);
if (SKIP) console.warn(`[cli e2e] skipped: ${SKIP}`);

// Outside any git work tree: the codemod step refuses to edit a dirty one.
const TMP = join(realpathSync(tmpdir()), `cinder-migrate-e2e-${randomBytes(4).toString("hex")}`);
const EMU_TMP = `${TMP}-emulator-tmp`;
const DB = `cinder_wp7_e2e_${randomBytes(4).toString("hex")}`;
const DB_URL = `${PG_ROOT}/${DB}`;
let emulators: ChildProcess | null = null;
let rootPool: pg.Pool | null = null;
let pool: pg.Pool;
let staticServer: ReturnType<typeof Bun.serve> | null = null;
const emuLog: string[] = [];

interface Run {
  code: number | null;
  signal: string | null;
  out: string;
}

async function cli(args: string[], env: Record<string, string> = {}): Promise<Run> {
  const p = Bun.spawn(["bun", BIN, ...args], {
    cwd: TMP,
    env: { ...process.env, CINDER_DATABASE_URL: DB_URL, FIRESTORE_EMULATOR_HOST: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { code: p.exitCode, signal: p.signalCode == null ? null : String(p.signalCode), out: out + err };
}

function scrypt(password: string, salt: Buffer, N: number, r: number): Promise<Buffer> {
  return new Promise((res, rej) => scryptCb(password, salt, 32, { N, r, p: 1, maxmem: 256 * N * r + 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
}

/** Firebase's modified scrypt: AES-256-CTR of the signer key, keyed by scrypt(password, salt + separator). */
async function firebaseHash(password: string, saltB64: string): Promise<string> {
  const { createCipheriv } = await import("node:crypto");
  const salt = Buffer.concat([Buffer.from(saltB64, "base64"), Buffer.from(HASH.saltSeparator, "base64")]);
  const key = await scrypt(password, salt, 2 ** HASH.memCost, HASH.rounds);
  const c = createCipheriv("aes-256-ctr", key, Buffer.alloc(16, 0));
  return Buffer.concat([c.update(Buffer.from(HASH.signerKey, "base64")), c.final()]).toString("base64");
}

async function waitFor(what: string, fn: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${emuLog.join("").slice(-3000)}`);
    await Bun.sleep(300);
  }
}

async function adminDb() {
  process.env.FIRESTORE_EMULATOR_HOST = HOSTS.firestore;
  const { initializeApp, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = getApps().find((a) => a.name === "e2e") ?? initializeApp({ projectId: PROJECT }, "e2e");
  return getFirestore(app);
}

async function seedFirestore() {
  const { Timestamp, GeoPoint, FieldValue } = await import("firebase-admin/firestore");
  const db = await adminDb();
  const w = db.bulkWriter();
  for (let u = 0; u < 40; u++) {
    w.set(db.doc(`users/u${u}`), { name: `User ${u}`, age: 20 + (u % 30), tags: ["a", `t${u % 5}`], joined: Timestamp.fromMillis(1_700_000_000_000 + u * 1000), meta: { score: u * 1.5, ok: u % 2 === 0, none: null } });
    for (let o = 0; o < 3; o++) {
      w.set(db.doc(`users/u${u}/orders/o${o}`), { total: u * 10 + o, status: o === 0 ? "open" : "closed", createdAt: Timestamp.fromMillis(1_710_000_000_000 + o * 60_000) });
      for (let i = 0; i < 2; i++) w.set(db.doc(`users/u${u}/orders/o${o}/items/i${i}`), { sku: `sku-${(u + i) % 7}`, qty: i + 1, where: new GeoPoint(52.5 + i / 10, 13.4) });
    }
  }
  for (let p = 0; p < 20; p++) w.set(db.doc(`products/p${p}`), { title: `Product ${p}`, price: p * 2.5, bytes: Buffer.from([p, 1, 2]), ref: db.doc(`users/u${p}`), at: FieldValue.serverTimestamp() });
  // A document that stores a file URL the way apps do (a Firebase download URL).
  w.set(db.doc("products/with-file"), {
    title: "Has a receipt",
    receipt: `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent("receipts/u0/r0.pdf")}?alt=media&token=8c1f2e1a-demo`,
    gallery: [`https://storage.googleapis.com/${BUCKET}/files/f1.txt`],
  });
  await w.close();
}

async function seedAuth() {
  const users: Record<string, unknown>[] = [];
  const jobs: Promise<void>[] = [];
  for (let i = 0; i < USERS; i++) {
    const salt = randomBytes(12).toString("base64");
    const u: Record<string, unknown> = { localId: `user${i}`, email: `user${i}@example.com`, emailVerified: i % 2 === 0, displayName: `User ${i}`, salt, createdAt: String(1_700_000_000_000 + i) };
    jobs.push(firebaseHash(`old-password-${i}`, salt).then((h) => void (u.passwordHash = h)));
    users.push(u);
  }
  await Promise.all(jobs);
  for (let i = 0; i < users.length; i += 250) {
    const r = await fetch(`http://${HOSTS.auth}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:batchCreate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: JSON.stringify({
        hashAlgorithm: "SCRYPT",
        signerKey: HASH.signerKey,
        saltSeparator: HASH.saltSeparator,
        rounds: HASH.rounds,
        memoryCost: HASH.memCost,
        users: users.slice(i, i + 250),
      }),
    });
    const body = (await r.json()) as { error?: unknown[] };
    if (!r.ok || body.error?.length) throw new Error(`batchCreate: ${r.status} ${JSON.stringify(body).slice(0, 500)}`);
  }
  // One user who signed up through the emulator (its stored hash is the emulator's fake one).
  const r = await fetch(`http://${HOSTS.auth}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "signup@example.com", password: "signed-up-pw", returnSecureToken: true }),
  });
  if (!r.ok) throw new Error(`signUp: ${r.status} ${await r.text()}`);
}

async function seedStorage() {
  const names = ["receipts/u0/r0.pdf", "files/f1.txt", ...Array.from({ length: OBJECTS - 2 }, (_, i) => `photos/${Math.floor(i / 50)}/img-${i}.bin`)];
  let next = 0;
  const one = async () => {
    while (next < names.length) {
      const name = names[next++];
      const body = name.endsWith(".pdf") ? Buffer.from("%PDF-1.4 receipt of u0") : randomBytes(64 + (next % 200));
      const r = await fetch(`http://${HOSTS.storage}/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "content-type": name.endsWith(".pdf") ? "application/pdf" : "application/octet-stream", authorization: "Bearer owner" },
        body,
      });
      if (!r.ok) throw new Error(`upload ${name}: ${r.status} ${await r.text()}`);
    }
  };
  await Promise.all(Array.from({ length: 16 }, one));
}

async function sourceDocCount(): Promise<number> {
  const db = await adminDb();
  const groups = ["users", "orders", "items", "products"];
  const counts = await Promise.all(groups.map(async (g) => (await db.collectionGroup(g).count().get()).data().count));
  return counts.reduce((a, b) => a + b, 0);
}

describe.skipIf(!!SKIP)("cinder migrate: rehearsal end to end against the emulators", () => {
  beforeAll(async () => {
    rootPool = new pg.Pool({ connectionString: `${PG_ROOT}/postgres`, max: 1 });
    await rootPool.query(`create database ${DB}`);
    pool = new pg.Pool({ connectionString: DB_URL, max: 4 });

    mkdirSync(TMP, { recursive: true });
    cpSync(FIXTURE, TMP, { recursive: true });
    const fj = JSON.parse(readFileSync(join(TMP, "firebase.json"), "utf8"));
    fj.emulators = {
      firestore: { host: "127.0.0.1", port: PORTS.firestore, websocketPort: PORTS.firestoreWs },
      auth: { host: "127.0.0.1", port: PORTS.auth },
      storage: { host: "127.0.0.1", port: PORTS.storage },
      hub: { host: "127.0.0.1", port: PORTS.hub },
      logging: { host: "127.0.0.1", port: PORTS.logging },
      ui: { enabled: false },
      singleProjectMode: true,
    };
    writeFileSync(join(TMP, "firebase.json"), JSON.stringify(fj, null, 2));
    writeFileSync(join(TMP, "hash-config.json"), JSON.stringify({ signIn: { hashConfig: { algorithm: "SCRYPT", signerKey: HASH.signerKey, saltSeparator: HASH.saltSeparator, rounds: HASH.rounds, memoryCost: HASH.memCost } } }));

    const env = { ...process.env };
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    delete env.FIRESTORE_EMULATOR_HOST;
    env.TMPDIR = EMU_TMP;
    mkdirSync(env.TMPDIR, { recursive: true });
    emulators = spawn("firebase", ["emulators:start", "--only", "firestore,auth,storage", "--project", PROJECT], { cwd: TMP, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    emulators.stdout!.on("data", (d) => emuLog.push(String(d)));
    emulators.stderr!.on("data", (d) => emuLog.push(String(d)));
    await waitFor("the emulators", async () => {
      const [a, b, c] = await Promise.all([
        fetch(`http://${HOSTS.firestore}/`).then((r) => r.ok),
        fetch(`http://${HOSTS.auth}/emulator/v1/projects/${PROJECT}/config`).then((r) => r.ok),
        fetch(`http://${HOSTS.storage}/storage/v1/b?project=${PROJECT}`).then((r) => r.status < 500),
      ]);
      return a && b && c;
    }, 120_000);

    const seeded = await Promise.allSettled([seedFirestore(), seedAuth(), seedStorage()]);
    for (const s of seeded) if (s.status === "rejected") throw s.reason;

    // Serves the Cinder storage folder the way a CDN or static server in front of it would.
    staticServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const p = decodeURIComponent(new URL(req.url).pathname);
        if (p.includes("..")) return new Response("bad", { status: 400 });
        const f = Bun.file(join(TMP, ".cinder", "storage-data", "objects", p));
        return f.size ? new Response(f) : new Response("not found", { status: 404 });
      },
    });
  }, 300_000);

  afterAll(async () => {
    staticServer?.stop(true);
    if (emulators?.pid) {
      try {
        process.kill(-emulators.pid, "SIGINT");
      } catch {}
      await new Promise((r) => setTimeout(r, 3000));
      try {
        process.kill(-emulators.pid, "SIGKILL");
      } catch {}
    }
    await pool?.end().catch(() => {});
    if (rootPool) {
      await rootPool.query(`drop database if exists ${DB} with (force)`).catch(() => {});
      await rootPool.end();
    }
    if (!process.env.CINDER_KEEP_E2E) rmSync(TMP, { recursive: true, force: true });
    rmSync(EMU_TMP, { recursive: true, force: true });
  }, 60_000);

  test("init writes the config from firebase.json and .firebaserc", async () => {
    const r = await cli(["init", "--mode", "rehearsal"]);
    expect(r.code).toBe(0);
    const c = JSON.parse(readFileSync(join(TMP, "cinder.migrate.json"), "utf8"));
    expect(c.project).toBe(PROJECT);
    expect(c.emulators).toEqual(HOSTS);
    expect(c.files).toMatchObject({ firestoreRules: "firestore.rules", firestoreIndexes: "firestore.indexes.json", storageRules: "storage.rules" });
    expect(readFileSync(join(TMP, ".cinder", ".gitignore"), "utf8")).toBe("*\n");
    // What a user edits by hand after init: the console's hash parameters, the public URL of the storage folder,
    // and the Cinder URLs for the codemod.
    c.auth.hashConfigFile = "hash-config.json";
    c.storage.publicBaseUrl = `http://127.0.0.1:${staticServer!.port}`;
    c.urls = { firestoreUrl: "ws://127.0.0.1:7101/docstore/ws", authUrl: "http://127.0.0.1:7201", storageUrl: "http://127.0.0.1:7301" };
    c.codemod.paths = ["src", "server"];
    writeFileSync(join(TMP, "cinder.migrate.json"), JSON.stringify(c, null, 2));
  });

  test("run --dry-run writes nothing", async () => {
    const r = await cli(["run", "--to-emulator-rehearsal", "--dry-run"]);
    expect(r.out).toContain("[dry run] Doctor");
    expect(existsSync(join(TMP, ".cinder", "state.json"))).toBe(false);
    const t = await pool.query(`select to_regclass('public.docstore_docs') t`);
    expect(t.rows[0].t).toBeNull();
  }, 120_000);

  test("plan lists every unsupported call with file and line", async () => {
    const r = await cli(["plan", "--rehearsal"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/src\/orders\.ts:4:\d+ +.*firebase\/messaging/);
    expect(r.out).toMatch(/src\/orders\.ts:22:\d+ +.*getMessaging/);
    const planJson = JSON.parse(readFileSync(join(TMP, ".cinder", "plan.json"), "utf8"));
    expect(planJson.unsupported.every((u: any) => u.file && u.line > 0)).toBe(true);
    expect(planJson.storageObjects[BUCKET]).toBe(OBJECTS);
    expect(Object.keys(planJson.rootCollections).sort()).toEqual(["products", "users"]);
  }, 120_000);

  test("killing the CLI at every step and running it again resumes, then the rehearsal ends with zero differences", async () => {
    const steps = ["doctor", "plan", "provision", "export", "backfill", "livecopy", "auth", "storage", "indexes", "rules", "codemod", "verify", "cutover"];
    const phase: Record<string, string> = { auth: "mid", storage: "mid" };
    for (const s of steps) {
      // plan already ran on its own above: --redo makes the flow run it again so it can be killed too.
      const args = ["run", "--to-emulator-rehearsal", ...(s === "plan" ? ["--redo", "plan"] : [])];
      const r = await cli(args, { CINDER_MIGRATE_FAULT: `${s}:${phase[s] ?? "after"}` });
      expect({ step: s, signal: r.signal, out: r.signal ? "" : r.out }).toEqual({ step: s, signal: "SIGKILL", out: "" });
      const st = JSON.parse(readFileSync(join(TMP, ".cinder", "state.json"), "utf8"));
      expect(st.steps[s].status).toBe("running");
    }
    const final = await cli(["run", "--to-emulator-rehearsal"]);
    if (final.code !== 0) console.error(final.out);
    expect(final.code).toBe(0);
    expect(final.out).toContain("was interrupted");
    expect(final.out).toContain("Rehearsal complete");

    const st = JSON.parse(readFileSync(join(TMP, ".cinder", "state.json"), "utf8"));
    for (const s of steps) expect([s, st.steps[s].status]).toEqual([s, "done"]);
    // The rules step ran the real @cinderdb/rules: both files checked (cinder-rules check) and compiled.
    expect(st.steps.rules.summary).toBe("2 rules files compile");
    expect(st.steps.rules.result).toMatchObject({ "firestore.rules": { service: "firestore", findings: [] }, "storage.rules": { service: "storage", findings: [] } });
    const v = JSON.parse(readFileSync(join(TMP, ".cinder", "verify.json"), "utf8"));
    expect(v.problems).toEqual([]);
    expect(v.firestore).toMatchObject({ missing: 0, extra: 0, mismatched: 0 });
    expect(v.firestore.sourceDocs).toBe(await sourceDocCount());
    expect(v.auth).toEqual({ sourceUsers: USERS + 1, migratedUsers: USERS + 1, sourcePasswords: USERS + 1, migratedPasswords: USERS + 1 });
    expect(v.storage[BUCKET]).toEqual({ source: OBJECTS, dest: OBJECTS, missing: 0, sizeMismatch: 0, extra: 0 });
    expect(v.urls).toMatchObject({ found: 2, resolved: 2, unresolved: [] });
  }, 600_000);

  test("no duplicates after all the reruns", async () => {
    const docs = await pool.query(`select count(*)::int n, count(distinct path)::int d from docstore_docs where not deleted`);
    expect(docs.rows[0].n).toBe(await sourceDocCount());
    expect(docs.rows[0].d).toBe(docs.rows[0].n);
    const nested = await pool.query(`select count(*)::int n from docstore_docs where coll_id = 'items' and not deleted`);
    expect(nested.rows[0].n).toBe(40 * 3 * 2);
    const users = await pool.query(`select count(*)::int n from "user"`);
    expect(users.rows[0].n).toBe(USERS + 1);
    const acc = await pool.query(`select max(c)::int m, count(*)::int n from (select "userId", count(*) c from account where "providerId" = 'credential' group by 1) x`);
    expect(acc.rows[0]).toEqual({ m: 1, n: USERS + 1 });
    const idx = await pool.query(`select count(*)::int n from pg_indexes where tablename = 'docstore_docs' and indexname like 'docstore\\_ix\\_%'`);
    expect(idx.rows[0].n).toBe(2);
  });

  test("migrated users sign in with their old passwords", async () => {
    const env = Object.fromEntries(
      readFileSync(join(TMP, ".cinder", "auth", "scrypt.env"), "utf8")
        .split("\n")
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
    );
    const { createAuthServer } = await import("@cinderdb/auth/server");
    const { firebaseScryptParamsFromEnv } = await import("@cinderdb/auth/scrypt");
    let handler: (r: Request) => Promise<Response> | Response = () => new Response("starting", { status: 503 });
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => handler(r) });
    const baseURL = `http://127.0.0.1:${srv.port}`;
    const authPool = new pg.Pool({ connectionString: DB_URL, max: 4 });
    try {
      const auth = createAuthServer({ pool: authPool, baseURL, secret: randomBytes(32).toString("hex"), firebaseScrypt: firebaseScryptParamsFromEnv(env), rateLimit: false, trustedOrigins: [baseURL] });
      handler = auth.handler;
      const signIn = (email: string, password: string) =>
        fetch(`${baseURL}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: baseURL }, body: JSON.stringify({ email, password }) });
      for (const i of [0, 417, 999]) {
        const ok = await signIn(`user${i}@example.com`, `old-password-${i}`);
        expect([i, ok.status]).toEqual([i, 200]);
        expect(((await ok.json()) as any).user.id).toBe(`user${i}`);
      }
      expect((await signIn("user5@example.com", "old-password-6")).status).toBe(401);
      expect((await signIn("signup@example.com", "signed-up-pw")).status).toBe(200);
    } finally {
      srv.stop(true);
      await authPool.end();
    }
  }, 60_000);

  test("a file URL stored in a document resolves on Cinder", async () => {
    const row = await pool.query(`select data->>'receipt' u from docstore_docs where path = 'products/with-file'`);
    const old = row.rows[0].u as string;
    expect(old).toContain("firebasestorage.googleapis.com");
    const { createStorage, fsAdapter } = await import("@cinderdb/storage");
    const { rewriteStorageUrl } = await import("@cinderdb/storage/migrate");
    const storage = createStorage({ adapter: fsAdapter({ root: join(TMP, ".cinder", "storage-data") }), publicBaseUrl: `http://127.0.0.1:${staticServer!.port}` });
    const url = await rewriteStorageUrl(old, { storage, buckets: [BUCKET] });
    expect(url).toStartWith(`http://127.0.0.1:${staticServer!.port}/`);
    const r = await fetch(url!);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("%PDF-1.4 receipt of u0");
  });

  test("the codemod moved the app's imports to Cinder and left the unsupported one", async () => {
    const firebaseTs = readFileSync(join(TMP, "src", "firebase.ts"), "utf8");
    expect(firebaseTs).toContain(`from "@cinderdb/web/app"`);
    expect(firebaseTs).toContain(`cinder: {`);
    expect(firebaseTs).toContain(`firestoreUrl: "ws://127.0.0.1:7101/docstore/ws"`);
    const orders = readFileSync(join(TMP, "src", "orders.ts"), "utf8");
    expect(orders).toContain(`from "@cinderdb/web"`);
    expect(orders).toContain(`from "@cinderdb/auth/web"`);
    expect(orders).toContain(`from "@cinderdb/storage/web"`);
    expect(orders).toContain(`from "firebase/messaging"`);
    const admin = readFileSync(join(TMP, "server", "admin.ts"), "utf8");
    expect(admin).toContain(`from "@cinderdb/switch/firestore"`);
  });

  test("status shows every step and the fence", async () => {
    const r = await cli(["status", "--rehearsal"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/cutover +done/);
    expect(r.out).toMatch(/fence: cutover at .* version \d+/);
    const j = JSON.parse((await cli(["status", "--json"])).out);
    expect(j.cutover.cutoverVersion).toBeGreaterThan(0);
  });

  test("rollback restores the Firestore writes made after the fence", async () => {
    const { createFirestore } = await import("@cinderdb/admin");
    const cinder = createFirestore({ connectionString: DB_URL });
    try {
      await cinder.doc("products/after-fence").set({ title: "made on Cinder", n: 7 });
      await cinder.doc("users/u1").update({ name: "Renamed on Cinder" });
      await cinder.doc("users/u2/orders/o0/items/i1").set({ sku: "changed", qty: 99 });
      await cinder.doc("products/p3").delete();
    } finally {
      await (cinder as any).terminate?.();
    }
    const dry = await cli(["rollback", "--rehearsal", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/would replay 3 sets and 1 deletes/);

    const r = await cli(["rollback", "--rehearsal"]);
    if (r.code !== 0) console.error(r.out);
    expect(r.code).toBe(0);
    const db = await adminDb();
    const [a, u1, item, p3] = await Promise.all([db.doc("products/after-fence").get(), db.doc("users/u1").get(), db.doc("users/u2/orders/o0/items/i1").get(), db.doc("products/p3").get()]);
    expect(a.data()).toEqual({ title: "made on Cinder", n: 7 });
    expect(u1.get("name")).toBe("Renamed on Cinder");
    expect(u1.get("age")).toBe(21);
    expect(item.data()).toEqual({ sku: "changed", qty: 99 });
    expect(p3.exists).toBe(false);
    const auth = await pool.query(`select authority from cdc_authority where id`);
    expect(auth.rows[0].authority).toBe("firestore");
    const sw = JSON.parse(readFileSync(join(TMP, ".cinder", "switch.json"), "utf8"));
    expect(sw.modeByDb["(default)"]).toBe("firestore");
    // Again: nothing left to replay.
    const again = await cli(["rollback", "--rehearsal"]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("already Firestore");
    // And the way forward is open again: the next run catches up and cuts over with zero differences.
    const forward = await cli(["run", "--rehearsal"]);
    if (forward.code !== 0) console.error(forward.out);
    expect(forward.code).toBe(0);
    const v = JSON.parse(readFileSync(join(TMP, ".cinder", "verify.json"), "utf8"));
    expect(v.firestore).toMatchObject({ missing: 0, extra: 0, mismatched: 0 });
  }, 300_000);
});
