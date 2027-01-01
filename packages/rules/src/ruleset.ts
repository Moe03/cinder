// Turns a parsed rules file into match nodes and evaluates a request against them with Firebase's semantics:
// every `allow` statement whose match path fits the request and whose method covers it is tried, and the request is
// granted when any of them is true ("any match allows"). Errors only fail the statement they occur in.

import type { Allow, Expr, FunctionDecl, Match, MatchSegment, Method, RulesFile } from "./ast";
import { parseRules } from "./parser";
import { RulesCompileError, staticProblems } from "./static";
import { evaluate, Frame, type Block, type DocAccess, type EvalContext } from "./evaluator";
import { ROpaquePath, RPath, RulesEvalError, type Value, fail } from "./values";

export type ServiceKind = "firestore" | "storage";
export type RequestMethod = "get" | "list" | "create" | "update" | "delete";

export interface MatchNode {
  /** This node's own path segments, relative to its parent. */
  own: MatchSegment[];
  /** Root to here. */
  full: MatchSegment[];
  block: Block;
  parent: MatchNode | null;
  allows: Allow[];
}

export interface CompiledRules {
  file: RulesFile;
  service: ServiceKind;
  version: "1" | "2";
  serviceBlock: Block;
  nodes: MatchNode[];
}

const SERVICE_NAMES: Record<string, ServiceKind> = { "cloud.firestore": "firestore", "firebase.storage": "storage" };

/**
 * Parses and compiles a rules file. Throws RulesSyntaxError for syntax errors and RulesCompileError (a subclass)
 * for files Firebase would refuse to deploy.
 */
export function compileRules(source: string | RulesFile, expect?: ServiceKind): CompiledRules {
  const file = typeof source === "string" ? parseRules(source) : source;
  const problems = staticProblems(file);
  if (problems.length) throw new RulesCompileError(problems);
  const services = file.services.filter((s) => !expect || SERVICE_NAMES[s.name] === expect);
  if (!services.length) throw new Error(expect ? `no 'service ${expect === "firestore" ? "cloud.firestore" : "firebase.storage"}' block` : "no service block");
  if (services.length > 1) throw new Error("more than one service block for the same service");
  const svc = services[0];
  const kind = SERVICE_NAMES[svc.name];
  if (!kind) throw new Error(`unknown service '${svc.name}'`);
  const serviceBlock: Block = { parent: null, funcs: funcs(svc.body) };
  const nodes: MatchNode[] = [];
  const walk = (m: Match, parent: MatchNode | null, parentBlock: Block) => {
    const node: MatchNode = {
      own: m.path,
      full: [...(parent?.full ?? []), ...m.path],
      block: { parent: parentBlock, funcs: funcs(m.body) },
      parent,
      allows: m.body.filter((x): x is Allow => x.kind === "allow"),
    };
    nodes.push(node);
    for (const c of m.body) if (c.kind === "match") walk(c, node, node.block);
  };
  for (const item of svc.body) if (item.kind === "match") walk(item, null, serviceBlock);
  return { file, service: kind, version: file.version, serviceBlock, nodes };
}

function funcs(body: readonly { kind: string }[]): Map<string, FunctionDecl> {
  const m = new Map<string, FunctionDecl>();
  for (const x of body) if (x.kind === "function") m.set((x as FunctionDecl).name, x as FunctionDecl);
  return m;
}

/** A target path segment: a concrete name, one unknown segment (a list's document id) or any number of unknown ones. */
export type TargetSeg = string | typeof ONE | typeof MANY;
export const ONE: unique symbol = Symbol("one unknown segment");
export const MANY: unique symbol = Symbol("any unknown segments");

/** Captured value per pattern segment index: a string, a list of segments, or undefined when it is unknown. */
type Captures = (string | TargetSeg[] | undefined)[];

/** Matches a full pattern against a target; returns the captures or null. */
export function matchPattern(pattern: MatchSegment[], target: TargetSeg[], version: "1" | "2"): Captures | null {
  const caps: Captures = new Array(pattern.length);
  const go = (pi: number, ti: number): boolean => {
    if (pi === pattern.length) return ti === target.length;
    const p = pattern[pi];
    if (p.kind === "rest") {
      // v2: zero or more segments, anywhere; v1: one or more, only at the end.
      if (version === "1" && pi !== pattern.length - 1) return false;
      const min = version === "1" ? 1 : 0;
      for (let end = target.length; end >= ti + min; end--) {
        const span = target.slice(ti, end);
        caps[pi] = span;
        if (go(pi + 1, end)) return true;
      }
      return false;
    }
    if (ti >= target.length) return false;
    const t = target[ti];
    // An unknown run can only be covered by a recursive wildcard.
    if (t === MANY) return false;
    if (p.kind === "lit") {
      if (t !== p.value) return false;
      caps[pi] = p.value;
      return go(pi + 1, ti + 1);
    }
    caps[pi] = t === ONE ? undefined : t;
    return go(pi + 1, ti + 1);
  };
  return go(0, 0) ? caps : null;
}

export interface RequestInput {
  method: RequestMethod;
  /** Full target path from the service root: ["databases", "(default)", "documents", "users", "u1"]. */
  target: TargetSeg[];
  /** Values visible as globals: request, resource. */
  globals: Record<string, Value>;
  docs: DocAccess;
  extraNamespaces?: EvalContext["extraNamespaces"];
  /** Called with each statement's error (for debugging and `cinder-rules explain`). */
  onError?: (stmt: Allow, err: RulesEvalError) => void;
}

const COVERS: Record<Method, RequestMethod[]> = {
  read: ["get", "list"],
  write: ["create", "update", "delete"],
  get: ["get"],
  list: ["list"],
  create: ["create"],
  update: ["update"],
  delete: ["delete"],
};

export function methodCovers(m: Method, r: RequestMethod): boolean {
  return (COVERS[m] ?? []).includes(r);
}

/** The matching allow statements, each with the frame its condition runs in. */
export function matchingStatements(rules: CompiledRules, input: Pick<RequestInput, "method" | "target">, root: Frame): { stmt: Allow; frame: Frame }[] {
  const out: { stmt: Allow; frame: Frame }[] = [];
  for (const node of rules.nodes) {
    const stmts = node.allows.filter((a) => a.methods.some((m) => methodCovers(m, input.method)));
    if (!stmts.length) continue;
    const caps = matchPattern(node.full, input.target, rules.version);
    if (!caps) continue;
    const frame = frameFor(node, caps, root, rules);
    for (const stmt of stmts) out.push({ stmt, frame });
  }
  return out;
}

function frameFor(node: MatchNode, caps: Captures, root: Frame, rules: CompiledRules): Frame {
  const chain: MatchNode[] = [];
  for (let n: MatchNode | null = node; n; n = n.parent) chain.unshift(n);
  let frame = new Frame(rules.serviceBlock, root);
  let offset = 0;
  for (const n of chain) {
    const f = new Frame(n.block, frame);
    n.own.forEach((seg, i) => {
      const c = caps[offset + i];
      if (seg.kind === "var") {
        if (typeof c === "string") f.vars.set(seg.name, c);
        else f.defineLazy(seg.name, async () => fail(`wildcard '${seg.name}' has no value for this request`));
      } else if (seg.kind === "rest") {
        const span = c as TargetSeg[];
        if (span.every((s) => typeof s === "string")) {
          f.vars.set(seg.name, new RPath(span as string[]));
        } else if (rules.version === "2") f.vars.set(seg.name, new ROpaquePath());
        else f.defineLazy(seg.name, async () => fail(`wildcard '${seg.name}' has no value for this request`));
      }
    });
    offset += n.own.length;
    frame = f;
  }
  return frame;
}

export interface Decision {
  allowed: boolean;
  /** Statements that were tried, with their outcome. */
  trace: { stmt: Allow; result: "allow" | "deny" | "error"; error?: string }[];
}

/** Evaluates a request: true when any matching statement is true. */
export async function decide(rules: CompiledRules, input: RequestInput): Promise<Decision> {
  const root = new Frame(null, null);
  for (const [k, v] of Object.entries(input.globals)) root.vars.set(k, v);
  const ctx: EvalContext = { docs: input.docs, root, extraNamespaces: input.extraNamespaces, depth: 0, steps: 0 };
  const trace: Decision["trace"] = [];
  for (const { stmt, frame } of matchingStatements(rules, input, root)) {
    if (!stmt.cond) {
      trace.push({ stmt, result: "allow" });
      return { allowed: true, trace };
    }
    try {
      const v = await evaluate(stmt.cond as Expr, frame, ctx);
      if (v === true) {
        trace.push({ stmt, result: "allow" });
        return { allowed: true, trace };
      }
      trace.push({ stmt, result: "deny", error: v === false ? undefined : "condition is not a bool" });
    } catch (e) {
      if (!(e instanceof RulesEvalError)) throw e;
      input.onError?.(stmt, e);
      trace.push({ stmt, result: "error", error: e.message });
    }
  }
  return { allowed: false, trace };
}
