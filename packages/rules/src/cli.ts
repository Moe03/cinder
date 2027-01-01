#!/usr/bin/env node
// cinder-rules: tools for running firestore.rules / storage.rules on Cinder.
//
//   cinder-rules check <file>... [--strict] [--json]
//     Reports syntax errors, the compile errors Firebase reports, and everything Cinder cannot run, as
//     `file:line:col: severity: message`. Exits 1 when there is an error (or a warning with --strict), 2 on bad usage.

import { readFileSync } from "node:fs";
import { checkRules, formatProblems } from "./check";

const USAGE = "usage: cinder-rules check <file>... [--strict] [--json]";

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    return 0;
  }
  if (cmd !== "check") {
    console.error(USAGE);
    return 2;
  }
  const strict = rest.includes("--strict");
  const json = rest.includes("--json");
  const files = rest.filter((a) => !a.startsWith("--"));
  const unknown = rest.filter((a) => a.startsWith("--") && a !== "--strict" && a !== "--json");
  if (!files.length || unknown.length) {
    console.error(unknown.length ? `unknown option ${unknown[0]}\n${USAGE}` : USAGE);
    return 2;
  }
  let failed = false;
  const reports: unknown[] = [];
  for (const f of files) {
    let source: string;
    try {
      source = readFileSync(f, "utf8");
    } catch (e) {
      console.error(`${f}: cannot read file (${(e as Error).message})`);
      failed = true;
      continue;
    }
    const result = checkRules(source);
    if (!result.ok || (strict && result.problems.length)) failed = true;
    if (json) reports.push({ file: f, ...result });
    else if (result.problems.length) console.log(formatProblems(f, result));
    else console.log(`${f}: ok (${result.service ?? "unknown service"}, rules_version ${result.version})`);
  }
  if (json) console.log(JSON.stringify(reports, null, 2));
  return failed ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
