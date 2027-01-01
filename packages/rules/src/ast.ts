// AST of the Firebase security rules language (rules_version 1 and 2).

export interface Pos {
  line: number;
  col: number;
  offset: number;
}

export type Expr =
  | { kind: "lit"; value: LitValue; pos: Pos }
  | { kind: "ident"; name: string; pos: Pos }
  | { kind: "member"; obj: Expr; name: string; pos: Pos }
  | { kind: "index"; obj: Expr; index: Expr; pos: Pos }
  | { kind: "slice"; obj: Expr; start: Expr | null; end: Expr | null; pos: Pos }
  | { kind: "call"; callee: Expr; args: Expr[]; pos: Pos }
  | { kind: "unary"; op: "!" | "-"; arg: Expr; pos: Pos }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr; pos: Pos }
  | { kind: "ternary"; test: Expr; then: Expr; else: Expr; pos: Pos }
  | { kind: "list"; items: Expr[]; pos: Pos }
  | { kind: "map"; entries: { key: Expr; value: Expr }[]; pos: Pos }
  | { kind: "path"; segments: PathSegment[]; pos: Pos }
  | { kind: "is"; expr: Expr; type: string; pos: Pos };

export type LitValue =
  | { t: "int"; v: bigint }
  | { t: "float"; v: number }
  | { t: "string"; v: string }
  | { t: "bytes"; v: Uint8Array }
  | { t: "bool"; v: boolean }
  | { t: "null" };

export type BinaryOp = "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "+" | "-" | "*" | "/" | "%";

/** One segment of a path literal in an expression: literal text or `$(expr)`. */
export type PathSegment = { lit: string } | { expr: Expr };

/** One segment of a `match` path. */
export type MatchSegment =
  | { kind: "lit"; value: string }
  | { kind: "var"; name: string }
  | { kind: "rest"; name: string };

export type Method = "read" | "write" | "get" | "list" | "create" | "update" | "delete";

export interface Allow {
  kind: "allow";
  methods: Method[];
  cond: Expr | null;
  pos: Pos;
}

export interface FunctionDecl {
  kind: "function";
  name: string;
  params: string[];
  lets: { name: string; expr: Expr; pos: Pos }[];
  ret: Expr;
  pos: Pos;
}

export interface Match {
  kind: "match";
  path: MatchSegment[];
  body: (Allow | FunctionDecl | Match)[];
  pos: Pos;
}

export interface Service {
  name: string;
  body: (FunctionDecl | Match)[];
  pos: Pos;
}

export interface RulesFile {
  /** "1" when the file has no rules_version line (Firebase's default). */
  version: "1" | "2";
  services: Service[];
}
