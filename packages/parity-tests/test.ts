#!/usr/bin/env bun
// `bun run test` (and scripts/test-all.ts): the parity run with an emulator of its own.
//
// Starts Google's Firestore emulator on its own ports with its own pid file, runs every scenario on it and on Cinder
// (run-parity.ts --no-bench --require-emulator), then stops it, also when the run fails or is interrupted.
// Nothing is skipped: without Java or the emulator jar the test fails and says why.
//
//   CINDER_PARITY_EMULATOR_PORT      emulator port (default: a free port)
//   CINDER_PARITY_EMULATOR_WS_PORT   emulator websocket port (default: a free port)
//
// An emulator already answering on CINDER_PARITY_EMULATOR_PORT is used as is and left running.
// Extra arguments go to run-parity.ts (for example --filter q_).

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HERE = import.meta.dir;

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });
}

function portOf(name: string): number | null {
  const v = process.env[name];
  if (!v) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} must be a port number, got "${v}"`);
  return n;
}

const port = portOf("CINDER_PARITY_EMULATOR_PORT") ?? (await freePort());
let wsPort = portOf("CINDER_PARITY_EMULATOR_WS_PORT") ?? (await freePort());
while (wsPort === port) wsPort = await freePort();
const state = mkdtempSync(join(tmpdir(), "cinder-parity-emulator-"));
const env = {
  ...process.env,
  DOCSTORE_EMULATOR_PORT: String(port),
  DOCSTORE_EMULATOR_WS_PORT: String(wsPort),
  DOCSTORE_EMULATOR_HOST: `127.0.0.1:${port}`,
  CINDER_EMULATOR_PIDFILE: join(state, "emulator.pid"),
  CINDER_EMULATOR_LOG: join(state, "emulator.log"),
};

const emulator = async (cmd: "start" | "stop") => {
  const p = Bun.spawn(["bash", join(HERE, "emulator.sh"), cmd], { cwd: HERE, env, stdout: "inherit", stderr: "inherit" });
  return p.exited;
};

let stopped = false;
async function stop() {
  if (stopped) return;
  stopped = true;
  await emulator("stop");
  rmSync(state, { recursive: true, force: true });
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void stop().finally(() => process.exit(130));
  });
}

let code = 1;
try {
  const started = await emulator("start");
  if (started !== 0) {
    console.error(`parity: the Firestore emulator did not start on 127.0.0.1:${port} (exit ${started}); it needs Java 11+ and curl (see README.md)`);
    code = 2;
  } else {
    const run = Bun.spawn(["bun", join(HERE, "run-parity.ts"), "--no-bench", "--require-emulator", ...process.argv.slice(2)], { cwd: HERE, env, stdout: "inherit", stderr: "inherit" });
    code = await run.exited;
  }
} finally {
  await stop();
}
process.exit(code);
