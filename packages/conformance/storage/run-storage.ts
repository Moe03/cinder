#!/usr/bin/env bun
// Storage conformance: the official Storage test suites, unmodified, against a Cinder server.
//
//   bun packages/conformance/storage/run-storage.ts [--suite js-sdk,js-sdk-compat,admin-node,gcs-system] [--keep-db] [--grep text] [--serve]
//
// Suites (pinned release tags, shallow clones in ../cinder-conformance/<repo>, outside this repository):
//   js-sdk      firebase/firebase-js-sdk  packages/storage/test/integration and test/node/stream.test.ts (the live
//               backend tests; vitest, node project), emulator mode through __FIREBASE_DEFAULTS__.emulatorHosts
//               (storage and auth), anonymous sign-in on Cinder auth.
//   js-sdk-compat  the same for packages/storage-compat/test/integration (the v8 namespaced API).
//   admin-node  firebase/firebase-admin-node test/integration/storage.spec.ts (mocha), emulator mode
//               (FIREBASE_EMULATOR_HUB, FIREBASE_STORAGE_EMULATOR_HOST).
//   gcs-system  googleapis/nodejs-storage system-test (mocha) with STORAGE_EMULATOR_HOST.
//
// Cinder runs as the real `cinder serve` binary (packages/cli/src/bin.ts) with the wire, auth and storage roles and
// fixture/cinder.config.ts: storage.rules from fixture/ enforced through @cinderdb/rules, a filesystem backend in a
// temporary folder, database cinder_conf4 (dropped and recreated per run). Ports (conformance agent 4): wire 24098
// (Firebase Storage REST, GCS JSON API, Identity Toolkit and Firestore on one port), main HTTP 24097.
//
// Harness shims (documented, no suite file is edited): config/project.json for the js-sdk suite when the checkout
// has none (demo project values), shims/loopback-only.cjs (the suite process can only reach loopback hosts, so tests
// that hard-code a production Google endpoint fail instead of calling Google), shims/mocha-json-reporter.cjs (machine
// readable mocha results). No Google credentials reach the suites: GOOGLE_APPLICATION_CREDENTIALS is unset and the
// gcloud config folder points at an empty temporary folder.
//
// Output: packages/conformance/results/storage.json (tag, total, passed, failed, skipped, failing tests with the
// error and the known reason from known-failures.ts).

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { KNOWN_FAILURES } from "./known-failures";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "..", "..", "..");
const SOURCES = resolve(process.env.CINDER_CONFORMANCE_DIR ?? join(REPO, "..", "..", "cinder-conformance"));
const BIN = join(REPO, "packages", "cli", "src", "bin.ts");
const CONFIG = join(HERE, "fixture", "cinder.config.ts");
const RESULTS = join(HERE, "..", "results", "storage.json");
const SHIMS = join(HERE, "shims");

const WIRE_PORT = 24098;
const MAIN_PORT = 24097;
const DB_NAME = "cinder_conf4";
const PG_ADMIN = process.env.CINDER_TEST_PG ?? "postgres://localhost:5432/postgres";
const PROJECT = "demo-cinder-conf";
const BUCKET = `${PROJECT}.appspot.com`;
const HOST = `127.0.0.1:${WIRE_PORT}`;

interface TestResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  error?: string;
}

interface SuiteResult {
  name: string;
  repo: string;
  tag: string;
  commit: string;
  command: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  /** Tests that never ran because a hook before them failed. */
  notRun: number;
  hookFailures: { name: string; error: string }[];
  failures: { name: string; error: string; reason: string | null }[];
  durationMs: number;
}

interface Suite {
  name: string;
  repo: string;
  tag: string;
  dir: string;
  /** Install and build steps, run once (a marker file records that they ran for this tag). */
  prepare: { cmd: string; cwd?: string; env?: Record<string, string> }[];
  run(env: Record<string, string>, out: string, grep?: string): { cmd: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs: number };
  parse(out: string): { tests: TestResult[]; total?: number; hooks?: { name: string; error: string }[] };
}

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Parses a mocha run written by shims/mocha-json-reporter.cjs. */
function parseMocha(out: string) {
  const r = JSON.parse(readFileSync(out, "utf8")) as { total: number; tests: TestResult[]; hooks: { name: string; error: string }[] };
  return { tests: r.tests, total: r.total, hooks: r.hooks };
}

/**
 * A vitest suite of firebase/firebase-js-sdk (node project), in emulator mode through __FIREBASE_DEFAULTS__ (the
 * mechanism the SDK documents for emulator hosts), with anonymous sign-in on Cinder auth.
 */
function jsSdkSuite(name: string, pkgDir: string, files: string[]): Suite {
  return {
    name,
    repo: "https://github.com/firebase/firebase-js-sdk",
    tag: "firebase@13.5.1",
    dir: join(SOURCES, "firebase-js-sdk"),
    prepare: [
      // The repo asks for Node 24; the suite runs on Node 22 (YARN_IGNORE_ENGINES also covers nested yarn calls).
      { cmd: "yarn install --frozen-lockfile --ignore-engines --network-timeout 600000", env: { YARN_IGNORE_ENGINES: "true", PUPPETEER_SKIP_DOWNLOAD: "1", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" } },
      {
        cmd: "npx lerna run build --scope @firebase/app --scope @firebase/auth --scope @firebase/util --scope @firebase/component --scope @firebase/logger --include-dependencies",
        env: { YARN_IGNORE_ENGINES: "true" },
      },
      {
        cmd: "npx lerna run build --scope @firebase/app-compat --scope @firebase/auth-compat --scope @firebase/storage --scope @firebase/storage-types --include-dependencies",
        env: { YARN_IGNORE_ENGINES: "true" },
      },
      // vitest.base.mjs checks for the Playwright browsers when it loads (also for the node project).
      { cmd: "npx playwright install chromium chromium-headless-shell", cwd: "packages/storage" },
    ],
    run(env, out, grep) {
      const pkg = join(this.dir, "packages", pkgDir);
      const projectFile = join(this.dir, "config", "project.json");
      if (!existsSync(projectFile)) {
        // Harness shim: the suite reads its project from config/project.json, which CI writes. Demo values only.
        writeFileSync(projectFile, JSON.stringify({ apiKey: "fake-api-key", authDomain: `${PROJECT}.firebaseapp.com`, projectId: PROJECT, storageBucket: BUCKET }, null, 2));
      }
      return {
        cmd: join(this.dir, "node_modules", ".bin", "vitest"),
        args: ["run", "--project=node", ...files, "--reporter=json", `--outputFile=${out}`, "--reporter=default", ...(grep ? ["-t", grep] : [])],
        cwd: pkg,
        env: {
          ...env,
          __FIREBASE_DEFAULTS__: JSON.stringify({ emulatorHosts: { storage: HOST, auth: HOST } }),
          NODE_OPTIONS: `--require ${join(SHIMS, "loopback-only.cjs")}`,
          VITEST_MAX_FORKS: "1",
        },
        timeoutMs: 10 * 60_000,
      };
    },
    parse(out) {
      const r = JSON.parse(readFileSync(out, "utf8")) as { testResults: { assertionResults: { fullName: string; status: string; failureMessages: string[] }[]; message?: string; name: string }[] };
      const tests: TestResult[] = [];
      const hooks: { name: string; error: string }[] = [];
      for (const f of r.testResults) {
        if (!f.assertionResults.length && f.message) hooks.push({ name: f.name, error: f.message });
        for (const a of f.assertionResults) {
          const status = a.status === "passed" ? "passed" : a.status === "failed" ? "failed" : "skipped";
          tests.push({ name: a.fullName, status, ...(status === "failed" ? { error: a.failureMessages.join("\n").slice(0, 2000) } : {}) });
        }
      }
      return { tests, hooks };
    },
  };
}

const SUITES: Suite[] = [
  jsSdkSuite("js-sdk", "storage", ["test/integration", "test/node/stream.test.ts"]),
  jsSdkSuite("js-sdk-compat", "storage-compat", ["test/integration"]),
  {
    name: "admin-node",
    repo: "https://github.com/firebase/firebase-admin-node",
    tag: "v14.7.0",
    dir: join(SOURCES, "firebase-admin-node"),
    prepare: [{ cmd: "npm ci --no-audit --no-fund" }, { cmd: "npm run build" }],
    run(env, out, grep) {
      return {
        cmd: join(this.dir, "node_modules", ".bin", "mocha"),
        args: [
          "test/integration/setup.ts",
          "test/integration/storage.spec.ts",
          "--slow", "5000", "--timeout", "20000",
          "--require", "ts-node/register",
          "--require", join(SHIMS, "loopback-only.cjs"),
          "--reporter", join(SHIMS, "mocha-json-reporter.cjs"),
          ...(grep ? ["--grep", grep] : []),
        ],
        cwd: this.dir,
        env: {
          ...env,
          CONFORMANCE_RESULT_FILE: out,
          FIREBASE_EMULATOR_HUB: HOST,
          GCLOUD_PROJECT: PROJECT,
          FIREBASE_STORAGE_EMULATOR_HOST: HOST,
          FIREBASE_AUTH_EMULATOR_HOST: HOST,
        },
        timeoutMs: 5 * 60_000,
      };
    },
    parse: parseMocha,
  },
  {
    name: "gcs-system",
    repo: "https://github.com/googleapis/nodejs-storage",
    tag: "v7.19.0",
    dir: join(SOURCES, "nodejs-storage"),
    prepare: [{ cmd: "npm install --no-audit --no-fund" }, { cmd: "npm run compile" }],
    run(env, out, grep) {
      return {
        cmd: join(this.dir, "node_modules", ".bin", "mocha"),
        args: [
          "build/cjs/system-test",
          "--timeout", "600000", "--exit",
          "--require", join(SHIMS, "loopback-only.cjs"),
          "--reporter", join(SHIMS, "mocha-json-reporter.cjs"),
          ...(grep ? ["--grep", grep] : []),
        ],
        cwd: this.dir,
        // MOCHA_THROW_DEPRECATION=false is the suite's own switch: Node 22 deprecates punycode, which a dependency loads.
        env: { ...env, CONFORMANCE_RESULT_FILE: out, STORAGE_EMULATOR_HOST: `http://${HOST}`, GCLOUD_PROJECT: PROJECT, PROJECT_ID: PROJECT, MOCHA_THROW_DEPRECATION: "false" },
        timeoutMs: 60 * 60_000,
      };
    },
    parse: parseMocha,
  },
];

function sh(cmd: string, cwd: string, env: Record<string, string> = {}) {
  console.log(`$ (${cwd}) ${cmd}`);
  const r = spawnSync("sh", ["-c", cmd], { cwd, stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`failed (${r.status}): ${cmd}`);
}

function git(dir: string, ...a: string[]): string {
  return spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).stdout.trim();
}

/** Clones the pinned tag (shallow) or checks that the existing checkout is at it. */
function ensureCheckout(s: Suite) {
  if (!existsSync(s.dir)) {
    mkdirSync(SOURCES, { recursive: true });
    sh(`git clone --depth 1 --branch '${s.tag}' ${s.repo} '${s.dir}'`, SOURCES);
  }
  const head = git(s.dir, "rev-parse", "HEAD");
  const short = git(s.dir, "rev-parse", "--short=12", "HEAD");
  const tagged = git(s.dir, "rev-parse", `${s.tag}^{commit}`);
  if (!tagged || head !== tagged) throw new Error(`${s.dir} is not at ${s.tag} (HEAD ${head})`);
  const marker = join(s.dir, `.cinder-conformance-prepared-${s.tag.replace(/[^\w.-]/g, "_")}`);
  if (!existsSync(marker)) {
    for (const p of s.prepare) sh(p.cmd, p.cwd ? join(s.dir, p.cwd) : s.dir, p.env);
    writeFileSync(marker, new Date().toISOString() + "\n");
  }
  return short;
}

async function resetDatabase(): Promise<string> {
  const admin = new pg.Client({ connectionString: PG_ADMIN });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${DB_NAME} with (force)`);
    await admin.query(`create database ${DB_NAME}`);
  } finally {
    await admin.end();
  }
  const u = new URL(PG_ADMIN);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
}

async function dropDatabase() {
  const admin = new pg.Client({ connectionString: PG_ADMIN });
  await admin.connect();
  await admin.query(`drop database if exists ${DB_NAME} with (force)`).finally(() => admin.end());
}

async function portFree(port: number): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) }).then(
    () => false,
    () => true
  );
}

/** Starts `cinder serve` (migrate first) and resolves when it is ready. */
async function startCinder(dbUrl: string, storageDir: string): Promise<{ child: ChildProcess; log: () => string; stop: () => Promise<void> }> {
  for (const p of [WIRE_PORT, MAIN_PORT]) if (!(await portFree(p))) throw new Error(`port ${p} is in use: stop the server on it first`);
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CINDER_|DOCSTORE_|BETTER_AUTH_|FIRESTORE_|FIREBASE_|STORAGE_EMULATOR|GOOGLE_|GCLOUD_)/.test(k))) as Record<string, string>;
  const env: Record<string, string> = {
    ...keep,
    CINDER_DATABASE_URL: dbUrl,
    CINDER_ROLES: "gateway,wire,auth,storage",
    CINDER_WIRE_PORT: String(WIRE_PORT),
    // firebase-admin and @google-cloud/storage in emulator mode send no credentials: admitted from loopback only.
    CINDER_WIRE_ADMIN_FROM: "127.0.0.1,::1",
    CINDER_PROJECT_ID: PROJECT,
    BETTER_AUTH_SECRET: "conformance-auth-secret-" + "a".repeat(40),
    BETTER_AUTH_URL: `http://127.0.0.1:${WIRE_PORT}`,
    CINDER_STORAGE_SECRET: "conformance-storage-secret-" + "b".repeat(40),
    CINDER_STORAGE_DIR: storageDir,
    CINDER_STORAGE_BUCKET: BUCKET,
    CINDER_STORAGE_PUBLIC_URL: `http://127.0.0.1:${MAIN_PORT}`,
    HOST: "127.0.0.1",
    PORT: String(MAIN_PORT),
  };
  const migrate = spawnSync(process.execPath, [BIN, "db", "migrate", "--config", CONFIG], { cwd: HERE, env, encoding: "utf8", timeout: 60_000 });
  if (migrate.status !== 0) throw new Error(`cinder db migrate failed:\n${migrate.stdout}\n${migrate.stderr}`);
  let output = "";
  const child = spawn(process.execPath, [BIN, "serve", "--config", CONFIG], { cwd: HERE, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  const t0 = Date.now();
  while (!output.includes('"msg":"serve.ready"')) {
    if (child.exitCode !== null) throw new Error(`cinder serve exited (${child.exitCode}):\n${output}`);
    if (Date.now() - t0 > 30_000) throw new Error(`cinder serve not ready after 30 s:\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    child,
    log: () => output,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

function runSuite(s: Suite, commit: string, scratch: string, grep?: string): Promise<SuiteResult> {
  const out = join(scratch, `${s.name}.json`);
  const gcloud = mkdtempSync(join(scratch, "gcloud-"));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GOOGLE_|GCLOUD_|CLOUDSDK_|FIREBASE_|FIRESTORE_|STORAGE_EMULATOR|__FIREBASE_DEFAULTS__)/.test(k))) as Record<string, string>;
  const r = s.run({ ...base, CLOUDSDK_CONFIG: gcloud, HOME: process.env.HOME ?? gcloud, CI: "true" }, out, grep);
  const command = `${r.cmd} ${r.args.join(" ")}`;
  console.log(`\n=== ${s.name} (${s.tag})\n$ (${r.cwd}) ${command}`);
  const t0 = Date.now();
  return new Promise((done) => {
    const child = spawn(r.cmd, r.args, { cwd: r.cwd, env: r.env, stdio: "inherit" });
    const timer = setTimeout(() => child.kill("SIGKILL"), r.timeoutMs);
    child.on("exit", () => {
      clearTimeout(timer);
      let parsed: ReturnType<Suite["parse"]> = { tests: [], hooks: [{ name: "(runner)", error: "the suite wrote no result file (crashed or timed out)" }] };
      if (existsSync(out)) parsed = s.parse(out);
      const tests = parsed.tests;
      const passed = tests.filter((t) => t.status === "passed").length;
      const failed = tests.filter((t) => t.status === "failed").length;
      const skipped = tests.filter((t) => t.status === "skipped").length;
      const total = Math.max(parsed.total ?? 0, tests.length);
      const known = KNOWN_FAILURES[s.name] ?? {};
      done({
        name: s.name,
        repo: s.repo,
        tag: s.tag,
        commit,
        command,
        total,
        passed,
        failed,
        skipped,
        notRun: total - passed - failed - skipped,
        hookFailures: (parsed.hooks ?? []).map((h) => ({ name: h.name, error: h.error })),
        failures: tests.filter((t) => t.status === "failed").map((t) => ({ name: t.name, error: t.error ?? "", reason: known[t.name] ?? known["*"] ?? null })),
        durationMs: Date.now() - t0,
      });
    });
  });
}

/**
 * Shows that the suites ran with storage.rules enforced: the same Firebase Storage REST upload the SDK sends,
 * signed out and signed in (anonymous, through the Identity Toolkit), inside and outside public/.
 */
async function rulesCheck(): Promise<{ case: string; status: number; expected: number; ok: boolean }[]> {
  const signUp = await fetch(`http://${HOST}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  const { idToken } = (await signUp.json()) as { idToken: string };
  const upload = (name: string, token?: string) =>
    fetch(`http://${HOST}/v0/b/${BUCKET}/o?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "text/plain", ...(token ? { authorization: `Firebase ${token}` } : {}) },
      body: "rules probe",
    }).then((r) => r.status);
  const cases: [string, Promise<number>, number][] = [
    ["signed out, public/", upload("public/rules-probe/out.txt"), 403],
    ["signed in, public/", upload("public/rules-probe/in.txt", idToken), 200],
    ["signed in, outside public/", upload("private/rules-probe.txt", idToken), 403],
  ];
  const out = [];
  for (const [name, status, expected] of cases) out.push({ case: name, status: await status, expected, ok: (await status) === expected });
  return out;
}

async function main() {
  const wanted = (opt("--suite") ?? SUITES.map((s) => s.name).join(",")).split(",");
  const suites = SUITES.filter((s) => wanted.includes(s.name));
  if (!suites.length) throw new Error(`no such suite: ${wanted.join(",")} (have ${SUITES.map((s) => s.name).join(", ")})`);
  const commits = new Map(suites.map((s) => [s.name, ensureCheckout(s)]));
  const scratch = mkdtempSync(join(tmpdir(), "cinder-conf-storage-"));
  const storageDir = join(scratch, "objects");
  mkdirSync(storageDir);
  const dbUrl = await resetDatabase();
  const cinder = await startCinder(dbUrl, storageDir);
  if (flag("--serve")) {
    // Debugging: keep the server up (same config and ports) until interrupted.
    console.log(`cinder serving on ${HOST} (Ctrl-C stops it)`);
    await new Promise<void>((r) => process.once("SIGINT", () => r()));
    await cinder.stop();
    if (!flag("--keep-db")) await dropDatabase().catch(() => {});
    return;
  }
  const results: SuiteResult[] = [];
  let rules: Awaited<ReturnType<typeof rulesCheck>> = [];
  try {
    for (const s of suites) results.push(await runSuite(s, commits.get(s.name)!, scratch, opt("--grep")));
    rules = await rulesCheck();
  } finally {
    await cinder.stop();
    writeFileSync(join(scratch, "cinder.log"), cinder.log());
    if (!flag("--keep-db")) await dropDatabase().catch(() => {});
  }
  // A partial run (--suite / --grep) merges into the existing results file.
  let previous: { suites?: SuiteResult[] } = {};
  if (existsSync(RESULTS)) previous = JSON.parse(readFileSync(RESULTS, "utf8"));
  const merged = opt("--grep") ? previous.suites ?? [] : [...(previous.suites ?? []).filter((p) => !results.some((r) => r.name === p.name)), ...results];
  if (!opt("--grep")) {
    merged.sort((a, b) => SUITES.findIndex((s) => s.name === a.name) - SUITES.findIndex((s) => s.name === b.name));
    mkdirSync(join(HERE, "..", "results"), { recursive: true });
    const sum = (k: "total" | "passed" | "failed" | "skipped" | "notRun") => merged.reduce((n, r) => n + r[k], 0);
    const cinderCommit = git(REPO, "rev-parse", "--short", "HEAD");
    writeFileSync(
      RESULTS,
      JSON.stringify({ suite: "storage", cinderCommit, generatedAt: new Date().toISOString(), total: sum("total"), passed: sum("passed"), failed: sum("failed"), skipped: sum("skipped"), notRun: sum("notRun"), storageRules: rules, suites: merged }, null, 2) + "\n"
    );
  }
  console.log("\n=== summary");
  for (const r of results) {
    console.log(`${r.name} ${r.tag}: ${r.passed}/${r.total} passed, ${r.failed} failed, ${r.skipped} skipped, ${r.notRun} not run (${Math.round(r.durationMs / 1000)} s)`);
    for (const h of r.hookFailures) console.log(`  hook failed: ${h.name}: ${h.error.split("\n")[0]}`);
    for (const f of r.failures) console.log(`  FAIL ${f.name}${f.reason ? `  [known: ${f.reason}]` : ""}\n       ${f.error.split("\n")[0]}`);
  }
  for (const r of rules) console.log(`storage.rules ${r.ok ? "ok  " : "FAIL"} ${r.case}: ${r.status} (expected ${r.expected})`);
  console.log(`\nscratch (Cinder log, raw results): ${scratch}`);
  if (!opt("--grep")) console.log(`results: ${RESULTS}`);
}

await main();
