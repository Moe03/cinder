// firestore mode (the default): the switch must be a pure pass-through. Runs in a child process so no
// other test file can have installed hooks first.
import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { ensureEmulator, randomId, clearEmulatorDb } from "./helpers";

beforeAll(async () => {
  await ensureEmulator();
}, 60000);

test("firestore mode is a pure pass-through", async () => {
  const a = randomId("fsmode-sw");
  const b = randomId("fsmode-real");
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("DOCSTORE_") || k.startsWith("CINDER_")) delete env[k];
  const r = spawnSync("bun", [path.join(import.meta.dir, "fixtures/firestore-mode.ts"), a, b], { env, encoding: "utf8", timeout: 50000, cwd: path.join(import.meta.dir, "..") });
  await Promise.all([clearEmulatorDb(a), clearEmulatorDb(b)]);
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`child failed: ${r.stderr}\n${r.stdout}`);
  const out = JSON.parse(line.slice(7));
  expect(out.sameDefaultInstance).toBe(true);
  expect(out.nsFirestoreSame).toBe(true);
  expect(out.namedDbSame).toBe(true);
  expect(out.getFirestoreSame).toBe(true);
  expect(out.appIsReal).toBe(true);
  expect(out.appUnpatched).toBe(true);
  expect(out.classesSame).toBe(true);
  expect(out.authIsReal).toBe(true);
  expect(out.prototypesUntouched).toBe(true);
  expect(out.hooksInstalled).toBe(false);
  expect(out.appsLength).toBe(1);
  expect(Object.values(out.stats).every((v) => v === 0)).toBe(true);
  expect(Object.keys(out.switchDump).length).toBeGreaterThan(10);
  expect(Object.keys(out.switchDump).some((k) => k.startsWith("_cinder_mirror"))).toBe(false);
  expect(out.switchDump).toEqual(out.realDump);
}, 60000);
