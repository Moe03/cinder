// The steps of `cinder migrate`. Each one drives the existing Cinder libraries (backfill, sync, auth, storage, core,
// codemod) and is idempotent: running it again after a crash, or after it finished, does not duplicate anything.
// In dry-run mode a step reads and reports, and writes nothing (not even the state file).
//
// Rehearsal mode reads only the Firebase emulators. Live mode never calls Google on its own except where the step
// says so (read-only Firestore / Storage reads with your Application Default Credentials, and the rollback, which
// writes to Firestore only with --i-am-rolling-back-live); everything else is printed as commands for you to run.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ApiSource, ExportSource, ensureSchema as ensureBackfillSchema, readExportStartMicros, runLoad, runVerify, type VerifyReport } from "@cinderdb/backfill";
import { formatReport, runCodemod, type CodemodReport } from "@cinderdb/codemod";
import { ensureDocstoreIndexes, planDocstoreIndexes } from "@cinderdb/core";
import { copyBucket } from "@cinderdb/storage/migrate";
import { GOOGLE_STORAGE_URL_RE, parseGoogleStorageUrl } from "@cinderdb/storage";
import { rewriteStorageUrl, rewriteUrlsInValue } from "@cinderdb/storage/migrate";
import { chooseTarget, runReverseReplay } from "@cinderdb/sync";
import type { Ctx } from "./context";
import { describePg } from "./context";
import { authCommands, exportCommands, formatBlocks, provisionCommands, teardownCommands } from "./gcloud";
import {
  backfillLogger,
  cinderStorage,
  gitDirty,
  liveSyncConfig,
  onPath,
  plural,
  reachable,
  sourceFirestore,
  syncConfigFile,
  syncRuntime,
  writeSwitchMode,
} from "./helpers";
import {
  emulatorExport,
  emulatorFakePassword,
  exportEmulatorUsers,
  findExportDir,
  gcsBucket,
  listBucket,
  readHashConfig,
  rehearsalHashConfig,
  type HashConfig,
} from "./sources";
import type { StepName } from "./state";

export interface StepOutcome {
  /** done: finished; skipped: nothing to do here; waiting: needs something from you first (see the summary). */
  status: "done" | "skipped" | "waiting";
  summary: string;
  result?: Record<string, unknown>;
}

export interface StepDef {
  title: string;
  /** One line for `status` and --help. */
  about: string;
  run(ctx: Ctx, hooks: StepHooks): Promise<StepOutcome>;
}

export interface StepHooks {
  /** Fault injection point inside a step (tests: CINDER_MIGRATE_FAULT=<step>:mid). */
  mid(): void;
}

class StepFailure extends Error {
  constructor(
    message: string,
    readonly result?: Record<string, unknown>
  ) {
    super(message);
  }
}
export { StepFailure };

/** This package's folder (src/ or dist/ modules, bundled or not, sit at different depths below it). */
const PKG_DIR = (() => {
  let d = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    try {
      if (JSON.parse(readFileSync(join(d, "package.json"), "utf8")).name === "@cinderdb/cli") return d;
    } catch {
      // not here
    }
    d = dirname(d);
  }
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
})();

function need(ctx: Ctx, step: StepName, why: string): void {
  if (ctx.has("force")) return;
  const s = ctx.store.step(step);
  if (s.status !== "done" && s.status !== "skipped") throw new StepFailure(`run \`cinder migrate ${step}\` first (${why}); --force skips this check`);
}

function readJsonFile(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new StepFailure(`${file}: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// doctor

async function doctor(ctx: Ctx): Promise<StepOutcome> {
  const c = ctx.config;
  const problems: string[] = [];
  const warnings: string[] = [];
  const o = ctx.out;
  o.line(`  mode ${c.mode}, project ${c.project}, database ${c.database}`);
  // Postgres
  try {
    const url = ctx.pgUrl();
    const r = await ctx.pool().query(`select current_setting('server_version_num')::int v, current_database() db`);
    const v = r.rows[0].v as number;
    o.detail(`Postgres ${describePg(url)}: version ${Math.floor(v / 10000)} ok`);
    if (v < 140000) problems.push(`Postgres ${Math.floor(v / 10000)} is too old: Cinder needs 14 or newer`);
    if (c.postgres.authUrlEnv) {
      await ctx.pool("auth").query("select 1");
      o.detail(`auth database ${describePg(ctx.pgUrl("auth"))} ok`);
    }
  } catch (e) {
    problems.push(`Postgres: ${(e as Error).message}`);
  }
  // Source
  if (ctx.rehearsal) {
    const e = c.emulators!;
    const checks = await Promise.allSettled([
      reachable(`http://${e.firestore}/`),
      reachable(`http://${e.auth}/emulator/v1/projects/${c.project}/config`),
      reachable(`http://${e.storage}/storage/v1/b?project=${c.project}`),
    ]);
    (["Firestore", "Auth", "Storage"] as const).forEach((name, i) => {
      const r = checks[i];
      const host = [e.firestore, e.auth, e.storage][i];
      if (r.status === "fulfilled" && r.value.ok) o.detail(`${name} emulator ${host} ok`);
      else problems.push(`${name} emulator ${host} not reachable: start the emulators (firebase emulators:start --only firestore,auth,storage)`);
    });
    if (!c.project.startsWith("demo-")) warnings.push(`project ${c.project} does not start with "demo-": the Firebase CLI may then reach Google for some emulator features. A rehearsal never does.`);
  } else {
    for (const tool of ["gcloud", "firebase"]) {
      if (onPath(tool)) o.detail(`${tool} found (cinder migrate prints ${tool} commands for you to run; it never runs them)`);
      else warnings.push(`${tool} is not on PATH: you need it to run the printed commands`);
    }
    if (process.env.FIRESTORE_EMULATOR_HOST) problems.push(`FIRESTORE_EMULATOR_HOST is set in a live migration: unset it`);
  }
  // Files
  for (const [k, label] of [["firestoreRules", "firestore.rules"], ["firestoreIndexes", "firestore.indexes.json"], ["storageRules", "storage.rules"], ["functions", "functions source"]] as const) {
    const p = c.files[k];
    if (!p) o.detail(`${label}: none`);
    else if (!existsSync(ctx.path(p))) problems.push(`${label} ${p} (from cinder.migrate.json) does not exist`);
    else o.detail(`${label}: ${p}`);
  }
  // Rules engine
  const rules = await loadRulesEngine(ctx);
  if (!rules.mod) problems.push(`@cinderdb/rules cannot be loaded, so the rules step would fail: ${rules.why}`);
  // App code
  const report = await analyze(ctx);
  o.detail(`app code: ${plural(report.filesWithFirebase, "file")} import Firebase, ${plural(report.rewrites.length, "import")} can move to Cinder, ${plural(report.unsupported.length, "unsupported use")}`);
  if (report.modules.missing.length) warnings.push(`not installed: ${report.modules.missing.join(", ")} (imports of them stay on Firebase until you add them)`);
  for (const w of warnings) o.warn(w);
  for (const p of problems) o.line(`  x ${p}`);
  const result = { problems, warnings, filesWithFirebase: report.filesWithFirebase, unsupported: report.unsupported.length };
  if (problems.length) throw new StepFailure(`${plural(problems.length, "problem")} to fix first`, result);
  return { status: "done", summary: `ready${warnings.length ? `, ${plural(warnings.length, "warning")}` : ""}`, result };
}

async function analyze(ctx: Ctx, write = false, extra: { diff?: boolean } = {}): Promise<CodemodReport> {
  const c = ctx.config;
  return runCodemod({
    root: ctx.appRoot,
    paths: c.codemod.paths,
    write,
    admin: (ctx.flag("admin") as "switch" | "direct" | undefined) ?? c.codemod.admin,
    urls: c.urls,
    envPrefix: c.codemod.envPrefix,
    ignoreDirs: [".cinder"],
    diff: extra.diff,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// plan

async function plan(ctx: Ctx): Promise<StepOutcome> {
  const c = ctx.config;
  const o = ctx.out;
  const lines: string[] = [`# Migration plan: ${c.project} (${c.database}) to Cinder`, "", `Mode: ${c.mode}.`, `Generated ${new Date().toISOString()}.`, ""];
  const result: Record<string, unknown> = {};

  // Source data
  if (ctx.rehearsal) {
    const db = await sourceFirestore(ctx);
    const cols = await db.listCollections();
    const counts = await Promise.allSettled(cols.map((col) => col.count().get()));
    const roots: Record<string, number | null> = {};
    cols.forEach((col, i) => {
      const r = counts[i];
      roots[col.id] = r.status === "fulfilled" ? Number(r.value.data().count) : null;
    });
    result.rootCollections = roots;
    lines.push("## Firestore", "");
    for (const [id, n] of Object.entries(roots)) lines.push(`- \`${id}\`: ${n ?? "?"} documents at the root (subcollections are copied too)`);
    lines.push("");
    o.detail(`Firestore: ${plural(cols.length, "root collection")} (${Object.entries(roots).map(([k, v]) => `${k} ${v ?? "?"}`).join(", ")})`);
  } else {
    lines.push("## Firestore", "", "Copied from a managed export (every collection and subcollection), then kept current by the live copy until cutover.", "");
  }

  // Indexes
  if (c.files.firestoreIndexes) {
    const json = readJsonFile(ctx.path(c.files.firestoreIndexes));
    const p = planDocstoreIndexes(json, { schema: ctx.schema });
    const ttl = ((json.fieldOverrides ?? []) as any[]).filter((f) => f?.ttl).map((f) => `${f.collectionGroup}.${f.fieldPath}`);
    result.indexes = { planned: p.created.length, skipped: p.skipped.length, ttl };
    lines.push("## Indexes", "", `${plural(p.created.length, "Postgres index", "Postgres indexes")} from ${c.files.firestoreIndexes}.`);
    for (const s of p.skipped) lines.push(`- skipped ${s.source.collectionGroup} (${s.source.fields.map((f) => f.fieldPath).join(", ")}): ${s.reason}`);
    for (const t of ttl) lines.push(`- TTL policy on ${t}: not applied by the index step; Cinder's TTL sweeper reads it from the same file.`);
    lines.push("");
    o.detail(`indexes: ${p.created.length} planned${p.skipped.length ? `, ${p.skipped.length} skipped` : ""}${ttl.length ? `, ${plural(ttl.length, "TTL policy", "TTL policies")}` : ""}`);
  }

  // Rules
  const rules = await loadRulesEngine(ctx);
  lines.push("## Security rules", "");
  if (!c.files.firestoreRules && !c.files.storageRules) lines.push("No rules files.");
  else if (!rules.mod) lines.push(`@cinderdb/rules cannot be loaded, so the rules step will fail: ${rules.why}.`);
  else lines.push("Checked and compiled by the rules step.");
  lines.push("");

  // Storage
  lines.push("## Storage", "", `Buckets: ${c.storage.buckets.join(", ") || "none"}, copied to ${c.storage.to}.`, "");
  if (ctx.rehearsal && c.storage.buckets.length) {
    const listed = await Promise.allSettled(c.storage.buckets.map(async (b) => listBucket(await gcsBucket(b, { emulatorHost: c.emulators!.storage, project: c.project }))));
    const objects: Record<string, number | null> = {};
    c.storage.buckets.forEach((b, i) => {
      const r = listed[i];
      objects[b] = r.status === "fulfilled" ? r.value.size : null;
      if (r.status === "rejected") o.warn(`bucket ${b}: ${(r.reason as Error).message}`);
    });
    result.storageObjects = objects;
    o.detail(`storage: ${Object.entries(objects).map(([b, n]) => `${b} ${n ?? "?"} objects`).join(", ")}`);
  }

  // Code
  const report = await analyze(ctx);
  result.codemod = { filesWithFirebase: report.filesWithFirebase, rewrites: report.rewrites.length, unsupported: report.unsupported.length, warnings: report.warnings.length };
  result.unsupported = report.unsupported.map((u) => ({ file: u.file, line: u.line, column: u.column, module: u.module, name: u.name, message: u.message }));
  lines.push("## App code", "", `${plural(report.filesWithFirebase, "file")} import Firebase; ${plural(report.rewrites.length, "import")} move to Cinder.`, "");
  if (report.unsupported.length) {
    lines.push("Not supported on Cinder (these stay on Firebase until you change them):", "");
    for (const u of report.unsupported) lines.push(`- ${u.file}:${u.line}:${u.column} ${u.message}`);
    lines.push("");
  }
  if (report.warnings.length) {
    lines.push("Works, but behaves differently:", "");
    for (const w of report.warnings) lines.push(`- ${w.file}:${w.line}:${w.column} ${w.message}`);
    lines.push("");
  }
  o.line(`  App code: ${plural(report.filesWithFirebase, "file")} import Firebase, ${plural(report.rewrites.length, "import")} move to Cinder.`);
  if (report.unsupported.length) {
    o.line(`  Not supported on Cinder (${report.unsupported.length}):`);
    for (const u of report.unsupported) o.detail(`${u.file}:${u.line}:${u.column}  ${u.message}`);
  }
  if (report.warnings.length) {
    o.line(`  Behaves differently (${report.warnings.length}):`);
    for (const w of report.warnings) o.detail(`${w.file}:${w.line}:${w.column}  ${w.message}`);
  }

  // Steps
  lines.push("## Steps", "");
  if (ctx.rehearsal) lines.push(`Rehearsal: every step runs against the emulators, through cutover. \`cinder migrate rollback${ctx.rehearsalOverride ? " --rehearsal" : ""}\` then proves the way back.`);
  else {
    lines.push("Live: the steps that need Google print the exact gcloud / firebase commands; run them, then run the step again with what they produced.");
    lines.push(`Provision prints ${provisionCommands(c, relayDir()).reduce((n, b) => n + b.commands.length, 0)} commands; export, auth and finish print theirs when you get there.`);
  }
  lines.push("");
  if (!ctx.dryRun) {
    writeFileSync(ctx.workPath("plan.md"), lines.join("\n"));
    writeFileSync(ctx.workPath("plan.json"), JSON.stringify(result, null, 2) + "\n");
    o.detail(`written to ${relative(process.cwd(), ctx.workPath("plan.md")) || ".cinder/plan.md"}`);
  }
  return { status: "done", summary: `${plural(report.unsupported.length, "unsupported use")} in the code`, result };
}

function relayDir(): string {
  const local = resolve(PKG_DIR, "..", "sync", "relay");
  return existsSync(local) ? local : "node_modules/@cinderdb/sync/relay";
}

// ---------------------------------------------------------------------------------------------------------------
// provision

async function provision(ctx: Ctx): Promise<StepOutcome> {
  const c = ctx.config;
  const o = ctx.out;
  if (ctx.dryRun) {
    o.detail(`would create the docstore, backfill and live-copy tables in ${describePg(ctx.pgUrl())} (schema ${ctx.schema}) and the auth tables in ${describePg(ctx.pgUrl("auth"))}`);
  } else {
    const pool = ctx.pool("data", 12);
    await ensureBackfillSchema(pool);
    const rt = syncRuntime(ctx);
    await rt.ensureSchema();
    const { createAuthServer } = await import("@cinderdb/auth/server");
    // migrate() only creates tables: the secret is never used to sign anything.
    const auth = createAuthServer({ pool: ctx.pool("auth"), secret: randomBytes(32).toString("hex"), baseURL: "http://127.0.0.1" });
    await auth.migrate();
    o.detail(`tables ready in ${describePg(ctx.pgUrl())} (schema ${ctx.schema}), auth tables in ${describePg(ctx.pgUrl("auth"))}`);
    if (!existsSync(join(ctx.work, "switch.json"))) writeSwitchMode(ctx, "firestore");
    if (c.storage.to.startsWith("fs:")) mkdirSync(ctx.path(c.storage.to.slice(3)), { recursive: true });
  }
  if (!ctx.rehearsal) {
    const file = syncConfigFile(ctx);
    if (!ctx.dryRun && !existsSync(file)) writeFileSync(file, JSON.stringify(liveSyncConfig(ctx), null, 2) + "\n", { mode: 0o600 });
    o.line("");
    o.line("  Run these to set up the export bucket and the live copy (cinder migrate never runs them):");
    o.line("");
    o.commands(formatBlocks(provisionCommands(c, relayDir())));
    o.line(`  Then start the live copy: bunx cinder-sync consumer --config ${relative(process.cwd(), file) || file} (start it in observe mode, see docs/migration-guide.md).`);
  }
  return { status: "done", summary: ctx.rehearsal ? "Postgres ready" : "Postgres ready, Google Cloud commands printed" };
}

// ---------------------------------------------------------------------------------------------------------------
// export

async function exportStep(ctx: Ctx): Promise<StepOutcome> {
  const c = ctx.config;
  const st = ctx.store.state;
  const dirFlag = ctx.flag("dir");
  if (!dirFlag && st.export && findExportDir(st.export.dir) && !ctx.has("fresh")) {
    return { status: "done", summary: `using the export of ${st.export.snapshotTime} (--fresh takes a new one)`, result: { ...st.export } };
  }
  if (ctx.rehearsal && !dirFlag) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
    const dir = join(ctx.work, "export", stamp);
    if (ctx.dryRun) {
      ctx.out.detail(`would export the Firestore emulator ${c.emulators!.firestore} to ${relative(ctx.appRoot, dir)}`);
      return { status: "done", summary: "would export" };
    }
    // The snapshot time is taken before the export starts: every document it holds is at least this old.
    const snapshotTime = new Date(Date.now() - 1000).toISOString();
    const found = await emulatorExport(c.emulators!.firestore, c.project, c.database, dir);
    st.export = { dir: found, snapshotTime, source: "emulator" };
    return { status: "done", summary: `exported to ${relative(ctx.appRoot, found)}`, result: { ...st.export } };
  }
  if (!dirFlag) {
    const stamp = new Date().toISOString().slice(0, 10);
    ctx.out.line("");
    ctx.out.line("  Take a managed export and download it:");
    ctx.out.line("");
    ctx.out.commands(formatBlocks(exportCommands(c, stamp, relative(process.cwd(), join(ctx.work, "export")) || ".cinder/export")));
    return { status: "waiting", summary: "run the export commands above, then `cinder migrate export --dir <folder> --snapshot-time <time>`" };
  }
  const found = findExportDir(resolve(dirFlag));
  if (!found) throw new StepFailure(`${dirFlag} holds no *.overall_export_metadata file (point --dir at the downloaded export folder)`);
  let snapshotTime = ctx.flag("snapshot-time");
  if (!snapshotTime) {
    const micros = await readExportStartMicros(found);
    if (!micros) throw new StepFailure("the export metadata has no start time: pass --snapshot-time (the time you started the export)");
    snapshotTime = new Date(micros / 1000).toISOString();
  }
  if (Number.isNaN(Date.parse(snapshotTime))) throw new StepFailure(`--snapshot-time ${snapshotTime} is not a time`);
  if (!ctx.dryRun) st.export = { dir: found, snapshotTime: new Date(snapshotTime).toISOString(), source: ctx.rehearsal ? "emulator" : "gcloud" };
  return { status: "done", summary: `export ${found} at ${snapshotTime}`, result: { dir: found, snapshotTime } };
}

// ---------------------------------------------------------------------------------------------------------------
// backfill

function exportJob(dir: string): string {
  let h = 2166136261;
  for (const ch of dir) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `migrate-export-${h.toString(16)}`;
}

async function backfill(ctx: Ctx): Promise<StepOutcome> {
  need(ctx, "export", "the backfill reads the export");
  const ex = ctx.store.state.export;
  if (!ex) throw new StepFailure("no export recorded: run `cinder migrate export`");
  if (ctx.dryRun) {
    const shards = await new ExportSource(ex.dir, { snapshotTime: ex.snapshotTime }).listShards();
    ctx.out.detail(`would load ${plural(shards.length, "export shard")} from ${ex.dir} into ${describePg(ctx.pgUrl())} (job ${exportJob(ex.dir)}, newer version wins)`);
    return { status: "done", summary: "would load the export" };
  }
  const r = await runLoad({
    pool: ctx.pool("data", 12),
    source: new ExportSource(ex.dir, { snapshotTime: ex.snapshotTime }),
    job: exportJob(ex.dir),
    conflict: "newer",
    concurrency: 8,
    logger: backfillLogger(ctx),
    allowEmpty: ctx.has("allow-empty"),
  });
  if (r.rejected) throw new StepFailure(`${plural(r.rejected, "document")} rejected by Postgres (see the log above)`, { ...r });
  return {
    status: "done",
    summary: `${plural(r.docsRead, "document")} read, ${r.docsWritten} written, ${r.docsUnchanged} already current${r.resumed ? " (resumed)" : ""}`,
    result: { docsRead: r.docsRead, docsWritten: r.docsWritten, docsUnchanged: r.docsUnchanged, resumed: r.resumed },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// livecopy (writes made since the export)

async function catchUp(ctx: Ctx, job: string): Promise<{ docsRead: number; docsWritten: number }> {
  const db = await sourceFirestore(ctx);
  const r = await runLoad({
    pool: ctx.pool("data", 12),
    source: new ApiSource(db, { alsoCollectionIds: await pgCollectionIds(ctx) }),
    job,
    restart: true,
    conflict: "newer",
    concurrency: 8,
    logger: backfillLogger(ctx),
    allowEmpty: true,
  });
  if (r.rejected) throw new StepFailure(`${plural(r.rejected, "document")} rejected by Postgres`, { ...r });
  return { docsRead: r.docsRead, docsWritten: r.docsWritten };
}

async function livecopy(ctx: Ctx): Promise<StepOutcome> {
  need(ctx, "backfill", "the live copy continues from the backfill");
  if (ctx.rehearsal) {
    if (ctx.dryRun) {
      ctx.out.detail(`would read every document of the emulator and copy the ones newer than Postgres has`);
      return { status: "done", summary: "would catch up" };
    }
    // The emulator has no change feed: a full read through the API, newer version wins, stands in for it.
    const r = await catchUp(ctx, "migrate-catchup");
    return { status: "done", summary: `caught up: ${r.docsRead} read, ${r.docsWritten} newer than the export`, result: r };
  }
  const file = relative(process.cwd(), syncConfigFile(ctx)) || syncConfigFile(ctx);
  ctx.out.line("  The live copy (Eventarc -> relay -> Pub/Sub -> cinder-sync consumer) applies every write made since the export.");
  ctx.out.line("  Keep it running until cutover:");
  ctx.out.line("");
  ctx.out.commands(
    [
      `  bunx cinder-sync consumer --config ${file}          # start in observe mode, then: echo apply > /etc/cinder/main.mode`,
      `  bunx cinder-sync checks --config ${file}            # every 5 to 15 minutes: reconcile, completeness, existcheck`,
      `  curl -s http://127.0.0.1:7420/status                 # lag, counts, conflicts`,
      "",
    ].join("\n")
  );
  return { status: "done", summary: "live copy instructions printed" };
}

async function pgCollectionIds(ctx: Ctx): Promise<string[]> {
  const r = await ctx
    .pool("data", 12)
    .query(`select distinct coll_id from docstore_docs where not deleted`)
    .catch((e: any) => {
      if (e?.code === "42P01") return { rows: [] as { coll_id: string }[] };
      throw e;
    });
  return r.rows.map((x: { coll_id: string }) => x.coll_id);
}

// ---------------------------------------------------------------------------------------------------------------
// auth

interface UsersFile {
  users: import("@cinderdb/auth/import").FirebaseExportUser[];
}

function scryptEnv(h: HashConfig): string {
  return [
    "# Firebase password hash parameters: the Cinder auth server verifies imported passwords with them.",
    "# Secret: keep this file out of version control (it is in .cinder/, which is ignored).",
    `FIREBASE_SCRYPT_SIGNER_KEY=${h.signerKey}`,
    `FIREBASE_SCRYPT_SALT_SEPARATOR=${h.saltSeparator}`,
    `FIREBASE_SCRYPT_ROUNDS=${h.rounds}`,
    `FIREBASE_SCRYPT_MEM_COST=${h.memCost}`,
    "",
  ].join("\n");
}

async function authStep(ctx: Ctx, hooks: StepHooks): Promise<StepOutcome> {
  need(ctx, "provision", "the auth tables must exist");
  const c = ctx.config;
  const usersOut = join(ctx.work, "auth", "users.json");
  const hashOut = join(ctx.work, "auth", "hash-config.json");
  let hash: HashConfig;
  let data: UsersFile;
  let converted = 0;
  if (ctx.rehearsal) {
    const hashFile = ctx.flag("hash-config") ?? c.auth.hashConfigFile;
    if (hashFile) hash = readHashConfig(ctx.path(hashFile));
    else if (existsSync(hashOut)) hash = readHashConfig(hashOut);
    else hash = rehearsalHashConfig();
    data = await exportEmulatorUsers(c.emulators!.auth, c.project);
    const { firebaseScryptHash } = await import("@cinderdb/auth/scrypt");
    // Users whose password was set through the emulator (sign-up) have no real hash: give them one, so the
    // rehearsal tests the same scrypt path a production import does.
    const jobs: Promise<void>[] = [];
    for (const u of data.users) {
      const pw = emulatorFakePassword(u.passwordHash);
      if (pw === null) continue;
      converted++;
      const salt = randomBytes(16).toString("base64");
      jobs.push(firebaseScryptHash(pw, salt, hash).then((h) => void Object.assign(u, { passwordHash: h, salt })));
    }
    const done = await Promise.allSettled(jobs);
    const bad = done.find((d) => d.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) throw new StepFailure(`hashing emulator passwords failed: ${(bad.reason as Error).message}`);
  } else {
    const usersFile = ctx.flag("users") ?? c.auth.exportFile;
    const hashFile = ctx.flag("hash-config") ?? c.auth.hashConfigFile;
    if (!usersFile || !hashFile) {
      ctx.out.line("");
      ctx.out.line("  Export the users and the password hash parameters:");
      ctx.out.line("");
      const rel = (p: string) => relative(process.cwd(), p) || p;
      ctx.out.commands(formatBlocks(authCommands(c, rel(usersOut), rel(hashOut))));
      return { status: "waiting", summary: "run the commands above, then `cinder migrate auth --users <file> --hash-config <file>`" };
    }
    hash = readHashConfig(ctx.path(hashFile));
    data = readJsonFile(ctx.path(usersFile)) as UsersFile;
    if (!Array.isArray(data?.users)) throw new StepFailure(`${usersFile}: not a \`firebase auth:export --format=json\` file (no "users" list)`);
  }
  const withPassword = data.users.filter((u) => u.passwordHash).length;
  const mfa = data.users.filter((u: any) => Array.isArray(u.mfaInfo) && u.mfaInfo.length).length;
  if (ctx.dryRun) {
    ctx.out.detail(`would import ${plural(data.users.length, "user")} (${withPassword} with passwords) into ${describePg(ctx.pgUrl("auth"))}`);
    return { status: "done", summary: "would import users" };
  }
  if (ctx.rehearsal) {
    writeFileSync(ctx.workPath("auth/users.json"), JSON.stringify(data), { mode: 0o600 });
    writeFileSync(hashOut, JSON.stringify(hash, null, 2) + "\n", { mode: 0o600 });
  }
  const { importFirebaseUsers } = await import("@cinderdb/auth/import");
  const pool = ctx.pool("auth");
  const totals = { users: 0, inserted: 0, updated: 0, passwords: 0, providerLinks: 0, skipped: [] as { uid: string; reason: string }[] };
  const CHUNK = 500;
  for (let i = 0; i < data.users.length; i += CHUNK) {
    const r = await importFirebaseUsers(pool, { users: data.users.slice(i, i + CHUNK) });
    totals.users += r.users;
    totals.inserted += r.inserted;
    totals.updated += r.updated;
    totals.passwords += r.passwords;
    totals.providerLinks += r.providerLinks;
    totals.skipped.push(...r.skipped);
    if (i === 0) hooks.mid();
  }
  const envFile = ctx.writeWorkFile("auth/scrypt.env", scryptEnv(hash));
  ctx.out.detail(`password hash parameters for the auth server: ${relative(process.cwd(), envFile) || envFile} (FIREBASE_SCRYPT_*)`);
  if (mfa) ctx.out.warn(`${plural(mfa, "user")} had MFA enrolled: enrollments are not exported by Firebase and are lost; they sign in with their password and can enroll again`);
  if (converted) ctx.out.detail(`${plural(converted, "emulator user")} got a real scrypt hash of their emulator password`);
  const result = { users: totals.users, inserted: totals.inserted, updated: totals.updated, passwords: totals.passwords, providerLinks: totals.providerLinks, skipped: totals.skipped.length, mfaLost: mfa };
  if (totals.skipped.length) {
    for (const s of totals.skipped.slice(0, 20)) ctx.out.warn(`skipped ${s.uid}: ${s.reason}`);
    if (!ctx.has("allow-skipped")) throw new StepFailure(`${plural(totals.skipped.length, "user")} could not be imported (--allow-skipped accepts that)`, result);
  }
  return { status: "done", summary: `${plural(totals.users, "user")} (${totals.inserted} new, ${totals.updated} updated), ${withPassword} with their password hash`, result };
}

// ---------------------------------------------------------------------------------------------------------------
// storage

async function storageStep(ctx: Ctx, hooks: StepHooks): Promise<StepOutcome> {
  const c = ctx.config;
  if (!c.storage.buckets.length) return { status: "skipped", summary: "no buckets in storage.buckets" };
  const storage = cinderStorage(ctx);
  const result: Record<string, unknown> = {};
  const failedAll: string[] = [];
  let copied = 0;
  let skipped = 0;
  for (const name of c.storage.buckets) {
    const source = await gcsBucket(name, { emulatorHost: ctx.rehearsal ? c.emulators!.storage : undefined, project: c.project });
    const checkpointPath = ctx.dryRun ? join(ctx.work, "storage", `${name}.dry-run.json`) : ctx.workPath("storage", `${name}.checkpoint.json`);
    if (ctx.dryRun) rmSync(checkpointPath, { force: true });
    let pages = 0;
    const cp = await copyBucket({
      source,
      dest: storage.bucket(name),
      storage,
      checkpointPath,
      dryRun: ctx.dryRun,
      retryFailed: true,
      pageSize: 200,
      concurrency: 8,
      sourceQuery: ctx.rehearsal ? {} : { projection: "full" },
      onProgress: () => {
        if (++pages === 1) hooks.mid();
      },
    });
    if (ctx.dryRun) rmSync(checkpointPath, { force: true });
    copied += cp.copied;
    skipped += cp.skipped;
    result[name] = { copied: cp.copied, skipped: cp.skipped, bytes: cp.bytes, failed: cp.failed.length, metadataDropped: cp.metadataDropped };
    for (const f of cp.failed) failedAll.push(`${name}/${f.name}: ${f.error}`);
    ctx.out.detail(`${name}: ${cp.copied} ${ctx.dryRun ? "to copy" : "copied"}, ${cp.skipped} already there, ${cp.failed.length} failed`);
  }
  if (failedAll.length) {
    for (const f of failedAll.slice(0, 20)) ctx.out.warn(f);
    throw new StepFailure(`${plural(failedAll.length, "object")} failed to copy (run the step again to retry them)`, result);
  }
  return { status: "done", summary: `${copied} ${ctx.dryRun ? "to copy" : "copied"}, ${skipped} already there`, result };
}

// ---------------------------------------------------------------------------------------------------------------
// indexes

async function indexes(ctx: Ctx): Promise<StepOutcome> {
  need(ctx, "provision", "the tables must exist");
  const f = ctx.config.files.firestoreIndexes;
  if (!f) return { status: "skipped", summary: "no firestore.indexes.json" };
  const json = readJsonFile(ctx.path(f));
  const r = await ensureDocstoreIndexes(ctx.pool("data", 4), json, {
    schema: ctx.schema,
    dryRun: ctx.dryRun,
    concurrently: true,
    log: (m) => ctx.out.detail(m),
  });
  const ttl = ((json.fieldOverrides ?? []) as any[]).filter((x) => x?.ttl).length;
  if (ttl) ctx.out.detail(`${plural(ttl, "TTL policy", "TTL policies")} in ${f}: expiry is handled by Cinder's TTL sweeper, not by an index`);
  for (const s of r.plan.skipped) ctx.out.warn(`not built: ${s.source.collectionGroup} (${s.source.fields.map((x) => x.fieldPath).join(", ")}): ${s.reason}`);
  if (r.failed.length) throw new StepFailure(`${plural(r.failed.length, "index", "indexes")} failed to build: ${r.failed.map((x) => x.name).join(", ")}`, { failed: r.failed });
  return {
    status: "done",
    summary: ctx.dryRun
      ? `${r.plan.created.length - r.existing.length} to build, ${r.existing.length} present`
      : `${r.built.length} built, ${r.existing.length} already present${r.plan.skipped.length ? `, ${r.plan.skipped.length} not expressible` : ""}`,
    result: { planned: r.plan.created.length, built: r.built.length, existing: r.existing.length, skipped: r.plan.skipped.length },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// rules

interface RulesModule {
  compileFirestoreRules?: (source: string) => unknown;
  compileRules?: (source: string, expect?: "firestore" | "storage") => unknown;
  checkRules?: (source: string, opts?: { service?: "firestore" | "storage"; file?: string }) => unknown;
}

async function loadRulesEngine(ctx: Ctx): Promise<{ mod: RulesModule | null; why: string }> {
  const tried: string[] = [];
  for (const from of [join(ctx.appRoot, "package.json"), join(PKG_DIR, "package.json")]) {
    let path: string;
    try {
      path = createRequire(from).resolve("@cinderdb/rules");
    } catch {
      tried.push(dirname(from));
      continue;
    }
    try {
      const mod = (await import(pathToFileURL(path).href)) as RulesModule;
      if (typeof mod.compileFirestoreRules === "function" || typeof mod.compileRules === "function") return { mod, why: "" };
      return { mod: null, why: `the installed @cinderdb/rules (${path}) has no compileFirestoreRules / compileRules export` };
    } catch (e) {
      return { mod: null, why: `@cinderdb/rules failed to load: ${(e as Error).message}` };
    }
  }
  return { mod: null, why: `not found from ${tried.join(" or ")}; add it with \`bun add @cinderdb/rules\`` };
}

interface RuleFinding {
  line?: number;
  column?: number;
  message: string;
  /** "warning" findings are reported but do not fail the step (as `cinder-rules check` without --strict). */
  severity?: "error" | "warning";
}

/**
 * The findings of checkRules: @cinderdb/rules returns `{ ok, problems: [{ severity, line, col, message }] }`; a list,
 * `{ findings }` or `{ unsupported }` of `{ line, column, message }` is read too (each an error).
 */
function findingsOf(v: unknown): RuleFinding[] {
  const o = v as any;
  const list = Array.isArray(v) ? v : Array.isArray(o?.problems) ? o.problems : Array.isArray(o?.findings) ? o.findings : Array.isArray(o?.unsupported) ? o.unsupported : [];
  return list.map((x: any) => ({
    line: x?.line ?? x?.loc?.line,
    column: x?.column ?? x?.col ?? x?.loc?.column,
    message: String(x?.message ?? x),
    severity: x?.severity === "warning" ? ("warning" as const) : ("error" as const),
  }));
}

async function rules(ctx: Ctx): Promise<StepOutcome> {
  const files = ([["firestore", ctx.config.files.firestoreRules], ["storage", ctx.config.files.storageRules]] as const).filter((x): x is ["firestore" | "storage", string] => !!x[1]);
  if (!files.length) return { status: "skipped", summary: "no rules files" };
  const engine = await loadRulesEngine(ctx);
  // @cinderdb/rules is a dependency of this package, so a missing or broken engine is an install problem, not
  // something to skip past: the rules files would silently stop protecting the data.
  if (!engine.mod) throw new StepFailure(`@cinderdb/rules is not available (${engine.why}); reinstall @cinderdb/cli`);
  const mod = engine.mod;
  const out: Record<string, unknown> = {};
  let problems = 0;
  for (const [service, file] of files) {
    const source = readFileSync(ctx.path(file), "utf8");
    const findings: RuleFinding[] = [];
    let checked: unknown;
    try {
      if (mod.checkRules) {
        checked = mod.checkRules(source, { service, file });
        findings.push(...findingsOf(checked));
        const found = (checked as any)?.service;
        if (found && found !== service) findings.push({ message: `${file} is a ${found} rules file, expected ${service} rules`, severity: "error" });
      }
      // Only compile what the check passed: the compiler throws on the first syntax error the check already reported.
      if (!findings.some((f) => f.severity !== "warning")) {
        if (service === "firestore" && mod.compileFirestoreRules) mod.compileFirestoreRules(source);
        else if (mod.compileRules) mod.compileRules(source, service);
      }
    } catch (e: any) {
      findings.push({ line: e?.line ?? e?.loc?.line, column: e?.column ?? e?.col ?? e?.loc?.column, message: e?.message ?? String(e), severity: "error" });
    }
    const errors = findings.filter((f) => f.severity !== "warning");
    problems += errors.length;
    out[file] = { service, findings };
    if (!errors.length) ctx.out.detail(`${file}: compiles${findings.length ? ` (${plural(findings.length, "warning")})` : ""}`);
    for (const f of findings) ctx.out.warn(`${file}${f.line ? `:${f.line}${f.column ? `:${f.column}` : ""}` : ""}  ${f.severity === "warning" ? "warning: " : ""}${f.message}`);
  }
  if (problems) throw new StepFailure(`${plural(problems, "rules construct")} Cinder cannot run (listed above)`, out);
  if (!ctx.dryRun) {
    const snippet = [
      `// Generated by cinder migrate: serve your Firebase rules from Cinder.`,
      `import { readFileSync } from "node:fs";`,
      `import { defineConfig } from "@cinderdb/server";`,
      `import { compileFirestorePolicyRules } from "@cinderdb/rules";`,
      ``,
      `export default defineConfig({`,
      `  rules: compileFirestorePolicyRules(readFileSync(${JSON.stringify(ctx.config.files.firestoreRules ?? "firestore.rules")}, "utf8")),`,
      `});`,
      ``,
    ].join("\n");
    const f = ctx.writeWorkFile("cinder.config.rules.ts", snippet, 0o644);
    ctx.out.detail(`server config using these rules: ${relative(process.cwd(), f) || f}`);
  }
  return { status: "done", summary: `${plural(files.length, "rules file")} compile`, result: out };
}

// ---------------------------------------------------------------------------------------------------------------
// codemod

async function codemod(ctx: Ctx): Promise<StepOutcome> {
  if (ctx.rehearsalOverride) {
    // A rehearsal of a live migration leaves your source alone: it reports what the codemod will change.
    const report = await analyze(ctx);
    ctx.out.commands(formatReport(report).replace(/^/gm, "  ").replace(/\s+$/, "") + "\n");
    return {
      status: "done",
      summary: `rehearsal: ${plural(report.changedFiles.length, "file")} would change, ${plural(report.unsupported.length, "unsupported use")} (run \`cinder migrate codemod\` without --rehearsal to apply)`,
      result: { changedFiles: report.changedFiles, unsupported: report.unsupported.length },
    };
  }
  if (!ctx.dryRun && !ctx.has("force")) {
    const dirty = gitDirty(ctx.appRoot);
    if (dirty && dirty.filter((l) => !/\s\.cinder\//.test(l) && !/cinder\.migrate\.json$/.test(l)).length) {
      throw new StepFailure(`${plural(dirty.length, "uncommitted change")} in ${ctx.appRoot}: commit or stash first, so the codemod's edits are easy to review (--force runs anyway)`);
    }
    if (dirty === null) ctx.out.warn(`${ctx.appRoot} is not a git repository: back it up, the codemod edits files in place`);
  }
  const report = await analyze(ctx, !ctx.dryRun, { diff: ctx.dryRun });
  if (ctx.dryRun) for (const d of Object.values(report.diffs ?? {})) ctx.out.commands(d.replace(/^/gm, "    ").replace(/\s+$/, "") + "\n");
  ctx.out.commands(formatReport(report).replace(/^/gm, "  ").replace(/\s+$/, "") + "\n");
  if (!ctx.dryRun) writeFileSync(ctx.workPath("codemod.json"), JSON.stringify(report, null, 2) + "\n");
  const pkgs = report.packages.length ? ` Add ${report.packages.join(", ")} to your dependencies.` : "";
  return {
    status: "done",
    summary: `${plural(report.changedFiles.length, "file")} ${ctx.dryRun ? "would change" : "changed"}, ${plural(report.unsupported.length, "unsupported use")} left on Firebase.${pkgs}`,
    result: { changedFiles: report.changedFiles, unsupported: report.unsupported.length, warnings: report.warnings.length, packages: report.packages },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// verify

interface UrlCheck {
  found: number;
  resolved: number;
  unresolved: { path: string; url: string; reason: string }[];
}

async function verifyFirestore(ctx: Ctx): Promise<{ report: VerifyReport; how: string }> {
  const pool = ctx.pool("data", 12);
  const logger = backfillLogger(ctx);
  if (ctx.rehearsal || ctx.has("api")) {
    const db = await sourceFirestore(ctx);
    const report = await runVerify({ pool, source: new ApiSource(db, { alsoCollectionIds: await pgCollectionIds(ctx) }), concurrency: 8, logger, allowEmpty: ctx.has("allow-empty") });
    return { report, how: ctx.rehearsal ? "every document of the emulator" : "every document of live Firestore (read-only)" };
  }
  const ex = ctx.store.state.export;
  if (!ex) throw new StepFailure("no export recorded: run `cinder migrate export`");
  const report = await runVerify({
    pool,
    source: new ExportSource(ex.dir, { snapshotTime: ex.snapshotTime }),
    ignoreNewerThanMicros: Date.parse(ex.snapshotTime) * 1000,
    concurrency: 8,
    logger,
    allowEmpty: ctx.has("allow-empty"),
  });
  return { report, how: `the export of ${ex.snapshotTime} (documents changed since are left to the live copy's checks)` };
}

async function verifyAuth(ctx: Ctx): Promise<Record<string, number>> {
  const c = ctx.config;
  let users: UsersFile["users"];
  if (ctx.rehearsal) users = (await exportEmulatorUsers(c.emulators!.auth, c.project)).users;
  else {
    const f = ctx.flag("users") ?? c.auth.exportFile;
    if (!f) return { checked: 0 };
    users = (readJsonFile(ctx.path(f)) as UsersFile).users ?? [];
  }
  const ids = users.map((u) => u.localId);
  const pool = ctx.pool("auth");
  const [u, a] = await Promise.all([
    pool.query(`select count(*)::int n from "user" where id = any($1::text[])`, [ids]),
    pool.query(`select count(*)::int n from account where "providerId" = 'credential' and password is not null and "userId" = any($1::text[])`, [ids.filter((_, i) => users[i].passwordHash)]),
  ]);
  return { sourceUsers: ids.length, migratedUsers: u.rows[0].n, sourcePasswords: users.filter((x) => x.passwordHash).length, migratedPasswords: a.rows[0].n };
}

async function verifyStorage(ctx: Ctx): Promise<Record<string, { source: number; dest: number; missing: number; sizeMismatch: number; extra: number }>> {
  const c = ctx.config;
  const storage = cinderStorage(ctx);
  const out: Record<string, { source: number; dest: number; missing: number; sizeMismatch: number; extra: number }> = {};
  const lists = await Promise.allSettled(
    c.storage.buckets.map(async (b) => {
      const src = await listBucket(await gcsBucket(b, { emulatorHost: ctx.rehearsal ? c.emulators!.storage : undefined, project: c.project }));
      const dst = await listBucket(storage.bucket(b) as any);
      return { b, src, dst };
    })
  );
  for (const r of lists) {
    if (r.status === "rejected") throw new StepFailure(`storage listing failed: ${(r.reason as Error).message}`);
    const { b, src, dst } = r.value;
    let missing = 0;
    let sizeMismatch = 0;
    for (const [name, size] of src) {
      if (name.endsWith("/")) continue;
      const d = dst.get(name);
      if (d === undefined) missing++;
      else if (size >= 0 && d >= 0 && size !== d) sizeMismatch++;
    }
    const extra = [...dst.keys()].filter((n) => !src.has(n)).length;
    out[b] = { source: src.size, dest: dst.size, missing, sizeMismatch, extra };
  }
  return out;
}

/** Every Google storage URL stored in a document must point at an object that was copied (and, with publicBaseUrl, be served). */
async function verifyUrls(ctx: Ctx): Promise<UrlCheck> {
  const pool = ctx.pool("data", 12);
  const storage = cinderStorage(ctx);
  const buckets = new Set(ctx.config.storage.buckets);
  const res: UrlCheck = { found: 0, resolved: 0, unresolved: [] };
  const rows = await pool.query(`select path, data::text t from docstore_docs where not deleted and data::text ~ '(googleapis|cloud\\.google)\\.com'`);
  const checks: Promise<void>[] = [];
  for (const row of rows.rows as { path: string; t: string }[]) {
    for (const m of row.t.matchAll(GOOGLE_STORAGE_URL_RE)) {
      const url = m[0].replace(/\\u0026/g, "&");
      const p = parseGoogleStorageUrl(url);
      if (!p || !p.path) continue;
      res.found++;
      checks.push(
        (async () => {
          if (!buckets.has(p.bucket)) {
            res.unresolved.push({ path: row.path, url, reason: `bucket ${p.bucket} is not in storage.buckets` });
            return;
          }
          const [exists] = await storage.bucket(p.bucket).file(p.path).exists();
          if (!exists) {
            res.unresolved.push({ path: row.path, url, reason: "object not copied" });
            return;
          }
          if (ctx.config.storage.publicBaseUrl) {
            const to = await rewriteStorageUrl(url, { storage, buckets: [...buckets] });
            if (!to) {
              res.unresolved.push({ path: row.path, url, reason: "no Cinder URL for it (private bucket without a signed link)" });
              return;
            }
            const r = await fetch(to, { signal: AbortSignal.timeout(15_000) }).catch((e: Error) => ({ ok: false, status: e.message }) as const);
            if (!r.ok) {
              res.unresolved.push({ path: row.path, url, reason: `${to} answered ${r.status}` });
              return;
            }
            if ("arrayBuffer" in r) await r.arrayBuffer();
          }
          res.resolved++;
        })()
      );
    }
  }
  const settled = await Promise.allSettled(checks);
  for (const s of settled) if (s.status === "rejected") res.unresolved.push({ path: "?", url: "?", reason: (s.reason as Error).message });
  return res;
}

async function verify(ctx: Ctx): Promise<StepOutcome> {
  need(ctx, "backfill", "there is nothing to compare yet");
  const o = ctx.out;
  const [fs, auth, stor] = await Promise.allSettled([verifyFirestore(ctx), verifyAuth(ctx), ctx.config.storage.buckets.length ? verifyStorage(ctx) : Promise.resolve({} as Awaited<ReturnType<typeof verifyStorage>>)]);
  const problems: string[] = [];
  const result: Record<string, unknown> = {};
  if (fs.status === "rejected") problems.push(`Firestore: ${(fs.reason as Error).message}`);
  else {
    const t = fs.value.report.totals;
    result.firestore = { ...t, against: fs.value.how };
    o.detail(`Firestore, against ${fs.value.how}: ${t.sourceDocs} documents, ${t.matched} match, ${t.missing} missing, ${t.extra} extra, ${t.mismatched} mismatched`);
    for (const [coll, cr] of Object.entries(fs.value.report.collections)) {
      for (const p of cr.examples.missing.slice(0, 5)) o.detail(`  missing ${p}`);
      for (const p of cr.examples.extra.slice(0, 5)) o.detail(`  extra ${p}`);
      for (const p of cr.examples.mismatched.slice(0, 5)) o.detail(`  mismatched ${p.path}`);
      void coll;
    }
    if (t.missing || t.extra || t.mismatched) problems.push(`Firestore: ${t.missing} missing, ${t.extra} extra, ${t.mismatched} mismatched`);
    for (const p of fs.value.report.problems ?? []) problems.push(`Firestore: ${p}`);
  }
  if (auth.status === "rejected") problems.push(`Auth: ${(auth.reason as Error).message}`);
  else {
    result.auth = auth.value;
    const a = auth.value;
    if (a.sourceUsers !== undefined) {
      o.detail(`Auth: ${a.migratedUsers} of ${a.sourceUsers} users, ${a.migratedPasswords} of ${a.sourcePasswords} password hashes`);
      if (a.migratedUsers !== a.sourceUsers || a.migratedPasswords !== a.sourcePasswords) problems.push(`Auth: ${a.sourceUsers - a.migratedUsers} users and ${a.sourcePasswords - a.migratedPasswords} passwords missing`);
    } else o.detail("Auth: no users file to compare with (pass --users)");
  }
  if (stor.status === "rejected") problems.push(`Storage: ${(stor.reason as Error).message}`);
  else {
    result.storage = stor.value;
    for (const [b, s] of Object.entries(stor.value)) {
      o.detail(`Storage ${b}: ${s.dest} of ${s.source} objects, ${s.missing} missing, ${s.sizeMismatch} size mismatches, ${s.extra} extra`);
      if (s.missing || s.sizeMismatch) problems.push(`Storage ${b}: ${s.missing} missing, ${s.sizeMismatch} size mismatches`);
    }
  }
  if (ctx.config.storage.buckets.length) {
    const urls = await verifyUrls(ctx);
    result.urls = { found: urls.found, resolved: urls.resolved, unresolved: urls.unresolved.slice(0, 50) };
    o.detail(`Storage URLs in documents: ${urls.found} found, ${urls.resolved} resolve${ctx.config.storage.publicBaseUrl ? " and are served" : ""}`);
    for (const u of urls.unresolved.slice(0, 10)) o.warn(`${u.path}: ${u.url}: ${u.reason}`);
    if (urls.unresolved.length) problems.push(`${plural(urls.unresolved.length, "storage URL")} in documents do not resolve`);
  }
  if (!ctx.dryRun) writeFileSync(ctx.workPath("verify.json"), JSON.stringify({ at: new Date().toISOString(), problems, ...result }, null, 2) + "\n");
  if (problems.length) throw new StepFailure(problems.join("; "), result);
  return { status: "done", summary: "zero differences", result };
}

// ---------------------------------------------------------------------------------------------------------------
// cutover

async function cutover(ctx: Ctx): Promise<StepOutcome> {
  need(ctx, "verify", "cut over only after a clean verify");
  const rt = syncRuntime(ctx);
  const cur = await rt.readAuthority();
  if (cur.authority === "postgres") {
    if (!ctx.dryRun) {
      ctx.store.state.cutover ??= { at: new Date().toISOString(), cutoverVersion: cur.cutoverVersion! };
      writeSwitchMode(ctx, "postgres");
    }
    return { status: "done", summary: `already cut over (fence at version ${cur.cutoverVersion})`, result: { cutoverVersion: cur.cutoverVersion } };
  }
  if (!ctx.rehearsal && !ctx.has("drained")) {
    const file = relative(process.cwd(), syncConfigFile(ctx)) || syncConfigFile(ctx);
    ctx.out.line("  Cutover sets the fence: from then on Postgres owns every write. Before it:");
    ctx.out.line("    1. freeze writes to Firestore (stop background writers, put the app into a short read-only window),");
    ctx.out.line("    2. prove the live copy has applied everything:");
    ctx.out.line("");
    ctx.out.commands(`  bunx cinder-sync drain-check --config ${file} --target main --stop <when the last writer stopped>   # exit 0 = DRAINED\n`);
    ctx.out.line("    3. run `cinder migrate cutover --drained`, then point the app at Postgres (it reads .cinder/switch.json).");
    return { status: "waiting", summary: "freeze writes, run the drain check, then `cinder migrate cutover --drained`" };
  }
  if (ctx.dryRun) {
    ctx.out.detail(`would ${ctx.rehearsal ? "catch up from the emulator, " : ""}set the write authority to Postgres (the fence) and switch ${ctx.config.database} to postgres mode`);
    return { status: "done", summary: "would cut over" };
  }
  if (ctx.rehearsal) {
    // Stand-in for "drained": copy whatever the emulator changed since the last catch-up, then fence, then prove it.
    const r = await catchUp(ctx, "migrate-cutover");
    ctx.out.detail(`final catch-up: ${r.docsWritten} newer documents`);
  }
  const fence = await rt.setAuthority("postgres", `cinder migrate cutover ${new Date().toISOString()}`);
  if (ctx.rehearsal) {
    const { report } = await verifyFirestore(ctx);
    const t = report.totals;
    if (t.missing || t.extra || t.mismatched) {
      await rt.setAuthority("firestore", "cinder migrate cutover: verify after the fence failed");
      throw new StepFailure(`after the fence: ${t.missing} missing, ${t.extra} extra, ${t.mismatched} mismatched; authority is back on Firestore`);
    }
    ctx.out.detail(`verify after the fence: ${t.matched} of ${t.sourceDocs} documents match`);
  }
  ctx.store.state.cutover = { at: new Date().toISOString(), cutoverVersion: fence.cutoverVersion! };
  writeSwitchMode(ctx, "postgres");
  ctx.out.detail(`switch: ${ctx.config.database} is in postgres mode (${relative(process.cwd(), join(ctx.work, "switch.json"))}; apps with CINDER_SWITCH_CONFIG_FILE pick it up without a restart)`);
  return { status: "done", summary: `Postgres owns the writes (fence at version ${fence.cutoverVersion})`, result: { cutoverVersion: fence.cutoverVersion } };
}

// ---------------------------------------------------------------------------------------------------------------
// rollback

async function rollback(ctx: Ctx): Promise<StepOutcome> {
  const rt = syncRuntime(ctx);
  const cur = await rt.readAuthority();
  if (cur.authority !== "postgres") {
    if (!ctx.dryRun) {
      writeSwitchMode(ctx, "firestore");
      resetAfterRollback(ctx);
    }
    return { status: "done", summary: "authority is already Firestore: nothing to replay" };
  }
  const live = !ctx.rehearsal;
  if (live && !ctx.has("i-am-rolling-back-live") && !ctx.dryRun) {
    const file = relative(process.cwd(), syncConfigFile(ctx)) || syncConfigFile(ctx);
    ctx.out.line("  Rollback copies every write made on Postgres since the fence back to live Firestore. Look first:");
    ctx.out.line("");
    ctx.out.commands(`  cinder migrate rollback --dry-run                 # what would be replayed (reads Firestore update times only)\n  cinder migrate rollback --i-am-rolling-back-live  # the real thing\n  # or by hand: bunx cinder-sync reverse-replay --config ${file} --apply --i-am-rolling-back-live\n`);
    return { status: "waiting", summary: "pass --i-am-rolling-back-live to write to live Firestore" };
  }
  const target = chooseTarget(rt.cfg, {
    apply: !ctx.dryRun,
    live: live && !ctx.dryRun,
    emulatorHost: ctx.rehearsal ? ctx.config.emulators!.firestore : undefined,
    emulatorProject: ctx.rehearsal ? ctx.config.project : undefined,
  });
  const log = (msg: string, extra?: Record<string, unknown>) => ctx.out.detail(`${msg}${extra ? " " + JSON.stringify(extra) : ""}`);
  const rep = await runReverseReplay({ pool: rt.pool, target, apply: !ctx.dryRun, rules: rt.cfg.rules, log });
  ctx.out.detail(`${rep.mode}: ${rep.scanned} changed on Postgres since the fence, ${rep.sets} set, ${rep.deletes} deleted, ${rep.alreadyReplayed} already replayed, ${rep.heldFirestoreNewer} held (Firestore changed them after the fence), ${rep.failed} failed`);
  for (const p of rep.heldPaths.slice(0, 20)) ctx.out.warn(`held for review: ${p} (Firestore has a newer version; --overwrite-newer is in cinder-sync reverse-replay)`);
  const result = { scanned: rep.scanned, sets: rep.sets, deletes: rep.deletes, held: rep.heldFirestoreNewer, failed: rep.failed, cutoverVersion: cur.cutoverVersion };
  if (ctx.dryRun) return { status: "done", summary: `would replay ${rep.sets} sets and ${rep.deletes} deletes`, result };
  if (rep.failed) throw new StepFailure(`${plural(rep.failed, "write")} failed to replay: run rollback again (it resumes)`, result);
  await rt.setAuthority("firestore", `cinder migrate rollback ${new Date().toISOString()}`);
  writeSwitchMode(ctx, "firestore");
  ctx.store.state.rollbacks = [...(ctx.store.state.rollbacks ?? []), { at: new Date().toISOString(), sets: rep.sets, deletes: rep.deletes, cutoverVersion: cur.cutoverVersion! }];
  resetAfterRollback(ctx);
  return { status: "done", summary: `Firestore owns the writes again: ${rep.sets} sets and ${rep.deletes} deletes replayed`, result };
}

function resetAfterRollback(ctx: Ctx): void {
  delete ctx.store.state.cutover;
  for (const s of ["livecopy", "verify", "cutover", "finish"] as const) ctx.store.state.steps[s] = { status: "pending", attempts: ctx.store.state.steps[s].attempts };
}

// ---------------------------------------------------------------------------------------------------------------
// finish

async function finish(ctx: Ctx): Promise<StepOutcome> {
  need(ctx, "cutover", "finish removes the way back");
  const result: Record<string, unknown> = {};
  if (ctx.has("rewrite-urls")) result.urls = await rewriteUrls(ctx);
  if (ctx.rehearsal) {
    ctx.out.line("  Rehearsal finished. Stop the emulators; nothing was created on Google.");
  } else {
    ctx.out.line("  Remove what the migration created on Google Cloud (stop cinder-sync consumer first). These delete things:");
    ctx.out.line("");
    ctx.out.commands(formatBlocks(teardownCommands(ctx.config)));
  }
  ctx.out.line("  Next:");
  ctx.out.detail("cinder migrate codemod --admin direct   # server code from @cinderdb/switch straight onto @cinderdb/admin and @cinderdb/auth/admin");
  ctx.out.detail("delete .cinder/auth/users.json once you no longer need it (it holds password hashes)");
  if (!ctx.dryRun) ctx.store.state.finished = { at: new Date().toISOString() };
  return { status: "done", summary: "migration finished", result };
}

async function rewriteUrls(ctx: Ctx): Promise<{ docs: number; rewritten: number }> {
  const { createFirestore } = await import("@cinderdb/admin");
  const db = createFirestore({ pool: ctx.pool("data", 12), databaseId: ctx.config.database, useBigInt: true }); // exact when a document is written back
  const storage = cinderStorage(ctx);
  const rows = await ctx.pool("data", 12).query(`select path from docstore_docs where not deleted and data::text ~ '(googleapis|cloud\\.google)\\.com'`);
  let docs = 0;
  let rewritten = 0;
  for (const { path } of rows.rows as { path: string }[]) {
    const snap = await db.doc(path).get();
    if (!snap.exists) continue;
    const { value, report } = await rewriteUrlsInValue(snap.data()!, { storage, buckets: ctx.config.storage.buckets });
    if (!report.rewritten) continue;
    docs++;
    rewritten += report.rewritten;
    if (!ctx.dryRun) await db.doc(path).set(value as Record<string, unknown>);
  }
  ctx.out.detail(`${rewritten} storage URLs in ${plural(docs, "document")} ${ctx.dryRun ? "would be" : ""} rewritten to Cinder URLs`);
  return { docs, rewritten };
}

// ---------------------------------------------------------------------------------------------------------------

export const STEPS: Record<StepName, StepDef> = {
  doctor: { title: "Doctor", about: "check Postgres, the source, the tools and the app code", run: doctor },
  plan: { title: "Plan", about: "readiness report: data, indexes, rules, storage, unsupported calls with file and line", run: plan },
  provision: { title: "Provision", about: "Postgres tables; live: print the Google Cloud setup commands", run: provision },
  export: { title: "Export", about: "a consistent Firestore export (emulator: taken here; live: commands, then --dir)", run: exportStep },
  backfill: { title: "Backfill", about: "load the export into Postgres (resumable, newer version wins)", run: backfill },
  livecopy: { title: "Live copy", about: "writes made since the export (rehearsal: a catch-up read; live: the CDC consumer)", run: livecopy },
  auth: { title: "Auth", about: "import users with their password hashes", run: authStep },
  storage: { title: "Storage", about: "copy every bucket object (resumable, checksums checked)", run: storageStep },
  indexes: { title: "Indexes", about: "Postgres indexes from firestore.indexes.json", run: indexes },
  rules: { title: "Rules", about: "check and compile firestore.rules and storage.rules with @cinderdb/rules", run: rules },
  codemod: { title: "Codemod", about: "rewrite Firebase imports to Cinder", run: codemod },
  verify: { title: "Verify", about: "compare documents, users, objects and stored file URLs", run: verify },
  cutover: { title: "Cutover", about: "set the fence: Postgres owns the writes", run: cutover },
  rollback: { title: "Rollback", about: "replay Postgres writes since the fence to Firestore, authority back to Firestore", run: rollback },
  finish: { title: "Finish", about: "teardown commands and next steps", run: finish },
};
