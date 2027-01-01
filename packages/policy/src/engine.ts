// Evaluates browser requests against an ordered list of rules (first matching pattern wins).
// Deny by default: unknown paths, malformed input, missing hooks and any thrown error all deny.

import type { Access, CheckOptions, Doc, Filter, PolicyContext, PolicyOptions, QuerySpec, WriteOp } from "./types";
import { nameConstraintPaths } from "./query";
import { affectedKeys, applyWrite, toWriteOp } from "./writes";
import { Loader, Viewer, type Env } from "./context";
import { parseFieldPath } from "@cinderdb/core/paths";
import type { Req, Rule } from "./types";

const PLACEHOLDER = "\u0000list";

export function splitPath(raw: unknown): string[] | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!s) return null;
  const segs = s.split("/");
  if (segs.some((x) => !x || x === "." || x === ".." || x.length > 1500 || x.includes("\u0000"))) return null;
  return segs;
}

export function matchRule(segs: string[], rules: readonly Rule[]): { rule: Rule; params: Record<string, string> } | null {
  for (const rule of rules) {
    const pat = rule.pattern.split("/");
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pat.length; i++) {
      const p = pat[i];
      if (p === "**") {
        ok = i === pat.length - 1 && segs.length > i;
        break;
      }
      if (i >= segs.length) {
        ok = false;
        break;
      }
      if (p.startsWith("{") && p.endsWith("}")) params[p.slice(1, -1)] = segs[i];
      else if (p !== segs[i]) {
        ok = false;
        break;
      }
      if (i === pat.length - 1 && segs.length !== pat.length) ok = false;
    }
    if (ok) {
      for (const k of Object.keys(params)) if (params[k] === PLACEHOLDER) delete params[k];
      return { rule, params };
    }
  }
  return null;
}

/**
 * Every field a query filters, orders or pages on (cursors page on the orderBy fields), as segment arrays parsed
 * exactly as core parses them, so no spelling (`` sal``ary ``, `` `sal\\ary` ``) names a field the check does not see.
 * Returns null for a filter whose shape core could read differently than this walk: a filter with both `field` and
 * `filters`, a `filters` list under an op other than and / or, or a field path core would not accept.
 */
function queriedFields(spec: QuerySpec): string[][] | null {
  const out: string[][] = [];
  const parse = (field: unknown): boolean => {
    if (typeof field !== "string") return false;
    try {
      out.push(parseFieldPath(field));
      return true;
    } catch {
      return false;
    }
  };
  const walk = (f: unknown): boolean => {
    if (!f || typeof f !== "object" || Array.isArray(f)) return false;
    const o = f as Record<string, unknown>;
    if ("filters" in o) {
      if ("field" in o || (o.op !== "and" && o.op !== "or") || !Array.isArray(o.filters)) return false;
      return o.filters.every(walk);
    }
    return parse(o.field);
  };
  if (spec.where != null && !Array.isArray(spec.where)) return null;
  if (spec.orderBy != null && !Array.isArray(spec.orderBy)) return null;
  for (const f of spec.where || []) if (!walk(f)) return null;
  for (const o of spec.orderBy || []) if (!o || typeof o !== "object" || !parse((o as { field?: unknown }).field)) return null;
  return out;
}

/** a is b or a prefix of b (segment-wise). */
function isPrefix(a: readonly string[], b: readonly string[]): boolean {
  return a.length <= b.length && a.every((x, i) => x === b[i]);
}

/**
 * A queried field reveals a secret when it is the secret, inside it, or a map that contains it (map ordering
 * compares the values inside). Both sides are segment arrays from core's parser.
 */
function touchesSecret(field: readonly string[], secrets: readonly string[][]): boolean {
  return secrets.some((s) => isPrefix(s, field) || isPrefix(field, s));
}

/** secretFields entries (top-level names or dotted paths) as segment arrays. */
function secretSegments(rule: Rule): string[][] {
  return (rule.secretFields ?? []).map((f) => parseFieldPath(f));
}

/** hidden() / writeOnly() may only return fields that secretFields covers; anything else is a policy bug. */
function assertDeclared(rule: Rule, kind: "hidden" | "writeOnly", names: readonly string[]): void {
  const secrets = secretSegments(rule);
  for (const n of names) {
    const segs = kind === "hidden" ? [n] : n.split(".");
    if (!secrets.some((s) => isPrefix(s, segs))) {
      throw new Error(`cinder policy: rule "${rule.name}" ${kind}() returned "${n}", which is not covered by its secretFields`);
    }
  }
}

function isSpec(x: unknown): x is QuerySpec {
  return !!x && typeof x === "object" && typeof (x as QuerySpec).parent === "string" && Array.isArray((x as QuerySpec).where ?? []);
}

export interface Policy {
  check(ctx: PolicyContext, access: Access, pathOrSpec: unknown, data?: unknown, opts?: CheckOptions): Promise<boolean>;
  /**
   * Checks a whole batch the way Firestore rules see it: ops on the same document are folded into one change
   * (rules compare the stored document with the final result), so repeating an allowed op cannot add up to a
   * change the rules would refuse. All or nothing.
   */
  checkWrites(ctx: PolicyContext, ops: readonly WriteOp[], opts?: CheckOptions): Promise<boolean>;
  redact<T>(path: string, data: T, ctx: PolicyContext): Promise<T>;
}

/**
 * Build a policy from your rules and a trusted, server-side document reader.
 * Deny by default: a path no rule matches, a missing hook, malformed input and any thrown error all deny.
 */
export function createPolicy(options: PolicyOptions): Policy {
  if (!options || !Array.isArray(options.rules)) throw new Error("createPolicy: `rules` (an array of Rule) is required");
  if (!options.data || typeof options.data.getDoc !== "function") throw new Error("createPolicy: `data.getDoc` is required");
  const rules = [...options.rules];
  for (const r of rules) {
    if ((r.hidden || r.writeOnly) && !r.secretFields?.length) {
      throw new Error(
        `createPolicy: rule "${r.name}" has hidden/writeOnly but no secretFields; list every field they can return in secretFields so queries cannot filter or order on them`
      );
    }
  }
  for (const r of rules) {
    try {
      secretSegments(r);
    } catch {
      throw new Error(`createPolicy: rule "${r.name}" has a secretFields entry that is not a valid field path`);
    }
  }
  const reader = options.data;
  const env = (ctx: PolicyContext, reads?: Map<string, number>): Env => ({ v: new Viewer(ctx), L: new Loader(reader, reads), ctx });

  async function readDoc(e: Env, segs: string[]): Promise<boolean> {
    if (segs.length % 2 !== 0) return false;
    const m = matchRule(segs, rules);
    if (!m || !m.rule.read) return false;
    const path = segs.join("/");
    const r: Req = { ...e, path, params: m.params };
    return m.rule.read(r, await e.L.get(path));
  }

  /** Collection-group query: only a rule with a listGroup hook can allow it (first such rule matching wins). */
  async function listGroup(e: Env, spec: QuerySpec): Promise<boolean> {
    if (!spec.allDescendants || typeof spec.collectionId !== "string" || !spec.collectionId || spec.collectionId.includes("/")) return false;
    const parentSegs = spec.parent === "" ? [] : splitPath(spec.parent);
    if (!parentSegs || parentSegs.length % 2 !== 0) return false;
    const fields = queriedFields(spec);
    if (!fields) return false;
    const segs = [...parentSegs, spec.collectionId, PLACEHOLDER];
    const m = matchRule(segs, rules.filter((r) => typeof r.listGroup === "function"));
    if (!m) return false;
    const secrets = secretSegments(m.rule);
    if (secrets.length && fields.some((f) => touchesSecret(f, secrets))) return false;
    return !!(await m.rule.listGroup!({ ...e, path: parentSegs.join("/"), params: m.params, spec: { ...spec, where: spec.where || [] } }));
  }

  async function list(e: Env, spec: QuerySpec): Promise<boolean> {
    // Collection-group and all-descendants queries span every parent: only an explicit listGroup hook can allow them.
    if (spec.allDescendants) return listGroup(e, spec);
    if (spec.collectionId) return false;
    const segs = splitPath(spec.parent);
    if (!segs || segs.length % 2 !== 1) return false;
    // Checked before the `__name__` shortcut too: a readable doc can still have fields hidden from this caller.
    const fields = queriedFields(spec);
    if (!fields) return false;
    const listRule = matchRule([...segs, PLACEHOLDER], rules)?.rule;
    const secrets = listRule ? secretSegments(listRule) : [];
    if (secrets.length && fields.some((f) => touchesSecret(f, secrets))) return false;
    const named = nameConstraintPaths({ ...spec, where: spec.where || [] });
    if (named) {
      let all = true;
      for (const p of named) {
        const ps = splitPath(p);
        if (!ps || !(await readDoc(e, ps))) {
          all = false;
          break;
        }
      }
      if (all) return true;
    }
    const m = matchRule([...segs, PLACEHOLDER], rules);
    if (!m || !m.rule.list) return false;
    return m.rule.list({ ...e, path: segs.join("/"), params: m.params, spec: { ...spec, where: spec.where || [] } });
  }

  /** All ops on one document, folded: the rule sees the stored document and the final result. */
  async function writeDoc(e: Env, segs: string[], ops: WriteOp[]): Promise<boolean> {
    if (segs.length % 2 !== 0 || (!e.v.uid && !options.allowAnonymousWrites) || !ops.length) return false;
    const m = matchRule(segs, rules);
    if (!m) return false;
    const path = segs.join("/");
    const r: Req = { ...e, path, params: m.params };
    const before = await e.L.get(path);
    let state: Doc | null = before;
    for (const op of ops) {
      if (op.op === "delete") {
        if (!state) return false;
        state = null;
        continue;
      }
      if (op.op === "create" && state) return false;
      if (op.op === "update" && !state) return false;
      state = applyWrite(state, op) as Doc;
    }
    const after = state;
    if (!before && !after) return false;
    if (before && !after) return !!m.rule.delete && (await m.rule.delete(r, before));
    const changed = affectedKeys(before, after);
    if (before) {
      if (!m.rule.update || !(await m.rule.update(r, before, after as Doc, { changed }))) return false;
    } else if (!m.rule.create || !(await m.rule.create(r, after as Doc))) return false;
    // Fields hidden from this caller can't be written either (also stops a full set from wiping them unseen).
    if (m.rule.hidden) {
      const hidden = await m.rule.hidden(r, before ?? (after as Doc));
      assertDeclared(m.rule, "hidden", hidden);
      if (hidden.some((k) => changed.has(k))) return false;
    }
    return true;
  }

  async function writes(e: Env, ops: readonly unknown[]): Promise<boolean> {
    if (!Array.isArray(ops) || !ops.length) return false;
    const byPath = new Map<string, { segs: string[]; ops: WriteOp[] }>();
    for (const raw of ops) {
      const segs = splitPath((raw as { path?: unknown })?.path);
      if (!segs) return false;
      const path = segs.join("/");
      const op = toWriteOp(path, raw);
      if (!op) return false;
      const g = byPath.get(path) ?? { segs, ops: [] };
      g.ops.push(op);
      byPath.set(path, g);
    }
    const results = await Promise.all([...byPath.values()].map((g) => writeDoc(e, g.segs, g.ops)));
    return results.every(Boolean);
  }

  return {
    async check(ctx, access, pathOrSpec, data, opts) {
      try {
        const e = env(ctx, opts?.reads);
        if (access === "list") return isSpec(pathOrSpec) ? await list(e, pathOrSpec) : false;
        const segs = splitPath(pathOrSpec);
        if (!segs) return false;
        if (access === "read") return await readDoc(e, segs);
        if (access === "write") {
          const op = toWriteOp(segs.join("/"), data);
          return !!op && (await writeDoc(e, segs, [op]));
        }
        return false;
      } catch {
        return false;
      }
    },

    async checkWrites(ctx, ops, opts) {
      try {
        return await writes(env(ctx, opts?.reads), ops);
      } catch {
        return false;
      }
    },

    async redact<T>(path: string, data: T, ctx: PolicyContext): Promise<T> {
      if (!data || typeof data !== "object" || Array.isArray(data)) return data;
      const segs = splitPath(path);
      if (!segs) throw new Error("docstore policy: bad path for redact");
      const m = matchRule(segs, rules);
      if (!m || (!m.rule.hidden && !m.rule.writeOnly)) return data;
      const e = env(ctx);
      const r = { ...e, path: segs.join("/"), params: m.params };
      // Errors propagate: the gateway must fail the request rather than send unredacted data.
      const hidden = m.rule.hidden ? await m.rule.hidden(r, data as Doc) : [];
      const writeOnly = m.rule.writeOnly ? await m.rule.writeOnly(r, data as Doc) : [];
      // A field the rule hides but did not declare could still be filtered on by queries: fail instead.
      assertDeclared(m.rule, "hidden", hidden);
      assertDeclared(m.rule, "writeOnly", writeOnly);
      if (!hidden.length && !writeOnly.length) return data;
      const out: Doc = { ...(data as Doc) };
      for (const k of hidden) delete out[k];
      for (const k of writeOnly) removePath(out, k.split("."));
      return out as T;
    },
  };
}

/** Deletes `segs` from `obj`, copying every map on the way so the caller's data is never mutated. */
function removePath(obj: Doc, segs: string[]): void {
  const [head, ...rest] = segs;
  if (!head || !Object.prototype.hasOwnProperty.call(obj, head)) return;
  if (!rest.length) {
    delete obj[head];
    return;
  }
  const child = obj[head];
  if (!child || typeof child !== "object" || Array.isArray(child)) return;
  const copy: Doc = { ...(child as Doc) };
  obj[head] = copy;
  removePath(copy, rest);
}
