// One rule per collection, each queried once: how Firestore proves (or fails to prove) a list rule from the
// query's constraints. resource.data is the map the constraints pin down; other fields are unknown.

import type { RulesSuite } from "../oracle/harness";
import type { OracleQuery } from "../oracle/firestore";

type Probe = [cond: string, where: [string, string, unknown][], extra?: Partial<OracleQuery>];

// Collection names are c<index>; "$C" in a __name__ value stands for the probe's own collection.
const PROBES: Probe[] = [
  ["resource.data.age > 18", [["age", ">", 20.0]]],
  ["resource.data.age > 18", [["age", ">", 20.5]]],
  ["resource.data.age > 18.0", [["age", ">", 20]]],
  ["resource.data.age > 18.5", [["age", ">", 20.5]]],
  ["resource.data.age > 18", [["age", "==", 20.5]]],
  ["resource.data.age >= 18", [["age", ">", 18]]],
  ["request.query.offset == 0", []],
  ["request.query.offset == 2", [], {"offset": 2}],
  ["request.query.offset is int", []],
  ["request.query.limit == null", [], {"offset": 2}],
  ["resource.data.keys().hasOnly(['a'])", [["a", "==", 1]]],
  ["resource.data.keys().size() == 1", [["a", "==", 1]]],
  ["resource.data.keys() == ['a']", [["a", "==", 1]]],
  ["resource.data.keys().hasAll(['a'])", [["a", ">", 1]]],
  ["resource.data.keys().hasAll(['a'])", []],
  ["resource.data.size() > 0", [["a", "==", 1]]],
  ["resource.data == {'a': 1}", [["a", "==", 1]]],
  ["'a' in resource.data", [["a", "==", 1]]],
  ["'a' in resource.data", [["a", ">", 1]]],
  ["'b' in resource.data", [["a", "==", 1]]],
  ["!('b' in resource.data)", [["a", "==", 1]]],
  ["resource.data.get('x', 'd') == 'd'", []],
  ["resource.data.get('a', 'd') == 1", [["a", "==", 1]]],
  ["resource.data.get('a', 'd') > 0", [["a", ">", 1]]],
  ["resource.data.get(['m', 'k'], 0) == 1", [["m.k", "==", 1]]],
  ["resource.data.a is int", [["a", "==", 1]]],
  ["resource.data.a is int", [["a", ">", 1]]],
  ["resource.data.a == 1 || resource.data.b == 2", [["a", "==", 1]]],
  ["resource.data.b == 2 || resource.data.a == 1", [["a", "==", 1]]],
  ["resource.data.a != 2", [["a", "==", 1]]],
  ["resource.data.a != 2", [["a", ">", 3]]],
  ["resource.data.a < 2", [["a", "<", 1]]],
  ["resource.data.a != null", [["a", "!=", null]]],
  ["resource.data.a != null", [["a", ">", 1]]],
  ["resource.data.a == null", [["a", "==", null]]],
  ["!(resource.data.a > 5)", [["a", "<", 3]]],
  ["resource.data.a <= 5", [["a", "<", 3]]],
  ["resource.data.a > 1 && resource.data.a < 10", [["a", ">", 2], ["a", "<", 5]]],
  ["resource.data.tags.hasAny(['x'])", [["tags", "array-contains", "x"]]],
  ["resource.data.tags.hasAll(['x'])", [["tags", "array-contains", "x"]]],
  ["'x' in resource.data.tags", [["tags", "array-contains-any", ["x", "y"]]]],
  ["resource.data.tags == ['x']", [["tags", "==", ["x"]]]],
  ["resource.data.tags.size() == 1", [["tags", "==", ["x"]]]],
  ["'x' in resource.data.tags", [["tags", "==", ["x"]]]],
  ["resource.data.a in [1, 2]", [["a", "in", [1, 2]]]],
  ["resource.data.a in [1, 2]", [["a", "==", 1]]],
  ["resource.data.a in [1, 2]", [["a", ">", 1]]],
  ["id == 'x'", [["__name__", "in", ["$C/x", "$C/y"]]]],
  ["id == 'x' || id == 'y'", [["__name__", "in", ["$C/x", "$C/y"]]]],
  ["id == 'x'", [["__name__", ">", "$C/x"]]],
  ["resource.id == 'x' || true", []],
  ["resource.data.m.k == 1", [["m", "==", {"k": 1}]]],
  ["resource.data.m == {'k': 1}", [["m.k", "==", 1]]],
  ["request.resource == null", []],
  ["request.method == 'list'", []],
  ["resource.data.a == 1", [["a", "==", 1], ["a", "==", 2]]],
  ["resource.data.a == request.auth.uid", [["a", "==", "u1"]]],
  ["get(/databases/$(database)/documents/g/$(resource.data.g)).data.open", [["g", "==", "g1"]]],
  ["resource.data.a.size() == 3", [["a", "==", "abc"]]],
  ["resource.data.a.matches('a.*')", [["a", "==", "abc"]]],
  ["resource.data.a > 'a'", [["a", ">", "b"]]],
  ["resource.data.t > request.time", [["t", ">", {"__t": "ts", "s": 4000000000, "n": 0}]]],
  ["resource.data.a != 'x'", [["a", "not-in", ["x", "y"]]]],
  ["!(resource.data.a in ['x', 'y'])", [["a", "not-in", ["x", "y"]]]],
  ["resource.data.a > 0", [["a", "in", [1, 2]]]],
  ["resource.data.a == 1", [["a", "==", 1]], {"orderBy": [{"field": "b", "dir": "asc"}]}],
];

export function listProofSuite(): RulesSuite {
  const blocks = PROBES.map(([cond], i) => `    match /c${i}/{id} { allow list: if ${cond}; }`).join("\n");
  const rules = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
${blocks}
  }
}
`;
  return {
    name: "list-proofs",
    rules,
    seed: { "g/g1": { open: true } },
    cases: PROBES.map(([cond, where, extra], i) => ({
      name: `${cond} | ${JSON.stringify(where)}${extra ? " " + JSON.stringify(extra) : ""}`,
      auth: { uid: "u1" },
      op: {
        kind: "list" as const,
        query: {
          parent: `c${i}`,
          where: where.map(([field, op, value]) => ({ field, op, value: (typeof value === "string" ? value.replaceAll("$C", `c${i}`) : Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v.replaceAll("$C", `c${i}`) : v)) : value) as never })),
          ...(extra ?? {}),
        },
      },
      ...(where.some(([f]) => f === "__name__") ? { policyEngineDiffers: "the @cinderdb/policy engine answers __name__ queries with the get rule" } : {}),
    })),
  };
}
