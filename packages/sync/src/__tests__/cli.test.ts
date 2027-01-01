// The cinder-sync command line on a fresh database: --help, `migrate`, and `authority ... --apply` without a
// consumer having created the tables first.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parseArgs } from "../main";
import { createTestDb, type TestDb } from "./pg";

const CLI = join(import.meta.dir, "..", "cli.ts");
let db: TestDb;
let config: string;

function run(args: string[], env: Record<string, string> = {}) {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CINDER_SYNC")) base[k] = v;
  const r = Bun.spawnSync(["bun", CLI, ...args], { env: { ...base, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

beforeAll(async () => {
  db = await createTestDb();
  const dir = mkdtempSync(join(tmpdir(), "cinder-sync-cli-"));
  config = join(dir, "sync.json");
  writeFileSync(
    config,
    JSON.stringify({ targets: [{ name: "main", firestore: { project: "demo-cli" }, postgres: { urlEnv: "CLI_TEST_PG_URL" }, pubsub: { subscription: "projects/demo-cli/subscriptions/a" } }] })
  );
}, 30_000);

afterAll(async () => {
  await db?.drop();
});

async function tables(): Promise<string[]> {
  const c = new pg.Client({ connectionString: db.url });
  await c.connect();
  try {
    const r = await c.query(`select table_name from information_schema.tables where table_schema = 'public' and table_name like 'cdc_%' order by 1`);
    return r.rows.map((x) => x.table_name);
  } finally {
    await c.end();
  }
}

describe("cinder-sync", () => {
  test("the bin is cinder-sync, a Node script built from src/cli.ts", () => {
    const pkg = JSON.parse(require("node:fs").readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"));
    expect(pkg.bin).toEqual({ "cinder-sync": "./dist/cli.js" });
    expect(require("node:fs").readFileSync(CLI, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
  });

  test("--help prints the usage without a configuration", () => {
    for (const args of [["--help"], ["-h"], ["help"], ["status", "--help"]]) {
      const r = run(args);
      expect(r.code).toBe(0);
      expect(r.out).toContain("usage: cinder-sync <command>");
      expect(r.out).toContain("migrate");
      expect(r.err).not.toContain("no sync configuration");
    }
    const none = run([]);
    expect(none.code).toBe(2);
    expect(none.out).toContain("usage: cinder-sync");
    const unknown = run(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("unknown command frobnicate");
  });

  test("options may come before the command", () => {
    const a = parseArgs(["--config", "x.json", "authority", "postgres", "--apply"]);
    expect(a.cmd).toBe("authority");
    expect(a.positional).toEqual(["postgres"]);
    expect(a.flags.get("config")).toEqual(["x.json"]);
  });

  test("authority --apply on a fresh database creates the tables itself", async () => {
    expect(await tables()).toEqual([]);
    const env = { CLI_TEST_PG_URL: db.url };
    const show = run(["authority", "--config", config], env);
    expect(show.err).not.toContain("does not exist");
    expect(show.code).toBe(0);
    const set = run(["authority", "postgres", "--config", config, "--target", "main", "--apply"], env);
    expect(set.err).not.toContain("does not exist");
    expect(set.code).toBe(0);
    expect(set.out).toContain('"authority":"postgres"');
    expect(await tables()).toContain("cdc_authority");
    const back = run(["authority", "firestore", "--config", config, "--target", "main", "--apply"], env);
    expect(back.code).toBe(0);
  }, 60_000);

  test("migrate is idempotent", async () => {
    const env = { CLI_TEST_PG_URL: db.url };
    for (let i = 0; i < 2; i++) {
      const r = run(["migrate", "--config", config], env);
      expect(r.code).toBe(0);
      expect(r.out).toContain('"migrated":true');
    }
    const t = await tables();
    expect(t).toContain("cdc_ledger");
    expect(t).toContain("cdc_authority");
  }, 60_000);
});
