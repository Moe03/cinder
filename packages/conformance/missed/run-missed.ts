#!/usr/bin/env bun
// The official Firebase and Google Cloud suites the other runners of packages/conformance do not cover, unmodified,
// against Cinder. See inventory.ts for the list of every official test file and what covers it.
//
//   bun packages/conformance/missed/run-missed.ts --list
//   bun packages/conformance/missed/run-missed.ts --suite firestore-compat-node,go-firestore [--grep text] [--serve]
//
// Every suite process (and Cinder itself) runs under guard.sb: loopback connections only, no DNS, an empty home, a
// throwaway service account. Results: packages/conformance/results/missed/<suite>.json. A --grep run writes nothing.

import { SUITES } from "./suites";
import { writeResult, type Case, type SuiteResult } from "./lib";
import { reasonFor } from "./known-failures";

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
if (args.includes("--list") || !opt("--suite")) {
  for (const s of SUITES) console.log(`${s.name.padEnd(30)} ${s.repo} ${s.tag}: ${s.mode}`);
  process.exit(0);
}
const wanted = opt("--suite")! === "all" ? SUITES.map((s) => s.name) : opt("--suite")!.split(",");
const grep = opt("--grep");
for (const name of wanted) {
  const s = SUITES.find((x) => x.name === name);
  if (!s) throw new Error(`no suite ${name}`);
  const t0 = Date.now();
  let cases: Case[];
  const stack = await s.start?.();
  try {
    if (args.includes("--serve")) {
      console.log("serving; Ctrl-C stops");
      await new Promise((r) => setTimeout(r, 3_600_000));
    }
    cases = await s.run(grep);
  } finally {
    await stack?.stop();
  }
  const n = (st: Case["status"]) => cases.filter((c) => c.status === st).length;
  const skips: Record<string, number> = {};
  for (const c of cases) if (c.status === "skipped") skips[s.skipReason?.(c) ?? c.message ?? "skipped by the suite itself"] = (skips[s.skipReason?.(c) ?? c.message ?? "skipped by the suite itself"] ?? 0) + 1;
  const r: SuiteResult = {
    suite: name,
    repo: s.repo,
    tag: s.tag,
    mode: s.mode,
    total: cases.length,
    passed: n("passed"),
    failed: n("failed"),
    skipped: n("skipped"),
    seconds: Math.round((Date.now() - t0) / 1000),
    failures: cases.filter((c) => c.status === "failed").map((c) => ({ name: c.name, error: c.message, reason: reasonFor(name, c) })),
    skips,
  };
  if (!grep) writeResult(r);
  console.log(`[missed] ${name} @ ${s.tag}: ${r.passed}/${r.total} passed, ${r.failed} failed, ${r.skipped} skipped (${r.seconds}s)`);
  for (const f of r.failures) console.log(`  FAIL ${f.name}\n       ${f.reason ? `[known] ${f.reason}` : (f.error ?? "").replace(/\n/g, "\n       ")}`);
}
process.exit(0);
