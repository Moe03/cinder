// A non-JS client: the official Python google-cloud-firestore library (gRPC), pointed at the emulator and at
// cinder by FIRESTORE_EMULATOR_HOST, must see identical results. Needs WIRE_PYTHON (a python with
// google-cloud-firestore installed), the emulator and Postgres; skips otherwise.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { join } from "node:path";
import { startCinder, type Cinder } from "./harness";
import { emulatorUp, EMULATOR_HOST, PROJECT } from "./parity/backends";

const python = process.env.WIRE_PYTHON;
const usable = !!python && Bun.spawnSync([python, "-c", "import google.cloud.firestore"]).exitCode === 0;
const up = usable && (await emulatorUp());
if (!up) console.warn("[wire tests] Python client test skipped (set WIRE_PYTHON to a python with google-cloud-firestore, and run the emulator)");
const gated = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const test = up ? gated.test : (T.skip as typeof T);

async function runPython(host: string, prefix: string) {
  const p = Bun.spawn([python!, join(import.meta.dir, "python", "firestore_client.py"), prefix], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", FIRESTORE_EMULATOR_HOST: host, FS_PROJECT: PROJECT },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`python exited ${code}: ${err}`);
  return JSON.parse(out.trim().split("\n").pop()!);
}

gated.describe("python google-cloud-firestore: emulator vs cinder", () => {
  let cinder: Cinder;
  gated.beforeAll(async () => {
    if (up) cinder = await startCinder();
  });
  gated.afterAll(async () => {
    await cinder?.close();
  });
  test("CRUD, query, transaction, count and a listener", async () => {
    const prefix = `py_${Date.now().toString(36)}`;
    const [emu, cin] = await Promise.all([runPython(EMULATOR_HOST, prefix), runPython(`127.0.0.1:${cinder.port}`, prefix)]);
    expect(cin).toEqual(emu);
    expect(cin["listen saw z"]).toBe(true);
    expect(cin.query).toEqual(["q4", "q2"]);
  }, 60_000);
});
