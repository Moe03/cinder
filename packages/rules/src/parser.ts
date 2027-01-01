// Hand-written parser for firestore.rules / storage.rules (rules_version 1 and 2).
//
// The scanner runs on demand because the language is context sensitive: `/` starts a path literal when a path
// segment follows it directly (`/users/$(uid)`, and also `1/0`, as in Firebase), and is division otherwise.

import type { Allow, BinaryOp, Expr, FunctionDecl, LitValue, Match, MatchSegment, Method, PathSegment, Pos, RulesFile, Service } from "./ast";

export class RulesSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly col: number
  ) {
    super(`${line}:${col}: ${message}`);
    this.name = "RulesSyntaxError";
  }
}

type Tok =
  | { t: "ident"; v: string; pos: Pos; end: number }
  | { t: "int"; v: bigint; pos: Pos; end: number }
  | { t: "float"; v: number; pos: Pos; end: number }
  | { t: "string"; v: string; pos: Pos; end: number }
  | { t: "bytes"; v: Uint8Array; pos: Pos; end: number }
  | { t: "punct"; v: string; pos: Pos; end: number }
  | { t: "path"; pos: Pos; end: number }
  | { t: "eof"; pos: Pos; end: number };

export const KNOWN_METHODS: ReadonlySet<string> = new Set<Method>(["read", "write", "get", "list", "create", "update", "delete"]);
const PUNCT = ["&&", "||", "==", "!=", "<=", ">=", "++", "--", "<", ">", "!", "+", "-", "*", "/", "%", "?", ":", ".", ",", ";", "(", ")", "[", "]", "{", "}", "="];
const RESERVED = new Set(["true", "false", "null", "in", "is", "if", "let", "return", "function", "match", "allow", "service"]);

const TYPES = new Set(["bool", "bytes", "constraint", "duration", "float", "int", "latlng", "list", "vector", "set", "number", "map", "string", "timestamp", "path", "map_diff"]);
const isIdStart = (c: string) => /[A-Za-z_]/.test(c);
const isIdChar = (c: string) => /[A-Za-z0-9_]/.test(c);
const isDigit = (c: string) => c >= "0" && c <= "9";
/** Characters a literal path segment may hold (besides balanced parentheses). */
const isSegChar = (c: string) => /[A-Za-z0-9_\-.~%@]/.test(c);

export function parseRules(source: string): RulesFile {
  return new Parser(source).file();
}

/** Parses a single expression (used by tests and by `cinder-rules eval`). */
export function parseExpression(source: string): Expr {
  const p = new Parser(source);
  const e = p.expr();
  p.expectEof();
  return e;
}

class Parser {
  private i = 0;
  private lineStarts: number[] = [0];

  constructor(private src: string) {
    for (let k = 0; k < src.length; k++) if (src[k] === "\n") this.lineStarts.push(k + 1);
  }

  // ---------- scanning ----------

  pos(offset = this.i): Pos {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, col: offset - this.lineStarts[lo] + 1, offset };
  }

  fail(msg: string, offset = this.i): never {
    const p = this.pos(offset);
    throw new RulesSyntaxError(msg, p.line, p.col);
  }

  private skipWs(): void {
    const s = this.src;
    for (;;) {
      const c = s[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") this.i++;
      else if (c === "/" && s[this.i + 1] === "/") {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (c === "/" && s[this.i + 1] === "*") {
        const end = s.indexOf("*/", this.i + 2);
        if (end < 0) this.fail("unterminated comment");
        this.i = end + 2;
      } else return;
    }
  }

  /** The next token, without consuming it. */
  private peek(): Tok {
    const save = this.i;
    const t = this.scan();
    this.i = save;
    return t;
  }

  private next(): Tok {
    return this.scan();
  }

  private scan(): Tok {
    this.skipWs();
    const s = this.src;
    const start = this.i;
    const pos = this.pos(start);
    if (start >= s.length) return { t: "eof", pos, end: start };
    const c = s[start];
    if (c === "/" && start + 1 < s.length && (isSegChar(s[start + 1]) || s[start + 1] === "$" || s[start + 1] === "(")) {
      return { t: "path", pos, end: start };
    }
    if ((c === "b" || c === "B") && (s[start + 1] === "'" || s[start + 1] === '"')) {
      this.i = start + 1;
      const str = this.readString();
      return { t: "bytes", v: new TextEncoder().encode(str), pos, end: this.i };
    }
    if (isIdStart(c)) {
      let j = start + 1;
      while (j < s.length && isIdChar(s[j])) j++;
      this.i = j;
      return { t: "ident", v: s.slice(start, j), pos, end: j };
    }
    if (isDigit(c) || (c === "." && isDigit(s[start + 1] ?? ""))) return this.readNumber(pos);
    if (c === "'" || c === '"') {
      const v = this.readString();
      return { t: "string", v, pos, end: this.i };
    }
    for (const p of PUNCT) {
      if (s.startsWith(p, start)) {
        this.i = start + p.length;
        return { t: "punct", v: p, pos, end: this.i };
      }
    }
    this.fail(`unexpected character '${c}'`, start);
  }

  private readNumber(pos: Pos): Tok {
    const s = this.src;
    let j = this.i;
    while (j < s.length && isDigit(s[j])) j++;
    // Like Firebase: no leading zeros (`010` is an error, not octal), and `1.` is a float, so `1.size()` is an error.
    if (s[this.i] === "0" && j - this.i > 1) this.fail(`unexpected '${s.slice(this.i + 1, j)}'`, this.i + 1);
    let isFloat = false;
    if (s[j] === ".") {
      isFloat = true;
      j++;
      while (j < s.length && isDigit(s[j])) j++;
    }
    const text = s.slice(this.i, j);
    if (j < s.length && isIdChar(s[j])) this.fail(`unexpected '${s.slice(j).match(/^[A-Za-z0-9_]+/)![0]}'`, j);
    this.i = j;
    if (isFloat) return { t: "float", v: Number(text), pos, end: j };
    return { t: "int", v: BigInt(text), pos, end: j };
  }

  private readString(): string {
    const s = this.src;
    const q = s[this.i];
    const startOff = this.i;
    let j = this.i + 1;
    let out = "";
    for (;;) {
      if (j >= s.length || s[j] === "\n") this.fail("unterminated string", startOff);
      const c = s[j];
      if (c === q) {
        j++;
        break;
      }
      if (c === "\\") {
        const e = s[j + 1];
        j += 2;
        switch (e) {
          case "n":
            out += "\n";
            break;
          case "t":
            out += "\t";
            break;
          case "r":
            out += "\r";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "v":
            out += "\v";
            break;
          case "a":
            out += "\x07";
            break;
          case "0":
          case "1":
          case "2":
          case "3":
          case "4":
          case "5":
          case "6":
          case "7": {
            let k = j - 1;
            let digits = "";
            while (digits.length < 3 && /[0-7]/.test(s[k] ?? "")) digits += s[k++];
            out += String.fromCharCode(parseInt(digits, 8));
            j = k;
            break;
          }
          case "x":
          case "u": {
            const n = e === "x" ? 2 : 4;
            const hex = s.slice(j, j + n);
            if (hex.length !== n || !/^[0-9a-fA-F]+$/.test(hex)) this.fail("bad escape sequence", j - 2);
            out += String.fromCodePoint(parseInt(hex, 16));
            j += n;
            break;
          }
          case "\\":
          case "'":
          case '"':
          case "`":
          case "?":
          case "/":
            out += e;
            break;
          default:
            this.fail(`bad escape sequence \\${e ?? ""}`, j - 2);
        }
        continue;
      }
      out += c;
      j++;
    }
    this.i = j;
    return out;
  }

  private isPunct(v: string): boolean {
    const t = this.peek();
    return t.t === "punct" && t.v === v;
  }

  private isIdent(v?: string): boolean {
    const t = this.peek();
    return t.t === "ident" && (v === undefined || t.v === v);
  }

  private eat(v: string): boolean {
    if (this.isPunct(v)) {
      this.next();
      return true;
    }
    return false;
  }

  private expect(v: string): Tok {
    const t = this.next();
    if (t.t !== "punct" || t.v !== v) this.fail(`expected '${v}' but found ${describe(t)}`, t.pos.offset);
    return t;
  }

  private expectIdent(what = "identifier"): { v: string; pos: Pos } {
    const t = this.next();
    if (t.t !== "ident") this.fail(`expected ${what} but found ${describe(t)}`, t.pos.offset);
    return { v: t.v, pos: t.pos };
  }

  /** A name the file declares (function, parameter, variable): reserved words are not allowed. */
  private declName(what: string): { v: string; pos: Pos } {
    const t = this.peek();
    if (t.t === "ident" && RESERVED.has(t.v)) this.fail(`unexpected '${t.v}'`, t.pos.offset);
    return this.expectIdent(what);
  }

  expectEof(): void {
    const t = this.peek();
    if (t.t !== "eof") this.fail(`unexpected ${describe(t)}`, t.pos.offset);
  }

  // ---------- file structure ----------

  file(): RulesFile {
    let version: "1" | "2" = "1";
    const services: Service[] = [];
    if (this.isIdent("rules_version")) {
      this.next();
      this.expect("=");
      const t = this.next();
      if (t.t !== "string") this.fail("rules_version must be a string", t.pos.offset);
      if (t.v !== "1" && t.v !== "2") this.fail(`unsupported rules_version '${t.v}'`, t.pos.offset);
      version = t.v;
      this.eat(";");
    }
    while (this.peek().t !== "eof") {
      const t = this.peek();
      if (t.t === "ident" && t.v === "service") services.push(this.service());
      else this.fail(`expected 'service' but found ${describe(t)}`, t.pos.offset);
    }
    return { version, services };
  }

  private service(): Service {
    const kw = this.next();
    let name = this.expectIdent("service name").v;
    while (this.eat(".")) name += "." + this.expectIdent("service name").v;
    this.expect("{");
    const body: Service["body"] = [];
    while (!this.eat("}")) {
      const t = this.peek();
      if (t.t === "ident" && t.v === "match") body.push(this.match());
      else if (t.t === "ident" && t.v === "function") body.push(this.func());
      else if (t.t === "eof") this.fail("missing '}' at end of service");
      else this.fail(`expected 'match' or 'function' but found ${describe(t)}`, t.pos.offset);
    }
    return { name, body, pos: kw.pos };
  }

  private match(): Match {
    const kw = this.next();
    this.skipWs();
    const path = this.matchPath();
    this.expect("{");
    const body: Match["body"] = [];
    while (!this.eat("}")) {
      const t = this.peek();
      if (t.t === "ident" && t.v === "match") body.push(this.match());
      else if (t.t === "ident" && t.v === "function") body.push(this.func());
      else if (t.t === "ident" && t.v === "allow") body.push(this.allow());
      else if (t.t === "eof") this.fail("missing '}' at end of match block");
      else this.fail(`expected 'match', 'allow' or 'function' but found ${describe(t)}`, t.pos.offset);
    }
    return { kind: "match", path, body, pos: kw.pos };
  }

  private matchPath(): MatchSegment[] {
    const s = this.src;
    const segs: MatchSegment[] = [];
    if (s[this.i] !== "/") this.fail("a match path must start with '/'");
    while (s[this.i] === "/") {
      this.i++;
      if (s[this.i] === "{") {
        const close = s.indexOf("}", this.i);
        if (close < 0) this.fail("unterminated wildcard");
        const inner = s.slice(this.i + 1, close);
        // `{name}` is one segment, `{name=**}` any number; Firebase also accepts `{name=*}` (one segment).
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*(\*\*?)\s*)?$/.exec(inner);
        if (!m || RESERVED.has(m[1])) this.fail(`bad wildcard '{${inner}}'`);
        segs.push(m[2] === "**" ? { kind: "rest", name: m[1] } : { kind: "var", name: m[1] });
        this.i = close + 1;
      } else {
        const start = this.i;
        while (this.i < s.length && !/[\s/{]/.test(s[this.i])) {
          if (s[this.i] === "$") this.fail(`unexpected '$' in a match path`);
          this.i++;
        }
        if (this.i === start) this.fail("empty path segment");
        segs.push({ kind: "lit", value: s.slice(start, this.i) });
      }
    }
    return segs;
  }

  private allow(): Allow {
    const kw = this.next();
    const methods: Method[] = [];
    do {
      const m = this.expectIdent("method");
      // Firebase accepts (and ignores) unknown method names; `cinder-rules check` warns about them.
      methods.push(m.v as Method);
    } while (this.eat(","));
    let cond: Expr | null = null;
    if (this.eat(":")) {
      const t = this.next();
      if (t.t !== "ident" || t.v !== "if") this.fail(`expected 'if' but found ${describe(t)}`, t.pos.offset);
      cond = this.expr();
    }
    if (!this.eat(";") && !this.isPunct("}")) this.fail(`expected ';' but found ${describe(this.peek())}`, this.peek().pos.offset);
    return { kind: "allow", methods, cond, pos: kw.pos };
  }

  private func(): FunctionDecl {
    const kw = this.next();
    const name = this.declName("function name").v;
    this.expect("(");
    const params: string[] = [];
    if (!this.eat(")")) {
      do {
        const p = this.declName("parameter name");
        if (params.includes(p.v)) this.fail(`Variable ${p.v} is already defined.`, p.pos.offset);
        params.push(p.v);
      } while (this.eat(","));
      this.expect(")");
    }
    this.expect("{");
    const lets: FunctionDecl["lets"] = [];
    while (this.isIdent("let")) {
      const t = this.next();
      const n = this.declName("variable name").v;
      this.expect("=");
      lets.push({ name: n, expr: this.expr(), pos: t.pos });
      this.expect(";");
    }
    const r = this.next();
    if (r.t !== "ident" || r.v !== "return") this.fail(`expected 'return' but found ${describe(r)}`, r.pos.offset);
    const ret = this.expr();
    this.eat(";");
    this.expect("}");
    return { kind: "function", name, params, lets, ret, pos: kw.pos };
  }

  // ---------- expressions ----------

  expr(): Expr {
    const test = this.or();
    if (this.isPunct("?")) {
      const q = this.next();
      const then = this.expr();
      this.expect(":");
      const els = this.expr();
      return { kind: "ternary", test, then, else: els, pos: q.pos };
    }
    return test;
  }

  private or(): Expr {
    let left = this.and();
    while (this.isPunct("||")) {
      const t = this.next();
      left = { kind: "binary", op: "||", left, right: this.and(), pos: t.pos };
    }
    return left;
  }

  private and(): Expr {
    let left = this.relation();
    while (this.isPunct("&&")) {
      const t = this.next();
      left = { kind: "binary", op: "&&", left, right: this.relation(), pos: t.pos };
    }
    return left;
  }

  private relation(): Expr {
    let left = this.additive();
    for (;;) {
      const t = this.peek();
      if (t.t === "punct" && ["==", "!=", "<", "<=", ">", ">="].includes(t.v)) {
        this.next();
        left = { kind: "binary", op: t.v as BinaryOp, left, right: this.additive(), pos: t.pos };
      } else if (t.t === "ident" && t.v === "in") {
        this.next();
        left = { kind: "binary", op: "in", left, right: this.additive(), pos: t.pos };
      } else if (t.t === "ident" && t.v === "is") {
        this.next();
        const tt = this.peek();
        let type = this.expectIdent("type name").v;
        // `rules.string` etc. are accepted as aliases.
        if (type === "rules" && this.eat(".")) type = this.expectIdent("type name").v;
        if (!TYPES.has(type)) this.fail(`unsupported type '${type}' after 'is' (expected one of ${[...TYPES].join(", ")})`, tt.pos.offset);
        left = { kind: "is", expr: left, type, pos: t.pos };
      } else return left;
    }
  }

  private additive(): Expr {
    let left = this.multiplicative();
    for (;;) {
      const t = this.peek();
      if (t.t === "punct" && (t.v === "+" || t.v === "-")) {
        this.next();
        left = { kind: "binary", op: t.v, left, right: this.multiplicative(), pos: t.pos };
      } else return left;
    }
  }

  private multiplicative(): Expr {
    let left = this.unary();
    for (;;) {
      this.skipWs();
      // A slash followed directly by a path character is a path literal in Firebase's grammar, not division.
      const t = this.peek();
      if (t.t === "punct" && (t.v === "*" || t.v === "%")) {
        this.next();
        left = { kind: "binary", op: t.v, left, right: this.unary(), pos: t.pos };
      } else if (t.t === "punct" && t.v === "/") {
        this.next();
        left = { kind: "binary", op: "/", left, right: this.unary(), pos: t.pos };
      } else if (t.t === "path") this.fail("unexpected path (put spaces around '/' to divide)", t.pos.offset);
      else return left;
    }
  }

  private unary(): Expr {
    const t = this.peek();
    if (t.t === "punct" && (t.v === "++" || t.v === "--")) this.fail("increment (++) and decrement (--) operators are not supported", t.pos.offset);
    if (t.t === "punct" && (t.v === "!" || t.v === "-")) {
      this.next();
      const n = this.peek();
      if (t.v === "-" && n.t === "punct" && n.v === "-") this.fail("unexpected '-'", n.pos.offset);
      const arg = this.unary();
      // Fold -<number literal> so the most negative int literal is representable.
      if (t.v === "-" && arg.kind === "lit" && (arg.value.t === "int" || arg.value.t === "float")) {
        return { kind: "lit", value: arg.value.t === "int" ? { t: "int", v: -arg.value.v } : { t: "float", v: -arg.value.v }, pos: t.pos };
      }
      return { kind: "unary", op: t.v, arg, pos: t.pos };
    }
    return this.postfix(this.primary());
  }

  private postfix(e: Expr): Expr {
    for (;;) {
      const t = this.peek();
      if (t.t === "punct" && t.v === ".") {
        this.next();
        const name = this.expectIdent("member name");
        e = { kind: "member", obj: e, name: name.v, pos: name.pos };
      } else if (t.t === "punct" && t.v === "(") {
        if (e.kind !== "ident" && e.kind !== "member") this.fail("unexpected '('", t.pos.offset);
        this.next();
        const args = this.args(")");
        e = { kind: "call", callee: e, args, pos: t.pos };
      } else if (t.t === "punct" && t.v === "[") {
        this.next();
        let start: Expr | null = null;
        if (!this.isPunct(":")) start = this.expr();
        if (this.eat(":")) {
          const end = this.isPunct("]") ? null : this.expr();
          this.expect("]");
          e = { kind: "slice", obj: e, start, end, pos: t.pos };
        } else {
          this.expect("]");
          e = { kind: "index", obj: e, index: start!, pos: t.pos };
        }
      } else return e;
    }
  }

  private args(close: string): Expr[] {
    const out: Expr[] = [];
    if (this.eat(close)) return out;
    do {
      if (this.isPunct(close)) break;
      out.push(this.expr());
    } while (this.eat(","));
    this.expect(close);
    return out;
  }

  private primary(): Expr {
    const t = this.peek();
    if (t.t === "path") return this.pathLiteral();
    this.next();
    switch (t.t) {
      case "int":
        if (t.v > 9223372036854775808n) this.fail("integer literal out of range", t.pos.offset);
        return { kind: "lit", value: { t: "int", v: t.v }, pos: t.pos };
      case "float":
        return { kind: "lit", value: { t: "float", v: t.v }, pos: t.pos };
      case "string":
        return { kind: "lit", value: { t: "string", v: t.v }, pos: t.pos };
      case "bytes":
        return { kind: "lit", value: { t: "bytes", v: t.v }, pos: t.pos };
      case "ident": {
        if (t.v === "true" || t.v === "false") return { kind: "lit", value: { t: "bool", v: t.v === "true" } as LitValue, pos: t.pos };
        if (t.v === "null") return { kind: "lit", value: { t: "null" }, pos: t.pos };
        if (RESERVED.has(t.v)) this.fail(`unexpected keyword '${t.v}'`, t.pos.offset);
        return { kind: "ident", name: t.v, pos: t.pos };
      }
      case "punct":
        if (t.v === "(") {
          const e = this.expr();
          this.expect(")");
          // Only a name or a member can be called: `(f)()` is an error in Firebase.
          if (this.isPunct("(")) this.fail("unexpected '('", this.peek().pos.offset);
          return e;
        }
        if (t.v === "[") return { kind: "list", items: this.args("]"), pos: t.pos };
        if (t.v === "{") {
          const entries: { key: Expr; value: Expr }[] = [];
          if (!this.eat("}")) {
            do {
              if (this.isPunct("}")) break;
              const key = this.expr();
              this.expect(":");
              entries.push({ key, value: this.expr() });
            } while (this.eat(","));
            this.expect("}");
          }
          return { kind: "map", entries, pos: t.pos };
        }
        break;
    }
    this.fail(`unexpected ${describe(t)}`, t.pos.offset);
  }

  private pathLiteral(): Expr {
    this.skipWs();
    const s = this.src;
    const pos = this.pos();
    const segments: PathSegment[] = [];
    while (s[this.i] === "/" && this.i + 1 < s.length && /[^\s/]/.test(s[this.i + 1])) {
      this.i++;
      if (s[this.i] === "$" && s[this.i + 1] === "(") {
        this.i += 2;
        const e = this.expr();
        this.expect(")");
        segments.push({ expr: e });
        continue;
      }
      const start = this.i;
      let depth = 0;
      while (this.i < s.length) {
        const c = s[this.i];
        if (c === "(") depth++;
        else if (c === ")") {
          if (depth === 0) break;
          depth--;
        } else if (!isSegChar(c)) break;
        this.i++;
      }
      if (this.i === start) this.fail("bad path segment");
      segments.push({ lit: s.slice(start, this.i) });
    }
    return { kind: "path", segments, pos };
  }
}

function describe(t: Tok): string {
  switch (t.t) {
    case "eof":
      return "end of input";
    case "ident":
      return `'${t.v}'`;
    case "punct":
      return `'${t.v}'`;
    case "string":
      return "a string";
    case "path":
      return "a path";
    default:
      return `'${t.v}'`;
  }
}
