// The three resolution mechanisms, end to end in child processes against the emulator:
//   Bun with tsconfig `paths` (real SDK through real/tsconfig.json)
//   Bun with --tsconfig-override (one tsconfig for every file, must map firebase-admin-real* too)
//   Node + ts-node with resolve/register.cjs
// plus the safety net: a resolver that sends firebase-admin-real back to the switch (cycle) still works
// through the absolute-path fallback. And the Next alias map points at files that exist.

import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureEmulator } from "./helpers";
import { createTestDb } from "./pg";

const dir = path.join(import.meta.dir, "fixtures/wiring");
// The "app" whose next.config would use the map: this package itself (it has firebase-admin installed).
const root = path.resolve(import.meta.dir, "../..");

beforeAll(async () => {
  await ensureEmulator();
}, 60000);

const preloadDir = path.join(import.meta.dir, "fixtures/wiring-preload");

function run(cmd: string, args: string[], env: Record<string, string> = {}, cwd = dir): any {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith("DOCSTORE_") || k.startsWith("CINDER_")) delete clean[k];
  const r = spawnSync(cmd, args, { cwd, env: { ...clean, ...env }, encoding: "utf8", timeout: 55000 });
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`child failed (${cmd} ${args.join(" ")}): ${r.stderr}\n${r.stdout}`);
  return JSON.parse(line.slice(7));
}

function expectAllStyles(out: any) {
  for (const k of ["nsMarked", "defaultMarked", "requireMarked", "firestoreMarked", "authMarked", "storageIsReal", "staticsShared", "sameDb", "appsLive", "certFn", "authFn", "roundTrip"]) {
    expect([k, out[k]]).toEqual([k, true]);
  }
}

test("Bun: tsconfig paths", () => {
  const out = run("bun", ["main.ts"]);
  expectAllStyles(out);
  expect(out.realFallbacks).toEqual([]);
}, 60000);

test("Bun: --tsconfig-override", () => {
  const out = run("bun", ["--tsconfig-override", "./tsconfig.override.json", "main.ts"]);
  expectAllStyles(out);
  expect(out.realFallbacks).toEqual([]);
}, 60000);

test("Node + ts-node: resolve/register.cjs", () => {
  const out = run("node", ["-r", "ts-node/register", "-r", "../../../resolve/register.cjs", "main.ts"], {
    TS_NODE_PROJECT: path.join(dir, "tsconfig.node.json"),
    TS_NODE_TRANSPILE_ONLY: "1",
  });
  expectAllStyles(out);
  expect(out.realFallbacks).toEqual([]);
}, 60000);

test("Bun: --preload resolve/bun-preload.ts alone (no tsconfig paths), firestore mode", () => {
  const out = run("bun", ["--preload", "../../../resolve/bun-preload.ts", "main.ts"], {}, preloadDir);
  expectAllStyles(out);
  expect(out.realFallbacks).toEqual([]);
}, 60000);

test("Bun: --preload resolve/bun-preload.ts, postgres mode hands out docstore", async () => {
  const db = await createTestDb();
  try {
    const out = run("bun", ["--preload", "../../../resolve/bun-preload.ts", "pg-main.ts"], { CINDER_MODE: "postgres", DOCSTORE_DATABASE_URL: db.url }, preloadDir);
    expect(out).toEqual({ defaultIsSwitch: true, namedIsDocstore: true, nsIsDocstore: true, wrote: true });
  } finally {
    await db.drop();
  }
}, 60000);

test("Bun: CINDER_SWITCH_DISABLE=1 makes the preload a no-op", () => {
  const r = spawnSync("bun", ["--preload", "../../../resolve/bun-preload.ts", "-e", 'const a = require("firebase-admin"); import("firebase-admin/firestore").then(f => console.log("RESULT " + JSON.stringify({ req: !!a.__cinderSwitch, esm: !!f.__cinderSwitch })))'], {
    cwd: preloadDir,
    env: { ...process.env, CINDER_SWITCH_DISABLE: "1" },
    encoding: "utf8",
    timeout: 30000,
  });
  const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  expect(JSON.parse(line!.slice(7))).toEqual({ req: false, esm: false });
}, 40000);

test("safety net: firebase-admin-real aliased back to the switch falls back to the real package by path", () => {
  const out = run("bun", ["--tsconfig-override", "./tsconfig.cycle.json", "main.ts"]);
  expectAllStyles(out);
  expect(out.realFallbacks.sort()).toEqual([".", "./app", "./auth", "./firestore"]);
}, 60000);

test("Next alias map points at existing files", () => {
  const { switchAliases } = require("../resolve/next.cjs");
  const a = switchAliases(root);
  for (const v of Object.values(a.webpack) as string[]) expect([v, fs.existsSync(v)]).toEqual([v, true]);
  expect(Object.keys(a.turbopack).sort()).toEqual([
    "firebase-admin",
    "firebase-admin-real",
    "firebase-admin-real/app",
    "firebase-admin-real/auth",
    "firebase-admin-real/firestore",
    "firebase-admin/app",
    "firebase-admin/auth",
    "firebase-admin/firestore",
  ]);
});
