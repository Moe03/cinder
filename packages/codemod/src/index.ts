// @cinderdb/codemod: move an app's imports from Firebase to Cinder.
//
//   import { runCodemod, formatReport } from "@cinderdb/codemod";
//   const report = await runCodemod({ root: ".", write: true, urls: { firestoreUrl: "wss://db.example.com/docstore/ws" } });
//   console.log(formatReport(report));
//
// Command line: cinder-codemod [--write] [--admin switch|direct] [--json] [paths...]

export { runCodemod, formatReport, type CodemodOptions, type CodemodReport } from "./run";
export { transformSource, cinderBlock, type CinderUrls, type Finding, type FindingKind, type Rewrite, type TransformOptions, type TransformResult } from "./transform";
export { resolveExports, type ModuleExports } from "./exports";
export { moduleTable, adminModules, CLIENT_MODULES, FUNCTIONS_MODULES, CAVEATS, isFirebaseSpecifier, packageOf, type AdminTarget, type ModuleRule } from "./map";
export { unifiedDiff } from "./diff";
