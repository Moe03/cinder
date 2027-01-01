// Compile-time checks Firebase runs after parsing. A file that fails one is rejected by Firebase (and by the
// emulator) when it is deployed, so compileRules() rejects it too:
//   - a function defined twice in the same scope,
//   - recursion and call cycles between functions,
//   - a `let` that rebinds a parameter or an earlier `let`,
//   - an invalid regular expression literal passed to matches() or split(),
//   - an int literal out of the 64-bit range,
//   - an empty match body, and more than one recursive wildcard in one match path.
// Unknown functions, variables, arity mismatches and unused declarations are not errors in Firebase.

import type { Expr, FunctionDecl, Match, Pos, RulesFile } from "./ast";
import { RulesSyntaxError } from "./parser";
import { re2 } from "./re2";
import { INT_MAX, INT_MIN } from "./values";

export interface RulesProblem {
  message: string;
  line: number;
  col: number;
}

/** Calls `visit` on every expression node below `e`, `e` included. */
export function walkExpr(e: Expr, visit: (e: Expr) => void): void {
  visit(e);
  switch (e.kind) {
    case "member":
      return walkExpr(e.obj, visit);
    case "index":
      walkExpr(e.obj, visit);
      return walkExpr(e.index, visit);
    case "slice":
      walkExpr(e.obj, visit);
      if (e.start) walkExpr(e.start, visit);
      if (e.end) walkExpr(e.end, visit);
      return;
    case "call":
      walkExpr(e.callee, visit);
      for (const a of e.args) walkExpr(a, visit);
      return;
    case "unary":
      return walkExpr(e.arg, visit);
    case "binary":
      walkExpr(e.left, visit);
      return walkExpr(e.right, visit);
    case "ternary":
      walkExpr(e.test, visit);
      walkExpr(e.then, visit);
      return walkExpr(e.else, visit);
    case "list":
      for (const x of e.items) walkExpr(x, visit);
      return;
    case "map":
      for (const x of e.entries) {
        walkExpr(x.key, visit);
        walkExpr(x.value, visit);
      }
      return;
    case "path":
      for (const s of e.segments) if ("expr" in s) walkExpr(s.expr, visit);
      return;
    case "is":
      return walkExpr(e.expr, visit);
    default:
      return;
  }
}

/** Every expression of a rules file with the scope (chain of function tables) it is evaluated in. */
interface Scope {
  parent: Scope | null;
  funcs: Map<string, FunctionDecl>;
}

/** A rules file that parses but that Firebase would refuse to deploy. Carries every problem found. */
export class RulesCompileError extends RulesSyntaxError {
  constructor(readonly problems: RulesProblem[]) {
    super(problems.map((p, i) => (i ? `${p.line}:${p.col}: ${p.message}` : p.message)).join("\n"), problems[0].line, problems[0].col);
    this.name = "RulesCompileError";
  }
}

const at = (pos: Pos, message: string): RulesProblem => ({ message, line: pos.line, col: pos.col });

export function staticProblems(file: RulesFile): RulesProblem[] {
  const out: RulesProblem[] = [];
  const declScope = new Map<FunctionDecl, Scope>();
  const exprs: Expr[] = [];

  const scopeOf = (body: readonly { kind: string }[], parent: Scope | null): Scope => {
    const funcs = new Map<string, FunctionDecl>();
    for (const x of body) {
      if (x.kind !== "function") continue;
      const f = x as FunctionDecl;
      if (funcs.has(f.name)) out.push(at(f.pos, `Function ${f.name} is already defined.`));
      else funcs.set(f.name, f);
    }
    const scope = { parent, funcs };
    for (const x of body) if (x.kind === "function") declScope.set(x as FunctionDecl, scope);
    return scope;
  };

  const visitFunction = (f: FunctionDecl) => {
    const bound = new Set(f.params);
    for (const l of f.lets) {
      if (bound.has(l.name)) out.push(at(l.pos, `The identifier [${l.name}] is already bound in the current scope.`));
      bound.add(l.name);
      exprs.push(l.expr);
    }
    exprs.push(f.ret);
  };

  const visitMatch = (m: Match, parent: Scope) => {
    if (!m.body.length) out.push(at(m.pos, "The 'match' body must contain at least one declaration."));
    if (m.path.filter((s) => s.kind === "rest").length > 1)
      out.push(at(m.pos, "Invalid glob match expression. Only one glob match is permitted in a match declaration path."));
    const scope = scopeOf(m.body, parent);
    for (const x of m.body) {
      if (x.kind === "function") visitFunction(x);
      else if (x.kind === "allow") {
        if (x.cond) exprs.push(x.cond);
      } else visitMatch(x, scope);
    }
  };

  for (const svc of file.services) {
    const scope = scopeOf(svc.body, null);
    for (const x of svc.body) {
      if (x.kind === "function") visitFunction(x);
      else visitMatch(x, scope);
    }
  }

  // Literals and regexes.
  for (const root of exprs) {
    walkExpr(root, (e) => {
      if (e.kind === "lit" && e.value.t === "int" && (e.value.v > INT_MAX || e.value.v < INT_MIN)) {
        out.push(at(e.pos, `Invalid number literal ${e.value.v}.`));
      }
      if (e.kind === "call" && e.callee.kind === "member" && (e.callee.name === "matches" || e.callee.name === "split")) {
        const arg = e.args[0];
        if (arg?.kind === "lit" && arg.value.t === "string") {
          try {
            re2(arg.value.v, e.callee.name === "matches" ? "whole" : "global");
          } catch {
            out.push(at(arg.pos, `Invalid regular expression pattern. Pattern: ${arg.value.v}.`));
          }
        }
      }
    });
  }

  // Recursion and call cycles: an edge f -> g for every call of a plain name that resolves to a user function.
  const resolve = (scope: Scope | null, name: string): FunctionDecl | null => {
    for (let s = scope; s; s = s.parent) {
      const f = s.funcs.get(name);
      if (f) return f;
    }
    return null;
  };
  const edges = new Map<FunctionDecl, Set<FunctionDecl>>();
  for (const [f, scope] of declScope) {
    const callees = new Set<FunctionDecl>();
    const scan = (e: Expr) =>
      walkExpr(e, (x) => {
        if (x.kind === "call" && x.callee.kind === "ident") {
          const g = resolve(scope, x.callee.name);
          if (g) callees.add(g);
        }
      });
    for (const l of f.lets) scan(l.expr);
    scan(f.ret);
    edges.set(f, callees);
  }
  for (const [f, callees] of edges) if (callees.has(f)) out.push(at(f.pos, "Recursive call is not allowed."));
  // Strongly connected components of size > 1 (Tarjan).
  let index = 0;
  const idx = new Map<FunctionDecl, number>();
  const low = new Map<FunctionDecl, number>();
  const stack: FunctionDecl[] = [];
  const onStack = new Set<FunctionDecl>();
  const strong = (v: FunctionDecl) => {
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (w === v) continue;
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: FunctionDecl[] = [];
      let w: FunctionDecl;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) {
        comp.sort((a, b) => a.pos.offset - b.pos.offset);
        out.push(at(comp[0].pos, `Detected a call cycle between [${comp.map((c) => c.name).join(",")}] functions.`));
      }
    }
  };
  for (const f of edges.keys()) if (!idx.has(f)) strong(f);

  return out.sort((a, b) => a.line - b.line || a.col - b.col);
}
