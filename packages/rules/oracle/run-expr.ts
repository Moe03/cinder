import { FirestoreOracle } from "./firestore";
import { runSuite, mismatches } from "./harness";
import { expressionSuite } from "../corpus/expressions";
const o = new FirestoreOracle();
const res = await runSuite(o, expressionSuite());
const bad = mismatches(res);
for (const r of bad) console.log(`MISMATCH oracle=${r.oracle} cinder=${r.cinder}  ${r.case}${r.message ? "  (" + r.message.slice(0, 120) + ")" : ""}`);
console.log(`${res.length} cases, ${bad.length} mismatches`);
