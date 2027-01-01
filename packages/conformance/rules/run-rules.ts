#!/usr/bin/env bun
// Security rules conformance: the official tests of @firebase/rules-unit-testing (firebase/firebase-js-sdk,
// packages/rules-unit-testing), run unchanged against a backend, plus Cinder's own differential scenarios
// (scenarios/*.test.ts) through the published @firebase/rules-unit-testing on both backends. The reference
// emulators come from firebase-tools (the firebase CLI on PATH, FIREBASE_CLI to override).
//
//   bun packages/conformance/rules/run-rules.ts                    Cinder (cinder emulators:start), writes results/rules.json
//   bun packages/conformance/rules/run-rules.ts --target emulator  Google's emulators (reference numbers)
//   bun packages/conformance/rules/run-rules.ts --external         whatever FIRESTORE_EMULATOR_HOST etc. point at
//   --suite official,scenarios                                    which parts to run (default both)
//
// Env: CINDER_CONF_DATABASE_URL (default postgres://localhost:5432/cinder_conf5, created when missing).
// Ports: the official suite uses the package's own firebase.json ports on both backends; the scenarios use 25080
// Firestore, 25098 Storage and 25400 hub for Cinder, 18580 / 19598 / 18540 for the reference emulators.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATABASE_URL, ensureDatabase } from "./database";
import { checkout, copyFromCheckout, sh, ensureWork, PINS, runVitest, summarize, WORK, writeResult, writeVitestConfig, type TestCase } from "./lib";
import { startCinder, startEmulators, type Backend } from "./emulators";

const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const target = args.includes("--external") ? "external" : (flag("--target") ?? "cinder");
const suites = new Set((flag("--suite") ?? "official,scenarios").split(","));
const PROJECT = "demo-foo";

async function backend(kind: string, ports: { firestore?: number; storage?: number; database?: number; functions?: number; hub: number; auth?: number }, files: { firestoreRules?: string; storageRules?: string; databaseRules?: string; functions?: string }, dir?: string): Promise<Backend | null> {
  if (kind === "external") return null;
  if (kind === "emulator") return startEmulators(ports, files, PROJECT, dir);
  await ensureDatabase();
  return startCinder(ports, files, PROJECT, DATABASE_URL, dir);
}

// ---------------------------------------------------------------------------------------------------------------
// The official @firebase/rules-unit-testing tests.

async function official(): Promise<TestCase[]> {
  const sdk = checkout("firebase-js-sdk");
  copyFromCheckout(sdk, ["packages/rules-unit-testing", "config/tsconfig.base.json"]);
  const pkg = join(WORK, "packages", "rules-unit-testing");
  const config = writeVitestConfig(pkg);
  // The package's own firebase.json (emulators:exec in its test script): Firestore 9003, Database 9002, Storage 9199,
  // hub 4400, storage rules test/storage.rules. Both backends run on exactly those ports: the discovery test asserts
  // them.
  const ports = { firestore: 9003, database: 9002, storage: 9199, functions: 9004, hub: 4400 };
  // The Functions emulator loads the package's (empty) functions folder with its own dependencies installed;
  // Cinder's functions host needs none of them.
  if (target === "emulator") {
    const r = sh(["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: join(pkg, "functions") });
    if (r.code !== 0) throw new Error(`npm install in the functions folder failed: ${r.err}`);
  }
  const b = await backend(target, ports, { storageRules: "test/storage.rules", functions: "functions" }, pkg);
  try {
    const env = b ? b.env : {};
    const { cases, log } = await runVitest(pkg, config, env);
    writeFileSync(join(WORK, `official-rules-${target}.log`), log + (b ? `\n----- backend log -----\n${b.log()}` : ""));
    return cases;
  } finally {
    await b?.stop();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Cinder's differential scenarios: the same files, through the published @firebase/rules-unit-testing.

async function scenarios(): Promise<TestCase[]> {
  const dir = join(WORK, "scenarios");
  mkdirSync(dir, { recursive: true });
  const src = join(import.meta.dir, "scenarios");
  const files = ["firestore.rules", "storage.rules"];
  mkdirSync(join(dir, "test"), { recursive: true });
  for (const f of new Bun.Glob("*").scanSync(src)) writeFileSync(join(dir, f.endsWith(".test.ts") ? join("test", f) : f), readFileSync(join(src, f)));
  for (const f of files) if (!existsSync(join(dir, f))) throw new Error(`scenarios/${f} missing`);
  const config = writeVitestConfig(dir, { testTimeout: 20_000, hookTimeout: 30_000 });
  const ports = target === "emulator" ? { firestore: 18580, storage: 19598, hub: 18540 } : { firestore: 25080, storage: 25098, hub: 25400 };
  const b = await backend(target, ports, { firestoreRules: "firestore.rules", storageRules: "storage.rules" }, dir);
  try {
    const { cases, log } = await runVitest(dir, config, b ? b.env : {});
    writeFileSync(join(WORK, `scenarios-rules-${target}.log`), log + (b ? `\n----- backend log -----\n${b.log()}` : ""));
    return cases;
  } finally {
    await b?.stop();
  }
}

ensureWork();
const groups: Record<string, TestCase[]> = {};
if (suites.has("official")) groups["rules-unit-testing"] = await official();
if (suites.has("scenarios")) groups.scenarios = await scenarios();

const result = summarize("rules", target, PINS["firebase-js-sdk"].tag, groups);
const file = writeResult(target === "cinder" ? "rules" : `rules-${target}`, result);
console.log(`rules conformance (${target}): ${result.passed}/${result.total} passed, ${result.failed} failed, ${result.skipped} skipped`);
for (const [g, c] of Object.entries(result.groups ?? {})) console.log(`  ${g}: ${c.passed}/${c.total} passed, ${c.failed} failed, ${c.skipped} skipped`);
for (const f of result.failures) console.log(`  FAIL ${f.file} > ${f.name}: ${f.reason}`);
console.log(`results: ${file}`);
