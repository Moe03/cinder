#!/usr/bin/env bun
// Runs a command with the Firebase emulators it needs, each on a free port with its own state, then stops them,
// also when the command fails or the run is interrupted. A package's `test` script uses it so `bun run test` (and
// scripts/test-all.ts) never depend on emulators someone started by hand, and never skip for want of one.
//
//   bun ../../scripts/with-emulators.ts firestore,auth,storage,pubsub [--project demo-x] [--storage-rules <file>] -- bun test src
//
// Firestore: Google's emulator jar, started directly by packages/parity-tests/emulator.sh (Java 11+).
// Auth, Storage, Pub/Sub: `firebase emulators:start --only ...` (the firebase CLI; override with CINDER_FIREBASE_CLI).
// Each firebase CLI run gets a private TMPDIR: the Storage emulator keeps its blobs under $TMPDIR/firebase/storage,
// which every emulator on the machine shares, and one that stops deletes the others' files.
//
// The command sees, as host:port on 127.0.0.1:
//   CINDER_TEST_FIRESTORE_EMULATOR  CINDER_TEST_AUTH_EMULATOR  CINDER_TEST_STORAGE_EMULATOR  CINDER_TEST_PUBSUB_EMULATOR
// plus CINDER_TEST_EMULATOR_PROJECT (the project id the emulators run as) and CINDER_TEST_REQUIRE_SERVICES=1, which
// turns the suites' "service not reachable" skips into failures.
// No emulator can start: exit 2 with the reason. Nothing is skipped.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const PARITY = join(ROOT, "packages", "parity-tests");
const KINDS = ["firestore", "auth", "storage", "pubsub"] as const;
type Kind = (typeof KINDS)[number];

const OPEN_STORAGE_RULES = "rules_version = '2';\nservice firebase.storage {\n  match /b/{bucket}/o {\n    match /{allPaths=**} {\n      allow read, write: if true;\n    }\n  }\n}\n";

export interface EmulatorSet {
  hosts: Partial<Record<Kind, string>>;
  project: string;
  /** Environment for the command (CINDER_TEST_* names). */
  env: Record<string, string>;
  stop(): Promise<void>;
}

export interface StartOptions {
  kinds: Kind[];
  /** Project id (default demo-cinder-test; demo- projects never reach Google). */
  project?: string;
  /** Storage rules file for the Storage emulator (default: allow everything). */
  storageRules?: string;
  /** Where emulator output goes when a start fails (default stderr). */
  log?: (line: string) => void;
}

const taken = new Set<number>();
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => (taken.has(port) ? freePort().then(res, rej) : (taken.add(port), res(port))));
    });
  });
}

async function answers(url: string, ms: number, alive: () => boolean = () => true): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    // Any HTTP answer counts (the Storage emulator answers 501 on its root).
    if (await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false)) return true;
    if (!alive()) return false;
    await Bun.sleep(250);
  }
  return false;
}

export class EmulatorStartError extends Error {}

/** Starts the emulators in `kinds`; throws EmulatorStartError (after stopping whatever did start) when one cannot. */
export async function startEmulators(opts: StartOptions): Promise<EmulatorSet> {
  const project = opts.project ?? "demo-cinder-test";
  if (!project.startsWith("demo-")) throw new EmulatorStartError(`emulator project ids must start with demo- (got ${project}), so nothing ever reaches Google`);
  const log = opts.log ?? ((l: string) => process.stderr.write(l + "\n"));
  const kinds = new Set(opts.kinds);
  const state = mkdtempSync(join(tmpdir(), "cinder-emulators-"));
  const hosts: Partial<Record<Kind, string>> = {};
  const stops: Array<() => Promise<void>> = [];
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await Promise.allSettled(stops.reverse().map((s) => s()));
    rmSync(state, { recursive: true, force: true });
  };

  try {
    // Never pick up real credentials.
    const baseEnv: Record<string, string | undefined> = { ...process.env };
    for (const k of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "FIREBASE_TOKEN", "FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST", "PUBSUB_EMULATOR_HOST"]) delete baseEnv[k];

    const work: Promise<void>[] = [];
    if (kinds.has("firestore")) {
      work.push(
        (async () => {
          const [port, ws] = [await freePort(), await freePort()];
          const env = {
            ...baseEnv,
            DOCSTORE_EMULATOR_PORT: String(port),
            DOCSTORE_EMULATOR_WS_PORT: String(ws),
            CINDER_EMULATOR_PROJECT: project,
            CINDER_EMULATOR_SINGLE_PROJECT: "false",
            CINDER_EMULATOR_PIDFILE: join(state, "firestore.pid"),
            CINDER_EMULATOR_LOG: join(state, "firestore.log"),
          };
          const run = (cmd: "start" | "stop") => Bun.spawn(["bash", join(PARITY, "emulator.sh"), cmd], { cwd: PARITY, env, stdout: "pipe", stderr: "pipe" });
          stops.push(async () => {
            await run("stop").exited;
          });
          const p = run("start");
          const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
          if (code !== 0) throw new EmulatorStartError(`the Firestore emulator did not start on 127.0.0.1:${port}; it needs Java 11+ and curl (packages/parity-tests/README.md)\n${out}${err}`);
          hosts.firestore = `127.0.0.1:${port}`;
        })()
      );
    }

    const viaCli = (["auth", "storage", "pubsub"] as const).filter((k) => kinds.has(k));
    if (viaCli.length) {
      work.push(
        (async () => {
          const cli = process.env.CINDER_FIREBASE_CLI || Bun.which("firebase");
          if (!cli) throw new EmulatorStartError(`the firebase CLI is needed for the ${viaCli.join(", ")} emulator(s): npm i -g firebase-tools (or set CINDER_FIREBASE_CLI)`);
          if (!Bun.which("java")) throw new EmulatorStartError("Java 11+ is needed for the Firebase emulators");
          const dir = join(state, "firebase");
          const tmp = join(state, "tmp");
          Bun.spawnSync(["mkdir", "-p", dir, tmp]);
          const ports = Object.fromEntries(await Promise.all([...viaCli, "hub", "logging"].map(async (k) => [k, await freePort()] as const))) as Record<string, number>;
          const emulators: Record<string, unknown> = { ui: { enabled: false }, singleProjectMode: false };
          for (const k of [...viaCli, "hub", "logging"]) emulators[k] = { host: "127.0.0.1", port: ports[k] };
          const cfg: Record<string, unknown> = { emulators };
          if (kinds.has("storage")) {
            writeFileSync(join(dir, "storage.rules"), opts.storageRules ? await Bun.file(opts.storageRules).text() : OPEN_STORAGE_RULES);
            cfg.storage = { rules: "storage.rules" };
          }
          writeFileSync(join(dir, "firebase.json"), JSON.stringify(cfg, null, 2));
          const proc = Bun.spawn([cli, "emulators:start", "--only", viaCli.join(","), "--project", project], {
            cwd: dir,
            env: { ...baseEnv, CI: "1", TMPDIR: tmp, FIREBASE_CLI_EXPERIMENTS: "" },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });
          let output = "";
          for (const s of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
            void (async () => {
              for await (const chunk of s) output += new TextDecoder().decode(chunk);
            })();
          }
          stops.push(async () => {
            if (proc.exitCode !== null) return;
            proc.kill("SIGINT");
            const done = await Promise.race([proc.exited.then(() => true), Bun.sleep(15_000).then(() => false)]);
            if (!done) proc.kill("SIGKILL");
          });
          const alive = () => proc.exitCode === null;
          // The CLI downloads an emulator on its first use: allow for that.
          for (const k of viaCli) {
            const url = k === "pubsub" ? `http://127.0.0.1:${ports[k]}/v1/projects/${project}/topics` : `http://127.0.0.1:${ports[k]}/`;
            if (!(await answers(url, 180_000, alive))) {
              throw new EmulatorStartError(`the ${k} emulator did not start (port ${ports[k]})\n--- firebase output ---\n${output.slice(-4000)}`);
            }
            hosts[k] = `127.0.0.1:${ports[k]}`;
          }
        })()
      );
    }
    const results = await Promise.allSettled(work);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length) throw new EmulatorStartError(failed.map((f) => (f.reason as Error).message ?? String(f.reason)).join("\n\n"));
  } catch (e) {
    await stop();
    if (e instanceof EmulatorStartError) throw e;
    throw new EmulatorStartError((e as Error).message ?? String(e));
  }

  const env: Record<string, string> = { CINDER_TEST_EMULATOR_PROJECT: project, CINDER_TEST_REQUIRE_SERVICES: "1" };
  for (const [k, v] of Object.entries(hosts)) env[`CINDER_TEST_${k.toUpperCase()}_EMULATOR`] = v!;
  log(`[emulators] ${Object.entries(hosts).map(([k, v]) => `${k} ${v}`).join(", ")} (project ${project})`);
  return { hosts, project, env, stop };
}

/** Parses `<kinds> [--project p] [--storage-rules f] -- <command...>`. */
function parseArgs(argv: string[]) {
  const sep = argv.indexOf("--");
  if (sep < 0 || sep === argv.length - 1) throw new Error("usage: with-emulators.ts firestore,auth,storage,pubsub [--project demo-x] [--storage-rules file] -- <command...>");
  const head = argv.slice(0, sep);
  const command = argv.slice(sep + 1);
  const kinds = (head.shift() ?? "").split(",").filter(Boolean) as Kind[];
  for (const k of kinds) if (!KINDS.includes(k)) throw new Error(`unknown emulator "${k}" (one of ${KINDS.join(", ")})`);
  let project: string | undefined;
  let storageRules: string | undefined;
  while (head.length) {
    const a = head.shift()!;
    if (a === "--project") project = head.shift();
    else if (a === "--storage-rules") storageRules = resolve(head.shift() ?? "");
    else throw new Error(`unknown option ${a}`);
  }
  return { kinds, project, storageRules, command };
}

if (import.meta.main) {
  const { kinds, project, storageRules, command } = parseArgs(process.argv.slice(2));
  let set: EmulatorSet | null = null;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      void (set?.stop() ?? Promise.resolve()).finally(() => process.exit(130));
    });
  }
  let code = 1;
  try {
    set = await startEmulators({ kinds, project, storageRules });
    const run = Bun.spawn(command, { env: { ...process.env, ...set.env }, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
    code = await run.exited;
  } catch (e) {
    if (!(e instanceof EmulatorStartError)) throw e;
    console.error(`with-emulators: ${e.message}`);
    code = 2;
  } finally {
    await set?.stop();
  }
  process.exit(code);
}
