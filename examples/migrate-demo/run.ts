#!/usr/bin/env bun
// Zero-downtime migration, end to end, on one machine: every step of docs/migration-guide.md against a live app.
//
//   "the old Firebase"  Google's Firestore emulator (project demo-cinder) and the Pub/Sub emulator; never a real project
//   the new database    a throwaway Postgres database cinder_demo_<random>, created here and dropped at the end
//   the app             app/server.ts: firebase-admin code, routed through @cinderdb/switch (bun --preload)
//   the traffic         load/generator.ts: reads and writes through the app the whole time, keeps a ledger
//   the live copy       emulator -> infra/eventarc.ts -> packages/sync/relay -> Pub/Sub emulator -> cinder-sync consumer
//
// Exit code 0 only when the load generator saw zero failed requests and both databases end identical.
// Settings: DEMO_PG_URL (an existing database to connect to for CREATE DATABASE, default postgres://localhost:5432/postgres),
// DEMO_PORT_BASE (default 8470, uses 8 ports from there), LOAD_RPS (default 400), LOAD_WORKERS (default 16),
// DEMO_KEEP=1 (keep the database), DEMO_HOLD=1 (leave everything running after a failure),
// DEMO_OVERLAP=1 (keep the live copy applying next to dual write, see README), DEMO_BASELINE_S=N (Firestore only, N s).

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { createFirestore } from "@cinderdb/admin";
import { COLLECTION_IDS, COUNTERS, READ_SWITCH_ORDER, TOTAL_BALANCE, USERS, counterId, seed } from "./app/data";
import { killAllNow, lastJson, portFree, run, sleep, start, stop, stopAll, waitFor, type Proc } from "./lib/proc";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "../..");
const require = createRequire(import.meta.url);
const pkgDir = (name: string) => dirname(require.resolve(`${name}/package.json`));
const SYNC_DIR = pkgDir("@cinderdb/sync");
const SYNC_CLI = join(SYNC_DIR, "src/cli.ts");
const BACKFILL_CLI = join(pkgDir("@cinderdb/backfill"), "src/cli.ts");
const RELAY = join(SYNC_DIR, "relay/index.mjs");
const EMULATOR_SH = join(REPO, "packages/parity-tests/emulator.sh");
const BUN = process.execPath;

const PROJECT = "demo-cinder";
const BASE = Number(process.env.DEMO_PORT_BASE ?? 8470);
const PORT = { firestore: BASE, firestoreWs: BASE + 1, pubsub: BASE + 2, eventarc: BASE + 3, relay: BASE + 4, app: BASE + 5, load: BASE + 6, sync: BASE + 7 };
const FS_HOST = `127.0.0.1:${PORT.firestore}`;
const PS_HOST = `127.0.0.1:${PORT.pubsub}`;
const APP = `http://127.0.0.1:${PORT.app}`;
const LOAD = `http://127.0.0.1:${PORT.load}`;
const TOPIC = `projects/${PROJECT}/topics/cinder-events`;
const SUB_APPLY = `projects/${PROJECT}/subscriptions/cinder-apply`;
const SUB_OBSERVE = `projects/${PROJECT}/subscriptions/cinder-observe`;
const PG_ADMIN = process.env.DEMO_PG_URL ?? "postgres://localhost:5432/postgres";
const DB_NAME = `cinder_demo_${randomBytes(4).toString("hex")}`;
const PG_URL = (() => {
  const u = new URL(PG_ADMIN);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
})();

const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const RUN = join(HERE, ".run", STAMP);
const LOGS = join(RUN, "logs");
const SWITCH_FILE = join(RUN, "switch.json");
const KILL_FILE = join(RUN, "kill-switch");
const MODE_FILE = join(RUN, "main.mode");
const SYNC_CONFIG = join(RUN, "sync.json");
const VERIFY_CONFIG = join(RUN, "verify.json");
mkdirSync(LOGS, { recursive: true });

// Never let a real Google credential or project reach any child process.
const CLEAN_ENV = { GOOGLE_APPLICATION_CREDENTIALS: undefined, GOOGLE_CLOUD_PROJECT: undefined, GCLOUD_PROJECT: PROJECT, FIREBASE_TOKEN: undefined, CLOUDSDK_CORE_PROJECT: PROJECT };
const EMU_ENV = { ...CLEAN_ENV, FIRESTORE_EMULATOR_HOST: FS_HOST, PUBSUB_EMULATOR_HOST: PS_HOST };
Object.assign(process.env, { FIRESTORE_EMULATOR_HOST: FS_HOST, GCLOUD_PROJECT: PROJECT });
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

// ---------- output ----------

const T0 = Date.now();
const clock = () => {
  const s = (Date.now() - T0) / 1000;
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};
let loadUp = false;
let loadStartedAt = Date.now();
let currentStep = "";
const fmt = (n: number) => n.toLocaleString("en-US");

async function loadStats(): Promise<any | null> {
  if (!loadUp) return null;
  try {
    return await fetch(`${LOAD}/stats`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
  } catch {
    return null;
  }
}

async function note(msg: string): Promise<void> {
  const s = await loadStats();
  const tail = s ? `   [load ${fmt(s.requests)} req, ${fmt(s.failed)} failed${s.staleReads ? `, ${s.staleReads} stale reads` : ""}]` : "";
  console.log(`${clock()}  ${msg}${tail}`);
}

async function step(n: string, title: string): Promise<void> {
  currentStep = `${n} ${title}`;
  console.log(`\n${clock()}  == ${n}. ${title}`);
  if (loadUp) await fetch(`${LOAD}/phase`, { method: "POST", body: JSON.stringify({ name: currentStep }) }).catch(() => {});
}

// ---------- small clients ----------

const getJson = async (url: string, init?: RequestInit) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${url}: ${r.status} ${await r.text()}`);
  return r.json() as Promise<any>;
};
async function freezeApp(): Promise<any> {
  const r = await fetch(`${APP}/admin/freeze`, { method: "POST", signal: AbortSignal.timeout(60_000) }).then((x) => x.json() as Promise<any>);
  if (!r.writesDrained || !r.mirrorsFlushed) throw new Error(`freeze did not settle: ${JSON.stringify(r)}`);
  return r;
}
const appState = () => getJson(`${APP}/admin/state`);
const syncStatus = async () => (await getJson(`http://127.0.0.1:${PORT.sync}/status`)) as any;
const eventarcStats = () => getJson(`http://127.0.0.1:${PORT.eventarc}/stats`);

function writeAtomic(file: string, body: string): void {
  writeFileSync(file + ".tmp", body);
  renameSync(file + ".tmp", file);
}

const switchCfg: Record<string, any> = { mode: "firestore", collections: {}, shadowReadRate: 0, mirrorAwait: "always" };
const writeSwitch = () => writeAtomic(SWITCH_FILE, JSON.stringify(switchCfg, null, 2));
function setKill(v: "off" | "reads" | "all"): void {
  if (v === "off") rmSync(KILL_FILE, { force: true });
  else writeAtomic(KILL_FILE, v);
}

/** Wait until the running app reports this effective mode (the switch re-reads its files once a second). */
async function appMode(want: string): Promise<void> {
  await waitFor(`app mode ${want}`, async () => (await appState()).mode === want, 10_000, 100);
}

// The live copy's consumer. It is restarted for a handover between modes (the mode file alone would also do it,
// within the 10 s the consumer takes to re-read it); its counters restart with it, so they are summed here.
const OVERLAP = process.env.DEMO_OVERLAP === "1";
let consumerProc: Proc | null = null;
const copyBase = { received: 0, applied: 0, stale: 0 };

async function startConsumer(mode: "observe" | "apply"): Promise<void> {
  if (OVERLAP && consumerProc && mode === "observe") return;
  if (consumerProc) {
    const t = (await syncStatus()).consumer.totals;
    copyBase.received += t.received;
    copyBase.applied += t.applied;
    copyBase.stale += t.stale;
    await stop(consumerProc);
  }
  writeAtomic(MODE_FILE, mode);
  consumerProc = start("cinder-sync-consumer", BUN, [SYNC_CLI, "consumer", "--config", SYNC_CONFIG], { env: { ...EMU_ENV, CINDER_DATABASE_URL: PG_URL }, logDir: LOGS });
  await waitFor(`the live copy in ${mode} mode`, async () => (await syncStatus()).consumer?.mode === mode, 30_000, 100, consumerProc);
}

async function copyTotals(): Promise<{ received: number; applied: number; stale: number }> {
  const t = (await syncStatus()).consumer.totals;
  return { received: copyBase.received + t.received, applied: copyBase.applied + t.applied, stale: copyBase.stale + t.stale };
}

/** The live copy has nothing left: every event Firestore sent is relayed, and the consumer's count stands still. */
async function copyIdle(): Promise<string> {
  if ((await syncStatus()).consumer.mode === "apply") return `lag ${await liveCopyCaughtUp()} ms`;
  const t = Date.now();
  let last = -1;
  await waitFor("the live copy to be idle", async () => {
    const [e, st] = await Promise.all([eventarcStats(), syncStatus()]);
    const n = st.consumer.totals.received;
    const idle = e.received === e.forwarded && n === last && Date.now() - Date.parse(st.consumer.lastPullAt) < 1000;
    last = n;
    return idle;
  }, 30_000, 700);
  return `idle after ${Date.now() - t} ms`;
}

async function unfreezeApp(): Promise<{ frozenMs: number; held: number }> {
  return getJson(`${APP}/admin/unfreeze`, { method: "POST" });
}

const sync = (args: string[]) => run("cinder-sync", BUN, [SYNC_CLI, ...args, "--config", SYNC_CONFIG], { env: { ...EMU_ENV, CINDER_DATABASE_URL: PG_URL }, logDir: LOGS });
const backfill = (args: string[]) => run("cinder-backfill", BUN, [BACKFILL_CLI, ...args], { env: EMU_ENV, logDir: LOGS });

let verifyRuns = 0;
async function verifyApi(label: string, extra: string[] = []): Promise<any> {
  const report = join(RUN, `verify-${++verifyRuns}-${label}.json`);
  const { code, out } = await backfill(["verify", "--pg", PG_URL, "--api", "--project", PROJECT, "--collections", COLLECTION_IDS.join(","), "--config", VERIFY_CONFIG, "--report", report, ...extra]);
  if (!existsSync(report)) throw new Error(`verify did not write a report (exit ${code}):\n${out.slice(-800)}`);
  return JSON.parse(await Bun.file(report).text());
}
const diffs = (rep: any) => rep.totals.missing + rep.totals.mismatched + rep.totals.extra;
const diffText = (rep: any) =>
  `${fmt(rep.totals.compared)} compared, ${rep.totals.missing} missing, ${rep.totals.mismatched} mismatched, ${rep.totals.extra} extra` +
  (rep.totals.newerInTarget ? `, ${rep.totals.newerInTarget} newer in Postgres` : "");
function diffExamples(rep: any): string[] {
  const out: string[] = [];
  for (const [coll, c] of Object.entries<any>(rep.collections)) {
    for (const p of c.examples.missing) out.push(`missing ${p}`);
    for (const m of c.examples.mismatched) out.push(`mismatched ${m.path}`);
    for (const p of c.examples.extra) out.push(`extra ${p}`);
    void coll;
  }
  return out;
}

/** Why does a path differ? Firestore vs Postgres state plus what the live copy did with the path. */
async function explain(paths: string[]): Promise<void> {
  const norm = (v: any): any =>
    v && typeof v === "object"
      ? typeof v.toMillis === "function" && "nanoseconds" in v
        ? `ts:${v.seconds}.${String(v.nanoseconds).padStart(9, "0")}`
        : typeof v.path === "string" && typeof v.collection === "function"
          ? `ref:${v.path}`
          : Array.isArray(v)
            ? v.map(norm)
            : Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
      : v;
  for (const path of paths) {
    const [f, p, row, led, recv, over] = await Promise.all([
      fsAdmin.doc(path).get(),
      pgAdmin.doc(path).get(),
      pool!.query("select version::text, deleted, update_time from docstore_docs where path = $1", [path]),
      pool!.query("select src_us::text, deleted, event_id, row_version::text, applied_at from cdc_ledger where path = $1", [path]),
      pool!.query("select src_us::text, kind, outcome, mode, received_at from cdc_received_events where path = $1 order by src_us", [path]),
      pool!.query("select count(*)::int n from cdc_overwritten where path = $1", [path]),
    ]);
    const fd = f.exists ? norm(f.data()) : null;
    const pd = p.exists ? norm(p.data()) : null;
    const keys = [...new Set([...Object.keys(fd ?? {}), ...Object.keys(pd ?? {})])].filter((k) => JSON.stringify(fd?.[k]) !== JSON.stringify(pd?.[k]));
    console.log(`   ${path}: Firestore ${f.exists ? `update ${f.updateTime?.toDate().toISOString()}` : "missing"}, Postgres ${p.exists ? "exists" : "missing"} ${JSON.stringify(row.rows[0] ?? null)}`);
    for (const k of keys) console.log(`     field ${k}: Firestore ${JSON.stringify(fd?.[k])} / Postgres ${JSON.stringify(pd?.[k])}`);
    console.log(`     ledger ${JSON.stringify(led.rows[0] ?? null)}, overwritten ${over.rows[0].n}, events: ${recv.rows.map((r: any) => `${r.kind}@${r.src_us}:${r.outcome}/${r.mode}`).join(" ")}`);
  }
}

// ---------- the operator's own view of both databases (not through the app) ----------

let fsAdmin: Firestore;
let pgAdmin: any;

let sentinelN = 0;
/** Write a sentinel straight to Firestore and wait until the live copy has put it in Postgres. Returns the lag. */
async function liveCopyCaughtUp(): Promise<number> {
  const n = ++sentinelN;
  const t = Date.now();
  await fsAdmin.doc("ops/sentinel").set({ n, at: new Date() });
  await waitFor("the live copy to deliver the sentinel", async () => (await pgAdmin.doc("ops/sentinel").get()).get("n") === n, 30_000, 50);
  const lag = Date.now() - t;
  // Events are delivered in commit order, but give anything that raced the sentinel a moment more.
  await waitFor("the event stand-in to be idle", async () => {
    const s = await eventarcStats();
    return s.received === s.forwarded;
  }, 10_000, 50);
  await sleep(500);
  return lag;
}

interface Ledger {
  counters: Record<string, number>;
  visits: number;
  ordersAlive: string[];
  ordersDeleted: string[];
  ordersUnknown: string[];
  transfers: number;
}

/** Check one database against what the app acknowledged. Returns the problems found (empty = all good). */
async function checkLedger(name: string, db: any, l: Ledger): Promise<string[]> {
  const problems: string[] = [];
  const [counters, users, accounts] = await Promise.all([db.collection("counters").get(), db.collection("users").get(), db.collection("accounts").get()]);
  for (let i = 0; i < COUNTERS; i++) {
    const id = counterId(i);
    const got = counters.docs.find((d: any) => d.id === id)?.get("value") ?? 0;
    if (got !== (l.counters[id] ?? 0)) problems.push(`${name}: counters/${id} = ${got}, acknowledged increments = ${l.counters[id] ?? 0}`);
  }
  const visits = users.docs.reduce((s: number, d: any) => s + (d.get("visits") ?? 0), 0);
  if (users.size !== USERS) problems.push(`${name}: ${users.size} users, expected ${USERS}`);
  if (visits !== l.visits) problems.push(`${name}: ${visits} visits recorded, acknowledged = ${l.visits}`);
  const balance = accounts.docs.reduce((s: number, d: any) => s + d.get("balance"), 0);
  const transfers = accounts.docs.reduce((s: number, d: any) => s + d.get("transfers"), 0);
  if (balance !== TOTAL_BALANCE) problems.push(`${name}: total balance ${balance}, expected ${TOTAL_BALANCE}`);
  if (transfers !== 2 * l.transfers) problems.push(`${name}: ${transfers / 2} transfers recorded, acknowledged = ${l.transfers}`);
  const alive = l.ordersAlive.map((id) => db.doc(`orders/${id}`));
  const gone = l.ordersDeleted.map((id) => db.doc(`orders/${id}`));
  const snaps = alive.length + gone.length ? await db.getAll(...alive, ...gone) : [];
  const missing = snaps.slice(0, alive.length).filter((s: any) => !s.exists).length;
  const ghosts = snaps.slice(alive.length).filter((s: any) => s.exists).length;
  if (missing) problems.push(`${name}: ${missing} acknowledged orders missing`);
  if (ghosts) problems.push(`${name}: ${ghosts} deleted orders still present`);
  return problems;
}

// ---------- infrastructure ----------

let pool: pg.Pool | null = null;
let dbCreated = false;
let appProc: Proc;
let loadProc: Proc;

async function cleanup(): Promise<void> {
  await stopAll();
  await pool?.end().catch(() => {});
  if (dbCreated && process.env.DEMO_KEEP !== "1") {
    const admin = new pg.Client({ connectionString: PG_ADMIN });
    try {
      await admin.connect();
      await admin.query(`drop database if exists ${DB_NAME} with (force)`);
    } catch (e) {
      console.error(`could not drop database ${DB_NAME}: ${(e as Error).message}`);
    } finally {
      await admin.end().catch(() => {});
    }
  }
}

process.on("SIGINT", () => {
  console.log("\ninterrupted, cleaning up");
  cleanup().finally(() => process.exit(130));
});
process.on("exit", killAllNow);

function emulatorJar(): string {
  const dir = join(REPO, "packages/parity-tests/.emulator");
  const jars = existsSync(dir) ? readdirSync(dir).filter((f) => /^cloud-firestore-emulator-v[\d.]+\.jar$/.test(f)) : [];
  jars.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (!jars.length) throw new Error(`no Firestore emulator jar in ${dir}`);
  return join(dir, jars.at(-1)!);
}

async function pubsubPut(path: string, body: unknown): Promise<void> {
  const r = await fetch(`http://${PS_HOST}/v1/${path}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok && r.status !== 409) throw new Error(`Pub/Sub emulator PUT ${path}: ${r.status} ${await r.text()}`);
}

async function startInfra(): Promise<void> {
  for (const [name, port] of Object.entries(PORT)) {
    if (!(await portFree(port))) throw new Error(`port ${port} (${name}) is in use; set DEMO_PORT_BASE to another range`);
  }
  // Postgres: our own throwaway database.
  const admin = new pg.Client({ connectionString: PG_ADMIN });
  await admin.connect();
  await admin.query(`create database ${DB_NAME}`);
  dbCreated = true;
  await admin.end();
  pool = new pg.Pool({ connectionString: PG_URL, max: 4 });

  // The Firestore emulator jar, fetched and checksum-verified by the parity-tests downloader.
  const setup = await run("emulator-setup", "bash", [EMULATOR_SH, "setup"], { logDir: LOGS });
  if (setup.code !== 0) throw new Error(`emulator download failed:\n${setup.out}`);
  const jar = emulatorJar();

  const fsEmu = start("firestore-emulator", "java", ["-Duser.language=en", "-jar", jar, "--host", "127.0.0.1", "--port", String(PORT.firestore), "--websocket_port", String(PORT.firestoreWs), "--project_id", PROJECT, "--single_project_mode", "true", "--functions_emulator", `127.0.0.1:${PORT.eventarc}`], { env: CLEAN_ENV, logDir: LOGS });
  mkdirSync(join(RUN, "pubsub"), { recursive: true });
  const psEmu = start("pubsub-emulator", "gcloud", ["beta", "emulators", "pubsub", "start", `--host-port=${PS_HOST}`, `--project=${PROJECT}`, `--data-dir=${join(RUN, "pubsub")}`, "--quiet"], { env: CLEAN_ENV, logDir: LOGS });
  const relay = start("relay", "node", [RELAY], { env: { ...CLEAN_ENV, CINDER_RELAY_TOPIC: TOPIC, PORT: String(PORT.relay), PUBSUB_EMULATOR_HOST: PS_HOST }, logDir: LOGS });
  const shim = start("eventarc", BUN, [join(HERE, "infra/eventarc.ts")], { env: { EVENTARC_PORT: String(PORT.eventarc), RELAY_URL: `http://127.0.0.1:${PORT.relay}/` }, logDir: LOGS });
  await Promise.all([
    waitFor("the Firestore emulator", async () => (await fetch(`http://${FS_HOST}/`)).ok, 60_000, 250, fsEmu),
    waitFor("the Pub/Sub emulator", async () => (await fetch(`http://${PS_HOST}/`)).ok, 60_000, 250, psEmu),
    waitFor("the relay", async () => (await fetch(`http://127.0.0.1:${PORT.relay}/healthz`)).ok, 20_000, 100, relay),
    waitFor("the Eventarc stand-in", async () => (await fetch(`http://127.0.0.1:${PORT.eventarc}/stats`)).ok, 20_000, 100, shim),
  ]);
  // Pub/Sub: one topic, an apply and an observe subscription (guide step 4.1).
  await pubsubPut(TOPIC, {});
  await Promise.all([SUB_APPLY, SUB_OBSERVE].map((s) => pubsubPut(s, { topic: TOPIC, ackDeadlineSeconds: 60 })));
  // The Eventarc trigger (guide step 4.3): every document write of the (default) database.
  const r = await fetch(`http://${FS_HOST}/emulator/v1/projects/${PROJECT}/eventarcTrigger?eventarcTriggerId=cinder-relay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ eventType: "google.cloud.firestore.document.v1.written", database: "(default)", namespace: "(default)", document: { value: "**", matchType: "PATH_PATTERN" } }),
  });
  if (!r.ok) throw new Error(`could not register the Eventarc trigger: ${r.status} ${await r.text()}`);

  writeFileSync(
    SYNC_CONFIG,
    JSON.stringify(
      {
        targets: [
          {
            name: "main",
            firestore: { project: PROJECT },
            postgres: { urlEnv: "CINDER_DATABASE_URL" },
            pubsub: { subscription: SUB_APPLY, observeSubscription: SUB_OBSERVE },
            modeFile: MODE_FILE,
            statusPort: PORT.sync,
          },
        ],
      },
      null,
      2
    )
  );
  // The switch's own version records (_cinder_mirror) live next to the data in Postgres; they are not app data.
  writeFileSync(VERIFY_CONFIG, JSON.stringify({ exclude: ["_cinder_mirror"] }));
  writeSwitch();
}

// ---------- the migration ----------

async function main(): Promise<number> {
  console.log("Cinder zero-downtime migration demo");
  console.log(`old Firebase: Firestore emulator ${FS_HOST} + Pub/Sub emulator ${PS_HOST}, project ${PROJECT}`);
  console.log(`new database: ${DB_NAME} on ${new URL(PG_ADMIN).host} (dropped at the end)`);
  console.log(`logs:         ${RUN}`);

  await step("0", "Start the old Firebase and an empty Postgres");
  await startInfra();
  initializeApp({ projectId: PROJECT });
  fsAdmin = getFirestore();
  pgAdmin = createFirestore({ connectionString: PG_URL });
  await note(`emulators, relay and Eventarc stand-in up; database ${DB_NAME} created`);

  // ---- 1 prepare ----
  await step("1", "Prepare: the app runs on Firestore through the switch (mode firestore)");
  const seeded = await seed(fsAdmin);
  await note(`seeded ${fmt(seeded)} documents into Firestore (users, products, accounts, counters, orders + events, settings)`);
  appProc = start("app", BUN, ["--preload", "@cinderdb/switch/bun-preload", join(HERE, "app/server.ts")], {
    cwd: HERE,
    env: {
      ...CLEAN_ENV,
      FIRESTORE_EMULATOR_HOST: FS_HOST,
      APP_PORT: String(PORT.app),
      CINDER_DATABASE_URL: PG_URL,
      CINDER_SWITCH_CONFIG_FILE: SWITCH_FILE,
      CINDER_KILL_SWITCH_FILE: KILL_FILE,
      CINDER_MIRROR_RETRY_MS: "2000",
      CINDER_MIRROR_FAILURE_FILE: join(RUN, "mirror-failures.jsonl"),
    },
    logDir: LOGS,
  });
  await waitFor("the app", async () => (await fetch(`${APP}/healthz`)).ok, 30_000, 100, appProc);
  loadProc = start("load", BUN, [join(HERE, "load/generator.ts")], { env: { APP_URL: APP, LOAD_PORT: String(PORT.load), LOAD_WORKERS: process.env.LOAD_WORKERS ?? "16" }, logDir: LOGS });
  await waitFor("the load generator", async () => (await fetch(`${LOAD}/stats`)).ok, 20_000, 100, loadProc);
  loadUp = true;
  loadStartedAt = Date.now();
  await fetch(`${LOAD}/phase`, { method: "POST", body: JSON.stringify({ name: currentStep }) });
  // Postgres schema (guide step 1: "Create the database").
  await (await import("@cinderdb/admin")).ensureSchema(pgAdmin);
  await sleep(3000);
  const st1 = await appState();
  await note(`app mode=${st1.mode}: every read and write goes to Firestore, Postgres is not touched (mirrored ${st1.stats.mirroredDocs})`);

  if (process.env.DEMO_BASELINE_S) {
    // Baseline: the unmodified app on Firestore only, to tell the emulator's own behaviour from the migration's.
    await sleep(Number(process.env.DEMO_BASELINE_S) * 1000);
    const b = await loadStats();
    await note(`baseline on Firestore only: ${fmt(b.requests)} requests, ${b.failed} failed ${JSON.stringify(b.failuresByOp)}, p99 ${b.p99Ms} ms`);
    return b.failed === 0 ? 0 : 1;
  }

  // ---- live copy in observe, then backfill ----
  await step("2", "Backfill (live copy already listening in observe mode)");
  await startConsumer("observe");
  await sleep(2000);
  await note(`live copy consumer up in observe mode: ${fmt((await copyTotals()).received)} change events seen, 0 written`);
  const exportBase = join(RUN, "export");
  mkdirSync(exportBase);
  // The emulator's export can miss writes committed just before its recorded start time, and its delete events
  // carry whole seconds only, so the snapshot time handed to the backfill is set 2 s before the export began.
  // Too early is always safe (the live copy re-applies the overlap, newer wins); too late loses those writes.
  const snapshotTime = new Date(Date.now() - 2000).toISOString();
  const ex = await fetch(`http://${FS_HOST}/emulator/v1/projects/${PROJECT}:export`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ database: `projects/${PROJECT}/databases/(default)`, export_directory: exportBase }),
  });
  if (!ex.ok) throw new Error(`export failed: ${ex.status} ${await ex.text()}`);
  const exportDir = join(exportBase, readdirSync(exportBase).find((f) => f.startsWith("firestore_export"))!);
  await note(`export written (the emulator's export uses the same LevelDB files as gcloud firestore export)`);
  const load = await backfill(["load", "--pg", PG_URL, "--job", "first", "--export", exportDir, "--snapshot-time", snapshotTime]);
  if (load.code !== 0) throw new Error(`backfill load failed:\n${load.out.slice(-1500)}`);
  const lr = lastJson(load.out);
  await note(`cinder-backfill load: ${fmt(lr.docsRead)} read, ${fmt(lr.docsWritten)} rows written in ${lr.elapsedMs} ms`);

  // ---- 3 verify ----
  await step("3", "Verify the backfill against the export");
  const vreport = join(RUN, "verify-0-export.json");
  const v0 = await backfill(["verify", "--pg", PG_URL, "--export", exportDir, "--ignore-newer-than", snapshotTime, "--report", vreport]);
  const v0r = JSON.parse(await Bun.file(vreport).text());
  await note(`cinder-backfill verify --export: ${diffText(v0r)}, exit ${v0.code}`);
  if (v0.code !== 0) throw new Error("the backfill does not match its export");

  // ---- 4 keep Postgres current ----
  await step("4", "Keep Postgres current: dual write + live copy");
  switchCfg.mode = "dual";
  writeSwitch();
  await appMode("dual");
  await note(`switch mode=dual: every write goes to Firestore first, then its final state is copied to Postgres`);
  await startConsumer("apply");
  const lag1 = await liveCopyCaughtUp();
  const t4 = await copyTotals();
  await note(`live copy mode=apply: the backlog since the export is applied (${fmt(t4.applied)} applied, ${fmt(t4.stale)} already current), lag ${lag1} ms`);
  await sleep(2000);
  const v1 = await verifyApi("live", ["--ignore-newer-than", new Date().toISOString()]);
  await note(`verify --api under load: ${diffText(v1)}`);
  if (diffs(v1)) {
    // Under load a document can change in Firestore between the two reads; settled drift is what matters.
    await liveCopyCaughtUp();
    const v1b = await verifyApi("live-recheck", ["--ignore-newer-than", new Date().toISOString()]);
    await note(`verify --api again after the copy caught up: ${diffText(v1b)}`);
  }
  if (!OVERLAP) {
    // The app is the only writer, so dual write alone keeps Postgres current from here on (guide, "Which to use").
    // The live copy keeps watching every Firestore event in observe mode. The handover happens with writes paused,
    // so no event the live copy still has in flight can land on top of a newer mirrored row (see README).
    const fz = await freezeApp();
    const lagH = await liveCopyCaughtUp();
    await startConsumer("observe");
    const ufH = await unfreezeApp();
    await note(`handover: writes paused ${ufH.frozenMs} ms (in-flight drained in ${fz.waitedMs} ms, live copy lag ${lagH} ms), live copy now observes, dual write carries every write`);
  }
  const shadow: { reads: number; mismatches: number } = { reads: 0, mismatches: 0 };

  // ---- 5 shadow reads ----
  await step("5", "Shadow reads: every Firestore read is also served from Postgres and compared");
  const before5 = (await appState()).stats;
  switchCfg.shadowReadRate = 1;
  writeSwitch();
  await sleep(8000);
  switchCfg.shadowReadRate = 0;
  writeSwitch();
  await sleep(1500);
  const after5 = (await appState()).stats;
  shadow.reads = after5.shadowReads - before5.shadowReads;
  shadow.mismatches = after5.shadowMismatches - before5.shadowMismatches;
  await note(`shadow rate 1.0 for 8 s: ${fmt(shadow.reads)} reads compared, ${shadow.mismatches} mismatches (callers always got Firestore's answer)`);

  // ---- 6 switch reads ----
  await step("6", "Switch reads to Postgres, one collection at a time");
  for (const coll of READ_SWITCH_ORDER) {
    switchCfg.collections[coll] = { read: "postgres" };
    writeSwitch();
    await waitFor(`reads of ${coll} on Postgres`, async () => (await appState()).reads[coll] === "postgres", 10_000, 100);
    const a = (await appState()).stats;
    await sleep(2500);
    const b = (await appState()).stats;
    await note(`${coll.padEnd(9)} reads -> Postgres   (${fmt(b.routedReads - a.routedReads)} reads served by Postgres in 2.5 s, ${b.routedReadFallbacks - a.routedReadFallbacks} fallbacks)`);
  }

  // ---- 7 kill switch ----
  await step("7", "Kill switch, back and forth");
  let k0 = (await appState()).stats;
  setKill("reads");
  await waitFor("kill switch reads", async () => (await appState()).killSwitch === "reads", 10_000, 100);
  await sleep(2500);
  let k1 = (await appState()).stats;
  await note(`kill=reads: every read back on Firestore (${k1.routedReads - k0.routedReads} Postgres reads in 2.5 s), mirroring continues (+${fmt(k1.mirroredDocs - k0.mirroredDocs)} docs)`);
  setKill("off");
  await waitFor("kill switch off", async () => (await appState()).killSwitch === "off", 10_000, 100);
  k0 = (await appState()).stats;
  await sleep(2500);
  k1 = (await appState()).stats;
  await note(`kill=off:   reads back on Postgres (${fmt(k1.routedReads - k0.routedReads)} Postgres reads in 2.5 s)`);
  setKill("all");
  await waitFor("kill switch all", async () => (await appState()).killSwitch === "all", 10_000, 100);
  k0 = (await appState()).stats;
  await sleep(3000);
  k1 = (await appState()).stats;
  await note(`kill=all:   pure Firestore: ${k1.routedReads - k0.routedReads} Postgres reads, ${k1.mirroredDocs - k0.mirroredDocs} docs mirrored in 3 s; Postgres falls behind`);
  if (!OVERLAP) {
    // Re-sync: with mirroring off the live copy is the only writer to Postgres, so it may apply its whole backlog.
    const r0 = (await copyTotals()).applied;
    await startConsumer("apply");
    const lagR = await liveCopyCaughtUp();
    await note(`re-sync while kill=all: live copy applies its backlog (${fmt((await copyTotals()).applied - r0)} events), caught up, lag ${lagR} ms`);
    const fz = await freezeApp();
    await liveCopyCaughtUp();
    await startConsumer("observe");
    setKill("reads");
    await waitFor("kill switch reads", async () => (await appState()).killSwitch === "reads", 10_000, 100);
    const ufK = await unfreezeApp();
    await note(`kill=reads with writes paused ${ufK.frozenMs} ms (drained in ${fz.waitedMs} ms): mirroring back on, live copy back to observe`);
  } else {
    setKill("reads");
    await waitFor("kill switch reads", async () => (await appState()).killSwitch === "reads", 10_000, 100);
    await note(`kill=reads, live copy caught up (lag ${await liveCopyCaughtUp()} ms)`);
  }
  setKill("off");
  await waitFor("kill switch off", async () => (await appState()).killSwitch === "off", 10_000, 100);
  await note(`kill=off:   reads on Postgres again`);

  // ---- 8 write cutover ----
  await step("8", "Cut over writes");
  const fz8 = await freezeApp();
  await note(`1. freeze: new writes wait in the app (in-flight writes drained in ${fz8.waitedMs} ms); reads keep flowing`);
  const lag8 = await copyIdle();
  const st8 = await appState();
  const sy8 = await syncStatus();
  const v2 = await verifyApi("drain");
  const drained = st8.mirrorFailures === 0 && sy8.deadLetters.n === 0 && diffs(v2) === 0;
  await note(`2. drain proof: mirror failure queue ${st8.mirrorFailures}, dead letters ${sy8.deadLetters.n}, live copy idle (${lag8}), full verify ${diffText(v2)} => ${drained ? "DRAINED" : "NOT DRAINED"}`);
  if (!drained) {
    await explain(diffExamples(v2).slice(0, 5).map((e) => e.split(" ")[1]));
    await sleep(3000);
    const v2b = await verifyApi("drain-recheck");
    await note(`   3 s later: ${diffText(v2b)}`);
    throw new Error("not drained; staying on Firestore");
  }
  const fence = await sync(["authority", "postgres", "--target", "main", "--apply"]);
  if (fence.code !== 0) throw new Error(`authority postgres failed:\n${fence.out}`);
  const cutoverVersion = Number(JSON.parse(fence.out.split("\n").find((l) => l.startsWith("set "))!.slice(4)).cutoverVersion);
  await note(`3. fence: cinder-sync authority postgres --apply (cutover version ${cutoverVersion})`);
  switchCfg.modeByDb = { "(default)": "postgres" };
  writeSwitch();
  await appMode("postgres");
  const received8 = (await copyTotals()).received;
  const uf = await unfreezeApp();
  await note(`4. mode=postgres, unfreeze: writes were held ${uf.frozenMs} ms (${uf.held} writes waited, none failed)`);
  await sleep(8000);
  const rec8 = (await copyTotals()).received - received8;
  const st8b = (await appState()).stats;
  await note(`running on Postgres: the live copy saw ${rec8} Firestore events since the cutover (0 = no stray writer); ${fmt(st8b.routedReads)} reads served by Postgres so far`);

  // ---- 9 final verify (Postgres is now the source of truth) ----
  await step("9", "Final verify on the new source of truth");
  await freezeApp();
  await sleep(300); // let the last responses reach the load generator's ledger
  const ledger9 = (await getJson(`${LOAD}/ledger`)) as Ledger;
  const p9 = await checkLedger("Postgres", pgAdmin, ledger9);
  await note(`ledger check on Postgres: ${p9.length ? p9.join("; ") : "every acknowledged write is there (counters, visits, orders, balances, transfers)"}`);
  const v3 = await verifyApi("post-cutover");
  // Every difference must be a write made on Postgres after the fence: rows with a newer version than the cutover,
  // minus documents created and deleted again after it (absent on both sides).
  const after = (await pool!.query("select path, deleted from docstore_docs where version > $1", [cutoverVersion])).rows as { path: string; deleted: boolean }[];
  const tomb = after.filter((r) => r.deleted);
  const tombSnaps = tomb.length ? await fsAdmin.getAll(...tomb.map((r) => fsAdmin.doc(r.path))) : [];
  const bothAbsent = tombSnaps.filter((x) => !x.exists).length;
  const explained = diffs(v3) === after.length - bothAbsent;
  await note(`verify --api: ${diffText(v3)}`);
  await note(`  = the ${fmt(after.length)} documents written on Postgres since the fence, minus ${bothAbsent} created and deleted again: ${explained ? "every difference is a post-cutover write" : "UNEXPLAINED DIFFERENCES"}`);
  const dry = lastJson((await sync(["reverse-replay", "--target", "main"])).out);
  await note(`reverse-replay dry run: ${dry.sets} sets and ${dry.deletes} deletes to replay, ${dry.heldFirestoreNewer} Firestore-newer`);

  // ---- 10 rollback rehearsal ----
  await step("10", "Rollback rehearsal: replay Postgres writes back to Firestore, return to dual");
  const rr = await sync(["reverse-replay", "--target", "main", "--apply", "--emulator-project", PROJECT]);
  if (rr.code !== 0) throw new Error(`reverse replay failed:\n${rr.out.slice(-1500)}`);
  const rrRep = lastJson(rr.out);
  await note(`reverse-replay --apply: ${rrRep.sets} sets and ${rrRep.deletes} deletes written to Firestore (emulator), ${rrRep.failed ?? 0} failed`);
  const rr2 = lastJson((await sync(["reverse-replay", "--target", "main"])).out);
  await note(`dry run again: ${rr2.sets} sets, ${rr2.deletes} deletes left (${rr2.alreadyReplayed} already replayed)`);
  const v4 = await verifyApi("after-replay");
  await note(`verify --api after the replay: ${diffText(v4)}`);
  if (diffs(v4)) await explain(diffExamples(v4).slice(0, 5).map((e) => e.split(" ")[1]));
  delete switchCfg.modeByDb;
  writeSwitch();
  await appMode("dual");
  const unfence = await sync(["authority", "firestore", "--target", "main", "--apply"]);
  if (unfence.code !== 0) throw new Error(`authority firestore failed:\n${unfence.out}`);
  const uf2 = await unfreezeApp();
  await note(`mode=dual, fence cleared, unfreeze: writes were held ${uf2.frozenMs} ms (${uf2.held} writes waited); Firestore is the source of truth again`);
  await sleep(6000);
  await note(`running in dual mode again, reads still from Postgres per collection`);

  // ---- 11 end ----
  await step("11", "Stop the load and prove the end state");
  const fin = (await getJson(`${LOAD}/stop`, { method: "POST" })) as { stats: any; ledger: Ledger };
  loadUp = false;
  await freezeApp(); // flushes pending mirrors
  const idle11 = await copyIdle();
  const v5 = await verifyApi("final");
  const [pf, pp] = await Promise.all([checkLedger("Firestore", fsAdmin, fin.ledger), checkLedger("Postgres", pgAdmin, fin.ledger)]);
  const ct = await copyTotals();
  const sy11 = await syncStatus();
  const conflicts = (await pool!.query("select count(*)::int n from cdc_conflicts")).rows[0].n;
  const st11 = await appState();
  await note(`live copy idle (${idle11}); full verify --api: ${diffText(v5)}`);
  await note(`ledger check: Firestore ${pf.length ? pf.join("; ") : "ok"}; Postgres ${pp.length ? pp.join("; ") : "ok"}`);

  const s = fin.stats;
  const ok = s.failed === 0 && s.readYourWritesMisses === 0 && s.staleReads === 0 && diffs(v5) === 0 && !pf.length && !pp.length && !p9.length && explained;
  const secs = (Date.now() - T0) / 1000;
  const loadSecs = (Date.now() - loadStartedAt) / 1000;
  console.log(`\n${"=".repeat(78)}`);
  console.log(`requests during the migration  ${fmt(s.requests)} (${fmt(s.reads)} reads, ${fmt(s.writes)} writes, ${fmt(Math.round(s.requests / loadSecs))}/s)`);
  console.log(`failed requests                ${s.failed}${s.failed ? "  " + JSON.stringify(s.failuresByOp) : ""}`);
  console.log(`read-your-writes misses        ${s.readYourWritesMisses}`);
  console.log(`stale counter reads            ${s.staleReads}`);
  console.log(`latency                        p50 ${s.p50Ms} ms, p95 ${s.p95Ms} ms, p99 ${s.p99Ms} ms, max ${s.maxLatencyMs} ms (the max is a write held by a freeze)`);
  console.log(`write pauses                   cutover ${uf.frozenMs} ms, rollback ${uf2.frozenMs} ms (reads never paused)`);
  console.log(`shadow reads                   ${fmt(shadow.reads)} compared, ${shadow.mismatches} mismatches`);
  console.log(`switch                         ${fmt(st11.stats.mirroredDocs)} docs mirrored, ${fmt(st11.stats.routedReads)} reads served by Postgres, ${st11.stats.routedReadFallbacks} fallbacks, ${st11.stats.mirrorFailures} mirror failures`);
  console.log(`live copy                      ${fmt(ct.received)} events received, ${fmt(ct.applied)} applied, ${sy11.deadLetters.n} dead letters, ${conflicts} refused by the fence`);
  console.log(`final differences              ${diffs(v5)} (${fmt(v5.totals.compared)} documents compared)`);
  console.log(`duration                       ${secs.toFixed(1)} s`);
  console.log(`result                         ${ok ? "PASS: zero failed requests, zero data differences" : "FAIL"}`);
  if (!ok && s.lastErrors.length) console.log(`last errors:\n  ${s.lastErrors.join("\n  ")}`);
  console.log(`\nrequests per step:`);
  for (const [k, v] of Object.entries<any>(s.phases)) {
    if (k === "start") continue;
    console.log(`  ${k.slice(0, 58).padEnd(58)} ${fmt(v.requests).padStart(7)} req  ${v.failed} failed  ${v.staleReads} stale  max ${Math.round(v.maxLatencyMs)} ms`);
  }
  return ok ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.error(`\n${clock()}  FAILED in step "${currentStep}": ${(e as Error).stack ?? e}`);
  console.error(`logs: ${LOGS}`);
  if (process.env.DEMO_HOLD === "1") {
    console.error(`DEMO_HOLD=1: everything is left running for inspection (database ${PG_URL}, Firestore ${FS_HOST}); Ctrl-C cleans up`);
    await new Promise(() => {});
  }
}
await cleanup();
process.exit(code);
