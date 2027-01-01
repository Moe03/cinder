// The cinder-triggers command: the package bin, its shebang, and the usage error without a functions module.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");

describe("cinder-triggers", () => {
  test("the bin is cinder-triggers, built from src/main.ts and run with Bun", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.bin).toEqual({ "cinder-triggers": "./dist/main.js" });
    expect(readFileSync(join(root, "src", "main.ts"), "utf8").split("\n")[0]).toBe("#!/usr/bin/env bun");
  });

  test("without a functions module it prints the usage and exits 64", () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/DATABASE_URL/.test(k)) env[k] = v;
    const r = Bun.spawnSync([process.execPath, join(root, "src", "main.ts")], { env, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(64);
    expect(r.stderr.toString()).toContain("usage: CINDER_DATABASE_URL=postgres://... cinder-triggers <functions-module>");
  });
});
