// Builds one @cinder package: ESM JavaScript with bun build (one output file per source module plus shared chunks, workspace
// and third-party imports left external) and .d.ts files with tsc. Run from the package directory:
//   bun ../../scripts/build-package.ts
// Packages that depend on other @cinder packages need those built first (their types come from dist/);
// `bun run build` at the repo root of the docstore packages builds them in dependency order.

import { readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const cwd = process.cwd();
const src = join(cwd, "src");

function entries(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "__tests__") continue;
    if (statSync(p).isDirectory()) out.push(...entries(p));
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

rmSync(join(cwd, "dist"), { recursive: true, force: true });
const files = entries(src);
const result = await Bun.build({
  entrypoints: files,
  root: src,
  outdir: join(cwd, "dist"),
  target: "node",
  format: "esm",
  packages: "external",
  // Modules shared by several entries go to one chunk. Without splitting each entry inlined its own copy, so module
  // state (the app registry, per-app gateway URLs, the auth token provider) differed between subpath imports.
  splitting: true,
  sourcemap: "linked",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
const tsc = Bun.spawnSync(["bunx", "tsc", "-p", "tsconfig.build.json"], { cwd, stdout: "inherit", stderr: "inherit" });
if (tsc.exitCode !== 0) process.exit(tsc.exitCode ?? 1);
console.log(`built ${files.length} modules: ${files.map((f) => relative(src, f)).join(", ")}`);
