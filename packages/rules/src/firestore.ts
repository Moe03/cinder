// firestore.rules on Cinder: evaluates browser requests (get, list, create, update, delete, batches) against a
// rules file with Firestore's semantics, as a gateway policy (createRulesPolicy) or as a @cinderdb/policy Rule.

import type { CheckOptions, Doc, Filter, PolicyContext, PolicyData, QuerySpec, Rule, WriteOp } from "@cinderdb/policy";
import { Loader, splitPath } from "@cinderdb/policy";
import { toWriteOp } from "@cinderdb/policy/writes";
import { parseFieldPath } from "@cinderdb/core/paths";
import type { DocAccess } from "./evaluator";
import { compileRules, decide, MANY, ONE, type CompiledRules, type Decision, type RequestMethod, type TargetSeg } from "./ruleset";
import { applyOp, type WriteClock } from "./writes";
import {
  RMap,
  RPath,
  RTimestamp,
  Symbolic,
  type Fact,
  type Value,
  compareUtf8,
  equals,
  fail,
  fromWire,
} from "./values";

export interface FirestoreRulesOptions {
  /** Trusted, server-side reader for get() / exists() and for the stored document of each write. */
  data: PolicyData;
  /** Database id in `/databases/{database}/documents`. Default "(default)". */
  database?: string;
  /** Clock for request.time (tests). */
  now?: () => Date;
  /** Called with every decision (for logging and debugging). */
  onDecision?: (info: { method: RequestMethod; path: string; decision: Decision }) => void;
}

/** The gateway policy shape (@cinderdb/realtime PolicyLike). */
export interface RulesPolicy {
  check(ctx: PolicyContext, access: "read" | "write" | "list", pathOrSpec: unknown, data?: unknown, opts?: CheckOptions): Promise<boolean>;
  checkWrites(ctx: PolicyContext, ops: readonly WriteOp[], opts?: CheckOptions): Promise<boolean>;
  redact<T>(path: string, data: T, ctx: PolicyContext): Promise<T>;
  readonly rules: CompiledRules;
}

/** Limits on get / exists / getAfter / existsAfter calls (distinct documents), as in Firestore. */
const ACCESS_LIMIT_SINGLE = 10;
const ACCESS_LIMIT_BATCH = 20;
/** Most disjunctions a query may expand to (Firestore's limit on DNF terms). */
const MAX_BRANCHES = 30;

export function authValue(ctx: PolicyContext | null | undefined): Value {
  if (!ctx || typeof ctx.uid !== "string" || !ctx.uid) return null;
  const claims: Record<string, unknown> = { ...(ctx.claims ?? {}) };
  if (claims.sub === undefined) claims.sub = ctx.uid;
  if (claims.user_id === undefined) claims.user_id = ctx.uid;
  return RMap.of({ uid: ctx.uid, token: fromWire(claimsToWire(claims)) });
}

/** Claims are plain JSON; keep them as data (a claim named "__t" is still a map key). */
function claimsToWire(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(claimsToWire);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k === "__t" ? "\u0001__t" : k] = claimsToWire(x);
    return out;
  }
  return v;
}

export function tsValue(d: Date): RTimestamp {
  return new RTimestamp(BigInt(d.getTime()) * 1_000_000n);
}

export class Session {
  readonly root: string[];
  readonly time: Date;
  /** Distinct documents fetched by get / exists / getAfter / existsAfter in the whole request. */
  private accessed = new Set<string>();
  private perOp = new Set<string>();
  private limit: number;

  constructor(
    readonly opts: FirestoreRulesOptions,
    readonly loader: Loader,
    batch: boolean,
    /** Batch state after all writes: path -> doc (null = deleted). */
    readonly staged: Map<string, Doc | null> = new Map()
  ) {
    this.root = ["databases", opts.database ?? "(default)", "documents"];
    this.time = opts.now ? opts.now() : new Date();
    this.limit = batch ? ACCESS_LIMIT_BATCH : ACCESS_LIMIT_SINGLE;
  }

  clock(): WriteClock {
    const ms = this.time.getTime();
    return { ts: { __t: "ts", s: Math.floor(ms / 1000), n: (ms % 1000) * 1_000_000 } };
  }

  /** Starts a new operation of a batch: the per-operation limit restarts, the batch total does not. */
  nextOp(): void {
    this.perOp = new Set();
  }

  resource(docPath: string, doc: Doc | null): Value {
    if (!doc) return null;
    const segs = docPath.split("/");
    return RMap.of({ data: fromWire(doc, this.root), id: segs[segs.length - 1], __name__: new RPath([...this.root, ...segs]) });
  }

  docs(): DocAccess {
    return {
      get: async (p: RPath, after: boolean) => {
        const segs = p.segs;
        if (segs.length < 3 || segs[0] !== "databases" || segs[2] !== "documents") fail(`'${p}' is not a document path`);
        if (segs[1] !== this.root[1]) fail(`'${p}' is in another database`);
        const rel = segs.slice(3);
        if (!rel.length || rel.length % 2 !== 0 || rel.some((s) => !s)) fail(`'${p}' is not a document path`);
        const path = rel.join("/");
        const key = `${after ? "A" : "B"}:${path}`;
        if (!this.perOp.has(key)) {
          if (this.perOp.size >= ACCESS_LIMIT_SINGLE) fail("too many document accesses in one operation");
          this.perOp.add(key);
        }
        if (!this.accessed.has(key)) {
          if (this.accessed.size >= this.limit) fail("too many document accesses in one request");
          this.accessed.add(key);
        }
        if (after && this.staged.has(path)) return this.resource(path, this.staged.get(path)!);
        return this.resource(path, await this.loader.get(path));
      },
    };
  }

  /** request; a null path (collection-group query) leaves request.path out, so using it is an error. */
  request(auth: Value, method: RequestMethod, path: RPath | null, extra: Record<string, Value> = {}): RMap {
    return RMap.of({ auth, method, ...(path ? { path } : {}), time: tsValue(this.time), ...extra });
  }
}

/** Compiles firestore.rules for Cinder. Throws on syntax errors (use `checkRules` for a full report). */
export function compileFirestoreRules(source: string | CompiledRules): CompiledRules {
  return typeof source === "string" ? compileRules(source, "firestore") : source;
}

/**
 * A gateway policy that enforces firestore.rules with Firestore's semantics, including anonymous writes,
 * collection-group queries, getAfter() over a whole batch and serverTimestamp() == request.time.
 */
export function createRulesPolicy(source: string | CompiledRules, opts: FirestoreRulesOptions): RulesPolicy {
  if (!opts || !opts.data || typeof opts.data.getDoc !== "function") throw new Error("createRulesPolicy: `data.getDoc` is required");
  const rules = compileFirestoreRules(source);
  const engine = new FirestoreEngine(rules, opts);
  return {
    rules,
    async check(ctx, access, pathOrSpec, data, copts) {
      try {
        if (access === "list") return await engine.list(ctx, pathOrSpec as QuerySpec, copts);
        const segs = splitPath(pathOrSpec);
        if (!segs) return false;
        if (access === "read") return await engine.get(ctx, segs.join("/"), copts);
        if (access === "write") {
          const op = toWriteOp(segs.join("/"), data);
          return !!op && (await engine.writes(ctx, [op], copts));
        }
        return false;
      } catch {
        return false;
      }
    },
    async checkWrites(ctx, ops, copts) {
      try {
        return await engine.writes(ctx, ops, copts);
      } catch {
        return false;
      }
    },
    async redact<T>(_path: string, data: T): Promise<T> {
      return data;
    },
  };
}

export class FirestoreEngine {
  constructor(
    readonly rules: CompiledRules,
    readonly opts: FirestoreRulesOptions
  ) {}

  private session(copts: CheckOptions | undefined, batch = false, staged?: Map<string, Doc | null>): Session {
    return new Session(this.opts, new Loader(this.opts.data, copts?.reads), batch, staged);
  }

  private async run(method: RequestMethod, path: string, target: TargetSeg[], globals: Record<string, Value>, s: Session): Promise<boolean> {
    const decision = await decide(this.rules, { method, target, globals, docs: s.docs() });
    this.opts.onDecision?.({ method, path, decision });
    return decision.allowed;
  }

  async get(ctx: PolicyContext, path: string, copts?: CheckOptions): Promise<boolean> {
    const segs = path.split("/");
    if (segs.length % 2 !== 0) return false;
    const s = this.session(copts);
    const doc = await s.loader.get(path);
    const full = new RPath([...s.root, ...segs]);
    const globals = { request: s.request(authValue(ctx), "get", full), resource: s.resource(path, doc) };
    return this.run("get", path, [...s.root, ...segs], globals, s);
  }

  /** Judges a query from its constraints alone, as Firestore does: every possible result must be readable. */
  async list(ctx: PolicyContext, spec: QuerySpec, copts?: CheckOptions): Promise<boolean> {
    if (!spec || typeof spec !== "object" || typeof spec.parent !== "string") return false;
    const s = this.session(copts);
    const parent = spec.parent.replace(/^\/+|\/+$/g, "");
    const parentSegs = parent ? parent.split("/") : [];
    let prefix: TargetSeg[];
    let collPath: string[];
    const group = !!(spec.allDescendants || spec.collectionId);
    if (group) {
      if (typeof spec.collectionId !== "string" || !spec.collectionId) return false;
      if (parentSegs.length % 2 !== 0) return false;
      prefix = [...s.root, ...parentSegs, MANY, spec.collectionId];
      collPath = [...parentSegs, spec.collectionId];
    } else {
      if (parentSegs.length % 2 !== 1) return false;
      prefix = [...s.root, ...parentSegs];
      collPath = parentSegs;
    }
    const branches = queryBranches(spec.where ?? []);
    if (!branches || branches.length > MAX_BRANCHES) return false;
    const query = queryValue(spec);
    const auth = authValue(ctx);
    for (const b of branches) {
      if (b.empty) continue;
      // resource.data is the map the query's constraints pin down; resource.id and __name__ stay unknown.
      const resource = RMap.of({ data: partialData(b) });
      const request = s.request(auth, "list", group ? null : new RPath([...s.root, ...collPath]), { query });
      // A single `__name__ ==` fixes the document id, so the {id} wildcard is known.
      const id = group ? null : nameId(b, collPath);
      if (!(await this.run("list", collPath.join("/"), [...prefix, id ?? ONE], { request, resource }, s))) return false;
    }
    return true;
  }

  /** A batch of writes, all or nothing; ops on one document are folded into one change. */
  async writes(ctx: PolicyContext, ops: readonly WriteOp[], copts?: CheckOptions): Promise<boolean> {
    if (!Array.isArray(ops) || !ops.length) return false;
    const groups = new Map<string, WriteOp[]>();
    for (const raw of ops) {
      const segs = splitPath((raw as { path?: unknown })?.path);
      if (!segs || segs.length % 2 !== 0) return false;
      const path = segs.join("/");
      const op = toWriteOp(path, raw);
      if (!op) return false;
      const g = groups.get(path) ?? [];
      g.push(op);
      groups.set(path, g);
    }
    const staged = new Map<string, Doc | null>();
    const s = this.session(copts, ops.length > 1, staged);
    const clock = s.clock();
    const plans: { path: string; before: Doc | null; after: Doc | null; method: RequestMethod }[] = [];
    for (const [path, g] of groups) {
      const before = await s.loader.get(path);
      let state: Doc | null = before;
      let deleted = false;
      for (const op of g) {
        if (op.op === "delete") {
          state = null;
          deleted = true;
          continue;
        }
        if (op.op === "create" && state) return false;
        if (op.op === "update" && !state) return false;
        state = applyOp(state, op, clock);
      }
      const method: RequestMethod = state ? (before ? "update" : "create") : "delete";
      if (!state && !deleted) return false;
      staged.set(path, state);
      plans.push({ path, before, after: state, method });
    }
    const auth = authValue(ctx);
    for (const p of plans) {
      s.nextOp();
      const segs = p.path.split("/");
      const full = new RPath([...s.root, ...segs]);
      const extra: Record<string, Value> = {};
      if (p.after) extra.resource = s.resource(p.path, p.after);
      const globals = { request: s.request(auth, p.method, full, extra), resource: s.resource(p.path, p.before) };
      if (!(await this.run(p.method, p.path, [...s.root, ...segs], globals, s))) return false;
    }
    return true;
  }
}

// ---------- list: query constraints ----------

interface Branch {
  eq: Map<string, { field: string[]; value: Value }>;
  facts: Map<string, { field: string[]; facts: Fact[] }>;
  names: Value[] | null;
  /** True when the names come from one `__name__ ==` (an `in` does not fix the id). */
  namesSingle?: boolean;
  empty: boolean;
}

const fkey = (segs: string[]) => segs.join("\u0000");

function emptyBranch(): Branch {
  return { eq: new Map(), facts: new Map(), names: null, empty: false };
}

function cloneBranch(b: Branch): Branch {
  return {
    eq: new Map(b.eq),
    facts: new Map([...b.facts].map(([k, v]) => [k, { field: v.field, facts: [...v.facts] }])),
    names: b.names,
    namesSingle: b.namesSingle,
    empty: b.empty,
  };
}

/** Disjunctive normal form of the filters, one Branch per conjunction; null for a filter we cannot read. */
export function queryBranches(filters: readonly Filter[]): Branch[] | null {
  let branches: Branch[] = [emptyBranch()];
  for (const f of filters) {
    const alts = filterBranches(f);
    if (!alts) return null;
    const next: Branch[] = [];
    for (const b of branches) for (const a of alts) next.push(mergeBranch(b, a));
    branches = next;
    if (branches.length > MAX_BRANCHES * 4) return null;
  }
  return branches;
}

function mergeBranch(a: Branch, b: Branch): Branch {
  const out = cloneBranch(a);
  for (const [k, v] of b.eq) {
    const prev = out.eq.get(k);
    if (prev && !equals(prev.value, v.value)) out.empty = true;
    if (!prev) out.eq.set(k, v);
  }
  for (const [k, v] of b.facts) {
    const prev = out.facts.get(k);
    out.facts.set(k, { field: v.field, facts: [...(prev?.facts ?? []), ...v.facts] });
  }
  if (b.names) {
    out.names = b.names;
    out.namesSingle = b.namesSingle;
  }
  out.empty ||= b.empty;
  return out;
}

function filterBranches(f: Filter): Branch[] | null {
  if (!f || typeof f !== "object") return null;
  if ("filters" in f) {
    if (!Array.isArray(f.filters)) return null;
    if (f.op === "and") {
      let acc: Branch[] = [emptyBranch()];
      for (const x of f.filters) {
        const alts = filterBranches(x);
        if (!alts) return null;
        const next: Branch[] = [];
        for (const b of acc) for (const a of alts) next.push(mergeBranch(b, a));
        acc = next;
      }
      return acc;
    }
    if (f.op === "or") {
      const out: Branch[] = [];
      for (const x of f.filters) {
        const alts = filterBranches(x);
        if (!alts) return null;
        out.push(...alts);
      }
      return out;
    }
    return null;
  }
  const ff = f as { field?: unknown; op?: unknown; value?: unknown };
  if (typeof ff.field !== "string") return null;
  let field: string[];
  try {
    field = parseFieldPath(ff.field);
  } catch {
    return null;
  }
  const one = (fill: (b: Branch) => void): Branch => {
    const b = emptyBranch();
    fill(b);
    return b;
  };
  if (field.length === 1 && field[0] === "__name__") {
    if (ff.op === "==") return [one((b) => ((b.names = [ff.value as Value]), (b.namesSingle = true)))];
    if (ff.op === "in" && Array.isArray(ff.value)) return (ff.value as unknown[]).map((v) => one((b) => ((b.names = [v as Value]), (b.namesSingle = true))));
    // Other comparisons on the name constrain nothing the rules can use.
    return [emptyBranch()];
  }
  const k = fkey(field);
  const fact = (x: Fact) => one((b) => b.facts.set(k, { field, facts: [x] }));
  switch (ff.op) {
    case "==":
      return [one((b) => b.eq.set(k, { field, value: fromWire(ff.value) }))];
    case "in":
      if (!Array.isArray(ff.value)) return null;
      return ff.value.map((v) => one((b) => b.eq.set(k, { field, value: fromWire(v) })));
    case "!=":
      return [fact({ op: "!=", value: fromWire(ff.value) })];
    case "not-in":
      if (!Array.isArray(ff.value)) return null;
      return [fact({ op: "not-in", values: ff.value.map((v) => fromWire(v)) })];
    case "<":
    case "<=":
    case ">":
    case ">=":
      return [fact({ op: ff.op, value: fromWire(ff.value) })];
    case "array-contains":
      return [fact({ op: "array-contains", value: fromWire(ff.value) })];
    case "array-contains-any":
      if (!Array.isArray(ff.value)) return null;
      return ff.value.map((v) => fact({ op: "array-contains", value: fromWire(v) }));
  }
  return null;
}

/** The part of resource.data a query branch pins down: == values, and Symbolic values for the other filters. */
function partialData(b: Branch): RMap {
  const root = new RMap(new Map());
  const put = (field: string[], value: Value) => {
    let cur = root;
    for (const seg of field.slice(0, -1)) {
      let next = cur.m.get(seg);
      if (!(next instanceof RMap)) {
        next = new RMap(new Map());
        cur.m.set(seg, next);
      }
      cur = next as RMap;
    }
    const last = field[field.length - 1];
    if (!cur.m.has(last) || cur.m.get(last) instanceof Symbolic) cur.m.set(last, value);
  };
  for (const f of b.facts.values()) put(f.field, new Symbolic(f.field, f.facts));
  for (const e of b.eq.values()) put(e.field, e.value);
  sortMap(root);
  return root;
}

function sortMap(m: RMap): void {
  const entries = [...m.m].sort((x, y) => compareUtf8(x[0], y[0]));
  m.m.clear();
  for (const [k, v] of entries) {
    if (v instanceof RMap) sortMap(v);
    m.m.set(k, v);
  }
}

function nameId(b: Branch, collPath: string[]): string | null {
  if (!b.names || b.names.length !== 1 || !b.namesSingle) return null;
  let v: unknown = b.names[0];
  if (v && typeof v === "object" && (v as { __t?: unknown }).__t === "ref") v = (v as { p?: unknown }).p;
  if (typeof v !== "string" || !v) return null;
  const s = v.replace(/^\/+/, "");
  const segs = s.includes("/") ? s.split("/") : [...collPath, s];
  if (segs.length !== collPath.length + 1 || segs.slice(0, -1).join("/") !== collPath.join("/")) return null;
  return segs[segs.length - 1] || null;
}

function queryValue(spec: QuerySpec): RMap {
  const limit = typeof spec.limit === "number" ? spec.limit : typeof spec.limitToLast === "number" ? spec.limitToLast : null;
  const offset = typeof spec.offset === "number" ? spec.offset : 0;
  const orderBy = new Map<string, Value>();
  for (const o of spec.orderBy ?? []) orderBy.set(o.field, o.dir === "desc" ? "DESC" : "ASC");
  return RMap.of({
    limit: limit === null ? null : BigInt(limit),
    offset: BigInt(offset),
    orderBy: new RMap(orderBy),
  });
}

// ---------- @cinderdb/policy Rule (contract B) ----------

/**
 * The rules file as one catch-all @cinderdb/policy Rule (pattern "**", which does its own matching and ORs every
 * matching block). Use it with createPolicy() to mix compiled rules with hand-written ones. Collection-group queries
 * go through the rule's listGroup hook; signed-out writes need `createPolicy({ allowAnonymousWrites: true })` (and
 * the gateway's `allowAnonymousWrites` and `allowCollectionGroupList` flags). The policy engine itself still denies
 * deletes of missing documents, answers `__name__`
 * queries with the get rule, checks each document of a batch alone (so getAfter() of another document sees the
 * stored version) and resolves serverTimestamp() to whole seconds (request.time is truncated to match).
 * createRulesPolicy() has none of these limits and is the exact implementation.
 */
export function compileFirestorePolicyRules(source: string | CompiledRules, opts: Omit<FirestoreRulesOptions, "data"> = {}): Rule[] {
  const rules = compileFirestoreRules(source);
  const dataOf = (r: { L: Loader }): PolicyData => ({ getDoc: (p) => r.L.get(p) });
  // The policy engine resolves serverTimestamp() to the current whole second, so request.time does the same here and
  // `request.resource.data.t == request.time` holds (unless the second ticks over between the two, a sub-ms window).
  const now = opts.now ?? (() => new Date(Math.floor(Date.now() / 1000) * 1000));
  const engineFor = (r: { L: Loader }) => new FirestoreEngine(rules, { ...opts, now, data: dataOf(r) });
  return [
    {
      name: "firestore.rules",
      pattern: "**",
      read: (r) => engineFor(r).get(r.ctx, r.path),
      list: (r) => engineFor(r).list(r.ctx, r.spec),
      listGroup: (r) => engineFor(r).list(r.ctx, r.spec),
      create: (r, after) => engineFor(r).writes(r.ctx, [{ op: "set", path: r.path, data: after }]),
      update: (r, _before, after) => engineFor(r).writes(r.ctx, [{ op: "set", path: r.path, data: after }]),
      delete: (r) => engineFor(r).writes(r.ctx, [{ op: "delete", path: r.path }]),
    },
  ];
}
