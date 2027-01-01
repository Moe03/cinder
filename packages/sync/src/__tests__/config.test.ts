// Sync configuration: N targets from a file, code or env, validation, and the replay's live-write guard.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { configFromEnv, expandEnv, loadSyncConfig, resolveConfig, schemaPoolOptions, selectTargets } from "../config";
import { parseArgs } from "../main";
import { readModeFile } from "../mode";
import { chooseTarget } from "../reverse-replay";

const two = {
  targets: [
    { name: "main", firestore: { project: "p1" }, postgres: { url: "postgres://localhost/a" }, pubsub: { subscription: "projects/p1/subscriptions/main-apply" } },
    {
      name: "analytics",
      firestore: { project: "p1", database: "analytics" },
      postgres: { url: "postgres://localhost/a" },
      pubsub: { subscription: "projects/p1/subscriptions/an-apply", observeSubscription: "projects/p1/subscriptions/an-observe" },
      rules: { exclude: ["debug"] },
    },
  ],
};

describe("config", () => {
  test("two targets: defaults, schema per database, status ports", () => {
    const [a, b] = resolveConfig(two, {});
    expect(a).toMatchObject({ name: "main", database: "(default)", schema: "public", statusPort: 7420, defaultMode: "off", pgMax: 4 });
    expect(b).toMatchObject({ name: "analytics", database: "analytics", schema: "docstore_analytics", statusPort: 7421 });
    expect(b.rules.decide("debug/x").decision).toBe("drop");
    expect(a.rules.decide("debug/x").decision).toBe("keep");
    expect(schemaPoolOptions(a)).toEqual({});
    expect(schemaPoolOptions(b)).toEqual({ options: "-c search_path=docstore_analytics,public" });
  });

  test("rejects duplicate names, shared schemas, shared subscriptions, bad subscriptions", () => {
    const t = two.targets[0];
    expect(() => resolveConfig({ targets: [t, { ...t, pubsub: undefined }] }, {})).toThrow(/duplicate target name/);
    expect(() => resolveConfig({ targets: [t, { ...t, name: "b", pubsub: undefined }] }, {})).toThrow(/same Postgres schema/);
    expect(() =>
      resolveConfig({ targets: [t, { ...t, name: "b", postgres: { url: "postgres://localhost/b" } }] }, {})
    ).toThrow(/share the subscription/);
    expect(() => resolveConfig({ targets: [{ ...t, pubsub: { subscription: "main-apply" } }] }, {})).toThrow(/projects\/<project>\/subscriptions/);
    expect(() => resolveConfig({ targets: [{ ...t, name: "bad name" }] }, {})).toThrow(/name must be/);
    expect(() => resolveConfig({ targets: [{ ...t, firestore: { project: "" } }] }, {})).toThrow(/firestore.project/);
    expect(() => resolveConfig({ targets: [] }, {})).toThrow(/non-empty/);
  });

  test("a file with ${ENV} references and urlEnv; select by name", () => {
    const dir = mkdtempSync(`${tmpdir()}/cinder-sync-config-`);
    const file = `${dir}/sync.json`;
    writeFileSync(
      file,
      JSON.stringify({
        targets: [
          { name: "main", firestore: { project: "${GCP_PROJECT}" }, postgres: { urlEnv: "MAIN_PG" } },
          { name: "other", firestore: { project: "${GCP_PROJECT}", database: "other" }, postgres: { url: "${OTHER_PG}" } },
        ],
      })
    );
    const env = { GCP_PROJECT: "demo-x", MAIN_PG: "postgres://localhost/main", OTHER_PG: "postgres://localhost/other" };
    const ts = loadSyncConfig({ file, env });
    expect(ts.map((t) => [t.name, t.project, t.pgUrl])).toEqual([
      ["main", "demo-x", "postgres://localhost/main"],
      ["other", "demo-x", "postgres://localhost/other"],
    ]);
    expect(selectTargets(ts, ["other"]).map((t) => t.name)).toEqual(["other"]);
    expect(() => selectTargets(ts, ["nope"])).toThrow(/unknown target nope/);
    expect(() => loadSyncConfig({ file, env: { MAIN_PG: "x" } })).toThrow(/GCP_PROJECT is not set/);
    expect(() => loadSyncConfig({ file, env: { GCP_PROJECT: "p", OTHER_PG: "x" } })).toThrow(/MAIN_PG \(postgres.urlEnv\) is not set/);
  });

  test("single target from CINDER_SYNC_* variables", () => {
    expect(configFromEnv({})).toBeNull();
    const [t] = loadSyncConfig({
      env: {
        CINDER_SYNC_PROJECT: "p",
        CINDER_SYNC_DATABASE: "db2",
        CINDER_SYNC_PG_URL: "postgres://localhost/x",
        CINDER_SYNC_SUBSCRIPTION: "projects/p/subscriptions/s",
        CINDER_SYNC_MODE: "observe",
        CINDER_SYNC_STATUS_PORT: "0",
        CINDER_SYNC_RULES: JSON.stringify({ hold: ["drafts"] }),
      },
    });
    expect(t).toMatchObject({ name: "default", project: "p", database: "db2", schema: "docstore_db2", defaultMode: "observe", statusPort: 0 });
    expect(t.rules.decide("users/u/drafts/d").decision).toBe("pending");
    expect(() => loadSyncConfig({ env: { CINDER_SYNC_PROJECT: "p", CINDER_SYNC_RULES: "{" } })).toThrow(/CINDER_SYNC_RULES/);
    expect(() => loadSyncConfig({ env: {} })).toThrow(/no sync configuration/);
  });

  test("expandEnv leaves functions and non-strings alone", () => {
    const f = () => ({ decision: "keep" as const, rule: "" });
    const out = expandEnv({ a: "${X}-1", n: 3, f, l: ["${X}"] }, { X: "v" });
    expect(out).toEqual({ a: "v-1", n: 3, f, l: ["v"] });
  });

  test("mode file falls back to the default, and a broken file never turns writes on", () => {
    const dir = mkdtempSync(`${tmpdir()}/cinder-sync-mode-`);
    expect(readModeFile(undefined)).toBe("off");
    expect(readModeFile(`${dir}/missing`, "observe")).toBe("observe");
    writeFileSync(`${dir}/m`, "apply\n");
    expect(readModeFile(`${dir}/m`)).toBe("apply");
    writeFileSync(`${dir}/m`, "yes please");
    expect(readModeFile(`${dir}/m`)).toBe("off");
  });
});

describe("reverse replay target", () => {
  const t = { name: "eu", project: "p1", database: "analytics", keyFile: undefined, tokenFile: undefined };
  test("replays to the target's own database", () => {
    const x = chooseTarget(t, { apply: false, live: false });
    expect(x).toMatchObject({ project: "p1", database: "analytics", isEmulator: false });
    expect(x.docsRoot).toBe("projects/p1/databases/analytics/documents");
    const e = chooseTarget(t, { apply: true, live: false, emulatorHost: "localhost:1", emulatorProject: "demo-x" });
    expect(e).toMatchObject({ project: "demo-x", database: "analytics", isEmulator: true });
  });
  test("refuses live writes unless asked for, and never both", () => {
    expect(() => chooseTarget(t, { apply: true, live: false })).toThrow(/refusing to write to live Firestore/);
    expect(() => chooseTarget(t, { apply: true, live: true, emulatorHost: "localhost:1" })).toThrow(/pick one/);
    expect(() => chooseTarget(t, { apply: false, live: true })).toThrow(/needs --apply/);
    expect(chooseTarget(t, { apply: true, live: true }).isEmulator).toBe(false);
  });
});

describe("cli args", () => {
  test("repeatable --target, booleans, positionals, missing values", () => {
    const a = parseArgs(["authority", "postgres", "--target", "a", "--target", "b", "--apply"]);
    expect(a.cmd).toBe("authority");
    expect(a.positional).toEqual(["postgres"]);
    expect(a.flags.get("target")).toEqual(["a", "b"]);
    expect(a.flags.has("apply")).toBe(true);
    expect(() => parseArgs(["sweep", "--coll"])).toThrow(/needs a value/);
  });
});
