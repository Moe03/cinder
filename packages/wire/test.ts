#!/usr/bin/env bun
// `bun run test` (and scripts/test-all.ts): every wire suite, with emulators of its own.
//
// Starts Google's Firestore emulator (packages/parity-tests/emulator.sh, the jar run directly) and the Auth and
// Storage emulators (the firebase CLI, `firebase emulators:start --only auth,storage`) on free ports with their own
// state, runs `bun test src` against them, then stops them, also when the run fails or is interrupted.
// Nothing is skipped silently: without Java, the emulator jar or the firebase CLI the test fails and says why, and
// a suite that still reports an unreachable emulator fails the run. The one optional suite is the Python client
// (python-client.test.ts), which runs when WIRE_PYTHON names a Python with google-cloud-firestore.
//
//   WIRE_FIREBASE_CLI   the firebase CLI to run (default: `firebase` on PATH)
//
// Extra arguments go to `bun test` (for example a file filter).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HERE = import.meta.dir;
const PARITY = join(HERE, "..", "parity-tests");

function freePort(taken: Set<number>): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => (taken.has(port) ? freePort(taken).then(res, rej) : (taken.add(port), res(port))));
    });
  });
}

async function up(url: string, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    // Any HTTP answer counts (the Storage emulator answers 501 on its root).
    if (await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false)) return true;
    await Bun.sleep(250);
  }
  return false;
}

const taken = new Set<number>();
const [fsPort, fsWsPort, authPort, storagePort, hubPort, loggingPort] = [
  await freePort(taken),
  await freePort(taken),
  await freePort(taken),
  await freePort(taken),
  await freePort(taken),
  await freePort(taken),
];
const state = mkdtempSync(join(tmpdir(), "cinder-wire-emulators-"));
// The Storage emulator keeps its blobs in $TMPDIR/firebase/storage, which every emulator on the machine shares, and
// one that stops deletes the folder: uploads then fail with 500 and the SDK retries until the test times out.
const emulatorTmp = join(state, "tmp");
mkdirSync(emulatorTmp);
const fsEnv = {
  ...process.env,
  DOCSTORE_EMULATOR_PORT: String(fsPort),
  DOCSTORE_EMULATOR_WS_PORT: String(fsWsPort),
  CINDER_EMULATOR_PIDFILE: join(state, "firestore.pid"),
  CINDER_EMULATOR_LOG: join(state, "firestore.log"),
};
const firestoreEmulator = (cmd: "start" | "stop") => Bun.spawn(["bash", join(PARITY, "emulator.sh"), cmd], { cwd: PARITY, env: fsEnv, stdout: "inherit", stderr: "inherit" }).exited;

// The Auth and Storage emulators, with open storage rules (the wire suites check Cinder's own authorize separately).
writeFileSync(join(state, "storage.rules"), "rules_version = '2';\nservice firebase.storage {\n  match /b/{bucket}/o {\n    match /{allPaths=**} {\n      allow read, write: if true;\n    }\n  }\n}\n");
writeFileSync(
  join(state, "firebase.json"),
  JSON.stringify({
    storage: { rules: "storage.rules" },
    emulators: {
      auth: { host: "127.0.0.1", port: authPort },
      storage: { host: "127.0.0.1", port: storagePort },
      hub: { host: "127.0.0.1", port: hubPort },
      logging: { host: "127.0.0.1", port: loggingPort },
      ui: { enabled: false },
    },
  })
);
const cli = process.env.WIRE_FIREBASE_CLI || Bun.which("firebase");
let firebaseProc: ReturnType<typeof Bun.spawn> | null = null;
let firebaseLog = "";

let stopped = false;
async function stop() {
  if (stopped) return;
  stopped = true;
  if (firebaseProc && firebaseProc.exitCode === null) {
    firebaseProc.kill("SIGINT");
    const done = await Promise.race([firebaseProc.exited.then(() => true), Bun.sleep(15_000).then(() => false)]);
    if (!done) firebaseProc.kill("SIGKILL");
  }
  await firestoreEmulator("stop");
  rmSync(state, { recursive: true, force: true });
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void stop().finally(() => process.exit(130));
  });
}

let code = 1;
try {
  if (!cli) {
    console.error("wire: the firebase CLI is needed for the Auth and Storage emulators (npm i -g firebase-tools, or set WIRE_FIREBASE_CLI)");
    code = 2;
  } else if ((await firestoreEmulator("start")) !== 0) {
    console.error(`wire: the Firestore emulator did not start on 127.0.0.1:${fsPort}; it needs Java 11+ and curl (see packages/parity-tests/README.md)`);
    code = 2;
  } else {
    firebaseProc = Bun.spawn([cli, "emulators:start", "--only", "auth,storage", "--project", "demo-wire"], {
      cwd: state,
      env: { ...process.env, CI: "1", TMPDIR: emulatorTmp },
      stdout: "pipe",
      stderr: "pipe",
    });
    for (const s of [firebaseProc.stdout, firebaseProc.stderr] as ReadableStream<Uint8Array>[]) {
      void (async () => {
        for await (const chunk of s) firebaseLog += new TextDecoder().decode(chunk);
      })();
    }
    const ready = (await up(`http://127.0.0.1:${authPort}/`, 60_000)) && (await up(`http://127.0.0.1:${storagePort}/`, 30_000));
    if (!ready) {
      console.error(`wire: the Auth and Storage emulators did not start (ports ${authPort}, ${storagePort}).\n--- firebase output ---\n${firebaseLog}`);
      code = 2;
    } else {
      const run = Bun.spawn(["bun", "test", "src", ...process.argv.slice(2)], {
        cwd: HERE,
        env: {
          ...process.env,
          WIRE_EMULATOR_HOST: `127.0.0.1:${fsPort}`,
          WIRE_AUTH_EMULATOR_HOST: `127.0.0.1:${authPort}`,
          WIRE_STORAGE_EMULATOR_HOST: `127.0.0.1:${storagePort}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      let out = "";
      const pump = async (s: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
        for await (const chunk of s) {
          const t = new TextDecoder().decode(chunk);
          out += t;
          to.write(t);
        }
      };
      await Promise.all([pump(run.stdout, process.stdout), pump(run.stderr, process.stderr), run.exited]);
      code = await run.exited;
      if (code === 0 && /emulator not reachable/i.test(out)) {
        console.error("wire: a suite skipped because it could not reach its emulator");
        code = 1;
      }
      if (/Python client test skipped/.test(out)) console.warn("wire: python-client.test.ts did not run (set WIRE_PYTHON to a Python with google-cloud-firestore)");
    }
  }
} finally {
  await stop();
}
process.exit(code);
