// The built package (dist/) under Node, with the default export conditions: one `firebase` namespace across the
// subpath imports, one modular instance, and a working round trip on the local stack. Guards against each entry
// file inlining its own copy of shared module state. Skipped without a local Postgres or before a build (a failure
// instead under CINDER_TEST_REQUIRE_SERVICES=1, as in `bun run test` and scripts/test-all.ts).
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pgGate, requireService } from "@cinderdb/core/testing";
import { startStack, type Stack } from "./stack";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const built = ["compat/dist/index.js", "web/dist/index.js", "auth/dist/web.js", "storage/dist/web.js"].every((f) => existsSync(join(import.meta.dir, "../..", f)));
const hasNode = Bun.which("node") !== null;
requireService(built, "the built packages (dist/)", "run bun scripts/build-all.ts first");
requireService(hasNode, "node on PATH");

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
}, 30000);
afterAll(async () => {
  await stack?.close();
});

describe("built package under Node", () => {
  (built && hasNode ? test : test.skip)("the v8 API works from dist/ with one namespace and one modular instance", async () => {
    const proc = Bun.spawn(["node", join(import.meta.dir, "built/smoke.mjs")], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, CINDER_STACK_CONFIG: JSON.stringify(stack.config) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    const line = stdout.trim().split("\n").at(-1) ?? "";
    let result: Record<string, unknown> = {};
    try {
      result = JSON.parse(line);
    } catch {
      throw new Error(`no result from node: ${stdout}\n${stderr}`);
    }
    expect(result).toEqual({
      oneNamespace: true,
      sharedApp: true,
      sharedFirestore: true,
      deniedSignedOut: "permission-denied",
      newUser: true,
      read: "hi",
      modularCache: "hi",
      listened: true,
      uploaded: ["success", 5],
      downloaded: "hello",
    });
  }, 30000);
});
