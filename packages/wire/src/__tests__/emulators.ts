// The Firebase emulators the wire parity tests compare against, project demo-wire (demo- projects never reach Google).
//
//   bun src/__tests__/emulators.ts start    start Firestore, Auth and Storage in the background, wait until up
//   bun src/__tests__/emulators.ts stop
//   bun src/__tests__/emulators.ts status
//   bun src/__tests__/emulators.ts env      print the WIRE_*_EMULATOR_HOST variables for these ports
//
// Ports come from WIRE_EMULATOR_HOST, WIRE_AUTH_EMULATOR_HOST and WIRE_STORAGE_EMULATOR_HOST (defaults
// 127.0.0.1:18980, 19999 and 19998, the ones the tests use when nothing is set). Hub and logging take the next
// ports up from the Firestore port, since firebase-tools cannot turn them off; the UI is off. Rules are open.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROJECT_ID = "demo-wire";
const split = (v: string) => {
  const [h, p] = v.split(":");
  return [h, Number(p)] as [string, number];
};
export const FIRESTORE = split(process.env.WIRE_EMULATOR_HOST || "127.0.0.1:18980");
export const AUTH = split(process.env.WIRE_AUTH_EMULATOR_HOST || "127.0.0.1:19999");
export const STORAGE = split(process.env.WIRE_STORAGE_EMULATOR_HOST || "127.0.0.1:19998");

const dir = join(import.meta.dir, ".emulators");
const PIDFILE = join(dir, "emulators.pid");
const LOG = join(dir, "emulators.log");

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

export async function emulatorsUp(): Promise<boolean> {
  const r = await Promise.allSettled([FIRESTORE, AUTH, STORAGE].map(([h, p]) => answers(`http://${h}:${p}/`)));
  return r.every((x) => x.status === "fulfilled" && x.value);
}

async function start() {
  if (await emulatorsUp()) return console.log("emulators already running");
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const open = (svc: string, m: string) => `rules_version = '2';\nservice ${svc} {\n  match ${m} {\n    match /{p=**} {\n      allow read, write: if true;\n    }\n  }\n}\n`;
  writeFileSync(join(dir, "firestore.rules"), open("cloud.firestore", "/databases/{database}/documents"));
  writeFileSync(join(dir, "storage.rules"), open("firebase.storage", "/b/{bucket}/o"));
  writeFileSync(
    join(dir, "firebase.json"),
    JSON.stringify(
      {
        firestore: { rules: "firestore.rules" },
        storage: { rules: "storage.rules" },
        emulators: {
          singleProjectMode: true,
          firestore: { host: FIRESTORE[0], port: FIRESTORE[1], websocketPort: FIRESTORE[1] + 1 },
          auth: { host: AUTH[0], port: AUTH[1] },
          storage: { host: STORAGE[0], port: STORAGE[1] },
          hub: { host: FIRESTORE[0], port: FIRESTORE[1] + 2 },
          logging: { host: FIRESTORE[0], port: FIRESTORE[1] + 3 },
          ui: { enabled: false },
        },
      },
      null,
      2
    )
  );
  const env = { ...process.env };
  // Never pick up real credentials.
  for (const k of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "FIREBASE_TOKEN"]) delete env[k];
  // A private temp dir: the Storage emulator keeps blobs under $TMPDIR/firebase/storage, shared machine-wide.
  env.TMPDIR = join(dir, "tmp");
  const out = Bun.file(LOG);
  const proc = Bun.spawn(["firebase", "emulators:start", "--only", "firestore,auth,storage", "--project", PROJECT_ID], { cwd: dir, env, stdout: out, stderr: out, stdin: "ignore" });
  proc.unref();
  writeFileSync(PIDFILE, String(proc.pid));
  for (let i = 0; i < 55; i++) {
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
  } catch {}
  rmSync(PIDFILE, { force: true });
  console.log(`stopped ${pid}`);
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "start") await start();
  else if (cmd === "stop") stop();
  else if (cmd === "status") console.log((await emulatorsUp()) ? "running" : "stopped");
  else if (cmd === "env") console.log(`WIRE_EMULATOR_HOST=${FIRESTORE.join(":")} WIRE_AUTH_EMULATOR_HOST=${AUTH.join(":")} WIRE_STORAGE_EMULATOR_HOST=${STORAGE.join(":")}`);
  else {
    console.error("usage: bun src/__tests__/emulators.ts start|stop|status|env");
    process.exit(2);
  }
}
