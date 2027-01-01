#!/usr/bin/env bun
// Runs the firestore.rules differential corpus against the Firestore emulator and Cinder; exits 1 on any mismatch.
//   bun oracle/run-diff.ts                 every suite
//   bun oracle/run-diff.ts queries basic   only these suites
// Needs the emulator on CINDER_RULES_EMULATOR (default 127.0.0.1:18680): ./oracle/emulators.sh start
import { FirestoreOracle } from "./firestore";
import { mismatches, runSuite, type CaseResult } from "./harness";
import { allSuites } from "../corpus";

const only = new Set(process.argv.slice(2).filter((a) => !a.startsWith("-")));
const oracle = new FirestoreOracle(process.env.CINDER_RULES_EMULATOR ?? "127.0.0.1:18680");
const all: CaseResult[] = [];
let files = 0;
for (const suite of allSuites()) {
  if (only.size && !only.has(suite.name)) continue;
  files++;
  const res = await runSuite(oracle, suite, { policyRules: true });
  all.push(...res);
  const bad = mismatches(res);
  const unexpected = res.filter((r) => r.expect && r.oracle !== "error" && r.expect !== r.oracle);
  console.log(`${suite.name.padEnd(28)} ${String(res.length).padStart(4)} cases  ${bad.length ? `${bad.length} MISMATCH` : "ok"}${unexpected.length ? `  (${unexpected.length} corpus expectations differ from the emulator)` : ""}`);
  for (const r of bad) {
    console.log(`  MISMATCH ${r.case}: emulator=${r.oracle} cinder=${r.cinder}${r.policyRules ? ` policy-rules=${r.policyRules}` : ""}${r.message ? ` (${r.message.slice(0, 160)})` : ""}`);
  }
  for (const r of unexpected) console.log(`  note ${r.case}: expected ${r.expect}, emulator says ${r.oracle}`);
}
const bad = mismatches(all);
const errors = all.filter((r) => r.oracle === "error");
const policyChecked = all.filter((r) => r.policyRules !== undefined).length;
console.log(`\n${files} rules files, ${all.length} cases (${policyChecked} also through @cinderdb/policy createPolicy), ${bad.length} mismatches, ${errors.length} emulator errors`);
process.exit(bad.length || errors.length ? 1 : 0);
