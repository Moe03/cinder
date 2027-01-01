import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, loadConfig, rehearsalOf, saveConfig, validateConfig } from "../src/migrate/config";
import { consoleOutput, Ctx, type Output } from "../src/migrate/context";
import { authCommands, exportCommands, formatBlocks, provisionCommands, teardownCommands } from "../src/migrate/gcloud";
import { detectProject } from "../src/migrate/project";
import { runStep } from "../src/migrate/runner";
import { emulatorFakePassword, findExportDir, parseHashConfig } from "../src/migrate/sources";
import { StateStore } from "../src/migrate/state";
import { parseArgv } from "../src/migrate/cli";

const FIXTURE = join(import.meta.dir, "fixtures", "sample-app");
const BIN = join(import.meta.dir, "..", "src", "migrate-bin.ts");
const tmp = () => mkdtempSync(join(tmpdir(), "cinder-migrate-"));

function captured(): Output & { text: () => string } {
  const lines: string[] = [];
  return { line: (s = "") => lines.push(s), detail: (s) => lines.push(`    ${s}`), warn: (s) => lines.push(`  ! ${s}`), commands: (t) => lines.push(t), text: () => lines.join("\n") };
}

describe("project detection", () => {
  test("reads firebase.json, .firebaserc and the files they name", () => {
    const d = detectProject(FIXTURE);
    expect(d.project).toBe("demo-cinder-wp7");
    expect(d.firestoreRules).toBe("firestore.rules");
    expect(d.firestoreIndexes).toBe("firestore.indexes.json");
    expect(d.storageRules).toBe("storage.rules");
    expect(d.emulators).toEqual({ firestore: "127.0.0.1:8080", auth: "127.0.0.1:9099", storage: "127.0.0.1:9199" });
  });

  test("a folder without firebase.json finds conventional names only", () => {
    const dir = tmp();
    writeFileSync(join(dir, "firestore.rules"), "rules_version = '2';");
    const d = detectProject(dir);
    expect(d.firebaseJson).toBeUndefined();
    expect(d.firestoreRules).toBe("firestore.rules");
    expect(d.project).toBeUndefined();
    rmSync(dir, { recursive: true });
  });
});

describe("config", () => {
  test("validation lists every problem", () => {
    const c = defaultConfig("Bad_Project", "rehearsal");
    c.postgres.urlEnv = "lower";
    expect(() => validateConfig(c)).toThrow(/project must be[\s\S]*postgres\.urlEnv[\s\S]*emulators\.firestore/);
  });

  test("round trip, and missing sections are filled in", () => {
    const dir = tmp();
    const f = join(dir, "cinder.migrate.json");
    const c = defaultConfig("demo-proj", "live");
    saveConfig(f, c);
    const raw = JSON.parse(readFileSync(f, "utf8"));
    delete raw.gcp;
    writeFileSync(f, JSON.stringify(raw));
    expect(loadConfig(f).gcp.topic).toBe("cinder-firestore-events");
    rmSync(dir, { recursive: true });
  });

  test("a rehearsal of a live config never writes to the live storage destination", () => {
    const c = defaultConfig("demo-proj", "live");
    c.storage.to = "s3";
    c.storage.publicBaseUrl = "https://cdn.example.com";
    const r = rehearsalOf(c);
    expect(r.mode).toBe("rehearsal");
    expect(r.storage.to).toBe("fs:.cinder/rehearsal/storage-data");
    expect(r.storage.publicBaseUrl).toBeUndefined();
  });
});

describe("arguments", () => {
  test("flags with and without values", () => {
    expect(parseArgv(["run", "--to-emulator-rehearsal", "--until", "verify", "--redo=plan,auth"])).toEqual({
      cmd: "run",
      flags: { "to-emulator-rehearsal": true, rehearsal: true, until: "verify", redo: "plan,auth" },
    });
    expect(() => parseArgv(["run", "--nope"])).toThrow("unknown option --nope");
    expect(() => parseArgv(["export", "--dir"])).toThrow("--dir needs a value");
    expect(() => parseArgv(["run", "extra", "args"])).toThrow("unexpected argument extra");
  });

  test("the binary: help, usage errors, missing config", () => {
    const help = spawnSync("bun", [BIN, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("cinder migrate <command>");
    for (const s of ["doctor", "plan", "provision", "export", "backfill", "auth", "storage", "indexes", "rules", "codemod", "verify", "cutover", "rollback", "finish", "status"]) expect(help.stdout).toContain(`  ${s}`);
    expect(spawnSync("bun", [BIN, "fly"], { encoding: "utf8" }).status).toBe(2);
    const dir = tmp();
    const r = spawnSync("bun", [BIN, "status"], { encoding: "utf8", cwd: dir });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("run `cinder migrate init` first");
    rmSync(dir, { recursive: true });
  });

  test("init in a Firebase project folder", () => {
    const dir = tmp();
    cpSync(FIXTURE, dir, { recursive: true });
    const r = spawnSync("bun", [BIN, "init"], { encoding: "utf8", cwd: dir });
    expect(r.status).toBe(0);
    const c = JSON.parse(readFileSync(join(dir, "cinder.migrate.json"), "utf8"));
    expect(c.mode).toBe("live");
    expect(c.project).toBe("demo-cinder-wp7");
    expect(r.stdout).toContain("cinder migrate run --rehearsal");
    // Running it again keeps the file.
    writeFileSync(join(dir, "cinder.migrate.json"), JSON.stringify({ ...c, database: "kept" }));
    expect(spawnSync("bun", [BIN, "init"], { encoding: "utf8", cwd: dir }).stdout).toContain("exists");
    expect(JSON.parse(readFileSync(join(dir, "cinder.migrate.json"), "utf8")).database).toBe("kept");
    rmSync(dir, { recursive: true });
  });
});

describe("password hash parameters", () => {
  const want = { algorithm: "SCRYPT", signerKey: "c2lnbmVy", saltSeparator: "Bw==", rounds: 8, memCost: 14 };
  test("Identity Toolkit admin config", () => {
    expect(parseHashConfig(JSON.stringify({ signIn: { hashConfig: { algorithm: "SCRYPT", signerKey: "c2lnbmVy", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 } } }))).toEqual(want);
  });
  test("the console's text block", () => {
    expect(parseHashConfig(`hash_config {\n  algorithm: SCRYPT,\n  base64_signer_key: c2lnbmVy,\n  base64_salt_separator: Bw==,\n  rounds: 8,\n  mem_cost: 14,\n}`)).toEqual(want);
  });
  test("refuses what Cinder cannot verify", () => {
    expect(() => parseHashConfig(JSON.stringify({ algorithm: "HMAC_SHA256", signerKey: "x", saltSeparator: "", rounds: 8, memCost: 14 }))).toThrow(/only Firebase's SCRYPT/);
    expect(() => parseHashConfig(JSON.stringify({ signerKey: "x", saltSeparator: "", rounds: 9, memCost: 14 }))).toThrow(/rounds/);
  });
  test("emulator fake hashes", () => {
    expect(emulatorFakePassword("fakeHash:salt=abc:password=s3cr:et")).toBe("s3cr:et");
    expect(emulatorFakePassword("lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+tHO50LjF1Oa1mSbcIUoijGw==")).toBeNull();
  });
});

describe("printed gcloud commands", () => {
  const c = defaultConfig("my-shop-prod", "live");
  const all = [...provisionCommands(c, "packages/sync/relay"), ...exportCommands(c, "2026-12-26", ".cinder/export"), ...authCommands(c, ".cinder/auth/users.json", ".cinder/auth/hash.json"), ...teardownCommands(c)];
  const text = formatBlocks(all);
  test("name the project and never deploy the relay publicly", () => {
    expect(text).toContain("gcloud firestore export gs://my-shop-prod-cinder-export/cinder-export-2026-12-26 --project my-shop-prod");
    expect(text).toContain("firebase auth:export .cinder/auth/users.json --format=json --project my-shop-prod");
    expect(text).toContain("identitytoolkit.googleapis.com/admin/v2/projects/my-shop-prod/config");
    expect(text).toContain("--no-allow-unauthenticated");
    expect(text).not.toContain("--allow-unauthenticated ");
    expect(text).toContain("--event-filters type=google.cloud.firestore.document.v1.written");
    expect(text).toContain("'database=(default)'");
    expect(text).not.toContain("\u2014");
  });
  test("every command is for the configured project", () => {
    for (const b of all) for (const cmd of b.commands) if (cmd.startsWith("gcloud ") && !cmd.startsWith("gcloud storage")) expect([cmd, cmd.includes("my-shop-prod")]).toEqual([cmd, true]);
  });
});

describe("state", () => {
  test("a lock held by a dead process is taken over and its step reported as interrupted", () => {
    const dir = tmp();
    const a = new StateStore(dir);
    a.state.steps.backfill = { status: "running", attempts: 1, pid: 999_999 };
    a.save();
    writeFileSync(join(dir, "lock"), "999999");
    const b = new StateStore(dir);
    expect(b.lock()).toBe(999_999);
    expect(b.interrupted()).toEqual(["backfill"]);
    b.unlock();
    expect(existsSync(join(dir, "lock"))).toBe(false);
    rmSync(dir, { recursive: true });
  });

  test("a live lock refuses a second run", () => {
    const dir = tmp();
    writeFileSync(join(dir, "lock"), String(process.ppid));
    expect(() => new StateStore(dir).lock()).toThrow(/another cinder migrate is running/);
    rmSync(dir, { recursive: true });
  });

  test("export folders are found by their metadata file", () => {
    const dir = tmp();
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(join(dir, "a", "b", "x.overall_export_metadata"), "");
    expect(findExportDir(dir)).toBe(join(dir, "a", "b"));
    expect(findExportDir(join(dir, "nope"))).toBeNull();
    rmSync(dir, { recursive: true });
  });
});

describe("rules step", () => {
  function ctxFor(dir: string, rulesModule: string | null) {
    cpSync(FIXTURE, dir, { recursive: true });
    if (rulesModule !== null) {
      const m = join(dir, "node_modules", "@cinderdb", "rules");
      mkdirSync(m, { recursive: true });
      writeFileSync(join(m, "package.json"), JSON.stringify({ name: "@cinderdb/rules", main: "index.js", type: "module" }));
      writeFileSync(join(m, "index.js"), rulesModule);
    }
    const c = defaultConfig("demo-cinder-wp7", "live");
    c.files = { firestoreRules: "firestore.rules", storageRules: "storage.rules" };
    const out = captured();
    const ctx = new Ctx(join(dir, "cinder.migrate.json"), c, new StateStore(join(dir, ".cinder")), {}, out);
    return { ctx, out };
  }

  test("fails with a clear message when @cinderdb/rules cannot be loaded", async () => {
    const dir = tmp();
    const { ctx, out } = ctxFor(dir, `throw new Error("broken install");\n`);
    expect(await runStep(ctx, "rules")).toBe("failed");
    expect(ctx.store.step("rules").error).toContain("@cinderdb/rules is not available");
    expect(ctx.store.step("rules").error).toContain("broken install");
    void out;
    rmSync(dir, { recursive: true });
  });

  test("the real engine checks and compiles the sample app's firestore.rules and storage.rules", async () => {
    const dir = tmp();
    const { ctx, out } = ctxFor(dir, null);
    expect(await runStep(ctx, "rules")).toBe("done");
    expect(out.text()).toContain("firestore.rules: compiles");
    expect(out.text()).toContain("storage.rules: compiles");
    expect(ctx.store.step("rules").summary).toBe("2 rules files compile");
    expect(readFileSync(join(dir, ".cinder", "cinder.config.rules.ts"), "utf8")).toContain(`compileFirestorePolicyRules(readFileSync("firestore.rules", "utf8"))`);
    rmSync(dir, { recursive: true });
  });

  test("the real engine fails on an error, with file, line and column, as cinder-rules check does", async () => {
    const dir = tmp();
    const { ctx, out } = ctxFor(dir, null);
    writeFileSync(
      join(dir, "firestore.rules"),
      "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /a/{id} {\n      allow read: if isOwner(id);\n    }\n  }\n}\n"
    );
    expect(await runStep(ctx, "rules")).toBe("failed");
    expect(out.text()).toContain("firestore.rules:5:29  unknown function 'isOwner'");
    expect(ctx.store.step("rules").error).toContain("1 rules construct Cinder cannot run");
    rmSync(dir, { recursive: true });
  });

  test("the real engine reports warnings without failing", async () => {
    const dir = tmp();
    const { ctx, out } = ctxFor(dir, null);
    writeFileSync(
      join(dir, "firestore.rules"),
      "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /a/{id} {\n      allow read, peek: if true;\n    }\n  }\n}\n"
    );
    expect(await runStep(ctx, "rules")).toBe("done");
    expect(out.text()).toContain("firestore.rules: compiles (1 warning)");
    expect(out.text()).toContain("warning: unknown method 'peek' is ignored");
    rmSync(dir, { recursive: true });
  });

  test("a storage.rules file named as firestore.rules fails", async () => {
    const dir = tmp();
    const { ctx, out } = ctxFor(dir, null);
    cpSync(join(dir, "storage.rules"), join(dir, "firestore.rules"));
    expect(await runStep(ctx, "rules")).toBe("failed");
    expect(out.text()).toContain("firestore.rules is a storage rules file, expected firestore rules");
    rmSync(dir, { recursive: true });
  });

  test("compiles both files with an installed engine and writes the server config", async () => {
    const dir = tmp();
    const { ctx } = ctxFor(dir, `export const calls = [];\nexport function compileFirestoreRules(s) { if (!s.includes("cloud.firestore")) throw new Error("not firestore"); return {}; }\nexport function compileRules(s, kind) { if (kind === "storage" && !s.includes("firebase.storage")) throw new Error("not storage"); return {}; }\n`);
    expect(await runStep(ctx, "rules")).toBe("done");
    expect(readFileSync(join(dir, ".cinder", "cinder.config.rules.ts"), "utf8")).toContain(`compileFirestorePolicyRules(readFileSync("firestore.rules", "utf8"))`);
    rmSync(dir, { recursive: true });
  });

  test("reports what the engine cannot run, with line and column, and fails", async () => {
    const dir = tmp();
    const { ctx, out } = ctxFor(dir, `export function compileFirestoreRules() { return {}; }\nexport function compileRules() { return {}; }\nexport function checkRules(s, o) { return o.service === "firestore" ? [{ line: 8, column: 27, message: "request.resource.data.total is number: unsupported" }] : []; }\n`);
    expect(await runStep(ctx, "rules")).toBe("failed");
    expect(out.text()).toContain("firestore.rules:8:27  request.resource.data.total is number: unsupported");
    expect(ctx.store.step("rules").error).toContain("1 rules construct Cinder cannot run");
    rmSync(dir, { recursive: true });
  });
});

void consoleOutput;
