// Security review round 2, switch findings: shadow mismatch logs without values (N5), the hot config file cannot
// move the failure queue or file (N8), and the failure file is private and only ever deleted when it was ours (N14).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getConfig, refreshConfig, setSwitchOverrides } from "../lib/config";
import { closeQueue, importLocalFailures, listFailures, localPending, recordFailure } from "../lib/failures";
import { describeMismatch } from "../lib/reads";
import { createTestDb, type TestDb } from "./pg";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cinder-switch-hardening-"));
let pg: TestDb;

beforeAll(async () => {
  pg = await createTestDb();
}, 30000);

afterAll(async () => {
  setSwitchOverrides(undefined);
  delete process.env.CINDER_SWITCH_CONFIG_FILE;
  refreshConfig();
  await closeQueue();
  await pg.drop();
  fs.rmSync(tmp, { recursive: true, force: true });
}, 30000);

const key = (p: string, data?: unknown) => JSON.stringify([p, data === undefined ? null : JSON.stringify(data)]);

describe("shadow mismatch description (N5)", () => {
  test("paths and field names only, values behind CINDER_SHADOW_LOG_VALUES=1", () => {
    const a = [key("users/a", { email: "a@example.test", n: 1 }), key("users/b", { n: 1 }), key("users/same", { n: 1 })];
    const b = [key("users/a", { email: "other@example.test", n: 1 }), key("users/c", { n: 2 }), key("users/same", { n: 1 })];
    const d = describeMismatch(a, b);
    expect(d).toEqual({
      differing: 3,
      differences: [
        { path: "users/a", fields: ["email"] },
        { path: "users/b", only: "firestore" },
        { path: "users/c", only: "docstore" },
      ],
    });
    expect(JSON.stringify(d)).not.toContain("example.test");
    process.env.CINDER_SHADOW_LOG_VALUES = "1";
    try {
      expect(JSON.stringify(describeMismatch(a, b))).toContain("other@example.test");
    } finally {
      delete process.env.CINDER_SHADOW_LOG_VALUES;
    }
  });
});

describe("config file limits (N8)", () => {
  test("queueUrl and failureFile in the hot config file are ignored", () => {
    const file = path.join(tmp, "switch.json");
    fs.writeFileSync(file, JSON.stringify({ mode: "dual", failureFile: "/tmp/elsewhere.env", queueUrl: "postgres://attacker.example/x", shadowReadRate: 0.5 }));
    process.env.CINDER_SWITCH_CONFIG_FILE = file;
    refreshConfig();
    const c = getConfig();
    expect(c.mode).toBe("dual");
    expect(c.shadowReadRate).toBe(0.5);
    expect(c.failureFile).not.toBe("/tmp/elsewhere.env");
    expect(c.queueUrl ?? "").not.toContain("attacker");
    delete process.env.CINDER_SWITCH_CONFIG_FILE;
    refreshConfig();
  });
});

describe("failure file (N14, N8)", () => {
  test("created 0600, with no path in the console line", async () => {
    const failureFile = path.join(tmp, "f1.jsonl");
    setSwitchOverrides({ mode: "dual", queueUrl: "postgres://127.0.0.1:1/none", failureFile, retryIntervalMs: 0 });
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await recordFailure("(default)", ["users/someone@example.test"], new Error("down"));
    } finally {
      console.error = orig;
    }
    expect(fs.statSync(failureFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(failureFile, "utf8")).toContain("users/someone@example.test");
    expect(lines.join("\n")).not.toContain("someone@example.test");
    localPending.clear();
  }, 30000);

  test("an existing failure file is tightened to 0600 on the next append", async () => {
    const failureFile = path.join(tmp, "f2.jsonl");
    fs.writeFileSync(failureFile, "", { mode: 0o644 });
    fs.chmodSync(failureFile, 0o644);
    setSwitchOverrides({ mode: "dual", queueUrl: "postgres://127.0.0.1:1/none", failureFile, retryIntervalMs: 0 });
    await recordFailure("(default)", ["users/x"], new Error("down"));
    expect(fs.statSync(failureFile).mode & 0o777).toBe(0o600);
    localPending.clear();
  }, 30000);

  test("a symlink is never written through, renamed or deleted", async () => {
    const victim = path.join(tmp, "victim.env");
    fs.writeFileSync(victim, "SECRET=1\n");
    const failureFile = path.join(tmp, "link.jsonl");
    fs.symlinkSync(victim, failureFile);
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0 });
    await expect(importLocalFailures()).rejects.toThrow(/not a regular file/);
    setSwitchOverrides({ mode: "dual", queueUrl: "postgres://127.0.0.1:1/none", failureFile, retryIntervalMs: 0 });
    await recordFailure("(default)", ["users/y"], new Error("down"));
    localPending.clear();
    expect(fs.readFileSync(victim, "utf8")).toBe("SECRET=1\n");
    expect(fs.lstatSync(failureFile).isSymbolicLink()).toBe(true);
  }, 30000);

  test("a file with no failure entries is left in place; a real one is imported and removed", async () => {
    const failureFile = path.join(tmp, "f3.jsonl");
    fs.writeFileSync(failureFile, "SECRET=1\nOTHER=2\n");
    setSwitchOverrides({ mode: "dual", queueUrl: pg.url, failureFile, retryIntervalMs: 0 });
    expect(await importLocalFailures()).toBe(0);
    expect(fs.readFileSync(failureFile, "utf8")).toBe("SECRET=1\nOTHER=2\n");
    fs.writeFileSync(failureFile, JSON.stringify({ databaseId: "(default)", path: "users/z", error: "e" }) + "\n");
    expect(await importLocalFailures()).toBe(1);
    expect(fs.existsSync(failureFile)).toBe(false);
    expect((await listFailures("(default)")).map((r) => r.path)).toContain("users/z");
  }, 30000);
});
