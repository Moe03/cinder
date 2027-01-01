// Every differential suite. Each suite is one rules file, its seed data and its request cases.
import type { RulesSuite } from "../oracle/harness";
import { expressionSuite } from "./expressions";
import { querySuite } from "./queries";
import { listProofSuite } from "./list-proofs";
import { writeSuite } from "./writes";
import * as social from "./files/social";
import * as business from "./files/business";
import * as misc from "./files/misc";

/** The realistic rules files (each one a typical app's firestore.rules). */
export function realWorldSuites(): RulesSuite[] {
  return [...Object.values(social), ...Object.values(business), ...Object.values(misc)];
}

export function allSuites(): RulesSuite[] {
  return [expressionSuite(), querySuite, listProofSuite(), writeSuite, ...realWorldSuites()];
}
