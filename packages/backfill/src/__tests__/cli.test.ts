// The cinder-backfill command line: an explicit Firestore project, the "using ..." line, and a source without
// documents as an error (load and verify) unless --allow-empty. Runs the real CLI against the private emulator.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createTempDb, EMU, ensureEmulator, PROJECT, type TempDb } from "./helpers";

const CLI = join(import.meta.dir, "..", "cli.ts");
let t: TempDb;

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) base[k] = v;
  delete base.GOOGLE_CLOUD_PROJECT;
  delete base.GCLOUD_PROJECT;
  delete base.GOOGLE_APPLICATION_CREDENTIALS;
  base.FIRESTORE_EMULATOR_HOST = EMU;
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete base[k];
  else base[k] = v;
  const r = Bun.spawnSync(["bun", CLI, ...args], { env: base, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** The pretty-printed JSON report: the block that starts with "{" at the beginning of a line. */
function report(out: string): any {
  const i = out.startsWith("{") ? 0 : out.indexOf("\n{") + 1;
  return JSON.parse(out.slice(i));
}

beforeAll(async () => {
  await ensureEmulator();
  t = await createTempDb();
  // Three documents in the named database cli-src; the named database cli-empty has none.
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = initializeApp({ projectId: PROJECT }, `cli-${Math.random().toString(36).slice(2)}`);
  const src = getFirestore(app, "cli-src");
  await Promise.all([src.doc("users/a").set({ n: 1 }), src.doc("users/b").set({ n: 2 }), src.doc("users/a/notes/x").set({ t: "x" })]);
  // cli-hidden: a subcollection only under the 60th document, which collection discovery (50 sampled per group) misses.
  const hidden = getFirestore(app, "cli-hidden");
  const b = hidden.batch();
  for (let i = 0; i < 60; i++) b.set(hidden.doc(`many/m${String(i).padStart(2, "0")}`), { i });
  b.set(hidden.doc("many/m59/deep/d"), { deep: true });
  await b.commit();
  await Promise.all([src.terminate(), hidden.terminate()]);
}, 120_000);

afterAll(async () => {
  await t?.drop();
});

describe("cinder-backfill", () => {
  test("the bin is cinder-backfill, a Node script built from src/cli.ts", () => {
    const pkg = JSON.parse(require("node:fs").readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"));
    expect(pkg.bin).toEqual({ "cinder-backfill": "./dist/cli.js" });
    expect(require("node:fs").readFileSync(CLI, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
  });

  test("--help and no command print the usage", () => {
    const h = run(["--help"]);
    expect(h.code).toBe(0);
    expect(h.out).toContain("usage: cinder-backfill");
    const none = run([]);
    expect(none.code).toBe(2);
    expect(none.out).toContain("usage: cinder-backfill");
  });

  test("--api without a project fails before reading anything", () => {
    const r = run(["load", "--pg", t.url, "--job", "np", "--api"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("pass --project");
    const v = run(["verify", "--pg", t.url, "--api"]);
    expect(v.code).toBe(2);
    expect(v.err).toContain("pass --project");
  }, 30_000);

  test("load and verify print the project and emulator, and copy the documents", () => {
    const r = run(["load", "--pg", t.url, "--job", "ok", "--api", "--project", PROJECT, "--database", "cli-src"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain(`Firestore project ${PROJECT} (from --project), database cli-src, emulator ${EMU}`);
    expect(r.err).not.toContain(t.url);
    expect(report(r.out).docsRead).toBe(3);
    // The project can come from GOOGLE_CLOUD_PROJECT too.
    const v = run(["verify", "--pg", t.url, "--api", "--database", "cli-src"], { GOOGLE_CLOUD_PROJECT: PROJECT });
    expect(v.code).toBe(0);
    expect(v.err).toContain("(from GOOGLE_CLOUD_PROJECT)");
    const rep = report(v.out);
    expect(rep.ok).toBe(true);
    expect(rep.totals.sourceDocs).toBe(3);
  }, 60_000);

  test("verify --api without --collections also reads the collection ids already in Postgres", () => {
    const load = run(["load", "--pg", t.url, "--job", "hidden", "--api", "--project", PROJECT, "--database", "cli-hidden", "--collections", "many,deep", "--schema", "hidden_s"]);
    expect(load.code).toBe(0);
    expect(report(load.out).docsRead).toBe(61);
    // Discovery alone misses "deep": its one document would count as extra.
    const v = run(["verify", "--pg", t.url, "--api", "--project", PROJECT, "--database", "cli-hidden", "--schema", "hidden_s"]);
    expect(v.err).toContain("collection ids found in Postgres");
    const rep = report(v.out);
    expect(rep.totals).toMatchObject({ sourceDocs: 61, matched: 61, extra: 0 });
    expect(rep.ok).toBe(true);
    expect(v.code).toBe(0);
  }, 60_000);

  test("a source without documents is an error unless --allow-empty", () => {
    const load = run(["load", "--pg", t.url, "--job", "empty", "--api", "--project", PROJECT, "--database", "cli-empty"]);
    expect(load.code).toBe(1);
    expect(load.err).toContain("source has no documents");
    const verify = run(["verify", "--pg", t.url, "--api", "--project", PROJECT, "--database", "cli-empty"]);
    expect(verify.code).toBe(2);
    expect(verify.err).toContain("verify failed: the source has no documents");
    expect(report(verify.out).ok).toBe(false);
    // The failed job was forgotten, so the same job id with --allow-empty starts fresh and passes.
    const load2 = run(["load", "--pg", t.url, "--job", "empty", "--api", "--project", PROJECT, "--database", "cli-empty", "--allow-empty"]);
    expect(load2.code).toBe(0);
    expect(report(load2.out).resumed).toBe(false);
    const verify2 = run(["verify", "--pg", t.url, "--api", "--project", PROJECT, "--database", "cli-empty", "--allow-empty"]);
    expect(verify2.code).toBe(0);
  }, 60_000);
});
