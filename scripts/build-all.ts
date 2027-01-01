#!/usr/bin/env bun
// Builds every workspace package that has a "build" script, in dependency order.
//   bun scripts/build-all.ts
import { relative } from "node:path";
import { ROOT, workspaces } from "./workspaces";

let failed = 0;
for (const w of workspaces()) {
  if (!w.scripts.build) continue;
  console.log(`\n== build ${w.name} (${relative(ROOT, w.dir)})`);
  const r = Bun.spawnSync(["bun", "run", "build"], { cwd: w.dir, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) {
    console.error(`build failed: ${w.name}`);
    failed++;
    break; // later packages depend on this one
  }
}
process.exit(failed ? 1 : 0);
