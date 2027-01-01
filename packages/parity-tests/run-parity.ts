#!/usr/bin/env bun
// cinder parity runner.
//
// Runs every scenario against (a) real firebase-admin on the Firestore emulator and (b) the
// @cinderdb/admin facade on a fresh local Postgres database, diffs the normalised results, prints a
// PASS/FAIL table, measures per-op latency on both, and writes a JSON report to reports/.
//
// Usage (from this folder):  bun run-parity.ts [options]
//   --filter <text>        only scenarios whose id or group contains text (comma separated ok)
//   --only emulator|docstore   run a single backend (emulator-only validates the scenarios)
//   --no-realtime          skip onSnapshot scenarios
//   --slow                 include slow scenarios (server-rejected queries, ~7 s each on the SDK)
//   --no-bench             skip the latency benchmark
//   --bench-iterations N   samples per op (default 30)
//   --verbose              print full values in diffs
//   --keep-db              keep the throwaway Postgres database
//   --require-emulator     fail (exit 2) when the emulator is not reachable, instead of using saved results
//
// When the emulator is not running, the docstore side is compared against the emulator results
// this machine saved on its last emulator run (reports/emulator-expected.json, generated, never
// committed). With neither, the run stops and says how to start the emulator.

import fs from "node:fs";
import path from "node:path";
import { allScenarios } from "./scenarios/index";
import {
  createDatabase,
  createDocstoreBackend,
  createEmulatorBackend,
  dropDatabase,
  emulatorReachable,
  type Backend,
} from "./lib/backends";
import { runScenario, type Timings } from "./lib/context";
import { bench, type OpStats } from "./lib/bench";
import { stable } from "./lib/normalize";
import type { BackendRun, Recorded, Scenario } from "./lib/types";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPORTS = path.join(HERE, "reports");
const EXPECTED_FILE = path.join(REPORTS, "emulator-expected.json");
const NOT_COMPARED = "(message, not compared)";
// Labels containing this marker record a known emulator-vs-production difference: printed and
// reported, never counted as a failure.
const QUIRK = "[emulator-quirk]";

// ---------- args ----------
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const opt = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const filters = (opt("--filter") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const only = opt("--only") as "emulator" | "docstore" | undefined;
const verbose = flag("--verbose");
const keepDb = flag("--keep-db");
const doBench = !flag("--no-bench");
const benchIterations = Number(opt("--bench-iterations") ?? 30);
const requireEmulator = flag("--require-emulator");

const color = process.stdout.isTTY
  ? { g: (s: string) => `\x1b[32m${s}\x1b[0m`, r: (s: string) => `\x1b[31m${s}\x1b[0m`, y: (s: string) => `\x1b[33m${s}\x1b[0m`, d: (s: string) => `\x1b[2m${s}\x1b[0m` }
  : { g: (s: string) => s, r: (s: string) => s, y: (s: string) => s, d: (s: string) => s };

function trunc(s: string, n = verbose ? 100000 : 400) {
  return s.length > n ? `${s.slice(0, n)}... (${s.length} chars)` : s;
}

// ---------- diff ----------
interface Diff {
  label: string;
  emulator: string;
  docstore: string;
}

function diffRecords(a: Recorded, b: Recorded): Diff[] {
  const comparable = (r: Recorded) => r.filter((x) => !x.label.endsWith(NOT_COMPARED) && !x.label.includes(QUIRK));
  const ra = comparable(a);
  const rb = comparable(b);
  const out: Diff[] = [];
  const n = Math.max(ra.length, rb.length);
  for (let i = 0; i < n; i++) {
    const x = ra[i];
    const y = rb[i];
    if (!x || !y || x.label !== y.label || stable(x.value) !== stable(y.value)) {
      out.push({
        label: x?.label ?? y?.label ?? `#${i}`,
        emulator: x ? (x.label === y?.label ? stable(x.value) : `[${x.label}] ${stable(x.value)}`) : "<no record>",
        docstore: y ? (x && x.label === y.label ? stable(y.value) : `[${y.label}] ${stable(y.value)}`) : "<no record>",
      });
    }
  }
  return out;
}

/** Path-level differences between two JSON values (for readable diffs of large records). */
function deepDiff(a: unknown, b: unknown, at = "", out: string[] = []): string[] {
  if (out.length >= 12) return out;
  const isObj = (x: unknown) => x !== null && typeof x === "object";
  if (isObj(a) && isObj(b) && Array.isArray(a) === Array.isArray(b)) {
    const keys = Array.isArray(a)
      ? Array.from({ length: Math.max((a as unknown[]).length, (b as unknown[]).length) }, (_, i) => String(i))
      : [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])];
    for (const k of keys) deepDiff((a as any)[k], (b as any)[k], at ? `${at}.${k}` : k, out);
    return out;
  }
  if (stable(a) !== stable(b)) out.push(`${at || "(root)"}: ${trunc(stable(a) ?? "<absent>", 160)} -> ${trunc(stable(b) ?? "<absent>", 160)}`);
  return out;
}

function messageFor(records: Recorded, label: string): string | undefined {
  return records.find((r) => r.label === `${label} ${NOT_COMPARED}`)?.value as string | undefined;
}

type Status = "PASS" | "FAIL" | "SCENARIO-ERROR" | "SKIP" | "RAN";

interface ScenarioResult {
  id: string;
  group: string;
  realtime: boolean;
  status: Status;
  reason?: string;
  emulator?: { ms: number; crash?: string; records: number };
  docstore?: { ms: number; crash?: string; records: number };
  diffs: (Diff & { docstoreMessage?: string })[];
}

// ---------- main ----------
async function main() {
  const started = Date.now();
  fs.mkdirSync(REPORTS, { recursive: true });

  let scenarios: Scenario[] = allScenarios;
  if (filters.length) scenarios = scenarios.filter((s) => filters.some((f) => s.id.includes(f) || s.group.includes(f)));
  if (!flag("--slow") && !filters.length) scenarios = scenarios.filter((s) => !s.slow);
  if (flag("--no-realtime")) scenarios = scenarios.filter((s) => !s.realtime);

  // Backends, set up concurrently.
  const wantEmu = only !== "docstore";
  const wantDs = only !== "emulator";
  let emulator: Backend | null = null;
  let docstore: Backend | null = null;
  let docstoreError: string | null = null;
  let emulatorError: string | null = null;
  let dbName: string | null = null;

  const [emuRes, dsRes] = await Promise.allSettled([
    (async () => {
      if (!wantEmu) return null;
      if (!(await emulatorReachable())) throw new Error("emulator not reachable; start it with ./emulator.sh start");
      const b = await createEmulatorBackend();
      await b.reset();
      return b;
    })(),
    (async () => {
      if (!wantDs) return null;
      const db = await createDatabase();
      dbName = db.name;
      return createDocstoreBackend(db.url);
    })(),
  ]);
  if (emuRes.status === "fulfilled") emulator = emuRes.value;
  else emulatorError = String((emuRes.reason as Error)?.message ?? emuRes.reason);
  if (dsRes.status === "fulfilled") docstore = dsRes.value;
  else docstoreError = String((dsRes.reason as Error)?.stack ?? dsRes.reason).split("\n").slice(0, 4).join(" | ");

  // Fallback expectations when the emulator is down.
  let expected: Record<string, BackendRun> | null = null;
  if (!emulator && wantEmu && !requireEmulator && fs.existsSync(EXPECTED_FILE)) {
    expected = JSON.parse(fs.readFileSync(EXPECTED_FILE, "utf8")).scenarios;
    console.log(color.y(`emulator unavailable (${emulatorError}); comparing against saved ${path.relative(HERE, EXPECTED_FILE)}`));
  }
  if (emulatorError && !expected && wantEmu) {
    console.log(color.y(`emulator: ${emulatorError}`));
    if (requireEmulator) console.log(color.y("--require-emulator: saved emulator results are not used."));
    console.log(color.y("no saved emulator results either: run `bun run parity` (starts the emulator, runs, stops it) or `./emulator.sh start` first."));
    process.exitCode = 2;
    if (docstore) await docstore.close().catch(() => {});
    if (dbName) await dropDatabase(dbName).catch(() => {});
    return;
  }
  if (docstoreError) console.log(color.y(`docstore: ${docstoreError}`));

  const timings: Timings = {};
  const results: ScenarioResult[] = [];
  const emuRecords: Record<string, BackendRun> = {};

  for (const s of scenarios) {
    const [er, dr] = await Promise.allSettled([
      emulator ? runScenario(s, emulator, timings) : Promise.resolve(expected?.[s.id] ?? null),
      docstore ? runScenario(s, docstore, timings) : Promise.resolve(null),
    ]);
    const e = er.status === "fulfilled" ? er.value : { ok: false, records: [], crash: String(er.reason), ms: 0 };
    const d = dr.status === "fulfilled" ? dr.value : { ok: false, records: [], crash: String(dr.reason), ms: 0 };
    if (emulator && e) emuRecords[s.id] = e;

    const r: ScenarioResult = { id: s.id, group: s.group, realtime: !!s.realtime, status: "FAIL", diffs: [] };
    if (e) r.emulator = { ms: Math.round(e.ms), crash: e.crash, records: e.records.length };
    if (d) r.docstore = { ms: Math.round(d.ms), crash: d.crash, records: d.records.length };

    if (e?.crash) {
      r.status = "SCENARIO-ERROR";
      r.reason = `scenario crashed on the emulator: ${e.crash}`;
    } else if (!wantDs) {
      r.status = "RAN";
    } else if (!e) {
      r.status = "SKIP";
      r.reason = "no emulator result (emulator down and no saved expectation)";
    } else if (!d) {
      r.status = "FAIL";
      r.reason = `docstore unavailable: ${docstoreError}`;
    } else {
      r.diffs = diffRecords(e.records, d.records).map((x) => ({ ...x, docstoreMessage: messageFor(d.records, x.label) }));
      if (d.crash) {
        r.status = "FAIL";
        r.reason = `docstore crashed: ${d.crash}`;
      } else if (r.diffs.length) {
        r.status = "FAIL";
        r.reason = `${r.diffs.length} differing record(s), first: ${r.diffs[0].label}`;
      } else {
        r.status = "PASS";
      }
    }
    results.push(r);
    printScenario(r);
  }

  // Save emulator results as expectations for runs without the emulator.
  // Merged per scenario, so filtered runs refresh only what they ran.
  if (emulator && Object.keys(emuRecords).length) {
    const prev = fs.existsSync(EXPECTED_FILE) ? JSON.parse(fs.readFileSync(EXPECTED_FILE, "utf8")).scenarios ?? {} : {};
    const known = new Set(allScenarios.map((s) => s.id));
    const merged: Record<string, BackendRun> = {};
    for (const [k, v] of Object.entries({ ...prev, ...emuRecords })) if (known.has(k)) merged[k] = v as BackendRun;
    fs.writeFileSync(EXPECTED_FILE, JSON.stringify({ savedAt: new Date().toISOString(), scenarios: merged }, null, 1));
  }

  // Latency.
  const latency: Record<string, Record<string, OpStats>> = {};
  if (doBench) {
    const both = [emulator, docstore].filter(Boolean) as Backend[];
    for (const b of both) {
      try {
        await b.reset();
        latency[b.name] = await bench(b, benchIterations);
      } catch (err) {
        console.log(color.y(`bench ${b.name} failed: ${(err as Error).message}`));
      }
    }
    printLatency(latency);
  }

  // Summary.
  const count = (st: Status) => results.filter((r) => r.status === st).length;
  const byGroup: Record<string, { pass: number; total: number }> = {};
  for (const r of results) {
    const g = (byGroup[r.group] ??= { pass: 0, total: 0 });
    g.total++;
    if (r.status === "PASS") g.pass++;
  }
  console.log("\n" + "=".repeat(78));
  console.log("SUMMARY");
  console.log("-".repeat(78));
  console.log(`${"scenario".padEnd(36)} ${"group".padEnd(13)} ${"status".padEnd(15)} emu ms / ds ms`);
  for (const r of results) {
    const st = r.status === "PASS" ? color.g(r.status.padEnd(15)) : r.status === "RAN" ? r.status.padEnd(15) : color.r(r.status.padEnd(15));
    console.log(`${r.id.padEnd(36)} ${r.group.padEnd(13)} ${st} ${r.emulator?.ms ?? "-"} / ${r.docstore?.ms ?? "-"}`);
  }
  console.log("-".repeat(78));
  for (const [g, v] of Object.entries(byGroup)) console.log(`${g.padEnd(14)} ${v.pass}/${v.total}`);
  console.log(
    `total ${results.length}: ${count("PASS")} pass, ${count("FAIL")} fail, ${count("SCENARIO-ERROR")} scenario-error, ${count("SKIP")} skip${count("RAN") ? `, ${count("RAN")} ran (single backend)` : ""}`
  );

  const report = {
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    args: argv,
    backends: {
      emulator: emulator ? emulator.info : { error: emulatorError, usedSavedExpectations: !!expected },
      docstore: docstore ? docstore.info : { error: docstoreError },
    },
    summary: { total: results.length, pass: count("PASS"), fail: count("FAIL"), scenarioError: count("SCENARIO-ERROR"), skip: count("SKIP"), byGroup },
    scenarios: results,
    latency,
  };
  const stamp = new Date(started).toISOString().replace(/[:.]/g, "-");
  fs.writeFileSync(path.join(REPORTS, `parity-${stamp}.json`), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(REPORTS, "latest.json"), JSON.stringify(report, null, 1));
  console.log(color.d(`report: reports/parity-${stamp}.json (and reports/latest.json), ${Math.round((Date.now() - started) / 100) / 10}s`));

  await Promise.allSettled([emulator?.close(), docstore?.close()]);
  // Dropping the database terminates any connection docstore left open (code 57P01); that is
  // expected at this point and must not crash the runner.
  process.on("uncaughtException", (err: any) => {
    if (err?.code === "57P01") return;
    console.error(err);
    process.exit(2);
  });
  if (dbName && !keepDb) await dropDatabase(dbName).catch((e) => console.log(color.y(`drop ${dbName}: ${e.message}`)));
  else if (dbName) console.log(`kept database ${dbName}`);
  process.exit(count("FAIL") + count("SCENARIO-ERROR") > 0 ? 1 : 0);
}

function printScenario(r: ScenarioResult) {
  const tag =
    r.status === "PASS" ? color.g("PASS") : r.status === "RAN" ? "RAN " : r.status === "SKIP" ? color.y("SKIP") : color.r(r.status);
  console.log(`${tag} ${r.id} ${color.d(`(${r.group})`)}${r.reason ? ` - ${r.reason}` : ""}`);
  const max = verbose ? r.diffs.length : 6;
  for (const d of r.diffs.slice(0, max)) {
    console.log(`    ${color.y(d.label)}`);
    let paths: string[] = [];
    try {
      if (d.emulator.length > 300 || d.docstore.length > 300) paths = deepDiff(JSON.parse(d.emulator), JSON.parse(d.docstore));
    } catch {
      paths = [];
    }
    if (paths.length && !verbose) {
      for (const p of paths) console.log(`      ${p}   (emulator -> docstore)`);
    } else {
      console.log(`      emulator: ${trunc(d.emulator)}`);
      console.log(`      docstore: ${trunc(d.docstore)}`);
    }
    if (d.docstoreMessage) console.log(color.d(`      docstore message: ${trunc(d.docstoreMessage, 200)}`));
  }
  if (r.diffs.length > max) console.log(color.d(`    ... ${r.diffs.length - max} more (use --verbose)`));
}

function printLatency(latency: Record<string, Record<string, OpStats>>) {
  const ops = Object.keys(latency.emulator ?? latency.docstore ?? {});
  if (!ops.length) return;
  console.log("\nLATENCY (ms)            emulator p50 / p95      docstore p50 / p95");
  for (const op of ops) {
    const e = latency.emulator?.[op];
    const d = latency.docstore?.[op];
    const f = (s?: OpStats) => (s ? `${String(s.p50).padStart(7)} / ${String(s.p95).padEnd(7)}${s.errors ? ` err ${s.errors}` : ""}` : "      - / -      ");
    console.log(`${op.padEnd(34)} ${f(e)}   ${f(d)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
