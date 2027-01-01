// Live mode without Google: `run` prepares Postgres, prints the exact gcloud / firebase commands, and stops where
// it needs their output (exit code 3), instead of running anything against the project.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

// The database name in CINDER_TEST_PG, if any, is ignored: other packages want it there (see .github/workflows).
const PG_ROOT = (process.env.CINDER_TEST_PG ?? "postgres://localhost:5432").replace(/^(\w+:\/\/[^/]*)\/[^/?]*/, "$1");
const BIN = join(import.meta.dir, "..", "src", "migrate-bin.ts");
const FIXTURE = join(import.meta.dir, "fixtures", "sample-app");
const DB = `cinder_wp7_live_${randomBytes(4).toString("hex")}`;
let dir = "";
let root: pg.Pool;

async function cli(args: string[]) {
  const p = Bun.spawn(["bun", BIN, ...args], {
    cwd: dir,
    // No credentials and an unroutable proxy: anything that tried to reach Google would fail loudly.
    env: { ...process.env, CINDER_DATABASE_URL: `${PG_ROOT}/${DB}`, GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent", HTTPS_PROXY: "http://127.0.0.1:9", FIRESTORE_EMULATOR_HOST: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { code: p.exitCode, out: out + err };
}

describe("live mode prints the Google side and waits", () => {
  beforeAll(async () => {
    root = new pg.Pool({ connectionString: `${PG_ROOT}/postgres`, max: 1 });
    await root.query(`create database ${DB}`);
    dir = mkdtempSync(join(realpathSync(tmpdir()), "cinder-migrate-live-"));
    cpSync(FIXTURE, dir, { recursive: true });
  });
  afterAll(async () => {
    await root.query(`drop database if exists ${DB} with (force)`);
    await root.end();
    rmSync(dir, { recursive: true, force: true });
  });

  test("run stops at export with the commands to run", async () => {
    expect((await cli(["init"])).code).toBe(0);
    const r = await cli(["run"]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("gcloud pubsub topics create cinder-firestore-events --project demo-cinder-wp7");
    expect(r.out).toContain("gcloud run deploy cinder-relay");
    expect(r.out).toContain("gcloud firestore export gs://demo-cinder-wp7-cinder-export/");
    expect(r.out).toContain("Waiting at export");
    const st = JSON.parse(readFileSync(join(dir, ".cinder", "state.json"), "utf8"));
    expect(st.steps.provision.status).toBe("done");
    expect(st.steps.export.status).toBe("waiting");
    const sync = JSON.parse(readFileSync(join(dir, ".cinder", "sync.json"), "utf8"));
    expect(sync.targets[0].firestore.project).toBe("demo-cinder-wp7");
  }, 60_000);

  test("auth waits for the export file and the hash parameters", async () => {
    const r = await cli(["auth"]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("firebase auth:export .cinder/auth/users.json --format=json --project demo-cinder-wp7");
    expect(r.out).toContain("identitytoolkit.googleapis.com/admin/v2/projects/demo-cinder-wp7/config");
  }, 30_000);

  test("cutover waits for the drain proof, rollback refuses live Firestore without the flag", async () => {
    const c = await cli(["cutover", "--force"]);
    expect(c.code).toBe(3);
    expect(c.out).toContain("cinder-sync drain-check");
    const r = await cli(["rollback"]);
    // No fence was ever set: nothing to replay, and nothing was written anywhere.
    expect(r.code).toBe(0);
    expect(r.out).toContain("already Firestore");
  }, 30_000);

  test("a rehearsal of this live config needs its own database", async () => {
    const r = await cli(["doctor", "--rehearsal"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("CINDER_REHEARSAL_DATABASE_URL is not set");
    expect(existsSync(join(dir, ".cinder", "rehearsal", "state.json"))).toBe(true);
  }, 30_000);
});
