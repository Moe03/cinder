// Connections and small pieces several steps share: the source Firestore (emulator or live), the Cinder storage
// destination, the sync target of the migrated database, the switch file, and the codemod options.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Firestore } from "firebase-admin/firestore";
import type { Logger } from "@cinderdb/backfill";
import type { Storage } from "@cinderdb/storage";
import { createStorage } from "@cinderdb/storage";
import { bunnyAdapter } from "@cinderdb/storage/adapters/bunny";
import { fsAdapter } from "@cinderdb/storage/adapters/fs";
import { s3Adapter } from "@cinderdb/storage/adapters/s3";
import type { StorageAdapter } from "@cinderdb/storage";
import { loadSyncConfig, resolveTarget, TargetRuntime, type SyncTarget } from "@cinderdb/sync";
import type { Ctx } from "./context";

let appSeq = 0;

/**
 * The source Firestore through firebase-admin. Rehearsal: the emulator (FIRESTORE_EMULATOR_HOST is set for this
 * process). Live: Google, with Application Default Credentials; refused when FIRESTORE_EMULATOR_HOST is set, so a
 * live run never silently reads an emulator (or the other way round).
 */
export async function sourceFirestore(ctx: Ctx): Promise<Firestore> {
  if (ctx.rehearsal) process.env.FIRESTORE_EMULATOR_HOST = ctx.config.emulators!.firestore;
  else if (process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(`FIRESTORE_EMULATOR_HOST is set (${process.env.FIRESTORE_EMULATOR_HOST}) but cinder.migrate.json is in live mode: unset it, or set "mode": "rehearsal"`);
  }
  const { initializeApp, deleteApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = initializeApp({ projectId: ctx.config.project }, `cinder-migrate-${process.pid}-${++appSeq}`);
  ctx.onClose(() => deleteApp(app));
  const db = ctx.config.database === "(default)" ? getFirestore(app) : getFirestore(app, ctx.config.database);
  // Integers beyond 2^53 arrive exactly only as BigInts.
  db.settings({ useBigInt: true });
  return db;
}

export function backfillLogger(ctx: Ctx): Logger {
  const fmt = (msg: string, extra?: Record<string, unknown>) => `${msg}${extra ? " " + JSON.stringify(extra) : ""}`;
  return { info: (m, e) => ctx.out.detail(fmt(m, e)), warn: (m, e) => ctx.out.warn(fmt(m, e)) };
}

function env(name: string, required = true): string | undefined {
  const v = process.env[name];
  if (required && !v) throw new Error(`${name} is not set (storage.to needs it)`);
  return v || undefined;
}

/** The storage backend named by storage.to, configured the way cinder-storage-migrate configures it. */
export function storageAdapter(ctx: Ctx): StorageAdapter {
  const to = ctx.config.storage.to;
  if (to.startsWith("fs:")) return fsAdapter({ root: ctx.path(to.slice(3)), publicBaseUrl: ctx.config.storage.publicBaseUrl });
  if (to === "s3") {
    return s3Adapter({
      bucket: env("CINDER_S3_BUCKET")!,
      accessKeyId: env("CINDER_S3_ACCESS_KEY_ID")!,
      secretAccessKey: env("CINDER_S3_SECRET_ACCESS_KEY")!,
      region: env("CINDER_S3_REGION", false),
      endpoint: env("CINDER_S3_ENDPOINT", false),
    });
  }
  if (to === "bunny") {
    return bunnyAdapter({ storageZone: env("CINDER_BUNNY_STORAGE_ZONE")!, accessKey: env("CINDER_BUNNY_ACCESS_KEY")!, endpoint: env("CINDER_BUNNY_ENDPOINT", false) });
  }
  throw new Error(`storage.to must be fs:<dir>, s3 or bunny, not "${to}"`);
}

export function cinderStorage(ctx: Ctx): Storage {
  return createStorage({
    adapter: storageAdapter(ctx),
    allowedBuckets: ctx.config.storage.buckets,
    ...(ctx.config.storage.publicBaseUrl ? { publicBaseUrl: ctx.config.storage.publicBaseUrl } : {}),
  });
}

export function syncConfigFile(ctx: Ctx): string {
  return join(ctx.work, "sync.json");
}

/** The live copy's target for the migrated database: .cinder/sync.json when it exists, else one from the config. */
export function syncTarget(ctx: Ctx): SyncTarget {
  const file = syncConfigFile(ctx);
  if (existsSync(file)) {
    const all = loadSyncConfig({ file });
    const t = all.find((x) => x.project === ctx.config.project && x.database === ctx.config.database);
    if (t) return t;
  }
  return resolveTarget({ name: "migrate", firestore: { project: ctx.config.project, database: ctx.config.database }, postgres: { urlEnv: ctx.config.postgres.urlEnv } });
}

export function syncRuntime(ctx: Ctx): TargetRuntime {
  const rt = new TargetRuntime(syncTarget(ctx), {
    pool: ctx.pool("data", 12),
    firestoreEmulatorHost: ctx.rehearsal ? ctx.config.emulators!.firestore : undefined,
    log: (msg, extra) => ctx.out.detail(`${msg}${extra ? " " + JSON.stringify(extra) : ""}`),
  });
  return rt;
}

/** The sync config of a live migration (cinder-sync consumer, checks, drain-check, reverse-replay). */
export function liveSyncConfig(ctx: Ctx): unknown {
  const p = ctx.config.project;
  return {
    targets: [
      {
        name: "main",
        firestore: { project: p, database: ctx.config.database },
        postgres: { urlEnv: ctx.config.postgres.urlEnv },
        pubsub: {
          subscription: `projects/${p}/subscriptions/cinder-apply`,
          observeSubscription: `projects/${p}/subscriptions/cinder-observe`,
          deadLetterSubscription: `projects/${p}/subscriptions/cinder-dlq`,
        },
        credentials: { keyFile: "/etc/cinder/sync-key.json" },
        modeFile: "/etc/cinder/main.mode",
      },
    ],
  };
}

export type SwitchMode = "firestore" | "dual" | "postgres";

/** .cinder/switch.json: the @cinderdb/switch config file (CINDER_SWITCH_CONFIG_FILE), re-read by running apps. */
export function switchFile(ctx: Ctx): string {
  return join(ctx.work, "switch.json");
}

export function readSwitch(ctx: Ctx): Record<string, any> {
  const f = switchFile(ctx);
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return {};
  }
}

export function writeSwitchMode(ctx: Ctx, mode: SwitchMode): void {
  const cur = readSwitch(ctx);
  const next = { ...cur, modeByDb: { ...(cur.modeByDb ?? {}), [ctx.config.database]: mode } };
  const f = switchFile(ctx);
  ctx.workPath("switch.json");
  writeFileSync(f + ".tmp", JSON.stringify(next, null, 2) + "\n", { mode: 0o644 });
  renameSync(f + ".tmp", f);
}

/** Whether `dir` is inside a git work tree with uncommitted changes (null: not a git repository, or git missing). */
export function gitDirty(dir: string): string[] | null {
  const r = spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0) return null;
  return r.stdout.split("\n").filter(Boolean);
}

/** Whether a command exists on PATH (never runs it beyond `--version`-free lookup). */
export function onPath(cmd: string): boolean {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", timeout: 5000 });
  return r.status === 0;
}

export async function reachable(url: string, timeoutMs = 3000): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await r.arrayBuffer().catch(() => {});
    return { ok: true, status: r.status };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function plural(n: number, word: string, many = word + "s"): string {
  return `${n} ${n === 1 ? word : many}`;
}
