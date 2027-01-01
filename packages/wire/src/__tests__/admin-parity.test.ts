// The parity scenario corpus (packages/parity-tests) run with the real firebase-admin SDK against the Firestore
// emulator and against cinder's wire server: every recorded result must be identical. Skips when the emulator
// (WIRE_EMULATOR_HOST, default 127.0.0.1:18980) or Postgres is not running. WIRE_PARITY_SLOW=1 adds slow scenarios.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { emulatorUp, EMULATOR_HOST } from "./parity/backends";
import { runAdminParity } from "./parity/run-admin-parity";

const up = await emulatorUp();
const gated = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const test = up ? gated.test : (T.skip as typeof T);
if (!up) console.warn(`[wire tests] Firestore emulator not reachable at ${EMULATOR_HOST}: admin parity skipped`);

gated.describe("firebase-admin parity corpus: emulator vs cinder", () => {
  test("every scenario records identical results", async () => {
    const results = (await runAdminParity({ slow: process.env.WIRE_PARITY_SLOW === "1" }))!;
    const failed = results.filter((r) => !r.pass);
    for (const f of failed) console.error(`FAIL ${f.id}`, f.crash ?? "", JSON.stringify(f.diffs, null, 2));
    expect(results.length).toBeGreaterThan(40);
    expect(failed.map((f) => f.id)).toEqual([]);
  }, 300_000);
});
