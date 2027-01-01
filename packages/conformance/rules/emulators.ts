// Starts the two backends the conformance runners compare: Google's emulators (the firebase CLI) and Cinder's
// emulator-compatible dev stack (`cinder emulators:start`, packages/cli/src/emulators.ts), each from a firebase.json.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT, waitUp } from "./lib";

export interface Backend {
  name: "emulator" | "cinder";
  env: Record<string, string>;
  log(): string;
  stop(): Promise<void>;
}

export interface Ports {
  firestore?: number;
  storage?: number;
  database?: number;
  auth?: number;
  functions?: number;
  hub: number;
}

/** firebase.json for a project folder: the services in `ports`, rules files and an optional functions source. */
export function firebaseJson(ports: Ports, files: { firestoreRules?: string; storageRules?: string; functions?: string; databaseRules?: string }) {
  const emulators: Record<string, unknown> = { hub: { host: "127.0.0.1", port: ports.hub }, ui: { enabled: false }, logging: { host: "127.0.0.1", port: ports.hub + 1 } };
  for (const k of ["firestore", "storage", "database", "auth", "functions"] as const) if (ports[k]) emulators[k] = { host: "127.0.0.1", port: ports[k] };
  return {
    ...(ports.firestore ? { firestore: files.firestoreRules ? { rules: files.firestoreRules } : {} } : {}),
    ...(ports.storage && files.storageRules ? { storage: { rules: files.storageRules } } : {}),
    ...(ports.database ? { database: files.databaseRules ? { rules: files.databaseRules } : {} } : {}),
    ...(files.functions ? { functions: { source: files.functions } } : {}),
    emulators,
  };
}

function envFor(ports: Ports): Record<string, string> {
  const env: Record<string, string> = { FIREBASE_EMULATOR_HUB: `127.0.0.1:${ports.hub}` };
  if (ports.firestore) env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${ports.firestore}`;
  if (ports.storage) env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${ports.storage}`;
  if (ports.database) env.FIREBASE_DATABASE_EMULATOR_HOST = `127.0.0.1:${ports.database}`;
  if (ports.auth) env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${ports.auth}`;
  return env;
}

async function spawnUntilUp(name: Backend["name"], cmd: string[], cwd: string, env: Record<string, string | undefined>, probe: string[], ms: number): Promise<Backend> {
  let log = "";
  const proc = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env } as any, stdout: "pipe", stderr: "pipe" });
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const c of s as any) log += dec.decode(c);
  };
  void pump(proc.stdout as any);
  void pump(proc.stderr as any);
  const stop = async () => {
    if (proc.exitCode !== null) return;
    proc.kill("SIGINT");
    const done = await Promise.race([proc.exited.then(() => true), Bun.sleep(15_000).then(() => false)]);
    if (!done) proc.kill("SIGKILL");
    await proc.exited;
  };
  for (const url of probe) {
    const up = await Promise.race([waitUp(url, ms), proc.exited.then(() => false)]);
    if (!up) {
      await stop();
      throw new Error(`${name} did not come up (${url}):\n${log.slice(-4000)}`);
    }
  }
  return { name, env: {}, log: () => log, stop };
}

/** Google's emulators through the firebase CLI (`firebase emulators:start`), in a throwaway project folder. */
export async function startEmulators(ports: Ports, files: { firestoreRules?: string; storageRules?: string; databaseRules?: string; functions?: string }, project: string, dir?: string): Promise<Backend> {
  const cwd = dir ?? mkdtempSync(join(tmpdir(), "cinder-conf5-emu-"));
  writeFileSync(join(cwd, "firebase.json"), JSON.stringify(firebaseJson(ports, files), null, 2));
  const only = (["firestore", "storage", "database", "auth", "functions"] as const).filter((k) => ports[k]).join(",");
  const cli = process.env.FIREBASE_CLI || Bun.which("firebase") || "firebase";
  const probes = [`http://127.0.0.1:${ports.hub}/emulators`];
  // No credentials reach the reference emulators: an empty config home hides any firebase-tools login and gcloud
  // Application Default Credentials, so a non-demo project id (the official functions tests use one) cannot reach
  // production. The emulator jars stay in ~/.cache/firebase, which this does not touch.
  const noCreds = mkdtempSync(join(tmpdir(), "cinder-conf5-nocreds-"));
  const b = await spawnUntilUp(
    "emulator",
    [cli, "emulators:start", "--only", only, "--project", project],
    cwd,
    // TMPDIR: the Storage emulator's blobs live there, and another emulator that stops deletes a shared folder.
    { TMPDIR: noCreds, FIREBASE_CLI_EXPERIMENTS: undefined, XDG_CONFIG_HOME: noCreds, CLOUDSDK_CONFIG: noCreds, GOOGLE_APPLICATION_CREDENTIALS: undefined, FIREBASE_TOKEN: undefined },
    probes,
    90_000
  );
  // The hub answers before every emulator is ready: wait for each port too.
  for (const k of ["firestore", "storage", "database", "auth", "functions"] as const) {
    if (ports[k] && !(await waitUp(`http://127.0.0.1:${ports[k]}/`, 240_000))) {
      const log = b.log();
      await b.stop();
      throw new Error(`the ${k} emulator did not come up on ${ports[k]}:\n${log.slice(-4000)}`);
    }
  }
  // Ports open before the functions emulator has loaded the definitions: wait for its ready banner.
  const t0 = Date.now();
  while (!b.log().includes("All emulators ready")) {
    if (Date.now() - t0 > 240_000) {
      const log = b.log();
      await b.stop();
      throw new Error(`the emulators never reported ready:\n${log.slice(-4000)}`);
    }
    await Bun.sleep(200);
  }
  b.env = envFor(ports);
  const stop = b.stop;
  b.stop = async () => {
    await stop();
    rmSync(noCreds, { recursive: true, force: true });
    if (!dir) rmSync(cwd, { recursive: true, force: true });
  };
  return b;
}

/** Cinder's dev stack: `cinder emulators:start` (packages/cli) from the same kind of firebase.json. */
export async function startCinder(ports: Ports, files: { firestoreRules?: string; storageRules?: string; databaseRules?: string; functions?: string }, project: string, databaseUrl: string, dir?: string): Promise<Backend> {
  const cwd = dir ?? mkdtempSync(join(tmpdir(), "cinder-conf5-cinder-"));
  writeFileSync(join(cwd, "firebase.json"), JSON.stringify(firebaseJson(ports, files), null, 2));
  const only = (["firestore", "storage", "database", "auth", "functions"] as const).filter((k) => ports[k]).join(",");
  const bin = join(REPO_ROOT, "packages", "cli", "src", "bin.ts");
  const b = await spawnUntilUp(
    "cinder",
    ["bun", bin, "emulators:start", "--only", only, "--project", project],
    cwd,
    { CINDER_DATABASE_URL: databaseUrl, CINDER_LOG_LEVEL: "warn" },
    [`http://127.0.0.1:${ports.hub}/emulators`],
    60_000
  );
  b.env = envFor(ports);
  const stop = b.stop;
  b.stop = async () => {
    await stop();
    if (!dir) rmSync(cwd, { recursive: true, force: true });
  };
  return b;
}
