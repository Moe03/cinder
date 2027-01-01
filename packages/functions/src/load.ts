// Finds and loads a functions folder's entry file, with the firebase-functions shim installed for that folder.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installShim, type RootApi } from "./shim";

export interface LoadOptions {
  /** Rewrite firebase-functions / firebase-admin imports (default true). */
  shim?: boolean;
  rootApi?: RootApi;
  /** Send firebase-admin imports to Cinder too (default true). */
  admin?: boolean;
}

/** The functions folder of an entry: the nearest folder with a package.json, else the entry's own folder. */
function folderOf(file: string): string {
  let d = dirname(file);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(d, "package.json"))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return dirname(file);
}

/** A folder resolves like the Firebase CLI: package.json "main", else index.js; Bun also takes src/index.ts and index.ts. */
export function resolveEntry(target: string): { entry: string; dir: string } {
  const p = resolve(target);
  if (!existsSync(p)) throw new Error(`${target} does not exist`);
  if (statSync(p).isFile()) return { entry: p, dir: folderOf(p) };
  const candidates: string[] = [];
  const pkgFile = join(p, "package.json");
  if (existsSync(pkgFile)) {
    const main = JSON.parse(readFileSync(pkgFile, "utf8")).main;
    if (typeof main === "string") candidates.push(join(p, main));
  }
  candidates.push(join(p, "index.js"), join(p, "src", "index.ts"), join(p, "index.ts"), join(p, "lib", "index.js"));
  for (const c of candidates) if (existsSync(c) && statSync(c).isFile()) return { entry: c, dir: p };
  throw new Error(`no functions entry file found in ${target} (tried ${candidates.map((c) => c.slice(p.length + 1)).join(", ")})`);
}

export async function loadFunctionsModule(target: string, opts: LoadOptions = {}): Promise<{ module: Record<string, unknown>; entry: string; dir: string; rootApi?: RootApi }> {
  const { entry, dir } = resolveEntry(target);
  let rootApi: RootApi | undefined;
  if (opts.shim !== false) rootApi = installShim({ dir, rootApi: opts.rootApi, admin: opts.admin }).rootApi;
  const module = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  return { module, entry, dir, rootApi };
}
