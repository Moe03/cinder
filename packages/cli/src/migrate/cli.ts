// cinder migrate: one guided, resumable migration from a Firebase project to Cinder. See docs/migrate.md.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { CONFIG_FILE, defaultConfig, loadConfig, rehearsalOf, saveConfig, workDir, type MigrateConfig } from "./config";
import { consoleOutput, Ctx, type Flags } from "./context";
import { detectProject } from "./project";
import { runFlow, runStep } from "./runner";
import { ALL_STEPS, STEP_ORDER, StateStore, type FlowStep, type StepName } from "./state";
import { STEPS } from "./steps";

const USAGE = `Usage: cinder migrate <command> [options]

Commands:
  init                 write cinder.migrate.json from firebase.json and .firebaserc
  run                  every step in order, skipping finished ones (rehearsal: through cutover; live: through verify)
  status               what ran, how it ended, what is next
${ALL_STEPS.map((s) => `  ${s.padEnd(20)} ${STEPS[s].about}`).join("\n")}

Options:
  --config <file>              default ./${CONFIG_FILE}
  --dry-run                    read and report, write nothing (every command)
  --rehearsal, --to-emulator-rehearsal
                               run against the Firebase emulators, in .cinder/rehearsal/ with its own Postgres
                               (CINDER_REHEARSAL_DATABASE_URL); never touches the live migration
  --until <step>               run: stop after this step
  --redo <a,b>                 run: run these steps again even if done
  --force                      skip prerequisite and clean-git checks
  --json                       status: machine-readable

  init:      --project <id> --database <id> --mode live|rehearsal --overwrite
  export:    --dir <folder> --snapshot-time <time> (live), --fresh (take a new export)
  auth:      --users <auth:export file> --hash-config <file> (live), --allow-skipped
  verify:    --api (live: also compare with Firestore itself, read-only)
  codemod:   --admin switch|direct
  cutover:   --drained (live: after the drain check)
  rollback:  --i-am-rolling-back-live (live)
  finish:    --rewrite-urls (stored Google storage URLs become Cinder URLs)

Exit codes: 0 ok, 1 a step failed, 2 usage error, 3 waiting for you (see the printed instructions).`;

const BOOL = new Set(["dry-run", "rehearsal", "to-emulator-rehearsal", "force", "json", "overwrite", "fresh", "allow-skipped", "allow-empty", "api", "drained", "i-am-rolling-back-live", "rewrite-urls", "help"]);
const VALUE = new Set(["config", "until", "redo", "project", "database", "mode", "dir", "snapshot-time", "users", "hash-config", "admin"]);

class UsageError extends Error {}

export function parseArgv(argv: string[]): { cmd: string; flags: Flags } {
  const flags: Flags = {};
  let cmd = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (!a.startsWith("--")) {
      if (cmd) throw new UsageError(`unexpected argument ${a}`);
      cmd = a;
      continue;
    }
    const eq = a.indexOf("=");
    const key = a.slice(2, eq > 0 ? eq : undefined);
    if (BOOL.has(key)) {
      if (eq > 0) throw new UsageError(`--${key} takes no value`);
      flags[key] = true;
    } else if (VALUE.has(key)) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || (eq < 0 && v.startsWith("--"))) throw new UsageError(`--${key} needs a value`);
      flags[key] = v;
    } else throw new UsageError(`unknown option --${key}`);
  }
  if (flags["to-emulator-rehearsal"]) flags.rehearsal = true;
  return { cmd, flags };
}

function init(flags: Flags, configFile: string, json: boolean): number {
  const out = consoleOutput(json);
  if (existsSync(configFile) && !flags.overwrite) {
    out.line(`${relative(process.cwd(), configFile)} exists: edit it, or pass --overwrite to write it again.`);
    return 0;
  }
  const root = dirname(configFile);
  const d = detectProject(root);
  const project = (flags.project as string | undefined) ?? d.project;
  if (!project) throw new UsageError("no project id: add .firebaserc (firebase use --add) or pass --project <id>");
  const mode = ((flags.mode as string | undefined) ?? (flags.rehearsal ? "rehearsal" : "live")) as MigrateConfig["mode"];
  if (mode !== "live" && mode !== "rehearsal") throw new UsageError("--mode must be live or rehearsal");
  const c = defaultConfig(project, mode);
  c.database = (flags.database as string | undefined) ?? d.database ?? "(default)";
  c.files = { firebaseJson: d.firebaseJson, firestoreRules: d.firestoreRules, firestoreIndexes: d.firestoreIndexes, storageRules: d.storageRules, functions: d.functions };
  for (const k of Object.keys(c.files) as (keyof typeof c.files)[]) if (!c.files[k]) delete c.files[k];
  c.emulators = { firestore: d.emulators.firestore ?? "127.0.0.1:8080", auth: d.emulators.auth ?? "127.0.0.1:9099", storage: d.emulators.storage ?? "127.0.0.1:9199" };
  saveConfig(configFile, c);
  const work = workDir(configFile);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  // Exports, user files and hash parameters live here: never commit them.
  writeFileSync(join(work, ".gitignore"), "*\n");
  out.line(`Wrote ${relative(process.cwd(), configFile) || configFile} (project ${project}, database ${c.database}, mode ${mode}).`);
  out.detail(`found: ${Object.entries(c.files).map(([k, v]) => `${k} ${v}`).join(", ") || "no firebase.json files"}`);
  out.detail(`emulators: Firestore ${c.emulators.firestore}, Auth ${c.emulators.auth}, Storage ${c.emulators.storage}`);
  for (const n of d.notes) out.warn(n);
  out.line("");
  out.line("Next:");
  out.detail(`export ${c.postgres.urlEnv}=postgres://...        # the Cinder database`);
  if (mode === "live") {
    out.detail("export CINDER_REHEARSAL_DATABASE_URL=postgres://...   # a scratch database for the rehearsal");
    out.detail("cinder migrate run --rehearsal       # the whole flow against the emulators first");
    out.detail("cinder migrate run                   # then the real one, step by step");
  } else out.detail("cinder migrate run                   # the whole flow against the emulators");
  return 0;
}

function status(ctx: Ctx, json: boolean): number {
  const st = ctx.store.state;
  const interrupted = new Set(ctx.store.interrupted());
  if (json) {
    process.stdout.write(JSON.stringify({ mode: ctx.config.mode, rehearsal: ctx.rehearsalOverride, interrupted: [...interrupted], ...st }, null, 2) + "\n");
    return 0;
  }
  const o = ctx.out;
  o.line(`Migration of ${ctx.config.project} (${ctx.config.database}), ${ctx.rehearsal ? "rehearsal against the emulators" : "live"}${ctx.rehearsalOverride ? " (.cinder/rehearsal)" : ""}`);
  for (const s of ALL_STEPS) {
    const x = st.steps[s];
    const label = interrupted.has(s) ? "interrupted" : x.status;
    o.line(`  ${s.padEnd(10)} ${label.padEnd(12)} ${x.status === "failed" ? x.error ?? "" : x.summary ?? ""}${x.attempts > 1 ? `  (${x.attempts} attempts)` : ""}`);
  }
  if (st.export) o.line(`  export: ${relative(process.cwd(), st.export.dir) || st.export.dir} at ${st.export.snapshotTime}`);
  if (st.cutover) o.line(`  fence: cutover at ${st.cutover.at}, version ${st.cutover.cutoverVersion}`);
  for (const r of st.rollbacks ?? []) o.line(`  rollback at ${r.at}: ${r.sets} sets, ${r.deletes} deletes`);
  const next = STEP_ORDER.find((s) => st.steps[s].status !== "done" && st.steps[s].status !== "skipped");
  const flag = ctx.rehearsalOverride ? " --rehearsal" : "";
  o.line(next ? `Next: cinder migrate ${next}${flag}` : st.finished ? "Finished." : `Next: cinder migrate finish${flag} (or rollback${flag})`);
  return 0;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let parsed: { cmd: string; flags: Flags };
  try {
    parsed = parseArgv(argv);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  const { cmd, flags } = parsed;
  if (!cmd || flags.help || cmd === "help") {
    process.stdout.write(USAGE + "\n");
    return cmd || flags.help ? 0 : 2;
  }
  const json = !!flags.json;
  const configFile = resolve((flags.config as string | undefined) ?? CONFIG_FILE);
  try {
    if (cmd === "init") return init(flags, configFile, json);
    const known = cmd === "run" || cmd === "status" || (ALL_STEPS as string[]).includes(cmd);
    if (!known) throw new UsageError(`unknown command ${cmd}`);
    const raw = loadConfig(configFile, flags.rehearsal ? true : undefined);
    const override = !!flags.rehearsal && raw.mode === "live";
    const config = override ? rehearsalOf(raw) : raw;
    const store = new StateStore(workDir(configFile, override));
    const out = consoleOutput(json);
    const ctx = new Ctx(configFile, config, store, flags, out, override);
    if (cmd === "status") return status(ctx, json);
    if (!flags["dry-run"]) {
      const stale = store.lock();
      const cleanup = () => store.unlock();
      process.once("exit", cleanup);
      for (const s of store.interrupted()) out.line(`(${s} was interrupted${stale ? ` in pid ${stale}` : ""}: running it again is safe)`);
    }
    try {
      if (cmd === "run") {
        const until = flags.until as FlowStep | undefined;
        if (until && !(STEP_ORDER as readonly string[]).includes(until)) throw new UsageError(`--until ${until}: one of ${STEP_ORDER.join(", ")}`);
        const redo = ((flags.redo as string | undefined) ?? "").split(",").filter(Boolean) as StepName[];
        for (const r of redo) if (!(ALL_STEPS as string[]).includes(r)) throw new UsageError(`--redo ${r}: not a step`);
        const r = await runFlow(ctx, { until, redo });
        return r === "failed" ? 1 : r === "waiting" ? 3 : 0;
      }
      const r = await runStep(ctx, cmd as StepName);
      return r === "failed" ? 1 : r === "waiting" ? 3 : 0;
    } finally {
      await ctx.close();
      store.unlock();
    }
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`cinder migrate: ${(e as Error).message}\n`);
    return 1;
  }
}
