// Fallback loader for the REAL firebase-admin package, by absolute file path.
//
// The normal path is ../real/*.ts, which import `firebase-admin*` statically (bundlers alias those
// files to the real package). If a resolver also maps those imports back to the switch (a cycle),
// ../real/*.ts detect it and use this loader instead.
//
// The switch replaces the bare specifiers `firebase-admin`, `firebase-admin/app`,
// `firebase-admin/firestore` and `firebase-admin/auth` (through tsconfig paths, a bundler alias or a
// Node resolve hook). If this file imported those same specifiers it would get the switch back.
// An absolute file path is never matched by any of those aliases, so we find the package directory
// ourselves and require its entry files through a `createRequire` function that bundlers do not
// analyse. Every caller in the process ends up on the same physical copy, so `instanceof` checks and
// the app registry stay shared with code that loads firebase-admin directly.
//
// Lookup order for the package directory:
//   1. CINDER_SWITCH_ADMIN_DIR (absolute path to a firebase-admin package folder)
//   2. node_modules/firebase-admin walking up from process.cwd() (the app's own copy)
//   3. node_modules/firebase-admin walking up from this file

import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
let adminDir: string | null = null;
const cache = new Map<string, unknown>();

function hasAdmin(dir: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return pkg && pkg.name === "firebase-admin";
  } catch {
    return false;
  }
}

function walkUp(start: string | undefined): string | null {
  if (!start) return null;
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, "node_modules", "firebase-admin");
    if (hasAdmin(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function thisDir(): string | undefined {
  try {
    // Defined in CommonJS, Bun and ts-node. Bundlers may rewrite it; the cwd lookup comes first anyway.
    return typeof __dirname === "string" ? __dirname : undefined;
  } catch {
    return undefined;
  }
}

/** Absolute path of the firebase-admin package directory the switch forwards to. */
export function realAdminDir(): string {
  if (adminDir) return adminDir;
  const fromEnv = process.env.CINDER_SWITCH_ADMIN_DIR;
  if (fromEnv) {
    if (!hasAdmin(fromEnv)) throw new Error(`CINDER_SWITCH_ADMIN_DIR=${fromEnv} is not a firebase-admin package folder`);
    adminDir = path.resolve(fromEnv);
    return adminDir;
  }
  const found = walkUp(process.cwd()) ?? walkUp(thisDir());
  if (!found) {
    throw new Error("cinder-switch: could not find node_modules/firebase-admin from the working directory; set CINDER_SWITCH_ADMIN_DIR");
  }
  adminDir = found;
  return adminDir;
}

function entryFile(subpath: RealSubpath): string {
  const dir = realAdminDir();
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const exp = pkg.exports?.[subpath];
  let rel: string | undefined;
  if (typeof exp === "string") rel = exp;
  else if (exp && typeof exp === "object") rel = exp.require ?? exp.node ?? exp.default;
  if (!rel) rel = subpath === "." ? pkg.main ?? "./lib/index.js" : `./lib/${subpath.slice(2)}/index.js`;
  // lib/index.js only re-exports lib/default-namespace.js; resolve/bun-preload.ts replaces lib/index.js
  // with the switch, so the root always loads the namespace file directly.
  if (subpath === "." && fs.existsSync(path.join(dir, "lib/default-namespace.js"))) rel = "./lib/default-namespace.js";
  // Plain concatenation on purpose: Next.js file tracing reads `path.join(dir, <unknown>)` as a glob
  // over the whole project and copied the entire repo into every API route (525 MB > Vercel's 250 MB).
  return dir + path.sep + String(rel).replace(/^\.[\\/]/, "");
}

export type RealSubpath = "." | "./app" | "./firestore" | "./auth";

/** Subpaths that had to use the absolute-path fallback (diagnostics: should stay empty). */
export const fallbackUsed = new Set<RealSubpath>();

/** require() the real package entry for a subpath by absolute path. */
export function loadRealByPath<T>(subpath: RealSubpath): T {
  fallbackUsed.add(subpath);
  return loadByPath<T>(subpath);
}

/**
 * The built (dist) form of the static `firebase-admin-real*` imports in ../real/*.ts (the build rewrites them to
 * this call, see scripts/postbuild.cjs): the alias when a resolver provides it (register, Next), otherwise the
 * app's own firebase-admin by path. Without a resolver nothing aliases `firebase-admin` back to the switch, so the
 * path lookup is the normal case there, not a fallback.
 */
export function requireReal<T>(subpath: RealSubpath): T {
  const spec = subpath === "." ? "firebase-admin-real" : `firebase-admin-real/${subpath.slice(2)}`;
  try {
    return createRequire(path.join(thisDir() ?? process.cwd(), "noop.js"))(spec) as T;
  } catch (e) {
    if ((e as { code?: string }).code !== "MODULE_NOT_FOUND" || !String((e as Error).message).includes(spec)) throw e;
  }
  return loadByPath<T>(subpath);
}

function loadByPath<T>(subpath: RealSubpath): T {
  let mod = cache.get(subpath) as T | undefined;
  if (!mod) {
    const file = entryFile(subpath);
    const req = createRequire(path.join(realAdminDir(), "package.json"));
    mod = req(file) as T;
    cache.set(subpath, mod);
  }
  return mod;
}

