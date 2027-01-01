// .cinder/state.json: which steps ran, how they ended, and the facts later steps need (the export folder, the
// cutover fence). Written atomically after every change, so a run killed at any point leaves the last good state.
// .cinder/lock holds the pid of the run in progress; a lock whose process is gone is taken over (and the step it
// was in is reported as interrupted and run again: every step is idempotent).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STEP_ORDER = ["doctor", "plan", "provision", "export", "backfill", "livecopy", "auth", "storage", "indexes", "rules", "codemod", "verify", "cutover"] as const;
export const MANUAL_STEPS = ["rollback", "finish"] as const;
export type FlowStep = (typeof STEP_ORDER)[number];
export type StepName = FlowStep | (typeof MANUAL_STEPS)[number];
export const ALL_STEPS: StepName[] = [...STEP_ORDER, ...MANUAL_STEPS];

export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped" | "waiting";

export interface StepState {
  status: StepStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  pid?: number;
  summary?: string;
  error?: string;
  /** Step-specific numbers, kept for status and for later steps. */
  result?: Record<string, unknown>;
}

export interface MigrateState {
  version: 1;
  createdAt: string;
  updatedAt: string;
  steps: Record<StepName, StepState>;
  /** The Firestore export the backfill and verify use. */
  export?: { dir: string; snapshotTime: string; source: "emulator" | "gcloud" };
  /** Set by cutover: the fence. */
  cutover?: { at: string; cutoverVersion: number };
  /** Set by each rollback. */
  rollbacks?: { at: string; sets: number; deletes: number; cutoverVersion: number }[];
  /** Set by finish. */
  finished?: { at: string };
}

export function emptyState(): MigrateState {
  const now = new Date().toISOString();
  const steps = {} as Record<StepName, StepState>;
  for (const s of ALL_STEPS) steps[s] = { status: "pending", attempts: 0 };
  return { version: 1, createdAt: now, updatedAt: now, steps };
}

export class StateStore {
  readonly file: string;
  readonly lockFile: string;
  state: MigrateState;
  private locked = false;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "state.json");
    this.lockFile = join(dir, "lock");
    this.state = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as MigrateState) : emptyState();
    for (const s of ALL_STEPS) this.state.steps[s] ??= { status: "pending", attempts: 0 };
  }

  save(): void {
    this.state.updatedAt = new Date().toISOString();
    writeFileSync(this.file + ".tmp", JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }

  /**
   * Take the lock. Returns the pid of an earlier run that died holding it (its step is then reported as
   * interrupted), or null. Throws when another run is alive.
   */
  lock(): number | null {
    let stale: number | null = null;
    if (existsSync(this.lockFile)) {
      const pid = Number(readFileSync(this.lockFile, "utf8").trim());
      if (pid && pid !== process.pid && alive(pid)) throw new Error(`another cinder migrate is running (pid ${pid}); wait for it, or stop it first`);
      stale = pid || null;
    }
    writeFileSync(this.lockFile + ".tmp", String(process.pid));
    renameSync(this.lockFile + ".tmp", this.lockFile);
    this.locked = true;
    return stale;
  }

  unlock(): void {
    if (!this.locked) return;
    try {
      if (existsSync(this.lockFile) && Number(readFileSync(this.lockFile, "utf8").trim()) === process.pid) rmSync(this.lockFile);
    } catch {
      // best effort: a stale lock is taken over by the next run anyway
    }
    this.locked = false;
  }

  step(name: StepName): StepState {
    return this.state.steps[name];
  }

  /** Steps left "running" by a process that is gone. */
  interrupted(): StepName[] {
    return ALL_STEPS.filter((s) => this.state.steps[s].status === "running" && !(this.state.steps[s].pid && this.state.steps[s].pid !== process.pid && alive(this.state.steps[s].pid!)));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}
