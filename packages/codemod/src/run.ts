// Run the codemod over a source tree: find the files, resolve the Cinder modules once for all of them, transform
// each file, write the changed ones (only with write: true) and return one report.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExports } from "./exports";
import { isFirebaseSpecifier, moduleTable, packageOf, type AdminTarget } from "./map";
import { transformSource, type CinderUrls, type Finding, type Rewrite } from "./transform";
import { unifiedDiff } from "./diff";

export interface CodemodOptions {
  /** Project root: paths in the report are relative to it, and Cinder modules resolve from it first. */
  root: string;
  /** Files or folders to scan, relative to root (default: the whole root). */
  paths?: string[];
  /** Write changed files (default false: report and diff only). */
  write?: boolean;
  /** firebase-admin target: "switch" during a migration (default), "direct" after it. */
  admin?: AdminTarget;
  urls?: CinderUrls;
  envPrefix?: string;
  /** Add the cinder block to initializeApp calls (default true). */
  initializeApp?: boolean;
  /** More folders to resolve Cinder modules from, after root (e.g. the folder of a globally installed CLI). */
  resolveFrom?: string[];
  /** Folder names never entered (added to the defaults). */
  ignoreDirs?: string[];
  /** Collect a unified diff per changed file (default: when not writing). */
  diff?: boolean;
}

export interface CodemodReport {
  root: string;
  admin: AdminTarget;
  written: boolean;
  filesScanned: number;
  /** Files with at least one Firebase import (before the run). */
  filesWithFirebase: number;
  changedFiles: string[];
  rewrites: Rewrite[];
  /** Imports, names, members and call sites Cinder cannot serve: these stay on Firebase. */
  unsupported: Finding[];
  /** Things that compile but behave differently, or need a look. */
  warnings: Finding[];
  initializeAppCalls: number;
  /** Cinder packages the rewritten code imports (add them to package.json). */
  packages: string[];
  /** Cinder modules that resolved, and the ones that did not (their Firebase imports were left as they are). */
  modules: { resolved: string[]; missing: string[] };
  diffs?: Record<string, string>;
}

const SOURCE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DEFAULT_IGNORE = ["node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel", ".firebase", ".cinder", "coverage", ".output", "lib-cov"];

function listFiles(root: string, paths: string[], ignore: Set<string>): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const name of readdirSync(p).sort()) {
        if (ignore.has(name)) continue;
        walk(join(p, name));
      }
    } else if (st.isFile() && SOURCE_RE.test(p) && !/\.d\.[cm]?ts$/.test(p)) out.push(p);
  };
  for (const p of paths) walk(resolve(root, p));
  return [...new Set(out)];
}

/** Firebase module specifiers a file mentions (a cheap text scan; the transform does the real parse). */
function mentionedSpecs(code: string, table: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/["'`]((?:firebase|firebase-admin|firebase-functions|@cinderdb\/switch)(?:\/[\w./-]*)?)["'`]/g)) {
    if (isFirebaseSpecifier(m[1]) || Object.hasOwn(table, m[1])) out.push(m[1]);
  }
  return out;
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.cinder-codemod.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** This package's own folder: Cinder modules installed next to the codemod resolve from here. */
function ownDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export async function runCodemod(opts: CodemodOptions): Promise<CodemodReport> {
  const root = resolve(opts.root);
  if (!existsSync(root)) throw new Error(`codemod: ${root} does not exist`);
  const admin = opts.admin ?? "switch";
  const table = moduleTable(admin);
  const ignore = new Set([...DEFAULT_IGNORE, ...(opts.ignoreDirs ?? [])]);
  const files = listFiles(root, opts.paths?.length ? opts.paths : ["."], ignore);
  const sources = new Map<string, string>();
  const candidates = new Set<string>();
  let withFirebase = 0;
  for (const f of files) {
    const code = readFileSync(f, "utf8");
    const specs = mentionedSpecs(code, table);
    if (!specs.length && !code.includes("@cinderdb/web/app") && !code.includes("@cinderdb/compat/app")) continue;
    sources.set(f, code);
    if (specs.length) withFirebase++;
    for (const s of specs) for (const c of table[s]?.to ?? []) candidates.add(c);
  }
  const exports = resolveExports(candidates, [root, ...(opts.resolveFrom ?? []), ownDir()]);
  const report: CodemodReport = {
    root,
    admin,
    written: !!opts.write,
    filesScanned: files.length,
    filesWithFirebase: withFirebase,
    changedFiles: [],
    rewrites: [],
    unsupported: [],
    warnings: [],
    initializeAppCalls: 0,
    packages: [],
    modules: {
      resolved: [...exports].filter(([, v]) => v.resolved).map(([k]) => k).sort(),
      missing: [...exports].filter(([, v]) => !v.resolved).map(([k]) => k).sort(),
    },
  };
  const wantDiff = opts.diff ?? !opts.write;
  if (wantDiff) report.diffs = {};
  const packages = new Set<string>();
  for (const [f, code] of sources) {
    const rel = relative(root, f);
    const r = transformSource(code, rel, { table, exports, urls: opts.urls, envPrefix: opts.envPrefix, initializeApp: opts.initializeApp, positionsIn: opts.write ? "output" : "input" });
    report.rewrites.push(...r.rewrites);
    report.unsupported.push(...r.unsupported);
    report.warnings.push(...r.warnings);
    report.initializeAppCalls += r.initializeAppCalls;
    for (const m of r.cinderModules) if (m.startsWith("@cinderdb/")) packages.add(packageOf(m));
    if (!r.changed) continue;
    report.changedFiles.push(rel);
    if (wantDiff) report.diffs![rel] = unifiedDiff(code, r.code, rel);
    if (opts.write) writeAtomic(f, r.code);
  }
  report.packages = [...packages].sort();
  const order = (a: Finding, b: Finding) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;
  report.unsupported.sort(order);
  report.warnings.sort(order);
  return report;
}

/** Human-readable summary of a report: one line per finding, "file:line:column  message". */
export function formatReport(r: CodemodReport): string {
  const lines: string[] = [];
  lines.push(`${r.written ? "rewrote" : "would rewrite"} ${r.changedFiles.length} of ${r.filesWithFirebase} files with Firebase imports (${r.filesScanned} source files scanned), admin target: ${r.admin}`);
  if (r.initializeAppCalls) lines.push(`initializeApp calls given a cinder block: ${r.initializeAppCalls}`);
  if (r.packages.length) lines.push(`Cinder packages the code now imports: ${r.packages.join(", ")}`);
  if (r.modules.missing.length) lines.push(`Cinder modules not installed (their Firebase imports were left): ${r.modules.missing.join(", ")}`);
  lines.push(`unsupported: ${r.unsupported.length}`);
  for (const f of r.unsupported) lines.push(`  ${f.file}:${f.line}:${f.column}  ${f.message}`);
  if (r.warnings.length) {
    lines.push(`warnings: ${r.warnings.length}`);
    for (const f of r.warnings) lines.push(`  ${f.file}:${f.line}:${f.column}  ${f.message}`);
  }
  return lines.join("\n");
}
