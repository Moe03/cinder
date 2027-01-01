// The Firebase emulators the compat parity tests compare against, on their own ports (Firestore 18280,
// Auth 19299, Storage 19298, hub 18240; no UI), project demo-cinder-wp2 (demo- projects never reach Google).
//
//   bun test/emulator/emulators.ts start    start in the background (needs firebase-tools and Java), wait until up
//   bun test/emulator/emulators.ts stop     stop them
//   bun test/emulator/emulators.ts status
//
// Tests only ever talk to 127.0.0.1.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROJECT_ID = "demo-cinder-wp2";
/** host:port -> [host, port]; scripts/with-emulators.ts (what `bun run test` uses) passes free ports this way. */
function hostPort(env: string | undefined, port: number): [string, number] {
  if (!env) return ["127.0.0.1", port];
  const i = env.lastIndexOf(":");
  return [env.slice(0, i), Number(env.slice(i + 1))];
}
const fsHost = hostPort(process.env.CINDER_TEST_FIRESTORE_EMULATOR, 18280);
const authHost = hostPort(process.env.CINDER_TEST_AUTH_EMULATOR, 19299);
export const EMULATORS = {
  firestore: fsHost,
  auth: `http://${authHost.join(":")}`,
  storage: hostPort(process.env.CINDER_TEST_STORAGE_EMULATOR, 19298),
};

const here = import.meta.dir;
const PIDFILE = join(here, "emulators.pid");
const LOG = join(here, "emulators.log");

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when all three emulators answer (CINDER_EMULATORS=off pretends they do not, to test the golden files).
 * With CINDER_TEST_REQUIRE_SERVICES=1 (bun run test) a missing emulator throws instead.
 */
export async function emulatorsUp(): Promise<boolean> {
  if (process.env.CINDER_EMULATORS === "off") return false;
  const results = await Promise.allSettled([
    answers(`http://${EMULATORS.firestore.join(":")}/`),
    answers(`${EMULATORS.auth}/`),
    answers(`http://${EMULATORS.storage.join(":")}/`),
  ]);
  const up = results.every((r) => r.status === "fulfilled" && r.value);
  if (!up && process.env.CINDER_TEST_REQUIRE_SERVICES === "1") {
    throw new Error(`[cinder tests] the Firebase emulators (${EMULATORS.firestore.join(":")}, ${EMULATORS.auth}, ${EMULATORS.storage.join(":")}) are not reachable and CINDER_TEST_REQUIRE_SERVICES=1`);
  }
  return up;
}

async function start() {
  if (await emulatorsUp()) return console.log("emulators already running");
  const env = { ...process.env };
  // Never pick up real credentials.
  for (const k of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "FIREBASE_TOKEN"]) delete env[k];
  // A private temp dir: the Storage emulator keeps its blobs under $TMPDIR/firebase/storage, which every emulator
  // on the machine shares, and another one stopping removes them (ENOENT, then the CLI exits).
  const tmp = join(import.meta.dir, ".tmp");
  mkdirSync(tmp, { recursive: true });
  env.TMPDIR = tmp;
  const out = Bun.file(LOG);
  const proc = Bun.spawn(["firebase", "emulators:start", "--only", "firestore,auth,storage", "--project", PROJECT_ID], {
    cwd: here,
    env,
    stdout: out,
    stderr: out,
    stdin: "ignore",
  });
  proc.unref();
  writeFileSync(PIDFILE, String(proc.pid));
  for (let i = 0; i < 50; i++) {
    if (await emulatorsUp()) return console.log(`emulators up (pid ${proc.pid}, log ${LOG})`);
    if (proc.exitCode !== null) break;
    await Bun.sleep(1000);
  }
  console.error(`emulators did not come up; see ${LOG}`);
  process.exit(1);
}

function stop() {
  if (!existsSync(PIDFILE)) return console.log("no pid file; nothing to stop");
  const pid = Number(readFileSync(PIDFILE, "utf8"));
  try {
    process.kill(pid, "SIGINT");
  } catch {
    // already gone
  }
  rmSync(PIDFILE, { force: true });
  console.log(`stopped ${pid}`);
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "start") await start();
  else if (cmd === "stop") stop();
  else if (cmd === "status") console.log((await emulatorsUp()) ? "running" : "stopped");
  else {
    console.error("usage: bun test/emulator/emulators.ts start|stop|status");
    process.exit(2);
  }
}
