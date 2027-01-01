#!/usr/bin/env bun
// Polyglot conformance: Google's and Firebase's own server SDK test suites in other languages, unmodified, against a
// Cinder wire server reached the way they reach the Firebase emulators (FIRESTORE_EMULATOR_HOST,
// FIREBASE_AUTH_EMULATOR_HOST).
//
//   bun packages/conformance/polyglot/run-polyglot.ts [--suite python-firestore|admin-python] [--serve] [-- extra pytest args]
//
// Suites:
//   python-firestore  googleapis/python-firestore tests/system (test_system.py, test_system_async.py and the rest of
//                     the folder), which detect FIRESTORE_EMULATOR_HOST and skip what the emulator does not support.
//   admin-python      firebase/firebase-admin-python integration tests for Firestore and Auth (test_firestore.py,
//                     test_firestore_async.py, test_auth.py, test_tenant_mgt.py).
//   Go (googleapis/google-cloud-go, firebase/firebase-admin-go) runs only when `go` is installed; see GO_SUITES.
//
// Checkouts (shallow, pinned) and Python venvs live in /Users/Apple/Documents/GitHub/cinder-conformance (or
// CINDER_CONFORMANCE_DIR), never in this repo. Each run recreates the local database cinder_conf6, starts
// `cinder serve --roles all` on the wire port, runs the suites, stops the server and writes
// packages/conformance/results/polyglot.json (and results/polyglot-<suite>.json).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "..", "..", "..");
const RESULTS = resolve(HERE, "..", "results");
const WORK = process.env.CINDER_CONFORMANCE_DIR ?? "/Users/Apple/Documents/GitHub/cinder-conformance";
const N = 6; // conformance agent number: ports 2n080 (wire), database cinder_conf<n>
const WIRE_PORT = 20_080 + N * 1000;
const MAIN_PORT = 20_097 + N * 1000;
const DB = `cinder_conf${N}`;
const PROJECT = `demo-cinder-conf${N}`;
const PG = process.env.CINDER_CONF_PG ?? "postgres://localhost:5432";

interface Checkout {
  repo: string;
  tag: string;
  dir: string;
}
const CHECKOUTS: Record<string, Checkout> = {
  "python-firestore": { repo: "https://github.com/googleapis/python-firestore", tag: "v2.23.0", dir: "python-firestore" },
  "firebase-admin-python": { repo: "https://github.com/firebase/firebase-admin-python", tag: "v7.8.0", dir: "firebase-admin-python" },
};

interface Suite {
  name: string;
  checkout: keyof typeof CHECKOUTS;
  venv: string;
  install: string[][];
  cwd: string;
  args: (extra: string[]) => string[];
}

const SUITES: Suite[] = [
  {
    name: "python-firestore",
    checkout: "python-firestore",
    venv: "venv-firestore",
    // What the suite's noxfile installs for its system session (pytest below 8.4: the pinned pytest-asyncio 0.21.2
    // does not load on newer pytest).
    install: [["--pre", "grpcio!=1.52.0rc1"], ["mock", "pytest<8.4", "google-cloud-testutils", "pytest-asyncio==0.21.2", "six", "pyyaml", "pytest-timeout"], ["-e", "./python-firestore"]],
    cwd: "python-firestore",
    args: (extra) => ["tests/system", ...extra],
  },
  {
    name: "admin-python",
    checkout: "firebase-admin-python",
    venv: "venv-admin",
    install: [["-r", "firebase-admin-python/requirements.txt"], ["-e", "./firebase-admin-python"], ["pytest-timeout"]],
    cwd: "firebase-admin-python",
    args: (extra) => [
      "-p",
      "cinder_emulator_shim",
      "integration/test_firestore.py",
      "integration/test_firestore_async.py",
      "integration/test_auth.py",
      "integration/test_tenant_mgt.py",
      "--cert",
      join(WORK, "polyglot-state", "service-account.json"),
      "--apikey",
      join(WORK, "polyglot-state", "api-key.txt"),
      ...extra,
    ],
  },
];

const log = (...a: unknown[]) => console.log("[polyglot]", ...a);

function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; timeout?: number } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, env: opts.env ?? (process.env as any), encoding: "utf8", timeout: opts.timeout ?? 600_000 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function ensureCheckout(c: Checkout) {
  const dir = join(WORK, c.dir);
  if (!existsSync(dir)) {
    log("cloning", c.repo, c.tag);
    run("git", ["clone", "-q", "--depth", "1", "--branch", c.tag, c.repo, dir]);
  }
  const tags = spawnSync("git", ["-C", dir, "tag", "--points-at", "HEAD"], { encoding: "utf8" }).stdout.split("\n");
  if (!tags.includes(c.tag)) throw new Error(`${dir} is not at ${c.tag} (tags here: ${tags.join(" ").trim() || "none"})`);
}

function ensureVenv(s: Suite) {
  const py = join(WORK, s.venv, "bin", "python");
  if (existsSync(py)) return py;
  log("creating venv", s.venv);
  run("python3", ["-m", "venv", join(WORK, s.venv)]);
  for (const pkgs of s.install) run(join(WORK, s.venv, "bin", "pip"), ["install", "-q", ...pkgs], { cwd: WORK });
  return py;
}

/** A throwaway service account (fresh RSA key, never a real credential) for firebase-admin-python's --cert. */
function ensureServiceAccount(): string {
  const dir = join(WORK, "polyglot-state");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "service-account.json");
  if (!existsSync(file)) {
    const py = join(WORK, "venv-admin", "bin", "python");
    const code = [
      "import json,sys",
      "from cryptography.hazmat.primitives.asymmetric import rsa",
      "from cryptography.hazmat.primitives import serialization",
      "k=rsa.generate_private_key(public_exponent=65537,key_size=2048)",
      "pem=k.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()).decode()",
      `p=${JSON.stringify(PROJECT)}`,
      "json.dump({'type':'service_account','project_id':p,'private_key_id':'conformance','private_key':pem,'client_email':'conformance@'+p+'.iam.gserviceaccount.com','client_id':'1','token_uri':'https://oauth2.googleapis.com/token'},open(sys.argv[1],'w'))",
    ].join("\n");
    run(py, ["-I", "-c", code, file]);
  }
  writeFileSync(join(dir, "api-key.txt"), "conformance-api-key\n");
  return file;
}

function recreateDb() {
  if (!/^cinder_conf\d+$/.test(DB)) throw new Error(`refusing to drop ${DB}`);
  run("psql", ["-q", "-d", `${PG}/postgres`, "-c", `drop database if exists ${DB} with (force)`], { timeout: 30_000 });
  run("psql", ["-q", "-d", `${PG}/postgres`, "-c", `create database ${DB}`], { timeout: 30_000 });
}

function cinderEnv(sa: string): Record<string, string> {
  const keep = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(CINDER_|DOCSTORE_|BETTER_AUTH_|FIRESTORE_|FIREBASE_|GCLOUD_|GOOGLE_)/.test(k))
  ) as Record<string, string>;
  return {
    ...keep,
    CINDER_DATABASE_URL: `${PG}/${DB}`,
    CINDER_ROLES: "all",
    CINDER_WIRE_PORT: String(WIRE_PORT),
    // "owner" is what the SDKs send with FIRESTORE_EMULATOR_HOST: development only, like the emulator.
    CINDER_WIRE_ADMIN_TOKEN: "owner",
    CINDER_WIRE_ADMIN_FROM: "127.0.0.1,::1,::ffff:127.0.0.1",
    // The suites run firebase-admin in emulator mode (unsigned custom tokens), as against the Auth emulator.
    CINDER_WIRE_EMULATOR_MODE: "1",
    CINDER_PROJECT_ID: PROJECT,
    // ID tokens issued the way Firebase issues them, which firebase-admin's verify_id_token checks.
    CINDER_AUTH_ISSUER: `https://securetoken.google.com/${PROJECT}`,
    CINDER_CONSOLE_TOKEN: "console-" + "c".repeat(40),
    BETTER_AUTH_SECRET: "auth-secret-" + "a".repeat(40),
    BETTER_AUTH_URL: `http://127.0.0.1:${MAIN_PORT}`,
    CINDER_CONF_SERVICE_ACCOUNT_FILE: sa,
    CINDER_STORAGE_SECRET: "storage-secret-" + "b".repeat(40),
    CINDER_STORAGE_DIR: join(WORK, "polyglot-state", "storage"),
    CINDER_STORAGE_PUBLIC_URL: `http://127.0.0.1:${MAIN_PORT}`,
    CINDER_STORAGE_BUCKET: `${PROJECT}.appspot.com`,
    HOST: "127.0.0.1",
    PORT: String(MAIN_PORT),
  };
}

async function startCinder(env: Record<string, string>): Promise<{ child: ChildProcess; output: () => string }> {
  const bin = join(ROOT, "packages", "cli", "src", "bin.ts");
  const config = join(HERE, "cinder.config.ts");
  run(process.execPath, [bin, "db", "migrate", "--config", config], { cwd: HERE, env, timeout: 60_000 });
  let out = "";
  const child = spawn(process.execPath, [bin, "serve", "--config", config], { cwd: HERE, env, stdio: ["ignore", "pipe", "pipe"] });
  // Kept in memory for errors and written live to polyglot-state/cinder.log.
  const logFile = join(WORK, "polyglot-state", "cinder.log");
  writeFileSync(logFile, "");
  const keep = (d: Buffer) => {
    out += d;
    appendFileSync(logFile, d);
  };
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  const t0 = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`cinder exited:\n${out}`);
    const ok = out.includes('"msg":"serve.ready"') && (await fetch(`http://127.0.0.1:${WIRE_PORT}/`).then((r) => r.ok).catch(() => false));
    if (ok) break;
    if (Date.now() - t0 > 30_000) throw new Error(`cinder did not start:\n${out}`);
    await Bun.sleep(100);
  }
  return { child, output: () => out };
}

interface Case {
  name: string;
  status: "passed" | "failed" | "skipped";
  reason?: string;
}

/** pytest's JUnit XML to test cases (classname::name, status, first line of the failure or skip message). */
function parseJunit(xml: string): Case[] {
  const cases: Case[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  const attr = (s: string, k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(s)?.[1] ?? "";
  const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#10;/g, "\n").replace(/&amp;/g, "&");
  // The first line, without the random email addresses the suites make up (they change on every run).
  const reasonOf = (attrs: string, max: number) =>
    unescape(attr(attrs, "message")).split("\n")[0].replace(/[\w.+-]+@[\w.-]+/g, "<email>").slice(0, max);
  for (const m of xml.matchAll(re)) {
    const a = m[1];
    const body = m[3] ?? "";
    const name = `${attr(a, "classname")}::${unescape(attr(a, "name"))}`;
    const fail = /<(failure|error)\b([^>]*)>?/.exec(body);
    const skip = /<skipped\b([^>]*)>?/.exec(body);
    if (fail) cases.push({ name, status: "failed", reason: reasonOf(fail[2], 400) });
    else if (skip) cases.push({ name, status: "skipped", reason: reasonOf(skip[1], 200) });
    else cases.push({ name, status: "passed" });
  }
  return cases;
}

async function main() {
  const argv = process.argv.slice(2);
  const dash = argv.indexOf("--");
  const extra = dash >= 0 ? argv.slice(dash + 1) : [];
  const flags = dash >= 0 ? argv.slice(0, dash) : argv;
  const only = flags.includes("--suite") ? flags[flags.indexOf("--suite") + 1] : null;
  const suites = SUITES.filter((s) => !only || s.name === only);
  if (!suites.length) throw new Error(`unknown suite ${only} (suites: ${SUITES.map((s) => s.name).join(", ")})`);

  mkdirSync(WORK, { recursive: true });
  mkdirSync(RESULTS, { recursive: true });
  for (const s of suites) {
    ensureCheckout(CHECKOUTS[s.checkout]);
    ensureVenv(s);
  }
  const go = spawnSync("go", ["version"], { encoding: "utf8" });
  if (go.status !== 0) log("go is not installed: the Go suites (google-cloud-go firestore, firebase-admin-go auth) are not run");

  const sa = ensureServiceAccount();
  recreateDb();
  const env = cinderEnv(sa);
  const cinder = await startCinder(env);
  log("cinder wire server on", WIRE_PORT);
  if (flags.includes("--serve")) {
    // Development: keep the server up for running single tests by hand, until SIGINT / SIGTERM.
    log(`serving: FIRESTORE_EMULATOR_HOST=127.0.0.1:${WIRE_PORT} FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:${WIRE_PORT}`);
    await new Promise<void>((r) => {
      process.once("SIGINT", r);
      process.once("SIGTERM", r);
    });
    cinder.child.kill("SIGTERM");
    return;
  }
  const summary: Record<string, unknown> = {};
  try {
    for (const s of suites) {
      const xml = join(WORK, "polyglot-state", `${s.name}.xml`);
      const testEnv: Record<string, string> = {
        ...(Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FIRESTORE_|FIREBASE_|GCLOUD_|GOOGLE_)/.test(k))) as Record<string, string>),
        FIRESTORE_EMULATOR_HOST: `127.0.0.1:${WIRE_PORT}`,
        // One wire port serves the Identity Toolkit next to Firestore, as the brief's single-port server does.
        FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${WIRE_PORT}`,
        GCLOUD_PROJECT: PROJECT,
        GOOGLE_CLOUD_PROJECT: PROJECT,
        PYTHONPATH: join(HERE, "shim"),
      };
      const py = join(WORK, s.venv, "bin", "python");
      log("running", s.name);
      const t0 = Date.now();
      const child = spawn(py, ["-m", "pytest", "-q", "-o", "addopts=", "--junitxml", xml, "-p", "no:cacheprovider", "--timeout", "120", ...s.args(extra)], {
        cwd: join(WORK, s.cwd),
        env: testEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      child.stderr!.on("data", (d) => (out += d));
      await new Promise((r) => child.on("close", r));
      writeFileSync(join(WORK, "polyglot-state", `${s.name}.log`), out);
      const cases = existsSync(xml) ? parseJunit(readFileSync(xml, "utf8")) : [];
      const count = (st: Case["status"]) => cases.filter((c) => c.status === st).length;
      const c = CHECKOUTS[s.checkout];
      const result = {
        suite: s.name,
        repo: c.repo,
        tag: c.tag,
        total: cases.length,
        passed: count("passed"),
        failed: count("failed"),
        skipped: count("skipped"),
        seconds: Math.round((Date.now() - t0) / 1000),
        failures: cases.filter((x) => x.status === "failed").map(({ name, reason }) => ({ name, reason })),
        skips: cases.filter((x) => x.status === "skipped").map(({ name, reason }) => ({ name, reason })),
      };
      if (!only && !extra.length) writeFileSync(join(RESULTS, `polyglot-${s.name}.json`), JSON.stringify(result, null, 2) + "\n");
      summary[s.name] = { tag: c.tag, total: result.total, passed: result.passed, failed: result.failed, skipped: result.skipped };
      log(`${s.name}: ${result.passed} passed, ${result.failed} failed, ${result.skipped} skipped of ${result.total} (${result.seconds}s)`);
      if (!cases.length) log(out.slice(-3000));
    }
  } finally {
    cinder.child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    if (cinder.child.exitCode === null) cinder.child.kill("SIGKILL");
  }
  if (!only && !extra.length) {
    writeFileSync(join(RESULTS, "polyglot.json"), JSON.stringify({ suites: summary, go: go.status === 0 ? go.stdout.trim() : "not installed" }, null, 2) + "\n");
  }
}

await main();
