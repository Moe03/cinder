// @cinderdb/rules: runs firestore.rules and storage.rules on Cinder.
//
// createRulesPolicy(source, { data }) gives a gateway policy with Firestore's semantics; createStorageAuthorize()
// gives the `authorize` callback of @cinderdb/storage; checkRules() reports what a rules file uses that Cinder
// cannot run. See ../README.md and docs/rules.md.

export type * from "./ast";
export { parseRules, parseExpression, RulesSyntaxError } from "./parser";
export { compileRules, decide, matchPattern, type CompiledRules, type Decision, type RequestMethod, type ServiceKind } from "./ruleset";
export {
  authValue,
  compileFirestoreRules,
  compileFirestorePolicyRules,
  createRulesPolicy,
  FirestoreEngine,
  type FirestoreRulesOptions,
  type RulesPolicy,
} from "./firestore";
export { RulesEvalError, fromWire } from "./values";
export {
  compileStorageRules,
  createStorageAuthorize,
  metadataReader,
  objectResource,
  StorageEngine,
  type StorageAuthorizeContext,
  type StorageAuthorizeResult,
  type StorageRulesOptions,
  type StoredObjectMetadata,
} from "./storage";
export { RulesCompileError, staticProblems, type RulesProblem } from "./static";
export { checkRules, formatProblems, type CheckProblem, type CheckResult, type Severity } from "./check";
