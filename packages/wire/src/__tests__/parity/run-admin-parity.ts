#!/usr/bin/env bun
// Runs the parity scenario corpus (packages/parity-tests/scenarios) with the real firebase-admin SDK against the
// Firestore emulator and against cinder's wire server, and diffs the recorded results.
//   bun src/__tests__/parity/run-admin-parity.ts [--filter text] [--slow] [--verbose]
import { allScenarios } from "@cinderdb/parity-tests/scenarios/index";
import { runScenario } from "@cinderdb/parity-tests/lib/context";
import { stable } from "@cinderdb/parity-tests/lib/normalize";
import type { Recorded, Scenario } from "@cinderdb/parity-tests/lib/types";
import { emulatorBackend, emulatorUp, wireBackend } from "./backends";

const NOT_COMPARED = "(message, not compared)";
const QUIRK = "[emulator-quirk]";

export interface ParityResult {
  id: string;
  pass: boolean;
  diffs: { label: string; emulator: string; cinder: string }[];
  crash?: string;
}

function diff(a: Recorded, b: Recorded) {
  const keep = (r: Recorded) => r.filter((x) => !x.label.endsWith(NOT_COMPARED) && !x.label.includes(QUIRK));
  const ra = keep(a);
  const rb = keep(b);
  const out: { label: string; emulator: string; cinder: string }[] = [];
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
    const x = ra[i];
    const y = rb[i];
    if (!x || !y || x.label !== y.label || stable(x.value) !== stable(y.value)) {
      out.push({ label: x?.label ?? y?.label ?? `#${i}`, emulator: x ? `[${x.label}] ${stable(x.value)}` : "<none>", cinder: y ? `[${y.label}] ${stable(y.value)}` : "<none>" });
    }
  }
  return out;
}

export async function runAdminParity(opts: { filter?: string[]; slow?: boolean } = {}): Promise<ParityResult[] | null> {
  if (!(await emulatorUp())) return null;
  let scenarios: Scenario[] = allScenarios;
  if (opts.filter?.length) scenarios = scenarios.filter((s) => opts.filter!.some((f) => s.id.includes(f) || s.group.includes(f)));
  else if (!opts.slow) scenarios = scenarios.filter((s) => !s.slow);
  const [emu, wire] = await Promise.all([emulatorBackend(), wireBackend()]);
  await emu.reset();
  const results: ParityResult[] = [];
  try {
    for (const s of scenarios) {
      const [e, w] = await Promise.all([runScenario(s, emu, {}), runScenario(s, wire, {})]);
      if (e.crash) {
        results.push({ id: s.id, pass: false, diffs: [], crash: `emulator: ${e.crash}` });
        continue;
      }
      const d = diff(e.records, w.records);
      results.push({ id: s.id, pass: !w.crash && d.length === 0, diffs: d, ...(w.crash ? { crash: `cinder: ${w.crash}` } : {}) });
    }
  } finally {
    await Promise.allSettled([emu.close(), wire.close()]);
  }
  return results;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--filter");
  const filter = i >= 0 ? argv[i + 1].split(",") : undefined;
  const verbose = argv.includes("--verbose");
  const res = await runAdminParity({ filter, slow: argv.includes("--slow") });
  if (!res) {
    console.log(`emulator not reachable at ${process.env.WIRE_EMULATOR_HOST || "127.0.0.1:18980"}`);
    process.exit(2);
  }
  let fail = 0;
  for (const r of res) {
    if (r.pass) {
      console.log(`PASS ${r.id}`);
      continue;
    }
    fail++;
    console.log(`FAIL ${r.id}${r.crash ? ` (${r.crash})` : ""}`);
    for (const d of r.diffs.slice(0, verbose ? 100 : 4)) {
      console.log(`   ${d.label}\n     emulator: ${d.emulator.slice(0, verbose ? 4000 : 300)}\n     cinder:   ${d.cinder.slice(0, verbose ? 4000 : 300)}`);
    }
  }
  console.log(`\n${res.length - fail}/${res.length} scenarios identical`);
  process.exit(fail ? 1 : 0);
}
