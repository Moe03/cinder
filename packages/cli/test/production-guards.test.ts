// Development-only modes trust whoever calls (unsigned tokens, "owner", rules anyone can replace). Each is off by
// default and refuses to start with NODE_ENV=production, at the constructor, so no configuration can turn one on in
// production. The switches of `cinder serve` are tested in packages/server, `cinder-storage serve --dev` in
// packages/storage. That a normal server takes none of their credentials is tested end to end in serve-wire.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthServer } from "@cinderdb/auth";
import { Auth } from "@cinderdb/auth/admin";
import { createDatabaseServer } from "@cinderdb/database";
import { createRulesEmulator } from "@cinderdb/rules/emulator";
import { createGcsJsonApiHandler, createWireServer } from "@cinderdb/wire";
import { createFirestoreEmulatorHandler, decodeEmulatorToken, emulatorTokenAuth } from "@cinderdb/wire/emulator";
import { startEmulators } from "../src/emulators";

const pool = { query: async () => ({ rows: [] }), on() {}, connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) } as any;
const secret = "s".repeat(40);
const data = { getDoc: async () => null };
const wireServer = (adminTokens: string[]) => createWireServer({ pool, policy: { check: async () => true } as any, authenticate: async () => null, adminTokens });

/** Every development-only mode: turning it on. */
const MODES: Record<string, () => unknown> = {
  "createAuthServer({ emulator })": () => createAuthServer({ pool, secret, baseURL: "http://127.0.0.1:1", emulator: true, onEvent: null } as any),
  "admin Auth({ emulator })": () => new Auth({ pool, secret, emulator: true, onEvent: null }),
  "wire admin APIs: emulatorMode": () => createGcsJsonApiHandler({ storage: {} as any, secret, access: { emulatorMode: true } }),
  "createGcsJsonApiHandler({ devBuckets })": () => createGcsJsonApiHandler({ storage: {} as any, secret, devBuckets: true }),
  'createWireServer({ adminTokens: ["owner"] })': () => wireServer(["owner"]),
  "emulatorTokenAuth()": () => emulatorTokenAuth(),
  "decodeEmulatorToken()": () => decodeEmulatorToken("a.b.c"),
  "createFirestoreEmulatorHandler()": () => createFirestoreEmulatorHandler({ pool, projectId: "demo-guards" }),
  "createRulesEmulator()": () => createRulesEmulator({ projectId: "demo-guards", data }),
  "createDatabaseServer({ emulatorMode })": () => createDatabaseServer({ pool, listenUrl: "postgres://localhost/none", namespaces: "any", emulatorMode: true }),
};

let env: string | undefined;
let dir = "";
beforeAll(() => {
  env = process.env.NODE_ENV;
  dir = mkdtempSync(join(tmpdir(), "cinder-guards-"));
  writeFileSync(join(dir, "firebase.json"), JSON.stringify({ emulators: { firestore: { port: 1 } } }));
});
const restore = () => {
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
};
afterAll(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
});

const inEnv = async <T>(value: string, fn: () => T | Promise<T>): Promise<T> => {
  process.env.NODE_ENV = value;
  try {
    return await fn();
  } finally {
    restore();
  }
};

describe("development-only modes", () => {
  for (const [name, on] of Object.entries(MODES)) {
    test(`${name}: works in development, refused with NODE_ENV=production`, async () => {
      await inEnv("development", on);
      await expect(inEnv("production", async () => on())).rejects.toThrow(/NODE_ENV=production/);
    });
  }

  test("cinder emulators:start is refused with NODE_ENV=production", async () => {
    await expect(inEnv("production", () => startEmulators({ configFile: join(dir, "firebase.json"), databaseUrl: "postgres://localhost/none", log: () => {} }))).rejects.toThrow(/NODE_ENV=production/);
  });

  test("the same constructors start in production without the mode", async () => {
    await inEnv("production", () => {
      new Auth({ pool, secret, onEvent: null });
      wireServer(["t".repeat(40)]);
      createGcsJsonApiHandler({ storage: {} as any, secret, access: { tokens: ["t".repeat(40)] } });
      createDatabaseServer({ pool, listenUrl: "postgres://localhost/none", namespaces: ["demo"] });
    });
  });

  test("cinder-auth serve with CINDER_AUTH_DEV_LOG_EMAIL is refused before it opens a port", async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../auth/src/cli.ts"), "serve"], {
      env: { PATH: process.env.PATH, NODE_ENV: "production", CINDER_AUTH_DEV_LOG_EMAIL: "1", CINDER_AUTH_DATABASE_URL: "postgres://127.0.0.1:1/none", BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: "http://127.0.0.1:1", PORT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(err).toMatch(/CINDER_AUTH_DEV_LOG_EMAIL.*NODE_ENV=production/);
    expect(code).toBe(1);
  });
});
