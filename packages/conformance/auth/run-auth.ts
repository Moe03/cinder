#!/usr/bin/env bun
// Conformance runner: the official Firebase Auth suites, unmodified, against a Cinder Identity Toolkit wire server.
//
//   1. firebase/firebase-admin-node integration tests, auth part (test/integration/auth.spec.ts with setup.ts), in
//      the suite's own emulator mode (FIREBASE_EMULATOR_HUB, GCLOUD_PROJECT, FIREBASE_AUTH_EMULATOR_HOST).
//   2. firebase/firebase-js-sdk packages/auth integration tests (test/integration/flows), in the suite's own emulator
//      mode (FIREBASE_AUTH_EMULATOR_HOST, GCLOUD_PROJECT): the Node project (test:node:integration:local) and the
//      browser project (test:browser:integration:local, headless Chromium through Playwright).
//
// The checkouts live outside the Cinder repo in $CINDER_CONFORMANCE_DIR/auth (default ../cinder-conformance/auth
// next to the repo), shallow clones pinned to a release tag, with their own node_modules so this runner never
// races another runner's install; it clones, installs and builds them when they are missing.
// Cinder runs in-process (server.ts) on its own Postgres database (cinder_conf3, recreated per run), with the Auth
// emulator's development endpoints and token formats on (`emulator`), like `firebase emulators:start --only auth`.
//
// Usage: bun packages/conformance/auth/run-auth.ts [--suite admin|js-node|js-browser|all] [--grep <pattern>]
//          [--port 23099]
// CINDER_REPO=<another Cinder checkout> runs that checkout's code behind the same harness (the before numbers).
// Harness shims, no suite file is edited: config/project.json with placeholder values in the js-sdk checkout (the
// suite reads it even in emulator mode), and trusted origins for http://localhost (the suites' continue URLs and the
// browser suite's page).
// Writes packages/conformance/results/auth.json (machine-readable) and prints a summary.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { startConformanceServer, PROJECT } from "./server";
import { KNOWN } from "./known-failures";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "..", "..", "..");
const CONF_DIR = join(process.env.CINDER_CONFORMANCE_DIR ?? resolve(REPO, "..", "..", "cinder-conformance"), "auth");
const RESULTS = join(HERE, "..", "results", "auth.json");
const TMP = join(CONF_DIR, ".results");

const SOURCES = {
  "firebase-admin-node": { repo: "https://github.com/firebase/firebase-admin-node.git", tag: "v14.7.0" },
  "firebase-js-sdk": { repo: "https://github.com/firebase/firebase-js-sdk.git", tag: "firebase@13.5.1" },
} as const;

function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const suiteArg = arg("suite", "all")!;
const grep = arg("grep");
const port = Number(arg("port", "23099"));
const host = "127.0.0.1";

function sh(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}`);
}

/** The pinned checkout of `name`: cloned (shallow; the js SDK sparse), installed and built when missing. */
function checkout(name: keyof typeof SOURCES): string {
  const dir = join(CONF_DIR, name);
  const src = SOURCES[name];
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(CONF_DIR, { recursive: true });
    const sparse = name === "firebase-js-sdk" ? ["--filter=blob:none", "--sparse"] : [];
    sh("git", ["clone", "--depth", "1", "--branch", src.tag, ...sparse, src.repo, dir], CONF_DIR);
    if (name === "firebase-js-sdk") {
      // The auth package and what it builds on, plus every package's package.json (@firebase/app reads their versions).
      const keep = ["/*", "!/packages/*", "/packages/*/package.json", "/packages/*-types/", "/scripts/", "/config/", "/repo-scripts/", "/tools/"];
      for (const p of ["auth", "app", "util", "component", "logger"]) keep.push(`/packages/${p}/`);
      sh("git", ["sparse-checkout", "set", "--no-cone", ...keep], dir);
    }
  }
  // A release commit carries several tags (the js SDK tags every package), so look for ours among them.
  const tags = spawnSync("git", ["tag", "--points-at", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.split("\n").map((t) => t.trim());
  if (!tags.includes(src.tag)) throw new Error(`${dir} is not at ${src.tag} (tags here: ${tags.filter(Boolean).join(", ") || "none"})`);
  if (name === "firebase-admin-node") {
    if (!existsSync(join(dir, "node_modules"))) sh("npm", ["ci", "--ignore-scripts"], dir);
    if (!existsSync(join(dir, "lib", "auth", "index.js"))) sh("npm", ["run", "build"], dir);
  } else {
    if (!existsSync(join(dir, "node_modules"))) {
      // The SDK asks for Node 24; its tests run on Node 22 too. A private yarn cache: a shared one breaks when two
      // installs run at once.
      sh("yarn", ["install", "--ignore-engines", "--frozen-lockfile", "--network-timeout", "600000", "--cache-folder", join(CONF_DIR, ".yarn-cache")], dir, { YARN_IGNORE_ENGINES: "true" });
    }
    // The suite reads config/project.json (the live test project, which CI writes from a secret) even in emulator
    // mode, where none of its values are used. A placeholder is the documented harness shim.
    const projectJson = join(dir, "config", "project.json");
    if (!existsSync(projectJson)) writeFileSync(projectJson, JSON.stringify({ projectId: "demo-unused-in-emulator-mode", apiKey: "unused", authDomain: "demo-unused.localhost" }) + "\n");
    for (const pkg of ["util", "logger", "component", "app", "auth"]) {
      // rollup only: the packages' `build` also writes API reports into common/, which the sparse checkout leaves out.
      if (!existsSync(join(dir, "packages", pkg, "dist"))) sh("npx", ["rollup", "-c"], join(dir, "packages", pkg));
    }
  }
  return dir;
}

interface TestResult {
  suite: string;
  name: string;
  state: "passed" | "failed" | "skipped";
  error?: string;
}

/** Runs a command with a hard timeout, streaming its output; resolves with the exit code. */
// The suites run in their own process group (npx, then vitest or mocha, then a browser), which goes down as a whole
// on a timeout or when this runner is interrupted, so no test server or browser is left behind.
const groups = new Set<number>();
const killGroups = () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
};
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    killGroups();
    process.exit(130);
  });
}

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<number> {
  return new Promise((resolveExit) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"], detached: true });
    if (p.pid) groups.add(p.pid);
    const t = setTimeout(() => {
      try {
        process.kill(-p.pid!, "SIGKILL");
      } catch {}
    }, timeoutMs);
    p.on("exit", (code) => {
      clearTimeout(t);
      if (p.pid) {
        try {
          process.kill(-p.pid, "SIGKILL");
        } catch {}
        groups.delete(p.pid);
      }
      resolveExit(code ?? 1);
    });
  });
}

const emulatorEnv = () => ({
  FIREBASE_AUTH_EMULATOR_HOST: `${host}:${port}`,
  GCLOUD_PROJECT: PROJECT,
});

async function adminSuite(): Promise<TestResult[]> {
  const dir = checkout("firebase-admin-node");
  const out = join(TMP, "admin.json");
  rmSync(out, { force: true });
  const args = ["mocha", "test/integration/setup.ts", "test/integration/auth.spec.ts", "--slow", "5000", "--timeout", "20000", "--require", "ts-node/register", "--reporter", "json", "--reporter-option", `output=${out}`];
  if (grep) args.push("--grep", grep);
  // FIREBASE_EMULATOR_HUB only switches the suite to emulator mode (setup.ts); nothing connects to it.
  await run("npx", args, dir, { ...emulatorEnv(), FIREBASE_EMULATOR_HUB: `${host}:4400` }, 20 * 60_000);
  if (!existsSync(out)) throw new Error("firebase-admin-node: mocha wrote no results");
  const r = JSON.parse(readFileSync(out, "utf8"));
  const failed = new Map<string, string>((r.failures ?? []).map((t: any) => [t.fullTitle, String(t.err?.message ?? "").split("\n")[0]]));
  // The suite skips what the emulator does not support (this.skip(), and whole blocks in emulator mode).
  const pending = new Set<string>((r.pending ?? []).map((t: any) => t.fullTitle));
  const passed = new Set<string>((r.passes ?? []).map((t: any) => t.fullTitle));
  const list: TestResult[] = (r.tests ?? []).map((t: any) => ({
    suite: "firebase-admin-node",
    name: t.fullTitle,
    state: failed.has(t.fullTitle) ? "failed" : passed.has(t.fullTitle) && !pending.has(t.fullTitle) ? "passed" : "skipped",
    ...(failed.has(t.fullTitle) ? { error: failed.get(t.fullTitle) } : {}),
  }));
  // Hook failures ("before each" hook ...) are not in r.tests.
  for (const [name, error] of failed) if (!list.some((t) => t.name === name)) list.push({ suite: "firebase-admin-node", name, state: "failed", error });
  return list;
}

async function jsSuite(project: "node" | "browser"): Promise<TestResult[]> {
  const dir = checkout("firebase-js-sdk");
  const pkg = join(dir, "packages", "auth");
  const out = join(TMP, `js-${project}.json`);
  rmSync(out, { force: true });
  // The same files as the package's test:node:integration:local / test:browser:integration:local scripts.
  const files =
    project === "node"
      ? ["test/integration/flows/email.test.ts", "test/integration/flows/anonymous.test.ts", "test/integration/flows/firebaseserverapp.test.ts", "test/integration/flows/custom.local.test.ts", "test/integration/flows/idp.local.test.ts", "test/integration/flows/oob.local.test.ts"]
      : ["test/integration/flows"];
  const args = ["vitest", "run", `--project=${project}`, ...files, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`];
  if (grep) args.push("-t", grep);
  await run("npx", args, pkg, emulatorEnv(), 20 * 60_000);
  if (!existsSync(out)) throw new Error(`firebase-js-sdk (${project}): vitest wrote no results`);
  const r = JSON.parse(readFileSync(out, "utf8"));
  const list: TestResult[] = [];
  for (const f of r.testResults ?? []) {
    const file = String(f.name).replace(/^.*packages\/auth\//, "");
    for (const t of f.assertionResults ?? []) {
      list.push({
        suite: `firebase-js-sdk (${project})`,
        name: `${file} > ${t.fullName ?? [...(t.ancestorTitles ?? []), t.title].join(" ")}`,
        state: t.status === "passed" ? "passed" : t.status === "failed" ? "failed" : "skipped",
        ...(t.status === "failed" ? { error: String((t.failureMessages ?? [])[0] ?? "").split("\n")[0] } : {}),
      });
    }
    if (!(f.assertionResults ?? []).length && f.status === "failed") {
      list.push({ suite: `firebase-js-sdk (${project})`, name: `${file} (file)`, state: "failed", error: String(f.message ?? "").split("\n")[0] });
    }
  }
  return list;
}

mkdirSync(TMP, { recursive: true });
const wanted = suiteArg === "all" ? ["admin", "js-node", "js-browser"] : suiteArg.split(",");
const server = await startConformanceServer(port, host);
console.log(`cinder auth conformance server on http://${server.host}:${server.port}`);
const results: TestResult[] = [];
try {
  if (wanted.includes("admin")) results.push(...(await adminSuite()));
  if (wanted.includes("js-node")) results.push(...(await jsSuite("node")));
  if (wanted.includes("js-browser")) results.push(...(await jsSuite("browser")));
} finally {
  await server.close();
}

const summary = (list: TestResult[]) => ({
  total: list.length,
  passed: list.filter((t) => t.state === "passed").length,
  failed: list.filter((t) => t.state === "failed").length,
  skipped: list.filter((t) => t.state === "skipped").length,
});
const suites = [...new Set(results.map((t) => t.suite))];
const reasonOf = (t: TestResult) => KNOWN.find((k) => t.name.includes(k.match))?.reason;
const report = {
  suite: "auth",
  sources: Object.entries(SOURCES).map(([name, s]) => ({ name, ...s })),
  ranAt: new Date().toISOString(),
  suites: Object.fromEntries(suites.map((s) => [s, summary(results.filter((t) => t.suite === s))])),
  ...summary(results),
  failures: results.filter((t) => t.state === "failed").map((t) => ({ suite: t.suite, name: t.name, error: t.error, reason: reasonOf(t) ?? null })),
  skippedBySuite: results.filter((t) => t.state === "skipped").map((t) => ({ suite: t.suite, name: t.name })),
};
mkdirSync(dirname(RESULTS), { recursive: true });
writeFileSync(RESULTS, JSON.stringify(report, null, 2) + "\n");
for (const s of suites) {
  const n = report.suites[s];
  console.log(`${s}: ${n.passed}/${n.total} passed, ${n.failed} failed, ${n.skipped} skipped`);
}
for (const f of report.failures) console.log(`  FAIL ${f.suite} :: ${f.name}\n       ${f.reason ?? f.error}`);
console.log(`total ${report.total}: ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped -> ${RESULTS}`);
process.exit(0);
