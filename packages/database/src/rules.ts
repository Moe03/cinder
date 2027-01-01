// Realtime Database security rules: the JSON rules document (.read, .write, .validate, .indexOn, $wildcards) and its
// expression language (auth, root, data, newData, now, query, $variables; snapshot and string methods; the JavaScript
// operators). Semantics, as documented by Firebase:
//
// - .read and .write cascade: access at a path is granted when the rule of that path or of any ancestor is true.
//   A deeper rule cannot revoke what a shallower one granted, and a missing rule grants nothing.
// - .validate does not cascade: every node written with non-null data (the written path, its ancestors and the
//   children of the new data) must pass its .validate rule. Deletes are not validated.
// - A named child rule takes precedence over a $wildcard at the same level; the wildcard matches the other keys and
//   binds its variable to the key.
// - Any error while evaluating (a property of null, a type error, an unknown method) makes the rule false.
// - == is ===, != is !== (no type coercion), as in the rules language.

import { RtdbError, childKeys, childOf, contains, getAt, isLeaf, leafValue, parsePath, plainValue, priorityOf, setAt, splitPath, type Value } from "./node";

// ---------------------------------------------------------------- rules document

export interface RuleNode {
  read?: Expr;
  write?: Expr;
  validate?: Expr;
  indexOn: string[];
  children: Map<string, RuleNode>;
  wildcard?: { name: string; node: RuleNode };
}

export interface CompiledRules {
  root: RuleNode;
  /** The text as given (what GET /.settings/rules.json returns). */
  source: string;
}

/** Strips // and /* *\/ comments outside strings (the console accepts them in rules files). */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < text.length && text[j] !== q) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function parseRulesText(text: string): CompiledRules {
  let doc: any;
  try {
    doc = JSON.parse(stripComments(text));
  } catch (e) {
    throw new RtdbError("invalid_rules", `rules are not valid JSON: ${(e as Error).message}`);
  }
  return compileRules(doc, text);
}

export function compileRules(doc: any, source = JSON.stringify(doc)): CompiledRules {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !doc.rules || typeof doc.rules !== "object") {
    throw new RtdbError("invalid_rules", 'rules must be an object with a "rules" key');
  }
  for (const k of Object.keys(doc)) if (k !== "rules") throw new RtdbError("invalid_rules", `unknown top-level key ${JSON.stringify(k)}`);
  return { root: compileNode(doc.rules, "/", new Set()), source };
}

function compileExpr(v: unknown, where: string, vars: Set<string>, allowNewData: boolean): Expr {
  if (typeof v === "boolean") return { t: "lit", v };
  if (typeof v !== "string") throw new RtdbError("invalid_rules", `${where}: a rule must be a boolean or an expression string`);
  let e: Expr;
  try {
    e = parseExpression(v);
  } catch (err) {
    throw new RtdbError("invalid_rules", `${where}: ${(err as Error).message}`);
  }
  checkVars(e, where, vars, allowNewData);
  return e;
}

function checkVars(e: Expr, where: string, vars: Set<string>, allowNewData: boolean): void {
  const walk = (x: Expr): void => {
    switch (x.t) {
      case "id":
        if (x.name.startsWith("$")) {
          if (!vars.has(x.name)) throw new RtdbError("invalid_rules", `${where}: unknown variable ${x.name}`);
        } else if (!["auth", "root", "data", "newData", "now", "query"].includes(x.name)) {
          throw new RtdbError("invalid_rules", `${where}: unknown variable ${x.name}`);
        } else if (x.name === "newData" && !allowNewData) throw new RtdbError("invalid_rules", `${where}: newData is not available in .read rules`);
        return;
      case "member":
        walk(x.obj);
        return;
      case "index":
        walk(x.obj);
        walk(x.key);
        return;
      case "call":
        walk(x.callee);
        x.args.forEach(walk);
        return;
      case "unary":
        walk(x.arg);
        return;
      case "binary":
        walk(x.left);
        walk(x.right);
        return;
      case "cond":
        walk(x.test);
        walk(x.then);
        walk(x.else);
        return;
      case "array":
        x.items.forEach(walk);
        return;
      default:
        return;
    }
  };
  walk(e);
}

function compileNode(o: any, where: string, vars: Set<string>): RuleNode {
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new RtdbError("invalid_rules", `${where}: expected an object of rules`);
  const node: RuleNode = { indexOn: [], children: new Map() };
  for (const [k, v] of Object.entries(o)) {
    if (k === ".read") node.read = compileExpr(v, `${where}.read`, vars, false);
    else if (k === ".write") node.write = compileExpr(v, `${where}.write`, vars, true);
    else if (k === ".validate") node.validate = compileExpr(v, `${where}.validate`, vars, true);
    else if (k === ".indexOn") {
      const list = typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
      if (!list) throw new RtdbError("invalid_rules", `${where}.indexOn must be a string or an array of strings`);
      node.indexOn = list;
    } else if (k.startsWith("$")) {
      if (node.wildcard) throw new RtdbError("invalid_rules", `${where}: only one $wildcard per level (${node.wildcard.name} and ${k})`);
      if (!/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new RtdbError("invalid_rules", `${where}: invalid wildcard name ${k}`);
      if (vars.has(k)) throw new RtdbError("invalid_rules", `${where}: wildcard ${k} is used twice on one path`);
      node.wildcard = { name: k, node: compileNode(v, `${where}${k}/`, new Set([...vars, k])) };
    } else if (k.startsWith(".")) {
      throw new RtdbError("invalid_rules", `${where}: unknown rule ${k}`);
    } else {
      for (const seg of splitPath(k)) if (/[\[\].#$]/.test(seg)) throw new RtdbError("invalid_rules", `${where}: invalid key ${JSON.stringify(k)}`);
      // "a/b": { ... } is the same as "a": { "b": { ... } }.
      const segs = splitPath(k);
      let parent = node;
      for (let i = 0; i < segs.length - 1; i++) {
        let next = parent.children.get(segs[i]);
        if (!next) parent.children.set(segs[i], (next = { indexOn: [], children: new Map() }));
        parent = next;
      }
      const last = segs[segs.length - 1];
      const child = compileNode(v, `${where}${k}/`, vars);
      const existing = parent.children.get(last);
      parent.children.set(last, existing ? mergeNodes(existing, child) : child);
    }
  }
  return node;
}

function mergeNodes(a: RuleNode, b: RuleNode): RuleNode {
  return {
    read: b.read ?? a.read,
    write: b.write ?? a.write,
    validate: b.validate ?? a.validate,
    indexOn: [...a.indexOn, ...b.indexOn],
    children: new Map([...a.children, ...b.children]),
    wildcard: b.wildcard ?? a.wildcard,
  };
}

/** Open rules: everyone reads and writes everything (the emulator's default). */
export const OPEN_RULES_TEXT = '{\n  "rules": {\n    ".read": true,\n    ".write": true\n  }\n}';
/** Locked rules: nothing for end users (a new production database's default). */
export const LOCKED_RULES_TEXT = '{\n  "rules": {\n    ".read": false,\n    ".write": false\n  }\n}';

export interface RuleStep {
  /** Depth: the rule applies to path.slice(0, depth). */
  depth: number;
  node: RuleNode;
  vars: Record<string, string>;
}

/** The rule nodes from the root down `path`, as far as rules exist. */
export function ruleChain(rules: CompiledRules, path: readonly string[]): RuleStep[] {
  const out: RuleStep[] = [{ depth: 0, node: rules.root, vars: {} }];
  let cur = rules.root;
  let vars: Record<string, string> = {};
  for (let i = 0; i < path.length; i++) {
    const k = path[i];
    if (k === ".priority") break;
    const named = cur.children.get(k);
    if (named) cur = named;
    else if (cur.wildcard) {
      vars = { ...vars, [cur.wildcard.name]: k };
      cur = cur.wildcard.node;
    } else break;
    out.push({ depth: i + 1, node: cur, vars });
  }
  return out;
}

/** The rule node for a child key, with its variables. */
function childRule(node: RuleNode, key: string, vars: Record<string, string>): { node: RuleNode; vars: Record<string, string> } | null {
  const named = node.children.get(key);
  if (named) return { node: named, vars };
  if (node.wildcard) return { node: node.wildcard.node, vars: { ...vars, [node.wildcard.name]: key } };
  return null;
}

/** The `.indexOn` entries at `path` (for no_index warnings and REST index checks). */
export function indexesAt(rules: CompiledRules, path: readonly string[]): string[] {
  const chain = ruleChain(rules, path);
  const last = chain[chain.length - 1];
  return last.depth === path.length ? last.node.indexOn : [];
}

// ---------------------------------------------------------------- evaluation

/** Reads stored data during rule evaluation (memoized by the caller). */
export interface DataSource {
  /** The value at a path before the operation. */
  old(path: readonly string[]): Promise<Value>;
  /** The value at a path after the operation (writes only). */
  next?(path: readonly string[]): Promise<Value>;
}

export interface RuleAuth {
  uid: string;
  provider: string;
  token: Record<string, unknown>;
}

export interface EvalContext {
  auth: RuleAuth | null;
  now: number;
  source: DataSource;
  query?: Record<string, unknown>;
}

class Snapshot {
  constructor(
    readonly ctx: EvalContext,
    readonly path: readonly string[],
    readonly isNew: boolean
  ) {}
  value(): Promise<Value> {
    if (this.isNew) {
      if (!this.ctx.source.next) throw new Error("newData is not available");
      return this.ctx.source.next(this.path);
    }
    return this.ctx.source.old(this.path);
  }
}

class RuleRegex {
  constructor(readonly re: RegExp) {}
}

async function snapshotMethod(s: Snapshot, name: string, args: unknown[]): Promise<unknown> {
  switch (name) {
    case "val":
      return plainValue(await s.value());
    case "child": {
      const p = args[0];
      if (typeof p !== "string") throw new Error("child() needs a string path");
      return new Snapshot(s.ctx, [...s.path, ...parsePath(p, "child path")], s.isNew);
    }
    case "parent":
      if (!s.path.length) throw new Error("the root has no parent");
      return new Snapshot(s.ctx, s.path.slice(0, -1), s.isNew);
    case "hasChild": {
      const p = args[0];
      if (typeof p !== "string") throw new Error("hasChild() needs a string path");
      return getAt(await s.value(), parsePath(p, "child path")) !== null;
    }
    case "hasChildren": {
      const v = await s.value();
      if (args.length === 0) return childKeys(v).length > 0;
      const list = args[0];
      if (!Array.isArray(list)) throw new Error("hasChildren() takes an array of keys");
      return list.every((k) => typeof k === "string" && getAt(v, parsePath(k, "child path")) !== null);
    }
    case "exists":
      return (await s.value()) !== null;
    case "getPriority":
      return priorityOf(await s.value());
    case "isNumber": {
      const v = await s.value();
      return isLeaf(v) && typeof leafValue(v) === "number";
    }
    case "isString": {
      const v = await s.value();
      return isLeaf(v) && typeof leafValue(v) === "string";
    }
    case "isBoolean": {
      const v = await s.value();
      return isLeaf(v) && typeof leafValue(v) === "boolean";
    }
  }
  throw new Error(`unknown snapshot method ${name}`);
}

function stringMethod(s: string, name: string, args: unknown[]): unknown {
  const str = (i: number) => {
    if (typeof args[i] !== "string") throw new Error(`${name}() needs a string argument`);
    return args[i] as string;
  };
  switch (name) {
    case "contains":
      return s.includes(str(0));
    case "beginsWith":
      return s.startsWith(str(0));
    case "endsWith":
      return s.endsWith(str(0));
    case "replace":
      return s.split(str(0)).join(str(1));
    case "toLowerCase":
      return s.toLowerCase();
    case "toUpperCase":
      return s.toUpperCase();
    case "matches": {
      const r = args[0];
      if (!(r instanceof RuleRegex)) throw new Error("matches() needs a regular expression literal");
      return r.re.test(s);
    }
  }
  throw new Error(`unknown string method ${name}`);
}

type Bound = { kind: "method"; self: unknown; name: string };

async function evalExpr(e: Expr, ctx: EvalContext, scope: Scope): Promise<unknown> {
  switch (e.t) {
    case "lit":
      return e.v;
    case "regex":
      return new RuleRegex(e.re);
    case "array":
      return Promise.all(e.items.map((x) => evalExpr(x, ctx, scope)));
    case "id":
      return scope.lookup(e.name);
    case "member": {
      const obj = await evalExpr(e.obj, ctx, scope);
      return member(obj, e.name);
    }
    case "index": {
      const obj = await evalExpr(e.obj, ctx, scope);
      const key = await evalExpr(e.key, ctx, scope);
      if (typeof key !== "string" && typeof key !== "number") throw new Error("invalid index");
      return member(obj, String(key));
    }
    case "call": {
      const callee = await evalExpr(e.callee, ctx, scope);
      if (!callee || typeof callee !== "object" || (callee as any).kind !== "method") throw new Error("not a function");
      const args = await Promise.all(e.args.map((x) => evalExpr(x, ctx, scope)));
      const m = callee as Bound;
      if (m.self instanceof Snapshot) return snapshotMethod(m.self, m.name, args);
      if (typeof m.self === "string") return stringMethod(m.self, m.name, args);
      throw new Error("not a function");
    }
    case "unary": {
      const v = await evalExpr(e.arg, ctx, scope);
      if (e.op === "!") {
        if (typeof v !== "boolean") throw new Error("! needs a boolean");
        return !v;
      }
      if (typeof v !== "number") throw new Error("unary - needs a number");
      return -v;
    }
    case "cond": {
      const t = await evalExpr(e.test, ctx, scope);
      if (typeof t !== "boolean") throw new Error("condition must be a boolean");
      return evalExpr(t ? e.then : e.else, ctx, scope);
    }
    case "binary": {
      if (e.op === "&&" || e.op === "||") {
        const l = await evalExpr(e.left, ctx, scope);
        if (typeof l !== "boolean") throw new Error(`${e.op} needs booleans`);
        if (e.op === "&&" ? !l : l) return l;
        const r = await evalExpr(e.right, ctx, scope);
        if (typeof r !== "boolean") throw new Error(`${e.op} needs booleans`);
        return r;
      }
      const l = await evalExpr(e.left, ctx, scope);
      const r = await evalExpr(e.right, ctx, scope);
      switch (e.op) {
        case "==":
        case "===":
          return strictEq(l, r);
        case "!=":
        case "!==":
          return !strictEq(l, r);
        case "+":
          if (typeof l === "number" && typeof r === "number") return l + r;
          if (typeof l === "string" || typeof r === "string") {
            if (!isPrim(l) || !isPrim(r)) throw new Error("+ needs strings or numbers");
            return String(l) + String(r);
          }
          throw new Error("+ needs strings or numbers");
        case "-":
        case "*":
        case "/":
        case "%": {
          if (typeof l !== "number" || typeof r !== "number") throw new Error(`${e.op} needs numbers`);
          if (e.op === "-") return l - r;
          if (e.op === "*") return l * r;
          if (e.op === "/") return l / r;
          return l % r;
        }
        case "<":
        case "<=":
        case ">":
        case ">=": {
          if (!((typeof l === "number" && typeof r === "number") || (typeof l === "string" && typeof r === "string"))) throw new Error(`${e.op} needs two numbers or two strings`);
          const a = l as number | string;
          const b = r as number | string;
          return e.op === "<" ? a < b : e.op === "<=" ? a <= b : e.op === ">" ? a > b : a >= b;
        }
      }
    }
  }
  throw new Error("invalid expression");
}

const isPrim = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null;

function strictEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return false;
}

function member(obj: unknown, name: string): unknown {
  if (obj instanceof Snapshot) {
    return { kind: "method", self: obj, name } satisfies Bound;
  }
  if (typeof obj === "string") {
    if (name === "length") return obj.length;
    return { kind: "method", self: obj, name } satisfies Bound;
  }
  if (obj === null || obj === undefined) throw new Error(`cannot read ${name} of null`);
  if (typeof obj === "object" && !Array.isArray(obj)) {
    const v = (obj as Record<string, unknown>)[name];
    return v === undefined ? null : v;
  }
  throw new Error(`cannot read ${name}`);
}

class Scope {
  constructor(
    private readonly ctx: EvalContext,
    private readonly path: readonly string[],
    private readonly vars: Record<string, string>
  ) {}
  lookup(name: string): unknown {
    switch (name) {
      case "auth":
        return this.ctx.auth;
      case "now":
        return this.ctx.now;
      case "root":
        return new Snapshot(this.ctx, [], false);
      case "data":
        return new Snapshot(this.ctx, this.path, false);
      case "newData":
        return new Snapshot(this.ctx, this.path, true);
      case "query":
        return this.ctx.query ?? null;
    }
    if (name in this.vars) return this.vars[name];
    throw new Error(`unknown variable ${name}`);
  }
}

/** Evaluates one rule expression; errors and non-boolean results are false. */
export async function evalRule(e: Expr, ctx: EvalContext, path: readonly string[], vars: Record<string, string>): Promise<boolean> {
  try {
    const v = await evalExpr(e, ctx, new Scope(ctx, path, vars));
    return v === true;
  } catch {
    return false;
  }
}

/** .read at `path` (cascading from the root). */
export async function canRead(rules: CompiledRules, path: readonly string[], ctx: EvalContext): Promise<boolean> {
  for (const s of ruleChain(rules, path)) {
    if (s.node.read && (await evalRule(s.node.read, ctx, path.slice(0, s.depth), s.vars))) return true;
  }
  return false;
}

/** .write at `path` (cascading from the root). */
export async function canWrite(rules: CompiledRules, path: readonly string[], ctx: EvalContext): Promise<boolean> {
  const p = path.length && path[path.length - 1] === ".priority" ? path.slice(0, -1) : path;
  for (const s of ruleChain(rules, p)) {
    if (s.node.write && (await evalRule(s.node.write, ctx, p.slice(0, s.depth), s.vars))) return true;
  }
  return false;
}

/**
 * .validate for a write that changed the nodes at `paths`: their ancestors, themselves and every child of their new
 * data that has a rule. Nodes whose new data is null are not validated.
 */
export async function validates(rules: CompiledRules, paths: ReadonlyArray<readonly string[]>, ctx: EvalContext): Promise<boolean> {
  if (!ctx.source.next) throw new Error("validates() needs new data");
  const next = ctx.source.next.bind(ctx.source);
  const seen = new Set<string>();
  const check = async (node: RuleNode, p: readonly string[], vars: Record<string, string>): Promise<boolean> => {
    const key = p.join("/");
    if (seen.has(key)) return true;
    seen.add(key);
    if (!node.validate) return true;
    if ((await next(p)) === null) return true;
    return evalRule(node.validate, ctx, p, vars);
  };
  const descend = async (node: RuleNode, p: readonly string[], vars: Record<string, string>, v: Value): Promise<boolean> => {
    if (!(await check(node, p, vars))) return false;
    if (v === null || isLeaf(v)) return true;
    if (!node.children.size && !node.wildcard) return true;
    for (const k of childKeys(v)) {
      const cr = childRule(node, k, vars);
      if (cr && !(await descend(cr.node, [...p, k], cr.vars, childOf(v, k)))) return false;
    }
    return true;
  };
  for (const raw of paths) {
    const path = raw.length && raw[raw.length - 1] === ".priority" ? raw.slice(0, -1) : raw;
    const chain = ruleChain(rules, path);
    for (const s of chain) {
      if (s.depth < path.length && !(await check(s.node, path.slice(0, s.depth), s.vars))) return false;
    }
    const last = chain[chain.length - 1];
    if (last.depth === path.length && !(await descend(last.node, path, last.vars, await next(path)))) return false;
  }
  return true;
}

/** A DataSource over a reader of stored values and a list of pending writes (applied in order). */
export function writeSource(read: (path: readonly string[]) => Promise<Value>, writes: ReadonlyArray<{ path: readonly string[]; value: Value }>): DataSource {
  const oldCache = new Map<string, Promise<Value>>();
  const old = (path: readonly string[]): Promise<Value> => {
    const k = path.join("/");
    let v = oldCache.get(k);
    if (!v) {
      // Reuse a cached ancestor read when there is one.
      for (let i = path.length - 1; i >= 0 && !v; i--) {
        const anc = oldCache.get(path.slice(0, i).join("/"));
        if (anc) v = anc.then((a) => getAt(a, path.slice(i)));
      }
      oldCache.set(k, (v ??= read(path)));
    }
    return v;
  };
  return {
    old,
    async next(path) {
      let last = -1;
      for (let i = 0; i < writes.length; i++) if (contains(writes[i].path, path)) last = i;
      let cur: Value;
      let from: number;
      if (last >= 0) {
        cur = getAt(writes[last].value, path.slice(writes[last].path.length));
        from = last + 1;
      } else {
        cur = await old(path);
        from = 0;
      }
      for (let i = from; i < writes.length; i++) {
        const w = writes[i];
        if (contains(path, w.path) && w.path.length > path.length) cur = setAt(cur, w.path.slice(path.length), w.value);
      }
      return cur;
    },
  };
}

// ---------------------------------------------------------------- expression parser

export type Expr =
  | { t: "lit"; v: string | number | boolean | null }
  | { t: "regex"; re: RegExp }
  | { t: "id"; name: string }
  | { t: "member"; obj: Expr; name: string }
  | { t: "index"; obj: Expr; key: Expr }
  | { t: "call"; callee: Expr; args: Expr[] }
  | { t: "unary"; op: "!" | "-"; arg: Expr }
  | { t: "binary"; op: string; left: Expr; right: Expr }
  | { t: "cond"; test: Expr; then: Expr; else: Expr }
  | { t: "array"; items: Expr[] };

type Tok = { k: "num"; v: number } | { k: "str"; v: string } | { k: "id"; v: string } | { k: "op"; v: string } | { k: "re"; v: RegExp } | { k: "eof" };

const OPS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "<", ">", "+", "-", "*", "/", "%", "!", "?", ":", "(", ")", "[", "]", ".", ","];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const regexAllowed = () => {
    const p = out[out.length - 1];
    return !p || (p.k === "op" && p.v !== ")" && p.v !== "]");
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(src.slice(i))!;
      out.push({ k: "num", v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") {
          const n = src[j + 1];
          s += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new Error("unterminated string");
      out.push({ k: "str", v: s });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      out.push({ k: "id", v: m[0] });
      i += m[0].length;
      continue;
    }
    if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let body = "";
      while (j < src.length && src[j] !== "/") {
        if (src[j] === "\\") {
          body += src[j] + (src[j + 1] ?? "");
          j += 2;
        } else body += src[j++];
      }
      if (j >= src.length) throw new Error("unterminated regular expression");
      j++;
      const fm = /^[a-z]*/.exec(src.slice(j))!;
      const flags = fm[0];
      if (/[^i]/.test(flags)) throw new Error(`unsupported regular expression flags ${flags}`);
      out.push({ k: "re", v: new RegExp(body, flags) });
      i = j + flags.length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new Error(`unexpected character ${JSON.stringify(c)}`);
    out.push({ k: "op", v: op });
    i += op.length;
  }
  out.push({ k: "eof" });
  return out;
}

const BIN_PREC: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "===": 3,
  "!==": 3,
  "<": 4,
  "<=": 4,
  ">": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};

export function parseExpression(src: string): Expr {
  const toks = tokenize(src);
  let pos = 0;
  const peek = () => toks[pos];
  const isOp = (v: string) => {
    const t = toks[pos];
    return t.k === "op" && t.v === v;
  };
  const expect = (v: string) => {
    if (!isOp(v)) throw new Error(`expected ${v}`);
    pos++;
  };
  const primary = (): Expr => {
    const t = toks[pos++];
    switch (t.k) {
      case "num":
        return { t: "lit", v: t.v };
      case "str":
        return { t: "lit", v: t.v };
      case "re":
        return { t: "regex", re: t.v };
      case "id":
        if (t.v === "true") return { t: "lit", v: true };
        if (t.v === "false") return { t: "lit", v: false };
        if (t.v === "null") return { t: "lit", v: null };
        return { t: "id", name: t.v };
      case "op":
        if (t.v === "(") {
          const e = ternary();
          expect(")");
          return e;
        }
        if (t.v === "[") {
          const items: Expr[] = [];
          if (!isOp("]")) {
            do items.push(ternary());
            while (isOp(",") && ++pos);
          }
          expect("]");
          return { t: "array", items };
        }
    }
    throw new Error("unexpected token");
  };
  const postfix = (): Expr => {
    let e = primary();
    for (;;) {
      if (isOp(".")) {
        pos++;
        const t = toks[pos++];
        if (t.k !== "id") throw new Error("expected a property name");
        e = { t: "member", obj: e, name: t.v };
      } else if (isOp("[")) {
        pos++;
        const key = ternary();
        expect("]");
        e = { t: "index", obj: e, key };
      } else if (isOp("(")) {
        pos++;
        const args: Expr[] = [];
        if (!isOp(")")) {
          do args.push(ternary());
          while (isOp(",") && ++pos);
        }
        expect(")");
        e = { t: "call", callee: e, args };
      } else return e;
    }
  };
  const unary = (): Expr => {
    if (isOp("!")) {
      pos++;
      return { t: "unary", op: "!", arg: unary() };
    }
    if (isOp("-")) {
      pos++;
      return { t: "unary", op: "-", arg: unary() };
    }
    return postfix();
  };
  const binary = (minPrec: number): Expr => {
    let left = unary();
    for (;;) {
      const t = peek();
      if (t.k !== "op" || !(t.v in BIN_PREC) || BIN_PREC[t.v] < minPrec) return left;
      pos++;
      const right = binary(BIN_PREC[t.v] + 1);
      left = { t: "binary", op: t.v, left, right };
    }
  };
  const ternary = (): Expr => {
    const test = binary(1);
    if (isOp("?")) {
      pos++;
      const then = ternary();
      expect(":");
      const els = ternary();
      return { t: "cond", test, then, else: els };
    }
    return test;
  };
  const e = ternary();
  if (peek().k !== "eof") throw new Error("unexpected input after the expression");
  return e;
}
