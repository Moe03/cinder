// Loads an existing Firebase functions folder unchanged: `firebase-functions` (and, by default, `firebase-admin`)
// imports in its own files resolve to Cinder.
//
// Bun 1.4 does not call runtime onResolve plugins for bare package specifiers, so a Bun.plugin onLoad hook
// rewrites the specifiers in the folder's own source files (everything under the folder, outside node_modules)
// to absolute paths of the Cinder modules: `import ... from "firebase-functions/v2/https"`, `require(...)`,
// `import(...)` and `export ... from` alike. Files in node_modules are not touched.
//
// Which API the bare "firebase-functions" root means depends on its version: before 6.0 it was v1, since 6.0 it is
// v2. The version is read from the folder's package.json (dependencies or devDependencies), default 6 (v2), and
// `rootApi` overrides it.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";

export type RootApi = "v1" | "v2";

export interface ShimOptions {
  /** Folder whose files are rewritten (the functions folder). */
  dir: string;
  /** What bare "firebase-functions" means. Default: from the folder's package.json. */
  rootApi?: RootApi;
  /** Also send firebase-admin imports to Cinder (default true). Set false when @cinderdb/switch handles them. */
  admin?: boolean;
}

const HERE = dirname(new URL(import.meta.url).pathname);
const EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const own = (rel: string) => join(HERE, rel + EXT);

const V1_SUB = ["https", "firestore", "auth", "storage", "pubsub", "database", "tasks"];
const V2_SUB = ["https", "firestore", "identity", "storage", "scheduler", "pubsub", "tasks", "options", "database", "core"];

function functionsTargets(root: RootApi): Record<string, string> {
  const t: Record<string, string> = {
    "firebase-functions": own(root === "v1" ? "v1/index" : "v2/index"),
    "firebase-functions/v1": own("v1/index"),
    "firebase-functions/v2": own("v2/index"),
    "firebase-functions/logger": own("logger"),
    "firebase-functions/logger/compat": own("logger"),
    "firebase-functions/params": own("params"),
    "firebase-functions/v2/params": own("params"),
  };
  for (const s of V1_SUB) t[`firebase-functions/v1/${s}`] = own(`v1/${s}`);
  for (const s of V2_SUB) {
    t[`firebase-functions/v2/${s}`] = own(`v2/${s}`);
    t[`firebase-functions/${s}`] = own(`v2/${s}`);
  }
  return t;
}

function adminTargets(): Record<string, string> {
  const req = createRequire(import.meta.url);
  const res = (id: string) => {
    try {
      return (Bun as any).resolveSync(id, HERE) as string;
    } catch {
      return req.resolve(id);
    }
  };
  return {
    "firebase-admin": own("firebase-admin/index"),
    "firebase-admin/app": own("firebase-admin/app"),
    "firebase-admin/firestore": res("@cinderdb/admin"),
    "firebase-admin/auth": res("@cinderdb/auth/admin"),
    "firebase-admin/storage": res("@cinderdb/storage/admin"),
  };
}

/** firebase-functions major version from the folder's package.json, or null. */
export function firebaseFunctionsMajor(dir: string): number | null {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return null;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const spec = String(pkg.dependencies?.["firebase-functions"] ?? pkg.devDependencies?.["firebase-functions"] ?? "");
    const m = /(\d+)/.exec(spec);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export function detectRootApi(dir: string): RootApi {
  const major = firebaseFunctionsMajor(dir);
  return major !== null && major < 6 ? "v1" : "v2";
}

// "x" or 'x' right after from / import / require( / import( / export ... from. Template literals are left alone.
const SPEC_RE = /(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])(firebase-(?:functions|admin)(?:\/[A-Za-z0-9_./-]*)?)\2/g;

/** Rewrites the mapped specifiers in one source text. Exposed for tests. */
export function rewriteSpecifiers(source: string, targets: Record<string, string>): string {
  return source.replace(SPEC_RE, (all, lead: string, q: string, spec: string) => {
    const target = targets[spec];
    return target ? `${lead}${q}${target.split(sep).join("/")}${q}` : all;
  });
}

const installed = new Set<string>();

// Bun evaluates onLoad output as an ES module, so a CommonJS file (what `firebase init` writes for JavaScript, and
// tsc's output in lib/) would lose its `exports.x = ...`. Such files are wrapped in the CommonJS function scope and
// export module.exports both as default (what import() sees) and as "module.exports" (what require() returns).

const ESM_SYNTAX = /^[ \t]*(?:import[\s{*"']|export[\s{*])/m;
const typeCache = new Map<string, string | undefined>();

/** The "type" of the nearest package.json, as Node reads it. */
function packageType(file: string): string | undefined {
  let d = dirname(file);
  for (;;) {
    if (typeCache.has(d)) return typeCache.get(d);
    const pj = join(d, "package.json");
    if (existsSync(pj)) {
      let t: string | undefined;
      try {
        t = JSON.parse(readFileSync(pj, "utf8")).type;
      } catch {}
      typeCache.set(d, t);
      return t;
    }
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

/** .cjs, or a .js file outside a "type": "module" package with no import/export statement. */
export function isCommonJs(path: string, ext: string, src: string): boolean {
  if (ext === "cjs") return true;
  if (ext !== "js") return false;
  if (packageType(path) === "module") return false;
  return !ESM_SYNTAX.test(src);
}

export function wrapCommonJs(src: string): string {
  return (
    "var module = { exports: {} }; var exports = module.exports;\n" +
    "(function (exports, require, module, __filename, __dirname) {" +
    src.replace(/^#!.*/, "") +
    "\n}).call(module.exports, exports, require, module, __filename, __dirname);\n" +
    'var __cinderCjs = module.exports;\nexport { __cinderCjs as "module.exports", __cinderCjs as default };\n'
  );
}

/** Installs the rewriting loader for one folder (idempotent per folder). Bun only. */
export function installShim(opts: ShimOptions): { rootApi: RootApi; targets: Record<string, string> } {
  const dir = resolve(opts.dir);
  const rootApi = opts.rootApi ?? detectRootApi(dir);
  const targets = { ...functionsTargets(rootApi), ...(opts.admin === false ? {} : adminTargets()) };
  if (installed.has(dir)) return { rootApi, targets };
  if (typeof Bun === "undefined" || typeof (Bun as any).plugin !== "function") {
    throw new Error("the firebase-functions shim needs Bun; on Node, change the imports to @cinderdb/functions instead");
  }
  installed.add(dir);
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const filter = new RegExp(`^${escaped}(?!(?:.*[\\\\/])?node_modules[\\\\/]).*\\.(?:[cm]?[jt]sx?)$`);
  (Bun as any).plugin({
    name: `cinder-functions-shim:${dir}`,
    setup(build: any) {
      build.onLoad({ filter }, (args: { path: string }) => {
        const src = readFileSync(args.path, "utf8");
        const ext = args.path.slice(args.path.lastIndexOf(".") + 1);
        const loader = ext === "ts" || ext === "mts" || ext === "cts" ? "ts" : ext === "tsx" ? "tsx" : ext === "jsx" ? "jsx" : "js";
        const contents = rewriteSpecifiers(src, targets);
        return { contents: isCommonJs(args.path, ext, src) ? wrapCommonJs(contents) : contents, loader };
      });
    },
  });
  return { rootApi, targets };
}
