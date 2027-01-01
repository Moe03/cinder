// Diffs createStorageAuthorize() against the Storage emulator's rules engine.
// Usage: bun oracle/run-storage.ts [suite ...]   (Storage emulator on 127.0.0.1:19698)

import { storageSuites } from "../corpus/storage";
import { runStorageSuite } from "./storage-harness";
import { StorageOracle } from "./storage";

const only = new Set(process.argv.slice(2));
const oracle = new StorageOracle(process.env.CINDER_RULES_STORAGE_EMULATOR || undefined);
let total = 0;
let bad = 0;
for (const suite of storageSuites) {
  if (only.size && !only.has(suite.name)) continue;
  const results = await runStorageSuite(oracle, suite);
  const mism = results.filter((r) => !r.ok);
  const notes = results.filter((r) => r.case.expect && r.case.expect !== r.emulator);
  total += results.length;
  bad += mism.length;
  console.log(`${suite.name.padEnd(30)} ${String(results.length).padStart(4)} cases  ${mism.length ? `${mism.length} MISMATCH` : "ok"}${notes.length ? `  (${notes.length} corpus expectations differ from the emulator)` : ""}`);
  for (const m of mism) console.log(`  MISMATCH ${m.case.name}: emulator=${m.emulator} cinder=${m.cinder} withoutMetadata=${m.cinderWithoutMetadata} handler=${m.handler}${m.case.cinderDenies ? " (cinder must deny)" : ""}`);
  for (const n of notes) console.log(`  note ${n.case.name}: expected ${n.case.expect}, emulator says ${n.emulator}`);
}
console.log(`\n${storageSuites.filter((s) => !only.size || only.has(s.name)).length} storage rules files, ${total} cases, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
