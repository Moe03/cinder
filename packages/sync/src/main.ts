// cinder-sync: the live copy from Cloud Firestore to Postgres, its checks, the cutover fence and the replay back.
// Counts only in logs; never document data, never secrets.
//
//   cinder-sync consumer          long-running: pull Pub/Sub and apply, for every selected target at once, each with
//                                 GET http://127.0.0.1:<statusPort>/status (JSON counts) and /healthz
//   cinder-sync reconcile         one reconcile pass per target (compare a sample with Firestore, repair in apply mode)
//   cinder-sync completeness      one completeness pass per target (Cloud Monitoring write counts vs received events)
//   cinder-sync existcheck        one existence-check pass per target (catches deletes that were never delivered)
//   cinder-sync checks            reconcile + completeness + existcheck, for a timer
//   cinder-sync migrate           create the live copy's tables (cdc_*) in every target's schema; idempotent.
//                                 Every command that needs them also creates them on first use.
//   cinder-sync status            the latest stats from Postgres
//   cinder-sync authority [postgres|firestore] [--apply]
//                                 print the write authority, or set it. postgres = the cutover fence (run during the
//                                 write freeze with the live copy's lag at 0): the live copy then never overwrites a
//                                 row the Postgres side wrote. firestore = rollback. Without --apply it only prints.
//   cinder-sync drain-check --stop <ISO> [--quiet-minutes 5]
//                                 prove the live copy has drained after the last Firestore writer stopped
//   cinder-sync reverse-replay [--apply [--i-am-rolling-back-live]] ...
//                                 replay Postgres-side writes back to Firestore (rollback); see reverse-replay.ts
//   cinder-sync sweep --coll <c> --field <f> --from <ISO> --to <ISO> [--unit ms|s] [--parents-file f]
//   cinder-sync audit             which Postgres rows the live copy would replace, and which only Postgres has
//
// Common options:
//   --config <file>     targets file (default CINDER_SYNC_CONFIG, else the CINDER_SYNC_* variables; config.ts)
//   --target <name>     only this target (repeatable). Commands that act on one target (authority with a value,
//                       drain-check, reverse-replay, sweep, audit) need exactly one.
//
// Exit codes: 0 ok, 1 a target failed or a check alerted (or not drained), 2 usage.

import { readFileSync } from "node:fs";
import { loadSyncConfig, selectTargets, type SyncTarget } from "./config";
import { runDrainCheck } from "./drain-check";
import { firestoreExists } from "./existcheck";
import { audit } from "./ownership";
import { chooseTarget, runReverseReplay } from "./reverse-replay";
import { runSweep } from "./sweep";
import { jsonLogger, TargetRuntime } from "./target";

const USAGE = `usage: cinder-sync <command> [--config file] [--target name]...

commands:
  migrate                            create the live copy's tables (idempotent; other commands also do it)
  consumer                           pull Pub/Sub and apply (long-running)
  reconcile | completeness | existcheck | checks
                                     one check pass per target
  status                             the latest stats from Postgres
  authority [postgres|firestore] [--apply]
                                     print or set the write authority (the cutover fence)
  drain-check --stop <ISO> [--quiet-minutes 5]
  reverse-replay [--apply [--i-am-rolling-back-live]] ...
  sweep --coll <c> --field <f> --from <ISO> --to <ISO>
  audit

--config defaults to CINDER_SYNC_CONFIG, else the CINDER_SYNC_* variables. Details: the @cinderdb/sync README.`;

class UsageError extends Error {}

const COMMANDS = new Set(["migrate", "consumer", "reconcile", "completeness", "existcheck", "checks", "status", "authority", "drain-check", "reverse-replay", "sweep", "audit"]);

export interface Args {
  cmd: string;
  positional: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN_FLAGS = new Set(["apply", "i-am-rolling-back-live", "overwrite-newer", "no-firestore-read", "include-pending", "help"]);

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") {
      flags.set("help", ["true"]);
      continue;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, ["true"]);
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`--${name} needs a value`);
    flags.set(name, [...(flags.get(name) ?? []), v]);
    i++;
  }
  // The command is the first word, also after options (cinder-sync --config f status).
  const [cmd = "", ...rest] = positional;
  return { cmd, positional: rest, flags };
}

const flag = (a: Args, n: string) => a.flags.get(n)?.at(-1);
const has = (a: Args, n: string) => a.flags.has(n);

/** Run fn for every target concurrently; each failure is logged on its own. Returns true when all succeeded. */
async function forEachTarget(targets: SyncTarget[], fn: (rt: TargetRuntime) => Promise<boolean | void>): Promise<boolean> {
  const results = await Promise.allSettled(
    targets.map(async (t) => {
      const rt = new TargetRuntime(t);
      try {
        return await fn(rt);
      } finally {
        await rt.close();
      }
    })
  );
  let ok = true;
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      ok = false;
      jsonLogger(targets[i].name)("FAILED", { error: String((r.reason as Error)?.message ?? r.reason).slice(0, 300) });
    } else if (r.value === false) ok = false;
  });
  return ok;
}

function one(targets: SyncTarget[], cmd: string): SyncTarget {
  if (targets.length !== 1) throw new UsageError(`${cmd} acts on one target: pass --target <name> (configured: ${targets.map((t) => t.name).join(", ")})`);
  return targets[0];
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv);
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (!a.cmd || a.cmd === "help" || has(a, "help")) {
    console.log(USAGE);
    return a.cmd || has(a, "help") ? 0 : 2;
  }
  if (!COMMANDS.has(a.cmd)) {
    console.error(`unknown command ${a.cmd}\n${USAGE}`);
    return 2;
  }
  let targets: SyncTarget[];
  try {
    targets = selectTargets(loadSyncConfig({ file: flag(a, "config") }), a.flags.get("target") ?? []);
  } catch (e) {
    console.error(String((e as Error).message));
    return 2;
  }

  try {
    switch (a.cmd) {
      case "migrate":
        return (await forEachTarget(targets, async (rt) => {
          await rt.ensureSchema();
          console.log(JSON.stringify({ target: rt.cfg.name, schema: rt.cfg.schema, migrated: true }));
        }))
          ? 0
          : 1;
      case "consumer": {
        const ac = new AbortController();
        for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => ac.abort());
        return (await forEachTarget(targets, (rt) => rt.runConsumer(ac.signal))) ? 0 : 1;
      }
      case "reconcile":
        return (await forEachTarget(targets, async (rt) => void (await rt.reconcile()))) ? 0 : 1;
      case "completeness":
        return (await forEachTarget(targets, async (rt) => !(await rt.completeness()).alert)) ? 0 : 1;
      case "existcheck":
        return (await forEachTarget(targets, async (rt) => (await rt.existCheck()).goneMissed === 0)) ? 0 : 1;
      case "checks":
        return (await forEachTarget(targets, async (rt) => {
          // The three checks of one target are independent reads; run them together and report each.
          const [rec, comp, ex] = await Promise.allSettled([rt.reconcile(), rt.completeness(), rt.existCheck()]);
          let ok = true;
          for (const [name, r] of [["reconcile", rec], ["completeness", comp], ["existcheck", ex]] as const) {
            if (r.status === "rejected") {
              ok = false;
              rt.log(`${name} FAILED`, { error: String((r.reason as Error)?.message ?? r.reason).slice(0, 300) });
            }
          }
          if (comp.status === "fulfilled" && comp.value.alert) ok = false;
          if (ex.status === "fulfilled" && ex.value.goneMissed > 0) ok = false;
          return ok;
        }))
          ? 0
          : 1;
      case "status":
        return (await forEachTarget(targets, async (rt) => {
          await rt.ensureSchema();
          console.log(JSON.stringify({ ...(await rt.status()), mode: rt.mode() }, null, 1));
        }))
          ? 0
          : 1;
      case "authority": {
        const want = a.positional[0];
        if (!want) {
          return (await forEachTarget(targets, async (rt) => console.log(JSON.stringify({ target: rt.cfg.name, ...(await rt.readAuthority()) })))) ? 0 : 1;
        }
        if (want !== "postgres" && want !== "firestore") throw new UsageError("usage: cinder-sync authority [postgres|firestore] [--apply]");
        const rt = new TargetRuntime(one(targets, "authority"));
        try {
          console.log("current", JSON.stringify(await rt.readAuthority()));
          if (!has(a, "apply")) {
            console.log(`dry run: would set authority=${want}${want === "postgres" ? " with cutover_version = head of docstore_version_seq" : " and clear the fence"}; add --apply`);
            return 0;
          }
          console.log("set", JSON.stringify(await rt.setAuthority(want, `set by cinder-sync authority at ${new Date().toISOString()}`)));
          return 0;
        } finally {
          await rt.close();
        }
      }
      case "drain-check": {
        const t = one(targets, "drain-check");
        const rt = new TargetRuntime(t);
        try {
          await rt.ensureSchema();
        } finally {
          await rt.close();
        }
        const stop = Date.parse(flag(a, "stop") ?? "");
        if (!Number.isFinite(stop)) throw new UsageError("usage: cinder-sync drain-check --stop <ISO time the last Firestore writer stopped> [--quiet-minutes 5]");
        const rep = await runDrainCheck(t, { stop, quietMinutes: Number(flag(a, "quiet-minutes") ?? 5) });
        console.log(JSON.stringify(rep, null, 1));
        return rep.verdict === "DRAINED" ? 0 : 1;
      }
      case "reverse-replay": {
        const t = one(targets, "reverse-replay");
        const apply = has(a, "apply");
        const target = chooseTarget(t, {
          apply,
          live: has(a, "i-am-rolling-back-live"),
          emulatorHost: process.env.FIRESTORE_EMULATOR_HOST,
          emulatorProject: flag(a, "emulator-project"),
        });
        const rt = new TargetRuntime(t);
        try {
          await rt.ensureSchema();
          const since = flag(a, "since-version");
          const fence = flag(a, "fence-time");
          const rep = await runReverseReplay({
            pool: rt.pool,
            target,
            apply,
            rules: t.rules,
            sinceVersion: since !== undefined ? Number(since) : undefined,
            fenceTimeMicros: fence ? Date.parse(fence) * 1000 : undefined,
            batch: Number(flag(a, "batch") ?? 500),
            ratePerSec: Number(flag(a, "rate") ?? 500),
            overwriteNewer: has(a, "overwrite-newer"),
            noFirestoreRead: has(a, "no-firestore-read"),
            includePending: has(a, "include-pending"),
            log: rt.log,
          });
          console.log(JSON.stringify({ target: `${target.project}/${target.database}${target.isEmulator ? " (emulator)" : " (LIVE)"}`, ...rep }, null, 1));
          return rep.failed ? 1 : 0;
        } finally {
          await rt.close();
        }
      }
      case "sweep": {
        const t = one(targets, "sweep");
        const coll = flag(a, "coll");
        const field = flag(a, "field");
        const from = flag(a, "from");
        const to = flag(a, "to");
        if (!coll || !field || !from || !to) throw new UsageError("usage: cinder-sync sweep --coll <c> --field <f> --from <ISO> --to <ISO> [--unit ms|s] [--parents-file f]");
        const pf = flag(a, "parents-file");
        const parents = pf ? readFileSync(pf, "utf8").split("\n").map((x) => x.trim()).filter(Boolean) : undefined;
        const rt = new TargetRuntime(t);
        try {
          await rt.ensureSchema();
          const rep = await runSweep({ pool: rt.pool, fs: rt.fs, coll, field, from, to, unit: (flag(a, "unit") ?? "ms") as "ms" | "s", parents });
          console.log(JSON.stringify(rep));
          return rep.missing ? 1 : 0;
        } finally {
          await rt.close();
        }
      }
      case "audit": {
        const t = one(targets, "audit");
        const rt = new TargetRuntime(t);
        try {
          await rt.ensureSchema();
          console.log(JSON.stringify(await audit(rt.pool, firestoreExists(rt.fs), { rules: t.rules, samplePerClass: Number(flag(a, "samples") ?? 5) }), null, 1));
          return 0;
        } finally {
          await rt.close();
        }
      }
      default:
        throw new UsageError(USAGE);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      return 2;
    }
    console.error(JSON.stringify({ ts: new Date().toISOString(), svc: "cinder-sync", msg: "FAILED", error: String((e as Error).message).slice(0, 300) }));
    return 1;
  }
}

