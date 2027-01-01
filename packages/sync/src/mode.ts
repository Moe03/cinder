// The live copy's kill switch, per target: a small file that holds apply | observe | off.
//   apply    pull from the apply subscription and write to Postgres
//   observe  pull from the observe subscription, decide and count, write nothing
//   off      pull nothing (Pub/Sub keeps the backlog, 7 days by default)
// Read by the consumer every 10 s and by every reconcile and existence-check pass. A missing or unreadable file
// falls back to the target's defaultMode, which itself defaults to "off": a broken mode file never turns writes on.

import { readFileSync } from "node:fs";

export type CdcMode = "apply" | "observe" | "off";

export function parseMode(v: string | undefined): CdcMode | undefined {
  const s = (v ?? "").trim();
  return s === "apply" || s === "observe" || s === "off" ? s : undefined;
}

export function readModeFile(file: string | undefined, fallback: CdcMode = "off"): CdcMode {
  if (file) {
    try {
      const m = parseMode(readFileSync(file, "utf8"));
      if (m) return m;
    } catch {
      // missing or unreadable: fall back
    }
  }
  return fallback;
}
