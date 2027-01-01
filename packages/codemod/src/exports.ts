// What a Cinder module exports, read with the TypeScript compiler from the package the app would actually import.
// Types and values both count (an `import type { User }` must find `User`). Nothing is executed.
//
// All candidate modules are resolved in one program, from each directory in `from` until one resolves, so the
// export lists follow whatever version of the Cinder packages is installed: a function a newer Cinder adds stops
// being reported as unsupported without any change here.

import { existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export interface ModuleExports {
  /** The module was found from one of the directories. */
  resolved: boolean;
  /** File TypeScript resolved it to. */
  file?: string;
  /** Directory it was resolved from. */
  from?: string;
  /** Exported names (values and types), including "default" when there is a default export. */
  names: Set<string>;
}

const PROBE = "__cinder_codemod_probe__.ts";

function compilerOptions(conditions: string[]): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    customConditions: conditions,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    esModuleInterop: true,
    types: [],
    noResolve: false,
  };
}

/** Resolve `specs` from `dir`; returns only the ones that resolved there. */
function resolveFrom(dir: string, specs: string[], conditions: string[]): Map<string, ModuleExports> {
  const out = new Map<string, ModuleExports>();
  if (!specs.length || !existsSync(dir)) return out;
  const probePath = join(dir, PROBE);
  const text = specs.map((s, i) => `import * as m${i} from ${JSON.stringify(s)};`).join("\n") + "\n";
  const options = compilerOptions(conditions);
  const host = ts.createCompilerHost(options, true);
  const baseGetSourceFile = host.getSourceFile.bind(host);
  const baseFileExists = host.fileExists.bind(host);
  const baseReadFile = host.readFile.bind(host);
  host.getSourceFile = (fileName, lang, onError, create) =>
    fileName === probePath ? ts.createSourceFile(fileName, text, lang, true, ts.ScriptKind.TS) : baseGetSourceFile(fileName, lang, onError, create);
  host.fileExists = (f) => f === probePath || baseFileExists(f);
  host.readFile = (f) => (f === probePath ? text : baseReadFile(f));
  host.writeFile = () => {};
  const program = ts.createProgram({ rootNames: [probePath], options, host });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(probePath);
  if (!sf) return out;
  let i = 0;
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = specs[i++];
    const sym = checker.getSymbolAtLocation(st.moduleSpecifier);
    if (!sym) continue;
    const names = new Set<string>();
    for (const e of checker.getExportsOfModule(sym)) names.add(e.getName());
    // `export =` modules (CommonJS typings): their members are importable by name.
    const eq = sym.exports?.get("export=" as ts.__String);
    if (eq) {
      const t = checker.getTypeOfSymbol(eq);
      for (const p of t.getProperties()) names.add(p.getName());
      names.add("default");
    }
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    out.set(spec, { resolved: true, file: decl?.getSourceFile().fileName, from: dir, names });
  }
  return out;
}

/**
 * Exports of every spec, resolved from the first directory in `from` that has it. Each spec is tried with the "bun"
 * export condition first (Cinder packages point it at their TypeScript sources, so nothing has to be built), then
 * with the default conditions (published packages: their .d.ts files).
 */
export function resolveExports(specs: Iterable<string>, from: string[]): Map<string, ModuleExports> {
  const result = new Map<string, ModuleExports>();
  let pending = [...new Set(specs)];
  for (const dir of from) {
    for (const conditions of [["bun"], []]) {
      if (!pending.length) break;
      const found = resolveFrom(dir, pending, conditions);
      for (const [k, v] of found) result.set(k, v);
      pending = pending.filter((s) => !found.has(s));
    }
  }
  for (const s of pending) result.set(s, { resolved: false, names: new Set() });
  return result;
}
