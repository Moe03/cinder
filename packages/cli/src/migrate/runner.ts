// Runs steps against the state file: marks a step running before it starts (so a killed run is detected), records
// how it ended, and drives `run` through the flow in order, skipping finished steps.

import type { Ctx } from "./context";
import { STEP_ORDER, type FlowStep, type StepName } from "./state";
import { STEPS, StepFailure } from "./steps";

export type RunResult = "done" | "skipped" | "waiting" | "failed";

/**
 * Fault injection for the resume tests: CINDER_MIGRATE_FAULT=<step>:<before|mid|after> kills this process with
 * SIGKILL at that point (before: marked running, nothing done; mid: inside the step's work; after: work done, not
 * yet recorded). Off unless the variable is set.
 */
function fault(step: StepName, phase: "before" | "mid" | "after"): void {
  const f = process.env.CINDER_MIGRATE_FAULT;
  if (f && f === `${step}:${phase}`) process.kill(process.pid, "SIGKILL");
}

const MARK: Record<RunResult, string> = { done: "ok  ", skipped: "skip", waiting: "wait", failed: "FAIL" };

export async function runStep(ctx: Ctx, name: StepName): Promise<RunResult> {
  const def = STEPS[name];
  const s = ctx.store.step(name);
  const o = ctx.out;
  o.line(`${ctx.dryRun ? "[dry run] " : ""}${def.title}: ${def.about}`);
  if (!ctx.dryRun) {
    s.status = "running";
    s.attempts++;
    s.pid = process.pid;
    s.startedAt = new Date().toISOString();
    delete s.error;
    ctx.store.save();
  }
  fault(name, "before");
  try {
    const out = await def.run(ctx, { mid: () => fault(name, "mid") });
    fault(name, "after");
    if (!ctx.dryRun) {
      s.status = out.status;
      s.summary = out.summary;
      s.result = out.result;
      s.finishedAt = new Date().toISOString();
      delete s.pid;
      ctx.store.save();
    }
    o.line(`  ${MARK[out.status]} ${name}: ${out.summary}`);
    return out.status;
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    if (!ctx.dryRun) {
      s.status = "failed";
      s.error = msg;
      if (e instanceof StepFailure && e.result) s.result = e.result;
      s.finishedAt = new Date().toISOString();
      delete s.pid;
      ctx.store.save();
    }
    o.line(`  ${MARK.failed} ${name}: ${msg}`);
    if (!(e instanceof StepFailure) && process.env.CINDER_MIGRATE_DEBUG) o.line(String((e as Error)?.stack));
    return "failed";
  }
}

export interface RunFlowOptions {
  /** Last step to run (default: cutover in a rehearsal, verify live: cutover needs --drained, given on its own). */
  until?: FlowStep;
  /** Steps to run again even when done. */
  redo?: StepName[];
}

/** Every step of the flow in order, skipping the ones already done. Stops at the first that fails or waits. */
export async function runFlow(ctx: Ctx, o: RunFlowOptions = {}): Promise<RunResult> {
  const last = o.until ?? (ctx.rehearsal ? "cutover" : "verify");
  const end = STEP_ORDER.indexOf(last);
  if (end < 0) throw new Error(`--until ${last}: not a step of the flow (${STEP_ORDER.join(", ")})`);
  const redo = new Set(o.redo ?? []);
  for (const name of STEP_ORDER.slice(0, end + 1)) {
    const s = ctx.store.step(name);
    if ((s.status === "done" || s.status === "skipped") && !redo.has(name)) {
      ctx.out.line(`  ${MARK[s.status]} ${name}: ${s.summary ?? "done earlier"} (earlier run)`);
      continue;
    }
    const r = await runStep(ctx, name);
    if (r === "failed") {
      if (ctx.dryRun) {
        ctx.out.line(`  (dry run: later steps depend on ${name}; stopping here)`);
        return "failed";
      }
      ctx.out.line("");
      ctx.out.line(`Stopped at ${name}. Fix it and run \`cinder migrate run${ctx.rehearsalOverride ? " --rehearsal" : ""}\` again: finished steps are not repeated.`);
      return "failed";
    }
    if (r === "waiting") {
      ctx.out.line("");
      const flag = ctx.rehearsalOverride ? " --rehearsal" : "";
      ctx.out.line(`Waiting at ${name}: do what it printed above, then run \`cinder migrate ${name}${flag}\` (or \`cinder migrate run${flag}\`) again.`);
      return "waiting";
    }
  }
  ctx.out.line("");
  if (last === "cutover" && ctx.store.step("cutover").status === "done") {
    ctx.out.line(ctx.rehearsal ? `Rehearsal complete: Cinder holds everything and owns the writes. Try \`cinder migrate rollback${ctx.rehearsalOverride ? " --rehearsal" : ""}\` to prove the way back.` : "Cut over. Watch the app, then `cinder migrate finish`.");
  } else if (!ctx.rehearsal && last === "verify") {
    ctx.out.line("Everything is copied and verified. Cutover is a separate command: `cinder migrate cutover` tells you how to freeze writes and prove the drain.");
  }
  return "done";
}
