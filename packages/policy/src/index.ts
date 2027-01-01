// @cinderdb/policy: a small, deny-by-default rules engine for browser access to a cinder database.
//
// You write the rules in TypeScript (Firestore's `firestore.rules` language is not supported) and pass
// the resulting policy to the realtime gateway. See ../README.md and ../examples/.

export type {
  Access,
  CheckOptions,
  CompositeFilter,
  Doc,
  FieldFilter,
  Filter,
  ListReq,
  PolicyContext,
  PolicyData,
  PolicyOptions,
  QuerySpec,
  Req,
  Rule,
  WriteInfo,
  WriteOp,
} from "./types";
export { createPolicy, matchRule, splitPath, type Policy } from "./engine";
export { Loader, Viewer, isId, lowerEmails } from "./context";
export { arrayContainsValues, eqConstraints, nameConstraintPaths, someConstraintAllows } from "./query";
export { affectedKeys, affectedSubKeys, applyWrite, splitFieldPath, subKeys } from "./writes";
