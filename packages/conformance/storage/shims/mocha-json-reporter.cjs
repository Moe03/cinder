// Harness shim: a mocha reporter that writes every test and hook result to $CONFORMANCE_RESULT_FILE as JSON, and
// prints one line per test, so the runner gets machine-readable results whatever the suite prints to stdout.
// Works with mocha 9 to 12 (it only uses the runner events).
"use strict";
const { writeFileSync } = require("node:fs");

function title(t) {
  return typeof t.fullTitle === "function" ? t.fullTitle() : String(t.title);
}

function message(err) {
  if (!err) return "";
  const s = String(err.message ?? err);
  return s.length > 2000 ? s.slice(0, 2000) + "..." : s;
}

class ConformanceReporter {
  constructor(runner) {
    const out = { total: runner.total, tests: [], hooks: [] };
    runner.on("pass", (t) => {
      out.tests.push({ name: title(t), status: "passed", ms: t.duration ?? 0 });
      console.log(`  ok    ${title(t)}`);
    });
    runner.on("pending", (t) => {
      out.tests.push({ name: title(t), status: "skipped" });
      console.log(`  skip  ${title(t)}`);
    });
    runner.on("fail", (t, err) => {
      if (t.type === "hook") {
        out.hooks.push({ name: title(t), status: "failed", error: message(err) });
        console.log(`  HOOK  ${title(t)}: ${message(err).split("\n")[0]}`);
      } else {
        out.tests.push({ name: title(t), status: "failed", error: message(err) });
        console.log(`  FAIL  ${title(t)}: ${message(err).split("\n")[0]}`);
      }
    });
    runner.once("end", () => {
      if (process.env.CONFORMANCE_RESULT_FILE) writeFileSync(process.env.CONFORMANCE_RESULT_FILE, JSON.stringify(out, null, 2));
    });
  }
}

module.exports = ConformanceReporter;
