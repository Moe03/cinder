#!/usr/bin/env bun
// Cloud Functions conformance:
//   official   the callable and HTTPS protocol tests of firebase/firebase-js-sdk packages/functions (vitest, emulator
//              mode: FIREBASE_FUNCTIONS_EMULATOR_ORIGIN), against the test functions of the same repo
//              (config/functions/index.js, unchanged) served by the backend
//   scenarios  Cinder's differential tests (scenarios/*.test.ts): callables incl. streaming through the official
//              firebase/functions client, and firebase-functions-test style Firestore, Auth and Storage trigger
//              tests through the emulator stack, run unchanged on Google's emulators and on Cinder
//
//   bun packages/conformance/functions/run-functions.ts                    Cinder; writes results/functions.json
//   bun packages/conformance/functions/run-functions.ts --target emulator  Google's emulators (reference)
//   --suite official,scenarios
//
// Ports (conformance agent n=5): Cinder functions 25001, Firestore 25080, Storage 25098, Auth 25099, hub 25400;
// the emulator reference uses 18501 / 18580 / 19598 / 19599 / 18540.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, copyFromCheckout, ensureWork, PINS, runVitest, sh, summarize, WORK, writeResult, writeVitestConfig, type TestCase } from "../rules/lib";
import { startCinder, startEmulators, type Backend, type Ports } from "../rules/emulators";
import { DATABASE_URL, ensureDatabase } from "../rules/database";

const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const target = flag("--target") ?? "cinder";
const suites = new Set((flag("--suite") ?? "official,scenarios").split(","));

async function backend(ports: Ports, files: { functions: string; firestoreRules?: string; storageRules?: string }, project: string, dir: string): Promise<Backend> {
  if (target === "emulator") {
    // Harness shim, reference run only: firebase-js-sdk's config/functions/package.json asks for node >=24.12.0,
    // which firebase-tools v15.11.0 refuses ("Valid versions are 22, 24") before loading anything. The engine is set
    // to the host's major version in the work copy; the source is unchanged. Cinder ignores engines.
    const pj = join(dir, files.functions, "package.json");
    const meta = JSON.parse(readFileSync(pj, "utf8"));
    if (meta.engines?.node) {
      meta.engines.node = sh(["node", "-p", "process.versions.node.split('.')[0]"]).out.trim();
      writeFileSync(pj, JSON.stringify(meta, null, 2));
    }
    const r = sh(["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: join(dir, files.functions) });
    if (r.code !== 0) throw new Error(`npm install in ${files.functions} failed: ${r.err}`);
    return startEmulators(ports, files, project, dir);
  }
  await ensureDatabase();
  return startCinder(ports, files, project, DATABASE_URL, dir);
}

const ref = target === "emulator";

async function official(): Promise<TestCase[]> {
  const sdk = checkout("firebase-js-sdk");
  copyFromCheckout(sdk, ["packages/functions", "packages/messaging-interop-types", "config/project.json", "config/functions", "config/tsconfig.base.json"]);
  const pkg = join(WORK, "packages", "functions");
  const config = writeVitestConfig(pkg, { testTimeout: 20_000, hookTimeout: 20_000 });
  // The callable tests name project "functions-integration-test" in emulator mode, region us-central1.
  const ports: Ports = ref ? { functions: 18501, hub: 18540 } : { functions: 25001, hub: 25400 };
  const b = await backend(ports, { functions: "config/functions" }, "functions-integration-test", WORK);
  try {
    // As upstream's test:emulator, FIREBASE_FUNCTIONS_EMULATOR_ORIGIN points createTestService() at the backend. That
    // also points the URL-shape tests in service.test.ts at it (upstream they fail in that mode too), so the other
    // files run in plain node mode as in upstream's test:node: only callable.test.ts talks to a server.
    const withServer = await runVitest(pkg, config, { ...b.env, FIREBASE_FUNCTIONS_EMULATOR_ORIGIN: `http://127.0.0.1:${ports.functions}` }, 600_000, ["src/callable.test.ts"]);
    const plain = await runVitest(pkg, config, { FIREBASE_FUNCTIONS_EMULATOR_ORIGIN: undefined }, 600_000, ["--exclude", "src/callable.test.ts"]);
    writeFileSync(join(WORK, `official-functions-${target}.log`), withServer.log + "\n" + plain.log + `\n----- backend log -----\n${b.log()}`);
    return [...withServer.cases, ...plain.cases];
  } finally {
    await b.stop();
  }
}

async function scenarios(): Promise<TestCase[]> {
  const dir = join(WORK, "functions-scenarios");
  const src = join(import.meta.dir, "scenarios");
  mkdirSync(join(dir, "test"), { recursive: true });
  for (const f of new Bun.Glob("**/*").scanSync(src)) {
    const to = join(dir, f.endsWith(".test.ts") ? join("test", f) : f);
    mkdirSync(join(to, ".."), { recursive: true });
    writeFileSync(to, readFileSync(join(src, f)));
  }
  const config = writeVitestConfig(dir, { testTimeout: 30_000, hookTimeout: 60_000 });
  const ports: Ports = ref ? { functions: 18501, firestore: 18580, storage: 19598, auth: 19599, hub: 18540 } : { functions: 25001, firestore: 25080, storage: 25098, auth: 25099, hub: 25400 };
  const b = await backend(ports, { functions: "functions", firestoreRules: "firestore.rules", storageRules: "storage.rules" }, "demo-fns", dir);
  try {
    const { cases, log } = await runVitest(dir, config, { ...b.env, FUNCTIONS_PORT: String(ports.functions), CONF_TARGET: target });
    writeFileSync(join(WORK, `scenarios-functions-${target}.log`), log + `\n----- backend log -----\n${b.log()}`);
    return cases;
  } finally {
    await b.stop();
  }
}

ensureWork();
const groups: Record<string, TestCase[]> = {};
if (suites.has("official")) groups["firebase-js-sdk/functions"] = await official();
if (suites.has("scenarios")) groups.scenarios = await scenarios();

const result = summarize("functions", target, PINS["firebase-js-sdk"].tag, groups);
const file = writeResult(target === "cinder" ? "functions" : `functions-${target}`, result);
console.log(`functions conformance (${target}): ${result.passed}/${result.total} passed, ${result.failed} failed, ${result.skipped} skipped`);
for (const [g, c] of Object.entries(result.groups ?? {})) console.log(`  ${g}: ${c.passed}/${c.total} passed, ${c.failed} failed, ${c.skipped} skipped`);
for (const f of result.failures) console.log(`  FAIL ${f.file} > ${f.name}: ${f.reason}`);
console.log(`results: ${file}`);
