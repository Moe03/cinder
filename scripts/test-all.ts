#!/usr/bin/env bun
// Runs each workspace package's own "test" script, one package at a time, and reports every failure.
//   bun scripts/test-all.ts              all packages
//   bun scripts/test-all.ts core web     only these (directory names under packages/)
//
// Nothing may skip. Each package's test script starts the emulators it needs (scripts/with-emulators.ts), and this
// script sets CINDER_TEST_REQUIRE_SERVICES=1 so a suite that cannot reach Postgres, an emulator or a browser fails
// instead of skipping. A package whose bun test summary reports skipped tests fails the run too, and so does one that
// exits 0 without a summary, with a summary of no tests, or with counts that do not add up to the tests it ran.
// The one documented exception: packages/wire's Python client suite, which needs WIRE_PYTHON (a Python with
// google-cloud-firestore; see CONTRIBUTING.md, "Emulators and skipped tests"). Without WIRE_PYTHON it is the only skip allowed.
import { basename, relative } from "node:path";
import { summary, summaryProblem } from "./test-summary";
import { ROOT, workspaces } from "./workspaces";

/** Skips a package may report, and why. Only while the condition holds. */
const ALLOWED_SKIPS: Record<string, { count: number; when: () => boolean; why: string }> = {
  "@cinderdb/wire": {
    count: 1,
    when: () => !process.env.WIRE_PYTHON,
    why: "python-client.test.ts runs only with WIRE_PYTHON set (CONTRIBUTING.md)",
  },
};

const only = new Set(process.argv.slice(2));
const failures: string[] = [];
const totals = { pass: 0, fail: 0, skip: 0 };
const notes: string[] = [];
const table: string[] = [];

async function pump(s: ReadableStream<Uint8Array>, to: NodeJS.WriteStream, sink: string[]) {
  const dec = new TextDecoder();
  for await (const chunk of s) {
    const t = dec.decode(chunk, { stream: true });
    sink.push(t);
    to.write(t);
  }
}

for (const w of workspaces()) {
  if (only.size && !only.has(basename(w.dir))) continue;
  if (!w.scripts.test) continue;
  console.log(`\n== test ${w.name} (${relative(ROOT, w.dir)})`);
  const p = Bun.spawn(["bun", "run", "test"], { cwd: w.dir, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, CINDER_TEST_REQUIRE_SERVICES: "1" } });
  // One sink per stream: a chunk of one must not land in the middle of a summary line of the other.
  const out: string[] = [];
  const err: string[] = [];
  await Promise.all([pump(p.stdout, process.stdout, out), pump(p.stderr, process.stderr, err), p.exited]);
  const sum = summary(`${out.join("")}\n${err.join("")}`);
  const { pass, fail, skip } = sum;
  totals.pass += pass;
  totals.fail += fail;
  totals.skip += skip;
  table.push(`${w.name.padEnd(28)} ${String(pass).padStart(5)} pass ${String(fail).padStart(3)} fail ${String(skip).padStart(3)} skip`);
  if ((await p.exited) !== 0) {
    failures.push(w.name);
    continue;
  }
  const problem = summaryProblem(sum);
  if (problem) {
    console.error(`\n${w.name}: ${problem}`);
    failures.push(`${w.name} (${problem})`);
    continue;
  }
  if (skip) {
    const allowed = ALLOWED_SKIPS[w.name];
    if (allowed && allowed.when() && skip <= allowed.count) notes.push(`${w.name}: ${skip} skipped (${allowed.why})`);
    else {
      console.error(`\n${w.name}: ${skip} test(s) skipped; every suite must run (start what it needs in its test script)`);
      failures.push(`${w.name} (skipped tests)`);
    }
  }
}
console.log(`\n${table.join("\n")}`);
console.log(`\ntotals: ${totals.pass} pass, ${totals.fail} fail, ${totals.skip} skip`);
for (const n of notes) console.log(`allowed skip: ${n}`);
if (failures.length) {
  console.error(`\nfailed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("\nall package tests passed");
