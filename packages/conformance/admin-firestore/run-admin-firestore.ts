#!/usr/bin/env bun
// Conformance runner: the official server-side Firestore suites, unmodified, against a Cinder wire server.
//
//   1. googleapis/nodejs-firestore system tests (dev/system-test, the client firebase-admin wraps), over gRPC, and
//      optionally over REST (FIRESTORE_PREFER_REST=true), in the suite's own emulator mode (FIRESTORE_EMULATOR_HOST).
//   2. firebase/firebase-admin-node integration tests, Firestore part (test/integration/firestore.spec.ts), in the
//      suite's own emulator mode (FIREBASE_EMULATOR_HUB, GCLOUD_PROJECT, FIRESTORE_EMULATOR_HOST).
//
// The checkouts live outside the Cinder repo in $CINDER_CONFORMANCE_DIR (default ../cinder-conformance next to the
// repo), shallow clones pinned to a release tag; this script clones, installs and builds them when they are missing.
// Cinder runs in-process on its own Postgres database (cinder_conf2, recreated per run), with the emulator's
// "owner" admin token and allow-all rules, the way the Firebase emulator runs without rules for server SDKs.
//
// Usage: bun packages/conformance/admin-firestore/run-admin-firestore.ts [--suite nodejs-firestore|admin-node|all]
//          [--transport grpc|rest|both] [--grep <mocha grep> [--invert]] [--files a.ts,b.ts] [--port 22080] [--timeout ms] [--keep-db]
// Writes packages/conformance/results/admin-firestore.json (machine-readable) and prints a summary.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "..", "..", "..");
// No package.json of its own (packages/conformance is shared by several runners): resolve Cinder and pg through
// @cinderdb/wire, which depends on all of them.
const fromWire = createRequire(join(REPO, "packages", "wire", "package.json"));
const pg = fromWire("pg") as typeof import("pg");
const { ensureSchema } = (await import(fromWire.resolve("@cinderdb/core"))) as typeof import("@cinderdb/core");
const { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } = (await import(fromWire.resolve("@cinderdb/realtime"))) as typeof import("@cinderdb/realtime");
const { createWireServer } = (await import(join(REPO, "packages", "wire", "src", "index.ts"))) as typeof import("@cinderdb/wire");
const CONF_DIR = process.env.CINDER_CONFORMANCE_DIR ?? resolve(REPO, "..", "..", "cinder-conformance");
const RESULTS = join(HERE, "..", "results", "admin-firestore.json");
const PG_ADMIN = process.env.CINDER_TEST_PG ?? "postgres://localhost:5432/postgres";
const PROJECT = "demo-cinder-conf";

const SOURCES = {
  "nodejs-firestore": { repo: "https://github.com/googleapis/nodejs-firestore.git", tag: "v8.3.0" },
  "admin-node": { repo: "https://github.com/firebase/firebase-admin-node.git", tag: "v14.7.0" },
} as const;
type Suite = keyof typeof SOURCES;

function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const suiteArg = arg("suite", "all")!;
const transportArg = arg("transport", "grpc")!;
const grep = arg("grep");
const files = arg("files");
const port = Number(arg("port", "22080"));
const timeoutMs = Number(arg("timeout", "60000"));
// One database per port, so a focused run on another port does not disturb a full run.
const DB_NAME = port === 22080 ? "cinder_conf2" : `cinder_conf2_${port}`;

function sh(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}`);
}

/** Clones (shallow, pinned) and builds a checkout if it is not there yet; returns its directory. */
function checkout(suite: Suite): string {
  const dir = join(CONF_DIR, suite === "admin-node" ? "firebase-admin-node" : "nodejs-firestore");
  const { repo, tag } = SOURCES[suite];
  if (!existsSync(join(dir, "package.json"))) {
    mkdirSync(CONF_DIR, { recursive: true });
    sh("git", ["clone", "--depth", "1", "--branch", tag, repo, dir], CONF_DIR);
  }
  const head = spawnSync("git", ["describe", "--tags", "--exact-match"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (head && head !== tag) console.warn(`[conformance] ${dir} is at ${head}, expected ${tag}`);
  if (!existsSync(join(dir, "node_modules"))) sh("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], dir);
  if (suite === "nodejs-firestore" && !existsSync(join(dir, "build", "system-test"))) {
    // `npm run compile` is `tsc -p .` plus a copy step; --skipLibCheck because a fresh install can pull @types that
    // disagree with each other (sinon vs fake-timers), which says nothing about the suite.
    sh("npx", ["tsc", "-p", ".", "--skipLibCheck"], dir);
    sh("npm", ["run", "postcompile"], dir);
  }
  if (suite === "admin-node" && !existsSync(join(dir, "lib", "firestore"))) sh("npm", ["run", "build"], dir);
  return dir;
}

async function admin<T>(fn: (c: InstanceType<typeof pg.Client>) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: PG_ADMIN, connectionTimeoutMillis: 5000 });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function startCinder() {
  await admin(async (c) => {
    await c.query(`drop database if exists ${DB_NAME} with (force)`);
    await c.query(`create database ${DB_NAME}`);
  });
  const u = new URL(PG_ADMIN);
  u.pathname = `/${DB_NAME}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 20 });
  await ensureSchema(pool);
  await installChangeFeed(pool, "public");
  const feed = new ChangeFeed({ pool, listen: u.toString(), install: false, pollIntervalMs: 200, onError: () => {} });
  await feed.start();
  const hub = new SubscriptionHub({ feed, engine: await loadCoreEngine(), debounceMs: 5, onError: () => {} } as any);
  const errors: string[] = [];
  const wire = createWireServer({
    pool,
    policy: { check: async () => true },
    authenticate: async () => null,
    adminTokens: ["owner"],
    // The REST transport authenticates with the (throwaway) service account's self-signed token, not "owner".
    trustedServiceAccounts: [throwawayServiceAccount().json],
    realtime: { hub },
    onError: (e) => {
      const msg = String((e as any)?.stack ?? e);
      errors.push(msg);
      if (process.env.CONF_VERBOSE) console.error("[cinder]", msg);
    },
  });
  await wire.listen(port, "127.0.0.1");
  return {
    errors,
    async close() {
      await wire.close();
      hub.close();
      await feed.stop().catch(() => {});
      await pool.end().catch(() => {});
      if (!process.argv.includes("--keep-db")) await admin((c) => c.query(`drop database if exists ${DB_NAME} with (force)`));
    },
  };
}

// Local only: the suites must never reach Google with this machine's credentials. The REST transport (gax
// fallback) signs every request even in emulator mode, and the tracing suite's end-to-end half exports spans to
// Cloud Trace, both through Application Default Credentials. They get a throwaway service account made here (a
// fresh RSA key for a demo- project, never registered anywhere; Google's auth library signs a JWT with it locally,
// and its token_uri points at a closed local port), no gcloud config or metadata server, and a proxy on a closed
// local port for anything that still tries to leave the machine.
function throwawayServiceAccount(): { file: string; json: any } {
  const file = join(CONF_DIR, ".cinder-throwaway-service-account.json");
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = {
      type: "service_account",
      project_id: PROJECT,
      private_key_id: randomBytes(20).toString("hex"),
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      client_email: `cinder-conformance@${PROJECT}.iam.gserviceaccount.com`,
      client_id: "100000000000000000000",
      token_uri: "http://127.0.0.1:9/token",
    };
    mkdirSync(CONF_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(key, null, 2), { mode: 0o600 });
  }
  return { file, json: JSON.parse(readFileSync(file, "utf8")) };
}

function noGoogleEnv(): Record<string, string> {
  const { file } = throwawayServiceAccount();
  const blackhole = "http://127.0.0.1:9";
  return {
    GOOGLE_APPLICATION_CREDENTIALS: file,
    METADATA_SERVER_DETECTION: "none",
    GCE_METADATA_HOST: "127.0.0.1:9",
    GCE_METADATA_IP: "127.0.0.1:9",
    CLOUDSDK_CONFIG: join(CONF_DIR, ".cinder-no-gcloud-config"),
    HTTPS_PROXY: blackhole,
    HTTP_PROXY: blackhole,
    https_proxy: blackhole,
    http_proxy: blackhole,
    grpc_proxy: blackhole,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
}

interface Failure { title: string; error: string }

/** No local paths in the committed result. */
const clean = (m: string) => m.split(CONF_DIR).join("<conformance>").split(REPO).join("<repo>");
interface RunResult { suite: string; transport?: string; tag: string; total: number; passed: number; failed: number; skipped: number; failures: Failure[]; durationMs: number }

/** Runs mocha with the JSON reporter in a checkout and folds the report into a RunResult. */
async function mocha(suite: Suite, dir: string, specs: string[], env: Record<string, string>, transport?: string): Promise<RunResult> {
  const out = join(dir, `.cinder-mocha-${port}-${transport ?? "default"}.json`);
  rmSync(out, { force: true });
  const args = [join(dir, "node_modules", "mocha", "bin", "mocha.js"), ...specs, "--reporter", "json", "--reporter-option", `output=${out}`, "--timeout", String(timeoutMs), "--exit"];
  if (suite === "admin-node") args.push("--require", "ts-node/register", "--slow", "5000");
  if (grep) args.push("--grep", grep);
  if (grep && process.argv.includes("--invert")) args.push("--invert");
  const t0 = Date.now();
  const child = spawn("node", args, {
    cwd: dir,
    env: { ...process.env, ...env, ...noGoogleEnv(), MOCHA_REPORTER: "", MOCHA_THROW_DEPRECATION: "false" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  await new Promise<void>((r) => child.on("exit", () => r()));
  if (!existsSync(out)) throw new Error(`mocha wrote no report for ${suite} (${transport ?? ""})`);
  const rep = JSON.parse(readFileSync(out, "utf8"));
  const failures: Failure[] = rep.failures.map((f: any) => ({ title: f.fullTitle, error: clean(String(f.err?.message ?? "").split("\n").slice(0, 6).join("\n")) }));
  return {
    suite,
    transport,
    tag: SOURCES[suite].tag,
    total: rep.stats.tests,
    passed: rep.stats.passes,
    failed: rep.stats.failures,
    skipped: rep.stats.pending,
    failures,
    durationMs: Date.now() - t0,
  };
}

async function main() {
  const suites: Suite[] = suiteArg === "all" ? ["nodejs-firestore", "admin-node"] : [suiteArg as Suite];
  const dirs = Object.fromEntries(suites.map((s) => [s, checkout(s)])) as Record<Suite, string>;
  const cinder = await startCinder();
  const host = `127.0.0.1:${port}`;
  const results: RunResult[] = [];
  try {
    for (const s of suites) {
      if (s === "nodejs-firestore") {
        const specs = files ? files.split(",").map((f) => join("build", "system-test", f.replace(/\.ts$/, ".js"))) : [join("build", "system-test")];
        const transports = transportArg === "both" ? ["grpc", "rest"] : [transportArg];
        for (const t of transports) {
          const env: Record<string, string> = { FIRESTORE_EMULATOR_HOST: host, GCLOUD_PROJECT: PROJECT, GOOGLE_CLOUD_PROJECT: PROJECT };
          if (t === "rest") env.FIRESTORE_PREFER_REST = "true";
          results.push(await mocha(s, dirs[s], ["--recursive", ...specs], env, t));
        }
      } else {
        const env = { FIRESTORE_EMULATOR_HOST: host, FIREBASE_EMULATOR_HUB: "127.0.0.1:1", GCLOUD_PROJECT: PROJECT };
        results.push(await mocha(s, dirs[s], ["test/integration/setup.ts", "test/integration/firestore.spec.ts"], env));
      }
    }
  } finally {
    await cinder.close();
  }
  const totals = results.reduce((a, r) => ({ total: a.total + r.total, passed: a.passed + r.passed, failed: a.failed + r.failed, skipped: a.skipped + r.skipped }), { total: 0, passed: 0, failed: 0, skipped: 0 });
  const report = { suite: "admin-firestore", generatedAt: new Date().toISOString(), filter: { grep: grep ?? null, files: files ?? null }, ...totals, runs: results, serverErrors: cinder.errors.slice(0, 50).map(clean) };
  mkdirSync(dirname(RESULTS), { recursive: true });
  writeFileSync(RESULTS, JSON.stringify(report, null, 2) + "\n");
  for (const r of results) console.log(`[conformance] ${r.suite}${r.transport ? ` (${r.transport})` : ""} @ ${r.tag}: ${r.passed}/${r.total} passed, ${r.failed} failed, ${r.skipped} skipped (${Math.round(r.durationMs / 1000)}s)`);
  console.log(`[conformance] wrote ${RESULTS}`);
}

await main();
