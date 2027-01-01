// Evaluates rules expressions with Firebase's semantics: any error makes the enclosing condition fail, except that
// `&&` / `||` ignore an error on one side when the other side decides the result (false && error == false).

import type { Expr, FunctionDecl } from "./ast";
import { callGlobal, callMethod, callNamespace, NAMESPACES } from "./stdlib";
import {
  RMap,
  RNamespace,
  RPath,
  RSet,
  RBytes,
  RDuration,
  RTimestamp,
  RLatLng,
  RMapDiff,
  RulesEvalError,
  Symbolic,
  type Value,
  checkInt,
  compare,
  equals,
  strictEquals,
  fail,
  isNumber,
  typeName,
} from "./values";

/** Static lexical block: a match block (wildcards, functions) or the service body. */
export interface Block {
  parent: Block | null;
  funcs: Map<string, FunctionDecl>;
}

/** Runtime frame: values of one block (wildcards) or of a function call (params, lets). */
export class Frame {
  private lazy = new Map<string, () => Promise<Value>>();
  private cache = new Map<string, Promise<Value>>();
  constructor(
    readonly block: Block | null,
    readonly parent: Frame | null,
    readonly vars: Map<string, Value> = new Map()
  ) {}
  defineLazy(name: string, f: () => Promise<Value>): void {
    this.lazy.set(name, f);
  }
  hasLocal(name: string): boolean {
    return this.vars.has(name) || this.lazy.has(name);
  }
  async getLocal(name: string): Promise<Value> {
    if (this.vars.has(name)) return this.vars.get(name)!;
    let p = this.cache.get(name);
    if (!p) {
      p = this.lazy.get(name)!();
      this.cache.set(name, p);
    }
    return p;
  }
}

export interface DocAccess {
  /** `get` / `exists` (after=false) and `getAfter` / `existsAfter` (after=true): the resource map, or null. */
  get(path: RPath, after: boolean): Promise<Value>;
}

export interface EvalContext {
  docs: DocAccess;
  /** Names available everywhere (request, resource) plus the root frame. */
  root: Frame;
  /** Service-specific namespaces (`firestore` in storage rules). */
  extraNamespaces?: Map<string, (fn: string, args: Value[], ctx: EvalContext) => Promise<Value>>;
  depth: number;
  steps: number;
}

const MAX_CALL_DEPTH = 20;
const MAX_STEPS = 100_000;

export function truthy(v: Value): boolean {
  return v === true;
}

/** Evaluates `e`; throws RulesEvalError on any rules error. */
export async function evaluate(e: Expr, frame: Frame, ctx: EvalContext): Promise<Value> {
  if (++ctx.steps > MAX_STEPS) fail("expression evaluation limit exceeded");
  switch (e.kind) {
    case "lit":
      switch (e.value.t) {
        case "int":
          return checkInt(e.value.v);
        case "float":
          return e.value.v;
        case "string":
          return e.value.v;
        case "bytes":
          return new RBytes(e.value.v);
        case "bool":
          return e.value.v;
        case "null":
          return null;
      }
      break;
    case "ident":
      return lookup(e.name, frame, ctx);
    case "member": {
      const obj = await evaluate(e.obj, frame, ctx);
      return member(obj, e.name, ctx);
    }
    case "index": {
      const obj = await evaluate(e.obj, frame, ctx);
      const idx = await evaluate(e.index, frame, ctx);
      return index(obj, idx);
    }
    case "slice": {
      const obj = await evaluate(e.obj, frame, ctx);
      const start = e.start ? await evaluate(e.start, frame, ctx) : null;
      const end = e.end ? await evaluate(e.end, frame, ctx) : null;
      return slice(obj, start, end);
    }
    case "call":
      return call(e, frame, ctx);
    case "unary": {
      const v = await evaluate(e.arg, frame, ctx);
      if (e.op === "!") {
        if (typeof v !== "boolean") fail(`'!' needs a bool, got ${typeName(v)}`);
        return !v;
      }
      if (typeof v === "bigint") return checkInt(-v);
      if (typeof v === "number") return -v;
      if (v instanceof RDuration) return new RDuration(-v.ns);
      return fail(`unary '-' needs a number, got ${typeName(v)}`);
    }
    case "binary":
      return binary(e, frame, ctx);
    case "ternary": {
      const t = await evaluate(e.test, frame, ctx);
      if (typeof t !== "boolean") fail(`condition of '?' must be a bool, got ${typeName(t)}`);
      return evaluate(t ? e.then : e.else, frame, ctx);
    }
    case "list": {
      const out: Value[] = [];
      for (const it of e.items) out.push(await evaluate(it, frame, ctx));
      return out;
    }
    case "map": {
      const m = new Map<string, Value>();
      for (const en of e.entries) {
        const k = await evaluate(en.key, frame, ctx);
        if (typeof k !== "string") fail(`map keys must be strings, got ${typeName(k)}`);
        m.set(k as string, await evaluate(en.value, frame, ctx));
      }
      return new RMap(m);
    }
    case "path": {
      const segs: string[] = [];
      for (const s of e.segments) {
        if ("lit" in s) segs.push(s.lit);
        else {
          const v = await evaluate(s.expr, frame, ctx);
          if (typeof v === "string") segs.push(v);
          else if (typeof v === "bigint") segs.push(v.toString());
          else if (v instanceof RPath) segs.push(...v.segs);
          else fail(`cannot use ${typeName(v)} in a path`);
        }
      }
      return new RPath(segs);
    }
    case "is": {
      const v = await evaluate(e.expr, frame, ctx);
      return isType(v, e.type);
    }
  }
  return fail("unknown expression");
}

export function isType(v: Value, type: string): boolean {
  if (v instanceof Symbolic) fail("type of a query-dependent value is unknown");
  const t = typeName(v);
  switch (type) {
    case "number":
      return t === "int" || t === "float";
    case "bool":
    case "int":
    case "float":
    case "string":
    case "list":
    case "map":
    case "timestamp":
    case "duration":
    case "path":
    case "latlng":
    case "bytes":
    case "map_diff":
      return t === type;
    case "set":
      // Firebase answers false for every value, sets included.
      return false;
    case "constraint":
    case "vector":
      return false;
  }
  return fail(`unknown type '${type}'`);
}

async function lookup(name: string, frame: Frame, ctx: EvalContext): Promise<Value> {
  for (let f: Frame | null = frame; f; f = f.parent) if (f.hasLocal(name)) return f.getLocal(name);
  if (ctx.root.hasLocal(name)) return ctx.root.getLocal(name);
  if (NAMESPACES.has(name) || ctx.extraNamespaces?.has(name)) return new RNamespace(name);
  return fail(`unknown variable '${name}'`);
}

export function member(obj: Value, name: string, _ctx?: EvalContext): Value {
  if (obj instanceof RMap) {
    if (!obj.m.has(name)) fail(`property '${name}' is undefined`);
    return obj.m.get(name)!;
  }
  if (obj instanceof RNamespace) fail(`'${obj.name}.${name}' is not a value`);
  return fail(`cannot read property '${name}' of ${typeName(obj)}`);
}

function toIndex(idx: Value, len: number): number {
  if (typeof idx !== "bigint") fail(`index must be an int, got ${typeName(idx)}`);
  const i = idx as bigint;
  if (i < 0n || i >= BigInt(len)) fail(`index ${i} out of range`);
  return Number(i);
}

export function index(obj: Value, idx: Value): Value {
  if (Array.isArray(obj)) return obj[toIndex(idx, obj.length)];
  if (obj instanceof RMap) {
    if (typeof idx !== "string") fail(`map keys must be strings, got ${typeName(idx)}`);
    if (!obj.m.has(idx as string)) fail(`key '${idx}' is undefined`);
    return obj.m.get(idx as string)!;
  }
  // Strings are UTF-16, as in Firebase (an emoji is two characters).
  if (typeof obj === "string") return obj[toIndex(idx, obj.length)];
  if (obj instanceof RPath) return obj.segs[toIndex(idx, obj.segs.length)];
  return fail(`cannot index ${typeName(obj)}`);
}

function sliceBounds(start: Value, end: Value, len: number): [number, number] {
  const s = start === null ? 0n : start;
  const e = end === null ? BigInt(len) : end;
  if (typeof s !== "bigint" || typeof e !== "bigint") fail("slice bounds must be ints");
  const a = s as bigint;
  const b = e as bigint;
  if (a < 0n || b > BigInt(len) || a > b) fail("slice out of range");
  return [Number(a), Number(b)];
}

function slice(obj: Value, start: Value, end: Value): Value {
  if (Array.isArray(obj)) {
    const [a, b] = sliceBounds(start, end, obj.length);
    return obj.slice(a, b);
  }
  if (typeof obj === "string") {
    const [a, b] = sliceBounds(start, end, obj.length);
    return obj.slice(a, b);
  }
  if (obj instanceof RPath) {
    const [a, b] = sliceBounds(start, end, obj.segs.length);
    return new RPath(obj.segs.slice(a, b));
  }
  return fail(`cannot slice ${typeName(obj)}`);
}

async function call(e: Extract<Expr, { kind: "call" }>, frame: Frame, ctx: EvalContext): Promise<Value> {
  const callee = e.callee;
  const args = async () => {
    const out: Value[] = [];
    for (const a of e.args) out.push(await evaluate(a, frame, ctx));
    return out;
  };
  if (callee.kind === "ident") {
    const fn = findFunction(callee.name, frame);
    if (fn) return callUser(fn.decl, fn.frame, await args(), ctx);
    return callGlobal(callee.name, await args(), ctx);
  }
  if (callee.kind === "member") {
    const obj = await evaluate(callee.obj, frame, ctx);
    if (obj instanceof RNamespace) {
      const extra = ctx.extraNamespaces?.get(obj.name);
      if (extra) return extra(callee.name, await args(), ctx);
      return callNamespace(obj.name, callee.name, await args(), ctx);
    }
    return callMethod(obj, callee.name, await args(), ctx);
  }
  return fail("only functions and methods can be called");
}

/** The user function visible from `frame` (lexically), with the frame of the block that declares it. */
function findFunction(name: string, frame: Frame): { decl: FunctionDecl; frame: Frame } | null {
  for (let f: Frame | null = frame; f; f = f.parent) {
    const d = f.block?.funcs.get(name);
    if (d) return { decl: d, frame: f };
  }
  return null;
}

async function callUser(decl: FunctionDecl, defFrame: Frame, args: Value[], ctx: EvalContext): Promise<Value> {
  if (args.length !== decl.params.length) fail(`function ${decl.name} takes ${decl.params.length} arguments, got ${args.length}`);
  if (ctx.depth >= MAX_CALL_DEPTH) fail("maximum function call depth exceeded");
  const vars = new Map<string, Value>();
  decl.params.forEach((p, i) => vars.set(p, args[i]));
  // The body runs in a frame whose parent is the declaring block, so it sees that block's wildcards and functions.
  const f = new Frame(null, defFrame, vars);
  for (const l of decl.lets) {
    const expr = l.expr;
    f.defineLazy(l.name, () => evaluate(expr, f, ctx));
  }
  ctx.depth++;
  try {
    return await evaluate(decl.ret, f, ctx);
  } finally {
    ctx.depth--;
  }
}

async function tryEval(e: Expr, frame: Frame, ctx: EvalContext): Promise<{ ok: true; v: Value } | { ok: false; err: unknown }> {
  try {
    return { ok: true, v: await evaluate(e, frame, ctx) };
  } catch (err) {
    if (err instanceof RulesEvalError) return { ok: false, err };
    throw err;
  }
}

async function binary(e: Extract<Expr, { kind: "binary" }>, frame: Frame, ctx: EvalContext): Promise<Value> {
  if (e.op === "&&" || e.op === "||") {
    const decisive = e.op === "||";
    const l = await tryEval(e.left, frame, ctx);
    if (l.ok && l.v === decisive) return decisive;
    const r = await tryEval(e.right, frame, ctx);
    if (r.ok && r.v === decisive) return decisive;
    if (!l.ok) throw l.err;
    if (typeof l.v !== "boolean") fail(`'${e.op}' needs bools, got ${typeName(l.v)}`);
    if (!r.ok) throw r.err;
    if (typeof r.v !== "boolean") fail(`'${e.op}' needs bools, got ${typeName(r.v)}`);
    return !decisive;
  }
  const a = await evaluate(e.left, frame, ctx);
  const b = await evaluate(e.right, frame, ctx);
  return applyBinary(e.op, a, b);
}

export function applyBinary(op: string, a: Value, b: Value): Value {
  if (a instanceof Symbolic || b instanceof Symbolic) return symbolicBinary(op, a, b);
  switch (op) {
    case "==":
      return equals(a, b);
    case "!=":
      return !equals(a, b);
    case "<":
    case "<=":
    case ">":
    case ">=": {
      const c = compare(a, b);
      if (Number.isNaN(c)) return false;
      return op === "<" ? c < 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : c >= 0;
    }
    case "in":
      return contains(b, a);
    case "+":
      return add(a, b);
    case "-":
      return sub(a, b);
    case "*":
      return mul(a, b);
    case "/":
      return div(a, b);
    case "%":
      return mod(a, b);
  }
  return fail(`unknown operator ${op}`);
}

export function contains(container: Value, v: Value): boolean {
  if (Array.isArray(container)) return container.some((x) => strictEquals(x, v));
  if (container instanceof RSet) return container.has(v);
  if (container instanceof RMap) {
    if (typeof v !== "string") fail(`map keys must be strings, got ${typeName(v)}`);
    return container.m.has(v as string);
  }
  return fail(`'in' needs a list, set or map, got ${typeName(container)}`);
}

function add(a: Value, b: Value): Value {
  if (typeof a === "bigint" && typeof b === "bigint") return checkInt(a + b);
  if (isNumber(a) && isNumber(b)) return Number(a) + Number(b);
  if (typeof a === "string" && typeof b === "string") return a + b;
  if (a instanceof RTimestamp && b instanceof RDuration) return new RTimestamp(a.ns + b.ns);
  if (a instanceof RDuration && b instanceof RTimestamp) return new RTimestamp(a.ns + b.ns);
  if (a instanceof RDuration && b instanceof RDuration) return new RDuration(a.ns + b.ns);
  return fail(`cannot add ${typeName(a)} and ${typeName(b)}`);
}

function sub(a: Value, b: Value): Value {
  if (typeof a === "bigint" && typeof b === "bigint") return checkInt(a - b);
  if (isNumber(a) && isNumber(b)) return Number(a) - Number(b);
  if (a instanceof RTimestamp && b instanceof RDuration) return new RTimestamp(a.ns - b.ns);
  if (a instanceof RTimestamp && b instanceof RTimestamp) return new RDuration(a.ns - b.ns);
  if (a instanceof RDuration && b instanceof RDuration) return new RDuration(a.ns - b.ns);
  return fail(`cannot subtract ${typeName(b)} from ${typeName(a)}`);
}

function mul(a: Value, b: Value): Value {
  if (typeof a === "bigint" && typeof b === "bigint") return checkInt(a * b);
  if (isNumber(a) && isNumber(b)) return Number(a) * Number(b);
  return fail(`cannot multiply ${typeName(a)} and ${typeName(b)}`);
}

function div(a: Value, b: Value): Value {
  if (typeof a === "bigint" && typeof b === "bigint") {
    if (b === 0n) fail("division by zero");
    return checkInt(a / b);
  }
  if (isNumber(a) && isNumber(b)) return Number(a) / Number(b);
  return fail(`cannot divide ${typeName(a)} by ${typeName(b)}`);
}

function mod(a: Value, b: Value): Value {
  if (typeof a === "bigint" && typeof b === "bigint") {
    if (b === 0n) fail("modulo by zero");
    return a % b;
  }
  if (isNumber(a) && isNumber(b)) return Number(a) % Number(b);
  return fail(`cannot take ${typeName(a)} modulo ${typeName(b)}`);
}

// ---------- query-dependent values (list) ----------

function symbolicBinary(op: string, a: Value, b: Value): Value {
  if (op === "in" && b instanceof Symbolic && !(a instanceof Symbolic)) {
    // `x in resource.data.list`: proven by array-contains x.
    if (b.facts.some((f) => f.op === "array-contains" && equals(f.value, a))) return true;
    return fail(`'in' on resource.data.${b.field.join(".")} is not decided by the query`);
  }
  if (op === "in" && a instanceof Symbolic && Array.isArray(b)) {
    // `resource.data.x in [...]` is false when not-in excludes every element.
    const excluded = a.facts.flatMap((f) => (f.op === "not-in" ? f.values : f.op === "!=" ? [f.value] : []));
    if (b.length && b.every((x) => excluded.some((y) => equals(x, y)))) return false;
    return fail(`'in' on resource.data.${a.field.join(".")} is not decided by the query`);
  }
  // Normalise so the symbolic side is on the left.
  if (!(a instanceof Symbolic)) {
    const flipped: Record<string, string> = { "==": "==", "!=": "!=", "<": ">", "<=": ">=", ">": "<", ">=": "<=" };
    if (!flipped[op]) fail("operation on a query-dependent value");
    return symbolicBinary(flipped[op], b, a);
  }
  if (b instanceof Symbolic) fail("comparison of two query-dependent values");
  const s = a as Symbolic;
  if (op === "!=") {
    // Proven when a constraint excludes the value: != / not-in name it, a range leaves it out.
    for (const f of s.facts) {
      if (f.op === "!=" && equals(f.value, b)) return true;
      if (f.op === "not-in" && f.values.some((x) => equals(x, b))) return true;
      if (f.op === "<" || f.op === "<=" || f.op === ">" || f.op === ">=") {
        if (outsideRange(f.op, f.value, b)) return true;
      }
    }
  }
  if (op === "<" || op === "<=" || op === ">" || op === ">=") {
    for (const f of s.facts) {
      if (f.op === "<" || f.op === "<=" || f.op === ">" || f.op === ">=") {
        if (implies(f.op, f.value, op, b)) return true;
      }
    }
  }
  return fail(`'${op}' on resource.data.${s.field.join(".")} is not decided by the query`);
}

/** Firestore range filters only match values of the bound's type, so other types (and null) are outside. */
function outsideRange(fop: string, bound: Value, v: Value): boolean {
  const sameKind = (isNumber(bound) && isNumber(v)) || (typeName(bound) === typeName(v) && v !== null);
  if (!sameKind) return true;
  let c: number;
  try {
    c = compare(v, bound);
  } catch {
    return false;
  }
  if (Number.isNaN(c)) return false;
  if (fop === ">") return c <= 0;
  if (fop === ">=") return c < 0;
  if (fop === "<") return c >= 0;
  return c > 0;
}

/** Does (x fop fv), from the query, imply (x op v), from the rule? Only same-direction bounds prove anything. */
function implies(fop: string, fv: Value, op: string, v: Value): boolean {
  // An int bound in the rule is not proven by a float bound in the query (Firestore does not convert).
  if (typeof v === "bigint" && typeof fv === "number") return false;
  let c: number;
  try {
    c = compare(fv, v);
  } catch {
    return false;
  }
  if (Number.isNaN(c)) return false;
  const lower = (o: string) => o === ">" || o === ">=";
  if (lower(fop) !== lower(op)) return false;
  if (lower(op)) {
    // x > fv (or >=) implies x > v when fv > v, or fv == v and (fop is > or op is >=).
    if (c > 0) return true;
    return c === 0 && (fop === ">" || op === ">=");
  }
  if (c < 0) return true;
  return c === 0 && (fop === "<" || op === "<=");
}

export { RMap, RSet, RPath, RTimestamp, RDuration, RLatLng, RMapDiff, RNamespace };
