// Shared by the runners of this folder: the loopback-only guard, the empty home and throwaway credentials every
// suite process gets, the database, Cinder's dev stack, result parsers and the results file.

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { firebaseJson, type Ports } from "../rules/emulators";

export const HERE = import.meta.dir;
export const REPO = resolve(HERE, "..", "..", "..");
export const RESULTS = resolve(HERE, "..", "results");
export const CONF = process.env.CINDER_CONFORMANCE_DIR ?? resolve(REPO, "..", "..", "cinder-conformance");
/** This agent's own copies of the pinned checkouts (other runners install and build in theirs). */
export const WORK = join(CONF, "missed");
export const LOGS = join(WORK, ".logs");
export const PG_BASE = process.env.CINDER_CONF_PG ?? "postgres://localhost:5432";
export const DB = "cinder_conf8";
export const PROJECT = "demo-cinder-conf8";
export const PORTS = { firestore: 28080, auth: 28099, storage: 28098, functions: 28001, database: 28090, hub: 28400 } as const;
export const FRONT = { proxy: 28443, tls: 28444 } as const;

export interface Case {
  name: string;
  status: "passed" | "failed" | "skipped";
  message?: string;
}

// ------------------------------------------------------------------ guard

/** A service account made here (fresh RSA key, demo project): never registered anywhere, its token_uri is closed. */
export function throwawayServiceAccount(): { file: string; json: any } {
  const file = join(WORK, ".service-account.json");
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    mkdirSync(WORK, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify(
        {
          type: "service_account",
          project_id: PROJECT,
          private_key_id: randomBytes(20).toString("hex"),
          private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          client_email: `cinder-conformance@${PROJECT}.iam.gserviceaccount.com`,
          client_id: "100000000000000000000",
          token_uri: "https://oauth2.googleapis.com/token",
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  }
  return { file, json: JSON.parse(readFileSync(file, "utf8")) };
}

/** The environment of a suite process: nothing of this machine's Google or Firebase configuration, an empty home. */
export function cleanEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const home = join(WORK, ".home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GOOGLE_|GCLOUD_|GCE_|CLOUDSDK_|FIREBASE_|FIRESTORE_|STORAGE_|CLOUD_|CINDER_|DOCSTORE_|BETTER_AUTH_|DATABASE_URL|__FIREBASE|HTTPS?_PROXY|https?_proxy|CI$|NODE_ENV$)/.test(k))),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLOUDSDK_CONFIG: join(home, ".config", "gcloud"),
    PLAYWRIGHT_BROWSERS_PATH: join(homedir(), "Library", "Caches", "ms-playwright"),
    METADATA_SERVER_DETECTION: "none",
    GCE_METADATA_HOST: "127.0.0.1:9",
    GCE_METADATA_IP: "127.0.0.1:9",
    GOOGLE_APPLICATION_CREDENTIALS: throwawayServiceAccount().file,
    ...extra,
  };
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

export const guardArgs = (cmd: string[]) => ["-f", join(HERE, "guard.sb"), ...cmd];

const groups = new Set<number>();
function killGroup(pid: number, sig: NodeJS.Signals = "SIGKILL") {
  try {
    process.kill(-pid, sig);
  } catch {}
}
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    for (const g of groups) killGroup(g);
    process.exit(130);
  });

/** Runs a command under the guard in its own process group, output to a log file; the whole group goes on timeout. */
export async function guarded(cmd: string[], o: { cwd: string; env: Record<string, string>; timeoutMs: number; log: string }): Promise<{ code: number | null; log: string; timedOut: boolean }> {
  mkdirSync(LOGS, { recursive: true });
  const file = join(LOGS, `${o.log}.log`);
  const fd = openSync(file, "w");
  const child = spawn("sandbox-exec", guardArgs(cmd), { cwd: o.cwd, env: o.env, stdio: ["ignore", fd, fd], detached: true });
  groups.add(child.pid!);
  let timedOut = false;
  const t = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid!);
  }, o.timeoutMs);
  const code = await new Promise<number | null>((r) => {
    child.on("exit", (c) => r(c));
    child.on("error", () => r(127));
  });
  clearTimeout(t);
  killGroup(child.pid!);
  groups.delete(child.pid!);
  closeSync(fd);
  return { code, log: file, timedOut };
}

// ------------------------------------------------------------------ database and Cinder

export async function freshDatabase(name = DB): Promise<string> {
  if (!/^cinder_conf8(_[a-z]+)?$/.test(name)) throw new Error(`refusing to drop ${name}`);
  const c = new pg.Client({ connectionString: `${PG_BASE}/postgres` });
  await c.connect();
  try {
    await c.query(`drop database if exists ${name} with (force)`);
    await c.query(`create database ${name}`);
  } finally {
    await c.end();
  }
  return `${PG_BASE}/${name}`;
}

export interface Stack {
  log(): string;
  stop(): Promise<void>;
}

/** Spawns a Cinder process under the guard and waits for `ready` in its output. */
export async function spawnCinder(cmd: string[], cwd: string, env: Record<string, string>, ready: string | RegExp, name: string): Promise<Stack> {
  let out = "";
  const child = spawn("sandbox-exec", guardArgs(cmd), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  groups.add(child.pid!);
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  const t0 = Date.now();
  while (!(typeof ready === "string" ? out.includes(ready) : ready.test(out))) {
    if (child.exitCode !== null || Date.now() - t0 > 60_000) {
      killGroup(child.pid!);
      throw new Error(`${name} did not start:\n${out.slice(-4000)}`);
    }
    await Bun.sleep(100);
  }
  // A server that dies during a run would leave the suites retrying against nothing: say so at once.
  let stopping = false;
  child.once("exit", (code, signal) => {
    if (stopping) return;
    console.error(`[missed] ${name} died during the run (exit ${code}, ${signal}):\n${out.slice(-3000)}`);
  });
  return {
    log: () => out,
    async stop() {
      stopping = true;
      if (child.exitCode === null) {
        const gone = new Promise((r) => child.once("exit", r));
        killGroup(child.pid!, "SIGINT");
        await Promise.race([gone, Bun.sleep(10_000)]);
      }
      killGroup(child.pid!);
      groups.delete(child.pid!);
      mkdirSync(LOGS, { recursive: true });
      writeFileSync(join(LOGS, `${name}.log`), out);
    },
  };
}

/** `cinder emulators:start` (what a user runs in place of `firebase emulators:start`) on this agent's ports. */
export async function devStack(o: { project?: string; services: Array<Exclude<keyof typeof PORTS, "hub">>; dir?: string; firestoreRules?: string; storageRules?: string; functions?: string; name: string }): Promise<Stack> {
  const url = await freshDatabase();
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "cinder-conf8-"));
  const ports: Ports = { hub: PORTS.hub, ...Object.fromEntries(o.services.map((s) => [s, PORTS[s]])) };
  if (o.storageRules) writeFileSync(join(dir, "storage.rules"), o.storageRules);
  writeFileSync(join(dir, "firebase.json"), JSON.stringify(firebaseJson(ports, { firestoreRules: o.firestoreRules, storageRules: o.storageRules ? "storage.rules" : undefined, functions: o.functions }), null, 2));
  const s = await spawnCinder(
    [process.execPath, join(REPO, "packages", "cli", "src", "bin.ts"), "emulators:start", "--project", o.project ?? PROJECT],
    dir,
    cleanEnv({ CINDER_DATABASE_URL: url }),
    "all emulators ready",
    `cinder-${o.name}`
  );
  const stop = s.stop;
  s.stop = async () => {
    await stop();
    if (!o.dir) rmSync(dir, { recursive: true, force: true });
  };
  return s;
}

/** google-front.mjs in front of a running stack, for suites in their production mode. */
export async function googleFront(name: string): Promise<Stack> {
  return spawnCinder(["node", join(HERE, "google-front.mjs"), join(WORK, ".front"), String(FRONT.proxy), String(FRONT.tls), JSON.stringify(PORTS)], WORK, cleanEnv(), "front ready", `front-${name}`);
}

/** What makes a suite process go through the front: a preload for Node, the proxy for others, and the throwaway CA. */
export function frontEnv(runtime: "node" | "other"): Record<string, string> {
  const ca = join(WORK, ".front", "ca.crt");
  if (runtime === "node") return { NODE_OPTIONS: `--require ${join(HERE, "shims", "front-connect.cjs")}`, CINDER_FRONT_PORT: String(FRONT.tls), NODE_EXTRA_CA_CERTS: ca, GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: ca };
  const proxy = `http://127.0.0.1:${FRONT.proxy}`;
  return { HTTPS_PROXY: proxy, https_proxy: proxy, grpc_proxy: proxy.replace("127.0.0.1", "[::1]"), NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1", GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: ca, SSL_CERT_FILE: ca, REQUESTS_CA_BUNDLE: ca };
}

/** Stops both, the front first. */
export const both = (a: Stack, b: Stack): Stack => ({
  log: () => a.log() + b.log(),
  async stop() {
    await b.stop();
    await a.stop();
  },
});

// ------------------------------------------------------------------ parsers

/** First lines of an error, without local paths, random ids or addresses (results are committed). */
export function tidy(m: unknown, lines = String(m).includes("with response body:") ? 6 : 3): string {
  return String(m ?? "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(WORK).join("<suite>")
    .split(CONF).join("<suite>")
    .split(REPO).join("<repo>")
    .split(homedir()).join("<home>")
    .split("\n")
    .filter((l) => l.trim())
    .slice(0, lines)
    .join("\n")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/\b(?=\w*\d)(?=\w*[A-Z])[A-Za-z0-9]{20,}\b/g, "<auto-id>")
    .replace(/(?<![\w+/-])(?=[\w+/-]*\d)(?=[\w+/-]*[A-Z])[\w+/-]{40,}={1,2}/g, "<random>")
    .replace(/(['"])(?=[\w-]*\d)(?=[\w-]*[A-Z])[\w-]{32,}\1/g, "$1<random>$1")
    .replace(/[\w-]+\.appspot\.com/g, "<bucket>")
    .replace(/eyJ[\w-]+\.[\w-]*\.?[\w-]*/g, "<jwt>")
    .slice(0, 500);
}

export function parseVitest(file: string, root: string): Case[] {
  const r = JSON.parse(readFileSync(file, "utf8"));
  const out: Case[] = [];
  for (const f of r.testResults ?? []) {
    const rel = String(f.name).replace(root + "/", "");
    const list = f.assertionResults ?? [];
    for (const a of list) {
      const status = a.status === "passed" ? "passed" : a.status === "failed" ? "failed" : "skipped";
      out.push({ name: `${rel} > ${a.fullName ?? a.title}`, status, ...(status === "failed" ? { message: tidy((a.failureMessages ?? []).join("\n")) } : {}) });
    }
    if (f.status === "failed" && !list.some((a: any) => a.status === "failed")) out.push({ name: `${rel} (file or hook failed)`, status: "failed", message: tidy(f.message) });
  }
  return out;
}

export function parseMocha(file: string): Case[] {
  const r = JSON.parse(readFileSync(file, "utf8")) as { total: number; tests: { name: string; status: Case["status"]; error?: string }[]; hooks: { name: string; error: string }[] };
  const out: Case[] = r.tests.map((t) => ({ name: t.name, status: t.status, ...(t.error ? { message: tidy(t.error) } : {}) }));
  for (const h of r.hooks) out.push({ name: `${h.name}`, status: "failed", message: tidy(h.error) });
  const missing = r.total - r.tests.length;
  if (missing > 0) out.push({ name: `(${missing} tests never ran: a hook before them failed)`, status: "failed", message: `${missing} not run` });
  return out;
}

export function parseJunit(file: string): Case[] {
  const xml = readFileSync(file, "utf8");
  const un = (t: string) => t.replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(+n)).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const out: Case[] = [];
  for (const m of xml.matchAll(/<testcase ([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const a = (k: string) => un(new RegExp(`(?:^| )${k}="([^"]*)"`).exec(m[1])?.[1] ?? "");
    const bad = /<(failure|error|skipped)\b([^>]*)/.exec(m[3] ?? "");
    const msg = bad ? un(/message="([^"]*)"/.exec(bad[2])?.[1] ?? "") : "";
    const status = !bad ? "passed" : bad[1] === "skipped" ? "skipped" : "failed";
    out.push({ name: `${a("classname")}::${a("name")}`, status, ...(bad ? { message: tidy(msg) } : {}) });
  }
  return out;
}

/** `go test -json`: every leaf test and subtest (a parent only counts when it has no subtests). */
export function parseGo(file: string): Case[] {
  const status = new Map<string, Case["status"]>();
  const output = new Map<string, string[]>();
  let pkgFail = "";
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.startsWith("{")) {
      if (/FAIL|panic|cannot|undefined/.test(line)) pkgFail += line + "\n";
      continue;
    }
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e.Test) {
      if (e.Action === "output" && /panic|build failed/.test(e.Output)) pkgFail += e.Output;
      continue;
    }
    const k = `${String(e.Package).replace(/^.*?(?=firebase\.google|cloud\.google)/, "")} ${e.Test}`;
    if (e.Action === "output") (output.get(k) ?? output.set(k, []).get(k)!).push(e.Output);
    if (e.Action === "pass" || e.Action === "fail" || e.Action === "skip") status.set(k, e.Action === "pass" ? "passed" : e.Action === "fail" ? "failed" : "skipped");
    else if (e.Action === "run") status.set(k, "failed");
  }
  const keys = [...status.keys()];
  const parents = new Set(keys.flatMap((k) => (k.includes("/") && k.lastIndexOf("/") > k.indexOf(" ") ? [k.slice(0, k.lastIndexOf("/"))] : [])));
  const out: Case[] = [];
  for (const k of keys) {
    const st = status.get(k)!;
    const own = (output.get(k) ?? []).filter((l) => !/^\s*(=== |--- )/.test(l)).join("");
    // A parent that failed on its own, not through a subtest, is a failure of its own.
    if (parents.has(k) && !(st === "failed" && !keys.some((c) => c.startsWith(k + "/") && status.get(c) === "failed"))) continue;
    out.push({ name: k, status: st, ...(st !== "passed" ? { message: tidy(own) } : {}) });
  }
  if (!out.length && pkgFail) out.push({ name: "(package)", status: "failed", message: tidy(pkgFail, 8) });
  return out;
}

// ------------------------------------------------------------------ results

export interface SuiteResult {
  suite: string;
  repo: string;
  tag: string;
  mode: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  seconds: number;
  failures: { name: string; error?: string; reason: string | null }[];
  skips: Record<string, number>;
}

export function writeResult(r: SuiteResult) {
  mkdirSync(join(RESULTS, "missed"), { recursive: true });
  writeFileSync(join(RESULTS, "missed", `${r.suite}.json`), JSON.stringify(r, null, 2) + "\n");
}

export function gitTag(dir: string): string {
  return spawnSync("git", ["-C", dir, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).stdout.trim();
}
