// Child processes of the demo: each runs in its own process group with its output in a log file, and every
// group is killed when the demo exits (normally, on an error or on Ctrl-C), so nothing is left running.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export interface Proc {
  name: string;
  child: ChildProcess;
  log: string;
  exited: Promise<number | null>;
}

const procs: Proc[] = [];

export function start(name: string, cmd: string, args: string[], o: { env?: Record<string, string | undefined>; cwd?: string; logDir: string }): Proc {
  const log = join(o.logDir, `${name}.log`);
  const fd = openSync(log, "a");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...o.env })) if (v !== undefined) env[k] = v;
  const child = spawn(cmd, args, { cwd: o.cwd, env, stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const p = { name, child, log, exited };
  procs.push(p);
  return p;
}

function killGroup(p: Proc, sig: NodeJS.Signals): void {
  if (p.child.exitCode !== null || p.child.signalCode !== null || !p.child.pid) return;
  try {
    process.kill(-p.child.pid, sig);
  } catch {
    // already gone
  }
}

/** Stop one process group: SIGTERM, then SIGKILL after `graceMs`. */
export async function stop(p: Proc, graceMs = 5000): Promise<void> {
  killGroup(p, "SIGTERM");
  const t = setTimeout(() => killGroup(p, "SIGKILL"), graceMs);
  await Promise.race([p.exited, new Promise((r) => setTimeout(r, graceMs + 1000))]);
  clearTimeout(t);
  // A group can outlive its leader (gcloud starts the Pub/Sub emulator as a java child).
  killGroup(p, "SIGKILL");
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled(procs.splice(0).reverse().map((p) => stop(p)));
}

/** Synchronous last resort for process exit handlers. */
export function killAllNow(): void {
  for (const p of procs) killGroup(p, "SIGKILL");
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/** Poll until `check` returns true (errors count as false). Throws after `timeoutMs` with `what` in the message. */
export async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 30_000, everyMs = 200, proc?: Proc): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch {
      // not yet
    }
    if (proc && (proc.child.exitCode !== null || proc.child.signalCode !== null)) throw new Error(`${proc.name} exited while waiting for ${what}; see ${proc.log}`);
    await sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${proc ? `; see ${proc.log}` : ""}`);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run a command to completion; output goes to the log file. Resolves with the exit code and the output of this run. */
export async function run(name: string, cmd: string, args: string[], o: { env?: Record<string, string | undefined>; cwd?: string; logDir: string }): Promise<{ code: number; out: string }> {
  const log = join(o.logDir, `${name}.log`);
  const before = existsSync(log) ? statSync(log).size : 0;
  const p = start(name, cmd, args, o);
  const code = await p.exited;
  procs.splice(procs.indexOf(p), 1);
  const out = readFileSync(log).subarray(before).toString("utf8");
  return { code: code ?? 1, out };
}

/** The last pretty-printed JSON object in a command's output (the CLIs print their report last). */
export function lastJson(out: string): any {
  const i = out.lastIndexOf("\n{\n");
  const s = i >= 0 ? out.slice(i + 1) : out.startsWith("{\n") ? out : "";
  const end = s.lastIndexOf("\n}");
  if (!s || end < 0) throw new Error(`no JSON report in output:\n${out.slice(-800)}`);
  return JSON.parse(s.slice(0, end + 2));
}
