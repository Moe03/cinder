// Differential harness: runs the same requests against the Firestore emulator (the oracle) and against Cinder's
// compiled rules, and reports every verdict that differs.

import type { Filter, PolicyContext, QuerySpec } from "@cinderdb/policy";
import { createPolicy } from "@cinderdb/policy";
import { compileFirestorePolicyRules, createRulesPolicy } from "../src/firestore";
import { FirestoreOracle, tokenPayload, type OracleAuth, type OracleFilter, type OracleQuery, type OracleWrite, type Verdict, type Wire } from "./firestore";

export type CaseOp = { kind: "get"; path: string } | { kind: "list"; query: OracleQuery } | { kind: "write"; writes: OracleWrite[] };

export interface RulesCase {
  name: string;
  auth: OracleAuth | null;
  op: CaseOp;
  /** What the author expects; informational, the emulator decides. A mismatch is reported as a corpus bug. */
  expect?: Verdict;
  /**
   * Skip this case for the @cinderdb/policy Rule[] path, with the documented reason (the engine itself, not the
   * rules compiler, decides it differently: anonymous writes, collection groups, cross-document batches).
   */
  policyEngineDiffers?: string;
}

export interface RulesSuite {
  name: string;
  rules: string;
  seed: Record<string, Record<string, Wire>>;
  cases: RulesCase[];
}

export interface CaseResult {
  suite: string;
  case: string;
  oracle: Verdict | "error";
  cinder: Verdict;
  policyRules?: Verdict;
  expect?: Verdict;
  message?: string;
}

export function toSpec(q: OracleQuery): QuerySpec {
  const conv = (f: OracleFilter): Filter =>
    f.filters ? { op: f.op as "and" | "or", filters: f.filters.map(conv) } : ({ field: f.field!, op: f.op, value: f.value } as Filter);
  return {
    parent: q.parent,
    ...(q.collectionId ? { collectionId: q.collectionId, allDescendants: true } : {}),
    where: (q.where ?? []).map(conv),
    orderBy: q.orderBy ?? [],
    ...(q.limit !== undefined ? { limit: q.limit } : {}),
    ...(q.offset !== undefined ? { offset: q.offset } : {}),
  };
}

export function ctxFor(auth: OracleAuth | null, projectId: string): PolicyContext {
  if (!auth) return { uid: null, claims: {} };
  return { uid: auth.uid, claims: tokenPayload(projectId, auth) };
}

function memoryData(seed: Record<string, Record<string, Wire>>) {
  const docs = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  return {
    async getDoc(path: string) {
      const d = docs.get(path);
      return d ? (structuredClone(d) as Record<string, unknown>) : null;
    },
  };
}

async function cinderVerdict(suite: RulesSuite, c: RulesCase, projectId: string, mode: "rules" | "policy"): Promise<Verdict> {
  const data = memoryData(suite.seed);
  const policy = mode === "rules" ? createRulesPolicy(suite.rules, { data }) : createPolicy({ rules: compileFirestorePolicyRules(suite.rules), data, allowAnonymousWrites: true });
  const ctx = ctxFor(c.auth, projectId);
  let ok: boolean;
  if (c.op.kind === "get") ok = await policy.check(ctx, "read", c.op.path);
  else if (c.op.kind === "list") ok = await policy.check(ctx, "list", toSpec(c.op.query));
  else ok = await policy.checkWrites(ctx, c.op.writes as never);
  return ok ? "allow" : "deny";
}

export async function runSuite(oracle: FirestoreOracle, suite: RulesSuite, opts: { policyRules?: boolean } = {}): Promise<CaseResult[]> {
  await oracle.setRules(suite.rules);
  await oracle.clear();
  await oracle.seed(suite.seed);
  const out: CaseResult[] = [];
  for (const c of suite.cases) {
    let r;
    if (c.op.kind === "get") r = await oracle.get(c.op.path, c.auth);
    else if (c.op.kind === "list") r = await oracle.query(c.op.query, c.auth);
    else r = await oracle.commit(c.op.writes, c.auth);
    if (c.op.kind === "write" && r.verdict === "allow") {
      await oracle.clear();
      await oracle.seed(suite.seed);
    }
    const cinder = await cinderVerdict(suite, c, oracle.projectId, "rules");
    const res: CaseResult = { suite: suite.name, case: c.name, oracle: r.verdict, cinder, expect: c.expect, message: r.verdict === "error" ? r.message : undefined };
    if (opts.policyRules && !c.policyEngineDiffers) res.policyRules = await cinderVerdict(suite, c, oracle.projectId, "policy");
    out.push(res);
  }
  return out;
}

export function mismatches(results: CaseResult[]): CaseResult[] {
  return results.filter((r) => r.oracle !== r.cinder || (r.policyRules !== undefined && r.policyRules !== r.oracle));
}
