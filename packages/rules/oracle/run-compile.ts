// Diffs compileRules() against the Firestore emulator on accepting / rejecting rules files.
// Usage: bun oracle/run-compile.ts   (emulator on 127.0.0.1:18680)

import { compileRules } from "../src/ruleset";
import { COMPILE_CASES, compileSource } from "../corpus/compile";
import { FirestoreOracle } from "./firestore";

const oracle = new FirestoreOracle();
let mismatches = 0;
const names = Object.keys(COMPILE_CASES);
for (const name of names) {
  const source = compileSource(name);
  let emulator: "ok" | "error";
  let emulatorMessage = "";
  try {
    await oracle.setRules(source);
    emulator = "ok";
  } catch (e) {
    emulator = "error";
    emulatorMessage = String(e).replace(/^.*"message":"Error compiling rules:\\n/, "").replace(/","status".*$/, "");
  }
  let cinder: "ok" | "error";
  let cinderMessage = "";
  try {
    compileRules(source, "firestore");
    cinder = "ok";
  } catch (e) {
    cinder = "error";
    cinderMessage = (e as Error).message;
  }
  if (emulator !== cinder) {
    mismatches++;
    console.log(`MISMATCH ${name}: emulator=${emulator} cinder=${cinder}`);
    if (emulatorMessage) console.log(`  emulator: ${emulatorMessage.slice(0, 200)}`);
    if (cinderMessage) console.log(`  cinder:   ${cinderMessage.slice(0, 200)}`);
  }
}
console.log(`\n${names.length} rules files compiled, ${mismatches} mismatches`);
process.exit(mismatches ? 1 : 0);
