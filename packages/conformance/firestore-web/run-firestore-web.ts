#!/usr/bin/env bun
// Conformance runner: the Firestore integration tests of the official Firebase JS SDK (firebase/firebase-js-sdk,
// packages/firestore), unmodified, against a Cinder wire server, in the suite's own emulator mode
// (FIRESTORE_TARGET_BACKEND=emulator, FIRESTORE_EMULATOR_PORT, FIRESTORE_EMULATOR_PROJECT_ID).
//
// Targets (each one is a `vitest run` the SDK's own package.json defines):
//   browser  test/integration in headless Chromium: the full `firebase/firestore` SDK over WebChannel
//            (`test:browser:emulator`).
//   node     test/integration in Node: the full SDK over gRPC (`test:node`, what the SDK's emulator CI runs).
//   lite     test/lite in Node: `firebase/firestore/lite` over REST (`test:lite`).
//
// The checkout lives outside the Cinder repo in $CINDER_CONFORMANCE_DIR (default ../cinder-conformance next to the
// repo), a shallow clone pinned to a release tag; this script clones, installs and builds it when it is missing.
// Harness shims, none of which touch the tests: `config/project.json` (the file the SDK's CI writes; the emulator
// mode never reads its values), and Node's engine check is skipped on install.
// Cinder runs in-process on its own Postgres database (cinder_conf1, recreated per run) with allow-all rules, the way
// the Firestore emulator runs without a rules file, and the named databases the suite uses.
//
// Usage: bun packages/conformance/firestore-web/run-firestore-web.ts [--target browser|node|lite|all]
//          [--files test/integration/api/query.test.ts,...] [--grep <test name pattern>] [--port 21080] [--keep-db]
// Writes packages/conformance/results/firestore-web.json (machine-readable) and prints a summary.

import { spawnSync } from "node:child_process";
import { connect, createServer as createNetServer, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import pg from "pg";
import { ensureSchema, schemaForDatabaseId } from "@cinderdb/core";
import { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";
import { createWireServer } from "@cinderdb/wire";

const HERE = import.meta.dir;
const REPO = resolve(HERE, "..", "..", "..");
const CONF_DIR = process.env.CINDER_CONFORMANCE_DIR ?? resolve(REPO, "..", "..", "cinder-conformance");
const SDK_DIR = join(CONF_DIR, "firebase-js-sdk");
const FS_DIR = join(SDK_DIR, "packages", "firestore");
const RESULTS = join(HERE, "..", "results", "firestore-web.json");
const PG_ADMIN = process.env.CINDER_TEST_PG ?? "postgres://localhost:5432/postgres";
const DB_NAME = "cinder_conf1";
const PROJECT = "test-emulator";
const SOURCE = { repo: "https://github.com/firebase/firebase-js-sdk.git", tag: "firebase@13.5.1" };
/** Named databases the suite opens (withNamedTestDbsOrSkipUnlessUsingEmulator); the emulator creates them on use. */
const NAMED_DATABASES = ["db1", "db2"];

type Target = "browser" | "node" | "lite";

function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const targetArg = arg("target", "all")!;
const files = arg("files");
const grep = arg("grep");
const port = Number(arg("port", "21080"));

function sh(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}`);
}

/** Clones (shallow, pinned), installs and builds the SDK checkout if that has not been done yet. */
function checkout(): void {
  if (!existsSync(join(SDK_DIR, "package.json"))) {
    mkdirSync(CONF_DIR, { recursive: true });
    sh("git", ["clone", "--depth", "1", "--branch", SOURCE.tag, SOURCE.repo, SDK_DIR], CONF_DIR);
  }
  // The release commit carries many package tags; the pinned one must be among them.
  const tags = spawnSync("git", ["tag", "--points-at", "HEAD"], { cwd: SDK_DIR, encoding: "utf8" }).stdout.split("\n").map((t) => t.trim());
  if (!tags.includes(SOURCE.tag)) console.warn(`[conformance] ${SDK_DIR} is not at ${SOURCE.tag} (HEAD tags: ${tags.filter(Boolean).join(", ") || "none"})`);
  if (!existsSync(join(SDK_DIR, "node_modules", "vitest"))) {
    // The root postinstall re-runs yarn, which refuses Node older than the repo's engines field; it only builds the
    // changelog generator, so its failure is ignored as long as the dependencies are in place.
    spawnSync("npx", ["-y", "yarn@1.22.22", "install", "--ignore-engines", "--frozen-lockfile", "--network-timeout", "600000"], {
      cwd: SDK_DIR,
      stdio: "inherit",
      env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: "1", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
    });
    if (!existsSync(join(SDK_DIR, "node_modules", "vitest"))) throw new Error("yarn install did not complete in the SDK checkout");
  }
  // The suite imports @firebase/app (and what it needs) from their built packages, the firestore sources directly.
  if (!existsSync(join(SDK_DIR, "packages", "app", "dist")) || !existsSync(join(SDK_DIR, "packages", "webchannel-wrapper", "dist"))) {
    const scopes = ["app", "app-compat", "auth", "util", "component", "logger", "webchannel-wrapper"].flatMap((p) => ["--scope", `@firebase/${p}`]);
    sh("npx", ["lerna", "run", "build", "--include-dependencies", ...scopes], SDK_DIR, { YARN_IGNORE_ENGINES: "true" });
  }
  // The file the SDK's CI writes from a secret; in emulator mode only its presence matters.
  const projectJson = join(SDK_DIR, "config", "project.json");
  if (!existsSync(projectJson)) writeFileSync(projectJson, JSON.stringify({ projectId: PROJECT, apiKey: "fake-api-key" }) + "\n");
  if (!existsSync(join(SDK_DIR, "node_modules", "playwright-core"))) throw new Error("playwright-core is missing from the SDK checkout");
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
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
  const pool = new pg.Pool({ connectionString: u.toString(), max: 30 });
  const databases: Record<string, string> = { "(default)": schemaForDatabaseId("(default)") };
  for (const name of NAMED_DATABASES) databases[name] = schemaForDatabaseId(name);
  for (const schema of new Set(Object.values(databases))) await ensureSchema(pool, { schema });
  // One change feed and subscription hub per database (schema), so Listen works on the named databases too.
  const engine = await loadCoreEngine();
  const live: Record<string, { feed: ChangeFeed; hub: SubscriptionHub }> = {};
  for (const [id, schema] of Object.entries(databases)) {
    await installChangeFeed(pool, schema);
    const feed = new ChangeFeed({ pool, schema, listen: u.toString(), install: false, pollIntervalMs: 200, onError: () => {} });
    await feed.start();
    live[id] = { feed, hub: new SubscriptionHub({ feed, engine, debounceMs: 5, onError: () => {} } as any) };
  }
  const hub = live["(default)"].hub;
  const named = Object.fromEntries(NAMED_DATABASES.map((n) => [n, live[n].hub]));
  const errors: string[] = [];
  const wire = createWireServer({
    pool,
    databases,
    // The emulator without a rules file: every request is allowed, signed in or not.
    // checkWrites judges a commit as a whole, as rules do (a commit may write one document twice).
    policy: { check: async () => true, checkWrites: async () => true },
    authenticate: async () => null,
    adminTokens: ["owner"],
    allowAnonymous: true,
    allowAnonymousWrites: true,
    allowCollectionGroupList: true,
    realtime: { hub, hubs: named },
    onError: (e) => {
      const msg = String((e as any)?.stack ?? e);
      errors.push(msg);
      if (process.env.CONF_VERBOSE) console.error("[cinder]", msg);
    },
  });
  await wire.listen(port, "127.0.0.1");
  // The suite connects to localhost, which may resolve to ::1 first.
  // The suite connects to localhost, which may resolve to ::1: forward [::1]:port to the one server, so every
  // connection (a WebChannel session's handshake and its back channel alike) reaches the same sessions.
  const sockets = new Set<Socket>();
  const proxy6 = createNetServer((a) => {
    const b = connect(port, "127.0.0.1");
    for (const s of [a, b]) {
      sockets.add(s);
      s.on("error", () => {});
      s.on("close", () => (sockets.delete(s), a.destroy(), b.destroy()));
    }
    a.pipe(b).pipe(a);
  });
  await new Promise<void>((r) => (proxy6 as any).once("error", () => r()).listen(port, "::1", () => r()));
  return {
    errors,
    async close() {
      for (const x of sockets) x.destroy();
      await new Promise<void>((r) => proxy6.close(() => r()));
      await wire.close();
      for (const x of Object.values(live)) {
        x.hub.close();
        await x.feed.stop().catch(() => {});
      }
      await pool.end().catch(() => {});
      if (!process.argv.includes("--keep-db")) await admin((c) => c.query(`drop database if exists ${DB_NAME} with (force)`));
    },
  };
}

interface Failure {
  title: string;
  file: string;
  error: string;
}

/** The first lines of an error, with the suite's random 20-character document ids replaced, so results are stable. */
function tidy(msg: string): string {
  return msg.split("\n").slice(0, 8).join("\n").replace(/\b[A-Za-z0-9]{20}\b/g, "<auto-id>");
}

interface RunResult {
  target: Target;
  transport: string;
  tag: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: Failure[];
  durationMs: number;
}

const TRANSPORT: Record<Target, string> = { browser: "webchannel", node: "grpc", lite: "rest" };

/** One `vitest run` of a target with the JSON reporter, folded into a RunResult. */
async function vitest(target: Target): Promise<RunResult> {
  const out = join(FS_DIR, `.cinder-vitest-${target}.json`);
  rmSync(out, { force: true });
  const project = target === "browser" ? "browser" : "node";
  const specs = files ? files.split(",") : [target === "lite" ? "test/lite" : "test/integration"];
  const args = [join(SDK_DIR, "node_modules", "vitest", "vitest.mjs"), "run", `--project=${project}`, ...specs, "--reporter=dot", "--reporter=json", `--outputFile.json=${out}`];
  if (grep) args.push("-t", grep);
  const env: Record<string, string> = {
    FIRESTORE_TARGET_BACKEND: "emulator",
    FIRESTORE_EMULATOR_PORT: String(port),
    FIRESTORE_EMULATOR_PROJECT_ID: PROJECT,
  };
  if (target === "lite") env.TEST_PLATFORM = "node_lite";
  const t0 = Date.now();
  const child = Bun.spawn(["node", ...args], { cwd: FS_DIR, env: { ...process.env, ...env }, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  await child.exited;
  if (!existsSync(out)) throw new Error(`vitest wrote no report for ${target}`);
  const rep = JSON.parse(readFileSync(out, "utf8"));
  const failures: Failure[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const f of rep.testResults ?? []) {
    const file = String(f.name ?? "").replace(FS_DIR + "/", "");
    if (!f.assertionResults?.length && f.status === "failed") {
      failed++;
      failures.push({ title: `(file) ${file}`, file, error: tidy(String(f.message ?? "")) });
    }
    for (const a of f.assertionResults ?? []) {
      if (a.status === "passed") passed++;
      else if (a.status === "failed") {
        failed++;
        failures.push({ title: a.fullName ?? a.title, file, error: tidy(String((a.failureMessages ?? []).join("\n"))) });
      } else skipped++;
    }
  }
  return { target, transport: TRANSPORT[target], tag: SOURCE.tag, total: passed + failed + skipped, passed, failed, skipped, failures, durationMs: Date.now() - t0 };
}

async function main() {
  const targets: Target[] = targetArg === "all" ? ["browser", "node", "lite"] : (targetArg.split(",") as Target[]);
  checkout();
  const cinder = await startCinder();
  const results: RunResult[] = [];
  try {
    for (const t of targets) results.push(await vitest(t));
  } finally {
    await cinder.close();
  }
  const totals = results.reduce((a, r) => ({ total: a.total + r.total, passed: a.passed + r.passed, failed: a.failed + r.failed, skipped: a.skipped + r.skipped }), { total: 0, passed: 0, failed: 0, skipped: 0 });
  const report = { suite: "firestore-web", tag: SOURCE.tag, generatedAt: new Date().toISOString(), filter: { files: files ?? null, grep: grep ?? null }, ...totals, runs: results, serverErrors: cinder.errors.slice(0, 50) };
  mkdirSync(dirname(RESULTS), { recursive: true });
  writeFileSync(RESULTS, JSON.stringify(report, null, 2) + "\n");
  for (const r of results) console.log(`[conformance] ${r.target} (${r.transport}) @ ${r.tag}: ${r.passed}/${r.total} passed, ${r.failed} failed, ${r.skipped} skipped (${Math.round(r.durationMs / 1000)}s)`);
  console.log(`[conformance] wrote ${RESULTS}`);
}

await main();
