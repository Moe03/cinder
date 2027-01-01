// One source file: rewrite Firebase module specifiers to Cinder ones, add the cinder server URLs to initializeApp,
// and report every import, member and call site Cinder cannot serve. Edits are applied to the original text by
// position, so formatting and comments outside the edited spans stay byte for byte as they were.
//
// Rules:
// - A named import whose names all exist in the Cinder module gets its specifier replaced. A mix is split into a
//   Cinder import and a Firebase import that keeps only the unsupported names (so the file still compiles while
//   firebase is installed). Every use of an unsupported name is reported with its line.
// - A namespace import (`import * as fs from "firebase/firestore"`) is rewritten only when every member the file
//   uses exists in the Cinder module; otherwise it stays and each unsupported member access is reported.
// - Side-effect imports, `export ... from`, `require("...")`, `import("...")` and `import x = require("...")` get
//   their specifier replaced when the Cinder module resolves.
// - A module with no Cinder replacement, or whose replacement is not installed, is left as it is and reported.
// - Running the codemod again changes nothing.

import ts from "typescript";
import type { ModuleExports } from "./exports";
import { CAVEATS, isFirebaseSpecifier, type ModuleRule } from "./map";

export interface CinderUrls {
  firestoreUrl?: string;
  authUrl?: string;
  storageUrl?: string;
}

export interface TransformOptions {
  table: Record<string, ModuleRule>;
  /** Exports of every candidate Cinder module (from resolveExports). */
  exports: Map<string, ModuleExports>;
  /** Literal URLs for the initializeApp cinder block. Without them it reads process.env.<envPrefix>CINDER_*_URL. */
  urls?: CinderUrls;
  /** Prefix for the environment variables of the cinder block, e.g. "NEXT_PUBLIC_" or "VITE_". Default "". */
  envPrefix?: string;
  /** Add the cinder block to initializeApp calls (default true). */
  initializeApp?: boolean;
  /** Lines and columns of findings refer to the original text ("input", default) or the rewritten one ("output"). */
  positionsIn?: "input" | "output";
}

export type FindingKind = "module" | "name" | "member" | "usage" | "caveat" | "dynamic";

export interface Finding {
  file: string;
  line: number;
  column: number;
  kind: FindingKind;
  /** The Firebase module the finding is about. */
  module: string;
  /** The imported or accessed name, when the finding is about one. */
  name?: string;
  message: string;
}

export interface Rewrite {
  file: string;
  line: number;
  from: string;
  to: string;
}

export interface TransformResult {
  code: string;
  changed: boolean;
  rewrites: Rewrite[];
  unsupported: Finding[];
  warnings: Finding[];
  /** Cinder modules the rewritten file imports. */
  cinderModules: Set<string>;
  /** initializeApp calls that got a cinder block. */
  initializeAppCalls: number;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function scriptKind(file: string): ts.ScriptKind {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Quote a module specifier the way the original literal was quoted. */
function quoteLike(original: string, spec: string): string {
  const q = original[0] === "'" ? "'" : '"';
  return q + spec.replace(/\\/g, "\\\\").replace(new RegExp(q, "g"), `\\${q}`) + q;
}

const URL_KEYS: (keyof CinderUrls)[] = ["firestoreUrl", "authUrl", "storageUrl"];
const ENV_NAMES: Record<keyof CinderUrls, string> = {
  firestoreUrl: "CINDER_FIRESTORE_URL",
  authUrl: "CINDER_AUTH_URL",
  storageUrl: "CINDER_STORAGE_URL",
};

export function cinderBlock(o: Pick<TransformOptions, "urls" | "envPrefix">): string {
  const parts: string[] = [];
  for (const k of URL_KEYS) {
    if (o.urls) {
      if (o.urls[k]) parts.push(`${k}: ${JSON.stringify(o.urls[k])}`);
    } else {
      parts.push(`${k}: process.env.${o.envPrefix ?? ""}${ENV_NAMES[k]}`);
    }
  }
  return `cinder: { ${parts.join(", ")} }`;
}

interface ModuleRef {
  spec: string;
  literal: ts.StringLiteralLike;
  node: ts.Node;
}

/** Every Firebase module reference in a file: imports, re-exports, require(), import() and import = require(). */
function moduleRefs(sf: ts.SourceFile, table: Record<string, ModuleRule>): ModuleRef[] {
  const refs: ModuleRef[] = [];
  const add = (lit: ts.Expression | undefined, node: ts.Node) => {
    if (lit && ts.isStringLiteralLike(lit) && (isFirebaseSpecifier(lit.text) || Object.hasOwn(table, lit.text))) refs.push({ spec: lit.text, literal: lit, node });
  };
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n)) add(n.moduleSpecifier, n);
    else if (ts.isExportDeclaration(n)) add(n.moduleSpecifier, n);
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) add(n.moduleReference.expression, n);
    else if (ts.isCallExpression(n) && n.arguments.length >= 1) {
      const callee = n.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) add(n.arguments[0], n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return refs;
}

/** Identifiers in the file that refer to `name` by text, outside import and export clauses. */
function usagesOf(sf: ts.SourceFile, name: string): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n)) return;
    if (ts.isIdentifier(n) && n.text === name) {
      const p = n.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        (ts.isPropertyAssignment(p) && p.name === n) ||
        (ts.isQualifiedName(p) && p.right === n) ||
        (ts.isMethodDeclaration(p) && p.name === n) ||
        (ts.isPropertyDeclaration(p) && p.name === n) ||
        (ts.isPropertySignature(p) && p.name === n) ||
        (ts.isBindingElement(p) && p.propertyName === n) ||
        ts.isExportSpecifier(p);
      if (!isPropertyName) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** `ns.X` member accesses (and `ns.X` in types) for a namespace binding. */
function membersOf(sf: ts.SourceFile, ns: string): { name: string; node: ts.Node }[] {
  const out: { name: string; node: ts.Node }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === ns) out.push({ name: n.name.text, node: n.name });
    else if (ts.isQualifiedName(n) && ts.isIdentifier(n.left) && n.left.text === ns) out.push({ name: n.right.text, node: n.right });
    else if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === ns && ts.isStringLiteralLike(n.argumentExpression)) {
      out.push({ name: n.argumentExpression.text, node: n.argumentExpression });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export function transformSource(code: string, file: string, o: TransformOptions): TransformResult {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKind(file));
  const edits: Edit[] = [];
  const res: TransformResult = { code, changed: false, rewrites: [], unsupported: [], warnings: [], cinderModules: new Set(), initializeAppCalls: 0 };
  const pos = (n: ts.Node) => {
    const lc = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    return { line: lc.line + 1, column: lc.character + 1 };
  };
  // Findings point at the file as written: their offsets are remapped through the edits at the end.
  const offsets = new Map<Finding, number>();
  const finding = (list: Finding[], n: ts.Node, kind: FindingKind, module: string, message: string, name?: string) => {
    const f: Finding = { file, ...pos(n), kind, module, ...(name ? { name } : {}), message };
    offsets.set(f, n.getStart(sf));
    list.push(f);
  };
  const reportUsages = (list: Finding[], local: string, module: string, name: string, message: string) => {
    for (const id of usagesOf(sf, local)) finding(list, id, "usage", module, message, name);
  };
  // Local names bound to initializeApp (modular) and to the compat `firebase` namespace, once their import is Cinder.
  const initializeAppNames = new Set<string>();
  const compatNamespaces = new Set<string>();

  /** The first candidate that resolved, with its exports. */
  const targetOf = (rule: ModuleRule): { spec: string; ex: ModuleExports } | null => {
    for (const c of rule.to) {
      const ex = o.exports.get(c);
      if (ex?.resolved) return { spec: c, ex };
    }
    return null;
  };
  const replaceSpecifier = (ref: ModuleRef, to: string) => {
    const lit = ref.literal;
    edits.push({ start: lit.getStart(sf), end: lit.getEnd(), text: quoteLike(lit.getText(sf), to) });
    res.rewrites.push({ file, line: pos(lit).line, from: ref.spec, to });
    res.cinderModules.add(to);
  };
  const caveatsFor = (module: string, imported: string, local: string) => {
    const c = CAVEATS[`${module}:${imported}`];
    if (c) reportUsages(res.warnings, local, module, imported, `${imported}: ${c}`);
  };

  for (const ref of moduleRefs(sf, o.table)) {
    const rule = o.table[ref.spec];
    if (!rule) {
      finding(res.unsupported, ref.literal, "module", ref.spec, `unknown Firebase module ${ref.spec}: no Cinder mapping`);
      continue;
    }
    const target = rule.to.length ? targetOf(rule) : null;
    if (!target) {
      const list = rule.keep ? res.warnings : res.unsupported;
      const why = rule.to.length
        ? `${ref.spec}: needs ${rule.to.join(" or ")}, which is not installed${rule.note ? ` (${rule.note})` : ""}`
        : `${ref.spec}: ${rule.note ?? "no Cinder replacement"}`;
      finding(list, ref.literal, "module", ref.spec, why);
      // Every binding of an unsupported module is a call site the user has to deal with.
      if (!rule.keep && ts.isImportDeclaration(ref.node) && ref.node.importClause) {
        const ic = ref.node.importClause;
        const locals: [string, string][] = [];
        if (ic.name) locals.push([ic.name.text, "default"]);
        const nb = ic.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) locals.push([nb.name.text, "*"]);
        if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) locals.push([el.name.text, (el.propertyName ?? el.name).text]);
        for (const [local, imported] of locals) reportUsages(res.unsupported, local, ref.spec, imported, `${imported === "*" ? local : imported} from ${ref.spec} is not supported by Cinder`);
      }
      continue;
    }
    const has = (n: string) => target.ex.names.has(n);
    const node = ref.node;

    if (ts.isImportDeclaration(node)) {
      const ic = node.importClause;
      if (!ic) {
        replaceSpecifier(ref, target.spec);
        continue;
      }
      const nb = ic.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        const ns = nb.name.text;
        const used = membersOf(sf, ns);
        const bad = used.filter((m) => !has(m.name));
        if (ic.name && !has("default")) bad.push({ name: "default", node: ic.name });
        if (bad.length) {
          for (const b of bad) finding(res.unsupported, b.node, "member", ref.spec, `${ns}.${b.name}: ${target.spec} has no export ${b.name}`, b.name);
          continue;
        }
        replaceSpecifier(ref, target.spec);
        for (const m of used) {
          const c = CAVEATS[`${ref.spec}:${m.name}`];
          if (c) finding(res.warnings, m.node, "caveat", ref.spec, `${ns}.${m.name}: ${c}`, m.name);
        }
        if (ref.spec === "firebase" || ref.spec === "firebase/compat/app") compatNamespaces.add(ns);
        continue;
      }
      // Default and named imports.
      const defaultOk = !ic.name || has("default");
      const elements = nb && ts.isNamedImports(nb) ? [...nb.elements] : [];
      const good = elements.filter((el) => has((el.propertyName ?? el.name).text));
      const bad = elements.filter((el) => !has((el.propertyName ?? el.name).text));
      if (ic.name && !defaultOk) {
        // `import admin from "firebase-admin"` style with a target that has no default export.
        finding(res.unsupported, ic.name, "name", ref.spec, `default import from ${ref.spec}: ${target.spec} has no default export`, "default");
        reportUsages(res.unsupported, ic.name.text, ref.spec, "default", `${ic.name.text} (default export of ${ref.spec}) is not supported by Cinder`);
      }
      for (const el of bad) {
        const imported = (el.propertyName ?? el.name).text;
        finding(res.unsupported, el, "name", ref.spec, `${imported} from ${ref.spec}: not exported by ${target.spec}`, imported);
        reportUsages(res.unsupported, el.name.text, ref.spec, imported, `${imported} is not supported by Cinder (${target.spec} has no ${imported})`);
      }
      const goodNames = good.map((el) => [(el.propertyName ?? el.name).text, el.name.text] as const);
      if (!bad.length && defaultOk) {
        replaceSpecifier(ref, target.spec);
      } else if (good.length || (ic.name && defaultOk)) {
        // Split: what Cinder has moves, the rest stays on Firebase.
        const typeKw = ic.isTypeOnly ? "type " : "";
        const quote = ref.literal.getText(sf);
        const cinderParts: string[] = [];
        const firebaseParts: string[] = [];
        if (ic.name) (defaultOk ? cinderParts : firebaseParts).push(ic.name.text);
        if (good.length) cinderParts.push(`{ ${good.map((el) => el.getText(sf)).join(", ")} }`);
        if (bad.length) firebaseParts.push(`{ ${bad.map((el) => el.getText(sf)).join(", ")} }`);
        const lines = [`import ${typeKw}${cinderParts.join(", ")} from ${quoteLike(quote, target.spec)};`];
        if (firebaseParts.length) lines.push(`import ${typeKw}${firebaseParts.join(", ")} from ${quote};`);
        const indent = /[ \t]*$/.exec(code.slice(0, node.getStart(sf)).split("\n").pop() ?? "")?.[0] ?? "";
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: lines.join(`\n${indent}`) });
        res.rewrites.push({ file, line: pos(node).line, from: ref.spec, to: target.spec });
        res.cinderModules.add(target.spec);
      } else {
        continue; // nothing Cinder can take: the import stays as it is (already reported)
      }
      for (const [imported, local] of goodNames) {
        caveatsFor(ref.spec, imported, local);
        if (imported === "initializeApp" && (ref.spec === "firebase/app" || ref.spec === "firebase/compat/app")) initializeAppNames.add(local);
      }
      if (ic.name && defaultOk && (ref.spec === "firebase" || ref.spec === "firebase/compat/app")) compatNamespaces.add(ic.name.text);
      continue;
    }

    if (ts.isExportDeclaration(node)) {
      const ec = node.exportClause;
      if (ec && ts.isNamedExports(ec)) {
        const bad = ec.elements.filter((el) => !has((el.propertyName ?? el.name).text));
        if (bad.length) {
          for (const el of bad) {
            const n = (el.propertyName ?? el.name).text;
            finding(res.unsupported, el, "name", ref.spec, `re-export ${n} from ${ref.spec}: not exported by ${target.spec}`, n);
          }
          continue;
        }
      } else if (!ec) {
        finding(res.warnings, node, "dynamic", ref.spec, `export * from ${ref.spec} now re-exports ${target.spec}; names Cinder does not have are no longer exported`);
      }
      replaceSpecifier(ref, target.spec);
      continue;
    }

    // require("..."), import("..."), import x = require("...")
    const p = node.parent;
    if (ts.isCallExpression(node) && p && ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name)) {
      const bad = p.name.elements.filter((el) => {
        const n = el.propertyName ?? el.name;
        return ts.isIdentifier(n) && !has(n.text);
      });
      if (bad.length) {
        for (const el of bad) {
          const n = (el.propertyName ?? el.name) as ts.Identifier;
          finding(res.unsupported, el, "name", ref.spec, `${n.text} from require(${JSON.stringify(ref.spec)}): not exported by ${target.spec}`, n.text);
        }
        continue;
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      finding(res.warnings, node, "dynamic", ref.spec, `dynamic import of ${ref.spec} now loads ${target.spec}; the names it uses are not checked`);
    }
    replaceSpecifier(ref, target.spec);
  }

  // Files converted before: keep adding the URL block to initializeApp calls that have none.
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const s = st.moduleSpecifier.text;
    const nb = st.importClause?.namedBindings;
    if ((s === "@cinderdb/web/app" || s === "@cinderdb/compat/app") && nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) if ((el.propertyName ?? el.name).text === "initializeApp") initializeAppNames.add(el.name.text);
    }
    if (s === "@cinderdb/compat/app" && st.importClause?.name) compatNamespaces.add(st.importClause.name.text);
  }

  if (o.initializeApp !== false && (initializeAppNames.size || compatNamespaces.size)) {
    const block = cinderBlock(o);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const c = n.expression;
        const isInit =
          (ts.isIdentifier(c) && initializeAppNames.has(c.text)) ||
          (ts.isPropertyAccessExpression(c) && c.name.text === "initializeApp" && ts.isIdentifier(c.expression) && compatNamespaces.has(c.expression.text));
        if (isInit) {
          const e = addCinderBlock(sf, code, n, block);
          if (e) {
            edits.push(e);
            res.initializeAppCalls++;
            res.rewrites.push({ file, line: pos(n).line, from: "initializeApp(...)", to: "initializeApp({ ..., cinder: { ... } })" });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  if (!edits.length) return res;
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  let lastStart = Infinity;
  for (const e of edits) {
    if (e.end > lastStart) throw new Error(`${file}: overlapping codemod edits at ${e.start}`);
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }
  res.code = out;
  res.changed = out !== code;
  if (o.positionsIn !== "output") return res;
  // Line and column of every finding in the new text.
  const asc = [...edits].sort((a, b) => a.start - b.start);
  const lineStarts = [0];
  for (let i = 0; i < out.length; i++) if (out.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineCol = (off: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: off - lineStarts[lo] + 1 };
  };
  for (const [f, off] of offsets) {
    let delta = 0;
    let mapped: number | null = null;
    for (const e of asc) {
      if (e.end <= off) delta += e.text.length - (e.end - e.start);
      else if (e.start <= off) {
        // Inside an edited span (a split import): find the name in the replacement text.
        const at = f.name ? e.text.search(new RegExp(`\\b${f.name.replace(/[$]/g, "\\$")}\\b`)) : -1;
        mapped = e.start + delta + (at >= 0 ? at : 0);
        break;
      } else break;
    }
    Object.assign(f, lineCol(mapped ?? off + delta));
  }
  return res;
}

/** The edit that puts the cinder block into the options argument of an initializeApp call, or null if it has one. */
function addCinderBlock(sf: ts.SourceFile, code: string, call: ts.CallExpression, block: string): Edit | null {
  const arg = call.arguments[0];
  if (!arg) {
    // initializeApp() (Firebase Hosting fills in the config): give it one with only the URLs.
    const open = call.arguments.pos;
    return { start: open, end: call.arguments.end, text: `{ ${block} }` };
  }
  if (ts.isObjectLiteralExpression(arg)) {
    const hasCinder = arg.properties.some((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "cinder");
    if (hasCinder) return null;
    if (!arg.properties.length) return { start: arg.getStart(sf), end: arg.getEnd(), text: `{ ${block} }` };
    const last = arg.properties[arg.properties.length - 1];
    const multiline = code.slice(arg.getStart(sf), arg.getEnd()).includes("\n");
    if (multiline) {
      const lineStart = code.lastIndexOf("\n", last.getStart(sf)) + 1;
      const indent = /^[ \t]*/.exec(code.slice(lineStart))?.[0] ?? "  ";
      return { start: last.getEnd(), end: last.getEnd(), text: `,\n${indent}${block}` };
    }
    return { start: last.getEnd(), end: last.getEnd(), text: `, ${block}` };
  }
  return { start: arg.getStart(sf), end: arg.getEnd(), text: `{ ...${arg.getText(sf)}, ${block} }` };
}
