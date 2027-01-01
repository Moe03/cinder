#!/usr/bin/env bun
// Runs the official Realtime Database suites, unmodified, against a Cinder database server:
//
//   firebase/firebase-js-sdk  packages/database and packages/database-compat, `vitest run` (the node and browser
//                             projects, as the repo's test:all), in emulator mode (RTDB_EMULATOR_PORT /
//                             RTDB_EMULATOR_NAMESPACE)
//   firebase/firebase-admin-node  test/integration/database.spec.ts (mocha) in emulator mode
//                             (FIREBASE_DATABASE_EMULATOR_HOST, FIREBASE_EMULATOR_HUB)
//
//   bun packages/conformance/database/run-database.ts [--only js|compat|admin] [--port 27090]
//
// Harness shims, the same ones the suites' own CI applies: config/project.json is copied from config/ci.config.json
// (the js-sdk workflows do this), and the js-sdk emulator runner's step of setting config/database.rules.json with
// `PUT /.settings/rules.json` (Bearer owner) is done here. Nothing in the suites is edited or skipped.
// Writes packages/conformance/results/database.json.

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type PgType from "pg";
import { createDatabaseServer } from "../../database/src/index";

// pg as @cinderdb/database resolves it (this folder is not a workspace package).
const pg: typeof PgType = createRequire(new URL("../../database/package.json", import.meta.url))("pg");

const ROOT = "/Users/Apple/Documents/GitHub/cinder-conformance";
const JS_SDK = { dir: join(ROOT, "firebase-js-sdk-rtdb"), repo: "https://github.com/firebase/firebase-js-sdk", tag: "firebase@13.5.1" };
const ADMIN = { dir: join(ROOT, "firebase-admin-node"), repo: "https://github.com/firebase/firebase-admin-node", tag: "v14.7.0" };
const NAMESPACE = "test-emulator";
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const only = arg("--only");
const port = Number(arg("--port") ?? 27090);
const pgBase = (process.env.CINDER_TEST_PG ?? "postgres://localhost:5432").replace(/^(\w+:\/\/[^/]*)\/[^/?]*/, "$1");
const dbName = "cinder_conf7";
const here = dirname(new URL(import.meta.url).pathname);
const outDir = resolve(here, "../results");
const work = join(ROOT, ".work-rtdb");
mkdirSync(outDir, { recursive: true });
mkdirSync(work, { recursive: true });

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}): Promise<number> {
  const p = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "inherit", stderr: "inherit" });
  return p.exited;
}

async function ensureCheckout(c: { dir: string; repo: string; tag: string }, install: string[]): Promise<void> {
  if (!existsSync(c.dir)) {
    if ((await sh(["git", "clone", "--depth", "1", "--branch", c.tag, c.repo, c.dir], ROOT)) !== 0) throw new Error(`clone of ${c.repo} failed`);
  }
  const tags = Bun.spawnSync(["git", "tag", "--points-at", "HEAD"], { cwd: c.dir }).stdout.toString().split("\n");
  if (!tags.includes(c.tag)) throw new Error(`${c.dir} is not at ${c.tag} (tags at HEAD: ${tags.join(" ")})`);
  if (!existsSync(join(c.dir, "node_modules")) && (await sh(install, c.dir)) !== 0) throw new Error(`install in ${c.dir} failed`);
}

async function freshDatabase(): Promise<string> {
  const admin = new pg.Client({ connectionString: `${pgBase}/postgres` });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.query(`create database ${dbName}`);
  } finally {
    await admin.end();
  }
  return `${pgBase}/${dbName}`;
}

interface Case {
  suite: string;
  file: string;
  name: string;
  status: "passed" | "failed" | "skipped";
  reason?: string;
}

function fromVitest(suite: string, file: string): Case[] {
  if (!existsSync(file)) return [{ suite, file: "-", name: "(suite did not report)", status: "failed", reason: "no JSON report" }];
  const d = JSON.parse(readFileSync(file, "utf8"));
  const out: Case[] = [];
  for (const f of d.testResults ?? []) {
    const rel = String(f.name).replace(/^.*\/packages\//, "packages/");
    if (!f.assertionResults?.length && f.status === "failed") out.push({ suite, file: rel, name: "(file failed to load)", status: "failed", reason: String(f.message ?? "").slice(0, 500) });
    for (const a of f.assertionResults ?? []) {
      const status = a.status === "passed" ? "passed" : a.status === "failed" ? "failed" : "skipped";
      out.push({ suite, file: rel, name: [...(a.ancestorTitles ?? []), a.title].join(" > "), status, reason:
          status === "failed"
            ? String((a.failureMessages ?? []).join("\n")).split("\n")[0].slice(0, 500)
            : status === "skipped"
              ? "skipped in the suite's source (it.skip / describe.skip)"
              : undefined,
      });
    }
  }
  return out;
}

function fromMocha(suite: string, file: string): Case[] {
  if (!existsSync(file)) return [{ suite, file: "-", name: "(suite did not report)", status: "failed", reason: "no JSON report" }];
  const text = readFileSync(file, "utf8");
  const d = JSON.parse(text.slice(text.indexOf("{")));
  const out: Case[] = [];
  for (const t of d.passes ?? []) out.push({ suite, file: t.file ?? "", name: t.fullTitle, status: "passed" });
  for (const t of d.failures ?? []) out.push({ suite, file: t.file ?? "", name: t.fullTitle, status: "failed", reason: String(t.err?.message ?? "").slice(0, 500) });
  for (const t of d.pending ?? []) out.push({ suite, file: t.file ?? "", name: t.fullTitle, status: "skipped", reason: "skipped by the suite (this.skip() in emulator mode)" });
  return out;
}

const url = await freshDatabase();
const pool = new pg.Pool({ connectionString: url, max: 40 });
const server = createDatabaseServer({ pool, listenUrl: url, namespaces: "any", defaultNamespace: NAMESPACE, emulatorMode: true, onError: (e) => console.error("[cinder]", e) });
await server.listen(port, "127.0.0.1");
console.log(`cinder database server on 127.0.0.1:${port} (${url})`);

const cases: Case[] = [];
try {
  if (!only || only === "js" || only === "compat") {
    await ensureCheckout(JS_SDK, ["yarn", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-engines"]);
    // CI shim (the js-sdk workflows copy this file); the emulator runner's public rules.
    copyFileSync(join(JS_SDK.dir, "config/ci.config.json"), join(JS_SDK.dir, "config/project.json"));
    const rules = readFileSync(join(JS_SDK.dir, "config/database.rules.json"), "utf8");
    const r = await fetch(`http://127.0.0.1:${port}/.settings/rules.json?ns=${NAMESPACE}`, { method: "PUT", headers: { authorization: "Bearer owner" }, body: rules });
    if (!r.ok) throw new Error(`setting rules failed: ${r.status} ${await r.text()}`);
    const env = { RTDB_EMULATOR_PORT: String(port), RTDB_EMULATOR_NAMESPACE: NAMESPACE, YARN_IGNORE_ENGINES: "true" };
    for (const [suite, pkg] of [
      ["js", "database"],
      ["compat", "database-compat"],
    ] as const) {
      if (only && only !== suite) continue;
      const report = join(work, `${suite}.json`);
      const cwd = join(JS_SDK.dir, "packages", pkg);
      await sh(["npx", "vitest", "run", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`], cwd, env);
      cases.push(...fromVitest(`firebase-js-sdk/packages/${pkg}`, report));
    }
  }
  if (!only || only === "admin") {
    if (!existsSync(join(ADMIN.dir, "lib/database/index.js"))) throw new Error(`${ADMIN.dir} is not built (npm ci && npm run build)`);
    const report = join(work, "admin.json");
    const env = {
      FIREBASE_DATABASE_EMULATOR_HOST: `127.0.0.1:${port}`,
      FIREBASE_EMULATOR_HUB: `127.0.0.1:${port}`,
      GCLOUD_PROJECT: NAMESPACE,
    };
    const p = Bun.spawn(
      ["npx", "mocha", "test/integration/setup.ts", "test/integration/database.spec.ts", "--require", "ts-node/register", "--timeout", "20000", "--reporter", "json", "--reporter-option", `output=${report}`],
      { cwd: ADMIN.dir, env: { ...process.env, ...env, TS_NODE_TRANSPILE_ONLY: "true" }, stdout: "inherit", stderr: "inherit" }
    );
    await p.exited;
    cases.push(...fromMocha("firebase-admin-node/test/integration/database.spec.ts", report));
  }
} finally {
  await server.close();
  await pool.end();
}

const bySuite: Record<string, { total: number; passed: number; failed: number; skipped: number }> = {};
for (const c of cases) {
  const s = (bySuite[c.suite] ??= { total: 0, passed: 0, failed: 0, skipped: 0 });
  s.total++;
  s[c.status]++;
}
const result = {
  suite: "database",
  tags: { "firebase-js-sdk": JS_SDK.tag, "firebase-admin-node": ADMIN.tag },
  ranAt: new Date().toISOString(),
  total: cases.length,
  passed: cases.filter((c) => c.status === "passed").length,
  failed: cases.filter((c) => c.status === "failed").length,
  skipped: cases.filter((c) => c.status === "skipped").length,
  bySuite,
  failures: cases.filter((c) => c.status === "failed").map(({ suite, file, name, reason }) => ({ suite, file, name, reason })),
  skips: cases.filter((c) => c.status === "skipped").map(({ suite, file, name, reason }) => ({ suite, file, name, reason })),
};
const outFile = join(outDir, only ? `database-${only}.json` : "database.json");
writeFileSync(outFile, JSON.stringify(result, null, 2) + "\n");
console.log(`\n${result.passed}/${result.total} passed, ${result.failed} failed, ${result.skipped} skipped -> ${outFile}`);
for (const [s, n] of Object.entries(bySuite)) console.log(`  ${s}: ${n.passed}/${n.total} passed, ${n.failed} failed, ${n.skipped} skipped`);
process.exit(0);
