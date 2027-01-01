// `cinder serve` end to end: the real binary (src/bin.ts, the `cinder` command) runs the auth, storage and functions
// roles in one process. A real sign-up fires the v1 auth.user().onCreate trigger (through the events outbox) and the
// beforeUserCreated blocking function; a real upload fires onObjectFinalized. `cinder db migrate` creates the schema
// first. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const BIN = join(import.meta.dir, "..", "src", "bin.ts");
const APP = join(import.meta.dir, "fixtures", "serve-app");

let db: TestDb;
let dir = "";
let base = "";
let child: ChildProcess | null = null;
let output = "";

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s: any = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as any).port;
      s.close(() => res(port));
    });
  });
}

function envFor(port: number): Record<string, string> {
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CINDER_") && !k.startsWith("DOCSTORE_") && !k.startsWith("BETTER_AUTH_"))) as Record<string, string>;
  return {
    ...keep,
    CINDER_DATABASE_URL: db.url,
    CINDER_ROLES: "auth,storage,functions",
    BETTER_AUTH_SECRET: "auth-secret-" + "a".repeat(40),
    BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
    CINDER_STORAGE_SECRET: "storage-secret-" + "b".repeat(40),
    CINDER_STORAGE_DIR: dir,
    CINDER_STORAGE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    CINDER_STORAGE_BUCKET: "default",
    HOST: "127.0.0.1",
    PORT: String(port),
  };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}\n--- cinder output ---\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  db = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), "cinder-serve-events-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = envFor(port);
  const migrate = spawnSync(process.execPath, [BIN, "db", "migrate", "--config", join(APP, "cinder.config.ts")], { cwd: APP, env, encoding: "utf8", timeout: 50_000 });
  expect({ status: migrate.status, stderr: migrate.status ? migrate.stderr : "" }).toEqual({ status: 0, stderr: "" });
  expect(migrate.stderr).toContain('"msg":"migrate.events"');
  child = spawn(process.execPath, [BIN, "serve", "--config", join(APP, "cinder.config.ts")], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  await waitFor(async () => output.includes('"msg":"serve.ready"') && (await fetch(base + "/healthz")).ok, "cinder serve ready");
}, 60_000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child!.once("exit", r));
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function authApi(path: string, init: { body?: unknown; token?: string } = {}) {
  const r = await fetch(base + "/api/auth" + path, {
    method: init.body ? "POST" : "GET",
    headers: { origin: base, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

const seen = async () => (await (await fetch(base + "/functions/seen")).json()) as { created: { uid: string; email: string }[]; finalized: { bucket: string; name: string; size: string; contentType?: string }[] };

describe("cinder serve: auth and storage events reach the functions role", () => {
  let uid = "";
  let idToken = "";

  test("a sign-up runs beforeUserCreated and fires auth.user().onCreate once", async () => {
    const up = await authApi("/sign-up/email", { body: { email: "ada@example.test", password: "correct-horse-battery", name: "Ada" } });
    expect(up.status).toBe(200);
    uid = up.json.user.id;
    // The blocking function's change is applied to the stored user.
    expect(up.json.user.name).toBe("Checked by gate");
    const s = await waitFor(async () => {
      const x = await seen();
      return x.created.length ? x : null;
    }, "onCreate");
    expect(s.created).toEqual([{ uid, email: "ada@example.test" }]);
  });

  test("a throwing beforeUserCreated refuses the sign-up, and no onCreate fires", async () => {
    const up = await authApi("/sign-up/email", { body: { email: "blocked@example.test", password: "correct-horse-battery", name: "Blocked" } });
    expect(up.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(up.json)).toContain("sign-ups from this address are closed");
    const signIn = await authApi("/sign-in/email", { body: { email: "blocked@example.test", password: "correct-horse-battery" } });
    expect(signIn.status).toBeGreaterThanOrEqual(400);
    await new Promise((r) => setTimeout(r, 500));
    expect((await seen()).created.map((c) => c.email)).toEqual(["ada@example.test"]);
  });

  test("an upload fires onObjectFinalized once with the object's metadata", async () => {
    const s = await authApi("/sign-in/email", { body: { email: "ada@example.test", password: "correct-horse-battery" } });
    expect(s.status).toBe(200);
    const t = await authApi("/token", { token: s.json.token });
    expect(t.status).toBe(200);
    idToken = t.json.token;
    const sign = await fetch(base + "/storage/sign", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ bucket: "default", path: `users/${uid}/hello.txt`, contentType: "text/plain", size: 5 }),
    });
    expect(sign.status).toBe(200);
    const { uploadUrl } = await sign.json();
    const put = await fetch(new URL(uploadUrl, base), { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" });
    expect(put.status).toBe(200);
    const x = await waitFor(async () => {
      const v = await seen();
      return v.finalized.length ? v : null;
    }, "onObjectFinalized");
    expect(x.finalized).toEqual([{ bucket: "default", name: `users/${uid}/hello.txt`, size: "5", contentType: "text/plain" }]);
  });
});

_test("cinder help lists the commands; an unknown server command exits 64", () => {
  const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  expect(help.status).toBe(0);
  for (const c of ["migrate", "serve", "db migrate", "backup"]) expect(help.stdout).toContain(c);
  const serveHelp = spawnSync(process.execPath, [BIN, "serve", "--help"], { encoding: "utf8" });
  expect(serveHelp.status).toBe(0);
  expect(serveHelp.stdout).toContain("cinder db migrate");
  const bad = spawnSync(process.execPath, [BIN, "db", "nope"], { encoding: "utf8" });
  expect(bad.status).toBe(64);
  expect(bad.stderr).toContain("cinder db migrate");
});
