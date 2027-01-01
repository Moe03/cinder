// Per-database store routing (@cinderdb/core routing.ts): a server owns some Firestore database ids in its own
// Postgres and reaches the others over their owner's cinder REST API. Two throwaway Postgres databases stand in
// for server A (owns "(default)", served by a real REST handler) and server B (owns "eu-data").
import { afterAll as _afterAll, afterEach as _afterEach, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { DocStore } from "@cinderdb/core/store";
import { closeDocstore, configureDocstore, getFirestore } from "..";
import { createDocstoreHandler } from "@cinderdb/rest/server";
import { remoteDocStoreFromEnv } from "@cinderdb/rest/remote-store";
import { databaseEnvSuffix, isLocalDatabase, knownDatabasesFromEnv, localDatabasesFromEnv, remoteTargetFromEnv, routingEnvProblems } from "@cinderdb/core";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, afterEach, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, afterEach: _afterEach, beforeAll: _beforeAll, describe: _describe, test: _test });

describe("routing helpers", () => {
  test("database ids in env form", () => {
    expect(databaseEnvSuffix("(default)")).toBe("DEFAULT");
    expect(databaseEnvSuffix("")).toBe("DEFAULT");
    expect(databaseEnvSuffix("eu-data")).toBe("EU_DATA");
  });

  test("no DOCSTORE_LOCAL_DATABASES: every database is local (single server)", () => {
    expect(localDatabasesFromEnv({})).toBeNull();
    expect(localDatabasesFromEnv({ DOCSTORE_LOCAL_DATABASES: " , " })).toBeNull();
    expect(isLocalDatabase("(default)", {})).toBe(true);
    expect(isLocalDatabase("eu-data", {})).toBe(true);
  });

  test("server B owns eu-data only", () => {
    const env = { DOCSTORE_LOCAL_DATABASES: "eu-data" };
    expect([...localDatabasesFromEnv(env)!]).toEqual(["eu-data"]);
    expect(isLocalDatabase("eu-data", env)).toBe(true);
    expect(isLocalDatabase("(default)", env)).toBe(false);
    expect(isLocalDatabase("", env)).toBe(false);
    expect([...localDatabasesFromEnv({ DOCSTORE_LOCAL_DATABASES: "(default), eu-data" })!]).toEqual(["(default)", "eu-data"]);
  });

  test("remote target: per-database URL and token win, generic URL is the fallback", () => {
    const env = {
      DOCSTORE_REMOTE_URL: "https://generic.test",
      DOCSTORE_SERVER_TOKEN: "own-token",
      DOCSTORE_REMOTE_DEFAULT_URL: "https://a.test",
      DOCSTORE_REMOTE_DEFAULT_TOKEN: "a-token",
    };
    expect(remoteTargetFromEnv("(default)", env)).toEqual({ url: "https://a.test", serverKey: "a-token", basePath: undefined });
    expect(remoteTargetFromEnv("eu-data", env)).toEqual({ url: "https://generic.test", serverKey: "own-token", basePath: undefined });
    expect(remoteTargetFromEnv("eu-data", env, { generic: false })).toBeNull();
    // The generic URL never borrows a per-database token.
    expect(remoteTargetFromEnv("eu-data", { ...env, DOCSTORE_REMOTE_EU_DATA_TOKEN: "x" })!.serverKey).toBe("own-token");
    // Per-database URL without its own token uses the server token.
    expect(remoteTargetFromEnv("eu-data", { DOCSTORE_REMOTE_EU_DATA_URL: "https://b.test", DOCSTORE_SERVER_TOKEN: "t" })).toEqual({
      url: "https://b.test",
      serverKey: "t",
      basePath: undefined,
    });
    expect(remoteTargetFromEnv("(default)", {})).toBeNull();
  });

  test("remoteDocStoreFromEnv keeps the generic behaviour when no per-database URL is set", () => {
    expect(remoteDocStoreFromEnv("(default)", {}, {})).toBeNull();
    const r: any = remoteDocStoreFromEnv("eu-data", {}, { DOCSTORE_REMOTE_URL: "https://a.test", DOCSTORE_SERVER_TOKEN: "k" });
    expect(r).not.toBeNull();
    expect(remoteDocStoreFromEnv("eu-data", {}, { DOCSTORE_REMOTE_URL: "https://a.test" }, { generic: false })).toBeNull();
  });
});

describe("env names", () => {
  test("CINDER_* names win, the older DOCSTORE_* names still work", () => {
    expect(knownDatabasesFromEnv({ DOCSTORE_DATABASES: "a,b" })).toEqual(["a", "b"]);
    expect(knownDatabasesFromEnv({ CINDER_DATABASES: "c", DOCSTORE_DATABASES: "a,b" })).toEqual(["c"]);
    expect(knownDatabasesFromEnv({ CINDER_DATABASES: "", DOCSTORE_DATABASES: "a" })).toEqual(["a"]);
  });
});

describe("routingEnvProblems (server boot check)", () => {
  const DBS = { DOCSTORE_DATABASES: "(default),eu-data" };

  test("the database list comes from DOCSTORE_DATABASES, default just (default)", () => {
    expect(knownDatabasesFromEnv({})).toEqual(["(default)"]);
    expect(knownDatabasesFromEnv({ DOCSTORE_DATABASES: " (default), eu-data ,eu-data" })).toEqual(["(default)", "eu-data"]);
    expect(routingEnvProblems({ DOCSTORE_LOCAL_DATABASES: "eu-data" }, ["(default)"])).toHaveLength(1);
  });

  test("single-server default and a complete two-server config are fine", () => {
    expect(routingEnvProblems({})).toEqual([]);
    expect(routingEnvProblems(DBS)).toEqual([]);
    expect(
      routingEnvProblems({ ...DBS, DOCSTORE_LOCAL_DATABASES: "eu-data", DOCSTORE_REMOTE_DEFAULT_URL: "https://api.example.com" })
    ).toEqual([]);
    expect(routingEnvProblems({ ...DBS, DOCSTORE_REMOTE_EU_DATA_URL: "https://api.example.com" })).toEqual([]);
  });

  test("missing owner URL, a local database with a remote URL, and plain http are problems", () => {
    expect(routingEnvProblems({ ...DBS, DOCSTORE_LOCAL_DATABASES: "eu-data" })).toEqual([
      "(default) is not in CINDER_LOCAL_DATABASES and CINDER_REMOTE_DEFAULT_URL is not set",
    ]);
    expect(
      routingEnvProblems({
        ...DBS,
        DOCSTORE_LOCAL_DATABASES: "eu-data",
        DOCSTORE_REMOTE_DEFAULT_URL: "https://a.test",
        DOCSTORE_REMOTE_EU_DATA_URL: "https://b.test",
      })
    ).toEqual(["eu-data is local (CINDER_LOCAL_DATABASES) but CINDER_REMOTE_EU_DATA_URL is set too"]);
    expect(routingEnvProblems({ DOCSTORE_REMOTE_DEFAULT_URL: "http://a.test" })).toEqual(["CINDER_REMOTE_DEFAULT_URL must be https"]);
    expect(routingEnvProblems({ DOCSTORE_REMOTE_DEFAULT_URL: "http://127.0.0.1:7101" })).toEqual([]);
  });
});

describe("admin/ on a server that owns only eu-data", () => {
  const KEY = "n".repeat(40);
  const ENV_KEYS = ["DOCSTORE_LOCAL_DATABASES", "DOCSTORE_REMOTE_DEFAULT_URL", "DOCSTORE_REMOTE_DEFAULT_TOKEN", "DOCSTORE_REMOTE_URL"];
  const saved: Record<string, string | undefined> = {};
  let srvA: TestDb;
  let srvB: TestDb;
  let aStore: DocStore;
  let bStore: DocStore;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    [srvA, srvB] = await Promise.all([createTestDb(), createTestDb()]);
    aStore = new DocStore(srvA.pool);
    bStore = new DocStore(srvB.pool, { schema: "docstore_eu_data" });
    await Promise.all([aStore.ensureSchema(), bStore.ensureSchema(), new DocStore(srvB.pool).ensureSchema()]);
    server = Bun.serve({ port: 0, fetch: createDocstoreHandler({ serverKey: KEY, stores: { "(default)": aStore as any } }) });
  });

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await closeDocstore();
  });

  afterAll(async () => {
    server?.stop(true);
    await Promise.allSettled([srvA?.drop(), srvB?.drop()]);
  });

  test("(default) goes to the owner over REST, eu-data stays in the local schema", async () => {
    process.env.DOCSTORE_LOCAL_DATABASES = "eu-data";
    process.env.DOCSTORE_REMOTE_DEFAULT_URL = `http://127.0.0.1:${server.port}`;
    process.env.DOCSTORE_REMOTE_DEFAULT_TOKEN = KEY;
    configureDocstore({ pool: srvB.pool });

    await getFirestore().doc("users/u1").set({ region: "na" });
    await getFirestore("eu-data").doc("projects/a1").set({ region: "eu" });

    expect((await aStore.get("users/u1"))!.data).toEqual({ region: "na" });
    expect(await new DocStore(srvB.pool).get("users/u1")).toBeNull(); // never written into server B own public schema
    expect((await bStore.get("projects/a1"))!.data).toEqual({ region: "eu" });
    expect(await aStore.get("projects/a1")).toBeNull();
    expect((await getFirestore().doc("users/u1").get()).data()).toEqual({ region: "na" });
    expect((await getFirestore("eu-data").doc("projects/a1").get()).data()).toEqual({ region: "eu" });
  });

  test("a non-local database without its owner URL fails loudly, never falls back to local Postgres", async () => {
    process.env.DOCSTORE_LOCAL_DATABASES = "eu-data";
    process.env.DOCSTORE_REMOTE_URL = `http://127.0.0.1:${server.port}`; // generic URL is not enough here
    configureDocstore({ pool: srvB.pool });
    const e: any = await getFirestore()
      .doc("users/u2")
      .get()
      .catch((err) => err);
    expect(String(e?.message)).toContain("CINDER_REMOTE_DEFAULT_URL");
  });

  test("default config (no DOCSTORE_LOCAL_DATABASES): both databases are local, as on a single server", async () => {
    process.env.DOCSTORE_REMOTE_DEFAULT_URL = `http://127.0.0.1:${server.port}`; // ignored without DOCSTORE_LOCAL_DATABASES
    configureDocstore({ pool: srvB.pool });
    await getFirestore().doc("users/local").set({ a: 1 });
    await getFirestore("eu-data").doc("projects/local").set({ b: 2 });
    expect((await new DocStore(srvB.pool).get("users/local"))!.data).toEqual({ a: 1 });
    expect((await bStore.get("projects/local"))!.data).toEqual({ b: 2 });
    expect(await aStore.get("users/local")).toBeNull();
  });
});
