// The database role as `cinder serve --roles gateway,database` runs it: the Realtime Database on its own port, with
// the gateway's token verification, migrated by migrateRoles. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createServer } from "node:net";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import type { CinderConfig } from "../config";
import { jwtAuthenticator } from "../jwt";
import { ConfigError, databaseConfigured, migrateRoles, parseRoles, startCinder, type RunningCinder } from "../roles";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const ADMIN = "database-admin-" + "d".repeat(40);
let db: TestDb;
let running: RunningCinder;
let base = "";
const quiet = () => {};

const config: CinderConfig = {
  rules: [],
  // Tokens "user:<uid>" stand in for ID tokens.
  authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
};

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

beforeAll(async () => {
  db = await createTestDb();
  const dbPort = await freePort();
  const env = { CINDER_DATABASE_URL: db.url, CINDER_DATABASE_PORT: String(dbPort), CINDER_DATABASE_NAMESPACES: "demo", CINDER_DATABASE_ADMIN_TOKEN: ADMIN };
  expect(databaseConfigured(config, env)).toBe(true);
  const roles = parseRoles("all,-auth,-storage,-console", false, false, false, databaseConfigured(config, env));
  expect(roles).toEqual(["gateway", "database"]);
  await migrateRoles({ config, configDir: import.meta.dir, roles, env, log: quiet });
  running = await startCinder({ config, configDir: import.meta.dir, roles, env, log: quiet });
  const addr = await running.listen(await freePort(), "127.0.0.1");
  expect(addr.database?.port).toBe(dbPort);
  base = addr.database!.url;
  // Creating a database takes a few seconds on a busy Postgres.
}, 30_000);

afterAll(async () => {
  await running?.close();
  await db?.drop();
});

describe("database role", () => {
  test("locked rules by default, the admin token sets rules, user tokens are verified", async () => {
    expect((await fetch(`${base}/x.json`)).status).toBe(401);
    const rules = { rules: { notes: { $uid: { ".read": "auth.uid === $uid", ".write": "auth.uid === $uid" } } } };
    expect((await fetch(`${base}/.settings/rules.json`, { method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(rules) })).status).toBe(200);
    expect((await fetch(`${base}/notes/ann.json?auth=user:ann`, { method: "PUT", body: '"hello"' })).status).toBe(200);
    expect(await (await fetch(`${base}/notes/ann.json`, { headers: { authorization: "Bearer user:ann" } })).json()).toBe("hello");
    expect((await fetch(`${base}/notes/ann.json?auth=user:bob`)).status).toBe(401);
    // Only the configured namespace is served.
    expect((await fetch(`${base}/notes/ann.json?ns=other&auth=${ADMIN}`)).status).toBe(404);
  });
});

describe("database role config", () => {
  test("namespaces are required, and any only in emulator mode", async () => {
    const env = { CINDER_DATABASE_URL: db.url, CINDER_DATABASE_PORT: "1" };
    await expect(startCinder({ config, configDir: import.meta.dir, roles: ["database"], env, log: quiet })).rejects.toThrow(ConfigError);
    await expect(
      startCinder({ config: { ...config, database: { namespaces: "any" } }, configDir: import.meta.dir, roles: ["database"], env, log: quiet })
    ).rejects.toThrow(/emulator mode/);
  });

  test("every development-only switch is refused with NODE_ENV=production", async () => {
    const base = { CINDER_DATABASE_URL: db.url, CINDER_WIRE_PORT: "1", CINDER_DATABASE_PORT: "1", CINDER_DATABASE_NAMESPACES: "demo", BETTER_AUTH_SECRET: "a".repeat(40), BETTER_AUTH_URL: "http://127.0.0.1:1" };
    const jwks = { CINDER_AUTH_JWKS_URL: "http://127.0.0.1:1/jwks", CINDER_AUTH_INSECURE_ANY_ISSUER: "1" };
    const cases: [string, any[], Record<string, string>, CinderConfig][] = [
      ["CINDER_WIRE_EMULATOR_MODE", ["wire"], { CINDER_WIRE_EMULATOR_MODE: "1" }, config],
      ["CINDER_WIRE_EMULATOR_MODE", ["wire", "auth"], { CINDER_WIRE_EMULATOR_MODE: "1" }, config],
      ["owner", ["wire"], { CINDER_WIRE_ADMIN_TOKEN: "owner" }, config],
      ["CINDER_DATABASE_EMULATOR", ["database"], { CINDER_DATABASE_EMULATOR: "1" }, config],
      ["CINDER_AUTH_INSECURE_ANY_ISSUER", ["gateway"], jwks, { rules: [] }],
      ["CINDER_AUTH_DEV_LOG_EMAIL", ["auth"], { CINDER_AUTH_DEV_LOG_EMAIL: "1" }, config],
    ];
    for (const [name, roles, extra, cfg] of cases) {
      const start = (NODE_ENV: string) => startCinder({ config: cfg, configDir: import.meta.dir, roles, env: { ...base, ...extra, NODE_ENV }, log: quiet });
      const refused = await start("production").then(async (r) => (await r.close(), "started"), (e) => String(e.message));
      expect({ name, refused }).toEqual({ name, refused: expect.stringMatching(new RegExp(`${name}.*NODE_ENV=production`)) as any });
      await (await start("development")).close();
    }
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => jwtAuthenticator({ jwksUrl: jwks.CINDER_AUTH_JWKS_URL, insecureAnyIssuer: true })).toThrow(/NODE_ENV=production/);
    } finally {
      if (env === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = env;
    }
  }, 30_000);
});
