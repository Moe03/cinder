import type { Scenario } from "../lib/types";
import { scenarios as crud } from "./crud";
import { scenarios as queries } from "./queries";
import { scenarios as cursors } from "./cursors";
import { scenarios as transforms } from "./transforms";
import { scenarios as types } from "./types";
import { scenarios as batches } from "./batches";
import { scenarios as transactions } from "./transactions";
import { scenarios as errors } from "./errors";
import { scenarios as realtime } from "./realtime";
import { scenarios as aggregates } from "./aggregates";
import { scenarios as vectors } from "./vectors";
import { scenarios as bundles } from "./bundles";
import { scenarios as int64 } from "./int64";
import { scenarios as numericIds } from "./numeric-ids";

export const allScenarios: Scenario[] = [
  ...crud,
  ...queries,
  ...cursors,
  ...transforms,
  ...types,
  ...batches,
  ...transactions,
  ...errors,
  ...realtime,
  ...aggregates,
  ...vectors,
  ...bundles,
  ...int64,
  ...numericIds,
];

const seen = new Set<string>();
for (const s of allScenarios) {
  if (seen.has(s.id)) throw new Error(`duplicate scenario id ${s.id}`);
  seen.add(s.id);
}
