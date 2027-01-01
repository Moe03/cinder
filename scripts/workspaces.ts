// Lists the workspace packages under packages/ in dependency order (a package comes after every
// @cinder package it depends on). Shared by build-all.ts and test-all.ts.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "..");

export interface Workspace {
  name: string;
  dir: string;
  scripts: Record<string, string>;
  deps: string[];
}

export function workspaces(): Workspace[] {
  const pkgsDir = join(ROOT, "packages");
  const all: Workspace[] = [];
  for (const entry of readdirSync(pkgsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(pkgsDir, entry.name, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
    all.push({ name: pkg.name, dir: join(pkgsDir, entry.name), scripts: pkg.scripts ?? {}, deps });
  }
  const byName = new Map(all.map((w) => [w.name, w]));
  const ordered: Workspace[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (w: Workspace, chain: string[]) => {
    const s = state.get(w.name);
    if (s === "done") return;
    if (s === "visiting") throw new Error(`dependency cycle: ${[...chain, w.name].join(" -> ")}`);
    state.set(w.name, "visiting");
    for (const d of w.deps) {
      const dep = byName.get(d);
      if (dep) visit(dep, [...chain, w.name]);
    }
    state.set(w.name, "done");
    ordered.push(w);
  };
  for (const w of all.sort((a, b) => a.name.localeCompare(b.name))) visit(w, []);
  return ordered;
}
