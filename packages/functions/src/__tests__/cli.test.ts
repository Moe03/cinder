// The cinder-functions command: bin, shebang, usage errors.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const run = (args: string[]) => Bun.spawnSync([process.execPath, join(root, "src", "main.ts"), ...args], { stdout: "pipe", stderr: "pipe" });

describe("cinder-functions", () => {
  test("the bin is cinder-functions, built from src/main.ts and run with Bun", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.bin).toEqual({ "cinder-functions": "./dist/main.js" });
    expect(readFileSync(join(root, "src", "main.ts"), "utf8").split("\n")[0]).toBe("#!/usr/bin/env bun");
  });

  test("usage errors exit 64", () => {
    let r = run([]);
    expect(r.exitCode).toBe(64);
    expect(r.stderr.toString()).toContain("usage: cinder-functions");
    r = run(["--root", "v3", "x"]);
    expect(r.exitCode).toBe(64);
    r = run(["--bogus", "x"]);
    expect(r.exitCode).toBe(64);
  });

  test("a missing folder fails with a clear message", () => {
    const r = run([join(root, "no-such-functions-folder")]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain("does not exist");
  });
});
