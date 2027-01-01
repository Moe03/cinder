// `cinder-rules check`: reports what in a rules file cannot run on Cinder, with line and column.
//
// Errors:
//   - syntax errors and the compile errors Firebase itself reports (see static.ts);
//   - calls of functions, namespace members or methods that are neither user functions nor rules builtins (Firebase
//     accepts these at deploy time, but they fail every time they run, and Cinder cannot run them either);
//   - storage rules reading upload fields that are not known when an upload is authorized (md5Hash, crc32c, etag of
//     the new object): such conditions always deny on Cinder (custom `metadata` is passed, so it is fine);
//   - get() / exists() in storage rules, firestore.get() in firestore rules.
// Warnings:
//   - names that are not defined anywhere (they fail at runtime, in Firebase too);
//   - allow statements with unknown method names (Firebase ignores them);
//   - `request.method` in storage rules (it does not exist there).

import type { Expr, FunctionDecl, Match, RulesFile } from "./ast";
import { KNOWN_METHODS, parseRules, RulesSyntaxError } from "./parser";
import { staticProblems, walkExpr } from "./static";

export type Severity = "error" | "warning";

export interface CheckProblem {
  severity: Severity;
  message: string;
  line: number;
  col: number;
}

export interface CheckResult {
  service: "firestore" | "storage" | null;
  version: "1" | "2" | null;
  problems: CheckProblem[];
  /** True when there is no error (warnings allowed). */
  ok: boolean;
}

const GLOBAL_FUNCTIONS = new Set(["get", "getAfter", "exists", "existsAfter", "debug", "int", "float", "string", "bool", "path"]);
const STORAGE_GLOBALS_MISSING = new Set(["get", "getAfter", "exists", "existsAfter"]);
const NAMESPACE_MEMBERS: Record<string, Set<string>> = {
  math: new Set(["abs", "ceil", "floor", "round", "sqrt", "pow", "isNaN"]),
  timestamp: new Set(["value", "date"]),
  duration: new Set(["value", "time", "abs"]),
  hashing: new Set(["crc32", "crc32c", "md5", "sha256"]),
  latlng: new Set(["value"]),
  firestore: new Set(["get", "exists"]),
};
const METHODS = new Set([
  // string
  "size", "lower", "upper", "trim", "matches", "split", "replace", "toUtf8",
  // list / set / map
  "concat", "hasAll", "hasAny", "hasOnly", "join", "removeAll", "toSet", "difference", "intersection", "union",
  "keys", "values", "get", "diff",
  // map diff
  "addedKeys", "affectedKeys", "changedKeys", "removedKeys", "unchangedKeys",
  // timestamp / duration
  "date", "day", "dayOfWeek", "dayOfYear", "hours", "minutes", "month", "nanos", "seconds", "time", "toMillis", "year",
  // bytes / latlng / path
  "toBase64", "toHexString", "latitude", "longitude", "distance", "bind",
]);
const GLOBAL_NAMES = new Set(["request", "resource", "math", "timestamp", "duration", "hashing", "latlng"]);
const STORAGE_UNSUPPORTED_FIELDS = new Set(["md5Hash", "crc32c", "etag"]);

const SERVICES: Record<string, "firestore" | "storage"> = { "cloud.firestore": "firestore", "firebase.storage": "storage" };

/** Checks a rules file. Never throws. */
export function checkRules(source: string): CheckResult {
  let file: RulesFile;
  try {
    file = parseRules(source);
  } catch (e) {
    if (e instanceof RulesSyntaxError) {
      return { service: null, version: null, ok: false, problems: [{ severity: "error", message: e.message.replace(/^\d+:\d+: /, ""), line: e.line, col: e.col }] };
    }
    throw e;
  }
  const problems: CheckProblem[] = staticProblems(file).map((p) => ({ severity: "error" as const, ...p }));
  const kinds = file.services.map((s) => SERVICES[s.name]);
  for (const s of file.services) {
    if (!SERVICES[s.name]) problems.push({ severity: "error", message: `unknown service '${s.name}' (expected cloud.firestore or firebase.storage)`, line: s.pos.line, col: s.pos.col });
  }
  for (const svc of file.services) {
    const kind = SERVICES[svc.name];
    if (!kind) continue;
    const check = (e: Expr, names: Set<string>, funcs: Set<string>) => checkExpr(e, kind, names, funcs, problems);
    const funcScope = (body: readonly { kind: string }[], outer: Set<string>) => {
      const s = new Set(outer);
      for (const x of body) if (x.kind === "function") s.add((x as FunctionDecl).name);
      return s;
    };
    const visitFunction = (f: FunctionDecl, names: Set<string>, funcs: Set<string>) => {
      const local = new Set([...names, ...f.params]);
      for (const l of f.lets) {
        check(l.expr, local, funcs);
        local.add(l.name);
      }
      check(f.ret, local, funcs);
    };
    const visitMatch = (m: Match, names: Set<string>, outerFuncs: Set<string>) => {
      const here = new Set(names);
      for (const seg of m.path) if (seg.kind !== "lit") here.add(seg.name);
      const funcs = funcScope(m.body, outerFuncs);
      for (const x of m.body) {
        if (x.kind === "function") visitFunction(x, here, funcs);
        else if (x.kind === "match") visitMatch(x, here, funcs);
        else {
          for (const meth of x.methods) {
            if (!KNOWN_METHODS.has(meth)) {
              problems.push({ severity: "warning", message: `unknown method '${meth}' is ignored (expected read, write, get, list, create, update or delete)`, line: x.pos.line, col: x.pos.col });
            }
          }
          if (x.cond) check(x.cond, here, funcs);
        }
      }
    };
    const top = funcScope(svc.body, new Set());
    for (const x of svc.body) {
      if (x.kind === "function") visitFunction(x, new Set(), top);
      else visitMatch(x, new Set(), top);
    }
  }
  problems.sort((a, b) => a.line - b.line || a.col - b.col);
  return {
    service: kinds.length === 1 ? (kinds[0] ?? null) : null,
    version: file.version,
    problems,
    ok: !problems.some((p) => p.severity === "error"),
  };
}

function checkExpr(root: Expr, kind: "firestore" | "storage", names: Set<string>, funcs: Set<string>, out: CheckProblem[]): void {
  const at = (e: Expr, severity: Severity, message: string) => out.push({ severity, message, line: e.pos.line, col: e.pos.col });
  const reported = new Set<Expr>();
  walkExpr(root, (e) => {
    if (e.kind === "call") {
      const callee = e.callee;
      reported.add(callee);
      if (callee.kind === "ident") {
        if (funcs.has(callee.name)) return;
        if (kind === "storage" && STORAGE_GLOBALS_MISSING.has(callee.name)) {
          at(e, "error", `${callee.name}() is not available in storage rules; use firestore.${callee.name.replace("After", "")}()`);
        } else if (!GLOBAL_FUNCTIONS.has(callee.name)) at(e, "error", `unknown function '${callee.name}'`);
        return;
      }
      if (callee.kind === "member") {
        if (callee.obj.kind === "ident" && !names.has(callee.obj.name) && (NAMESPACE_MEMBERS[callee.obj.name] || callee.obj.name === "firestore")) {
          reported.add(callee.obj);
          const ns = callee.obj.name;
          if (ns === "firestore" && kind !== "storage") at(e, "error", "firestore.get() / firestore.exists() exist only in storage rules; use get() / exists()");
          else if (!NAMESPACE_MEMBERS[ns].has(callee.name)) at(e, "error", `unknown function '${ns}.${callee.name}'`);
          return;
        }
        if (!METHODS.has(callee.name)) at(e, "error", `unknown method '${callee.name}()'`);
      }
      return;
    }
    if (e.kind === "member" && kind === "storage" && isRequestResource(e.obj)) {
      if (STORAGE_UNSUPPORTED_FIELDS.has(e.name)) {
        at(e, "error", `request.resource.${e.name} is not known when @cinderdb/storage authorizes an upload, so this condition always denies on Cinder`);
      }
    }
    if (e.kind === "member" && kind === "storage" && e.name === "method" && e.obj.kind === "ident" && e.obj.name === "request" && !names.has("request")) {
      at(e, "warning", "request.method does not exist in storage rules (it is an error, as in Firebase)");
    }
    if (e.kind === "ident" && !reported.has(e)) {
      if (names.has(e.name) || GLOBAL_NAMES.has(e.name) || (kind === "storage" && e.name === "firestore")) return;
      at(e, "warning", `'${e.name}' is not defined (using it is an error at runtime, in Firebase too)`);
    }
  });
}

function isRequestResource(e: Expr): boolean {
  return e.kind === "member" && e.name === "resource" && e.obj.kind === "ident" && e.obj.name === "request";
}

/** `file:line:col: severity: message` lines. */
export function formatProblems(fileName: string, result: CheckResult): string {
  return result.problems.map((p) => `${fileName}:${p.line}:${p.col}: ${p.severity}: ${p.message}`).join("\n");
}
