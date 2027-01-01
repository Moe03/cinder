// Small helpers for the unit tests: in-memory data and one-expression rules files.
import type { Doc, PolicyContext } from "@cinderdb/policy";
import { createRulesPolicy } from "../firestore";

export function memory(docs: Record<string, Doc> = {}) {
  const m = new Map(Object.entries(docs));
  return { m, data: { getDoc: async (p: string) => structuredClone(m.get(p) ?? null) } };
}

export const user = (uid: string, claims: Record<string, unknown> = {}): PolicyContext => ({ uid, claims: { sub: uid, user_id: uid, ...claims } });
export const anon: PolicyContext = { uid: null, claims: {} };

/** True when `expr` evaluates to true as a get condition on /t/doc (errors deny, as in Firebase). */
export async function holds(expr: string, docs: Record<string, Doc> = {}, ctx: PolicyContext = user("alice")): Promise<boolean> {
  const rules = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /t/{id} { allow get: if ${expr}; }
  }
}`;
  return createRulesPolicy(rules, { data: memory(docs).data, now: () => new Date("2026-06-01T12:00:00.123Z") }).check(ctx, "read", "t/doc");
}
