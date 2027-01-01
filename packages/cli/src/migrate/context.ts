// What every step gets: the config, the state store, the work folder, flags, output helpers, and lazily opened
// connections (closed once at the end of the command).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type pg from "pg";
import { makePool } from "@cinderdb/backfill";
import { schemaForDatabaseId } from "@cinderdb/core";
import { fromConfig, type MigrateConfig } from "./config";
import type { StateStore, StepName } from "./state";

export interface Flags {
  [k: string]: string | boolean | undefined;
}

export interface Output {
  line(s?: string): void;
  /** An indented detail line. */
  detail(s: string): void;
  warn(s: string): void;
  /** A block of commands for the user to run (live mode). */
  commands(text: string): void;
}

export function consoleOutput(json: boolean): Output {
  const w = (s: string) => (json ? process.stderr : process.stdout).write(s + "\n");
  return {
    line: (s = "") => w(s),
    detail: (s) => w(`    ${s}`),
    warn: (s) => w(`  ! ${s}`),
    commands: (t) => w(t),
  };
}

export class Ctx {
  readonly appRoot: string;
  readonly work: string;
  private pools = new Map<string, pg.Pool>();
  private closers: (() => Promise<void>)[] = [];

  /**
   * @param rehearsalOverride a rehearsal run of a live config (`--rehearsal`): its own work folder, Postgres
   *   database (postgres.rehearsalUrlEnv) and storage folder, so it never touches the live migration's state.
   */
  constructor(
    readonly configFile: string,
    readonly config: MigrateConfig,
    readonly store: StateStore,
    readonly flags: Flags,
    readonly out: Output,
    readonly rehearsalOverride = false
  ) {
    this.appRoot = dirname(resolve(configFile));
    this.work = store.dir;
  }

  get dryRun(): boolean {
    return !!this.flags["dry-run"];
  }

  /** Postgres schema of the migrated database. */
  get schema(): string {
    return schemaForDatabaseId(this.config.database);
  }

  get rehearsal(): boolean {
    return this.config.mode === "rehearsal";
  }

  /** A path from the config, absolute. */
  path(p: string): string {
    return fromConfig(this.configFile, p);
  }

  /** A path in .cinder/, created on demand (folders 0700: they hold exports and user data). */
  workPath(...parts: string[]): string {
    const p = join(this.work, ...parts);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    return p;
  }

  writeWorkFile(rel: string, text: string, mode = 0o600): string {
    const p = this.workPath(rel);
    writeFileSync(p, text, { mode });
    return p;
  }

  flag(name: string): string | undefined {
    const v = this.flags[name];
    return typeof v === "string" ? v : undefined;
  }

  has(name: string): boolean {
    return !!this.flags[name];
  }

  /** The Cinder Postgres URL, from the environment variable the config names. */
  pgUrl(kind: "data" | "auth" = "data"): string {
    if (this.rehearsalOverride) {
      const name = this.config.postgres.rehearsalUrlEnv ?? "CINDER_REHEARSAL_DATABASE_URL";
      const v = process.env[name];
      if (!v) throw new Error(`${name} is not set: a rehearsal of a live migration needs a Postgres database of its own (never the live one) in ${name}`);
      if (process.env[this.config.postgres.urlEnv] === v) throw new Error(`${name} and ${this.config.postgres.urlEnv} name the same database: the rehearsal needs its own`);
      return v;
    }
    const name = kind === "auth" ? (this.config.postgres.authUrlEnv ?? this.config.postgres.urlEnv) : this.config.postgres.urlEnv;
    const v = process.env[name];
    if (!v) throw new Error(`${name} is not set: export the Postgres URL of your Cinder database in ${name}`);
    return v;
  }

  pool(kind: "data" | "auth" = "data", max = 6): pg.Pool {
    const url = this.pgUrl(kind);
    const key = `${kind}:${url}`;
    let p = this.pools.get(key);
    if (!p) {
      // Data of a named Firestore database lives in its own schema (docstore_<id>), as the backfill puts it.
      p = makePool(url, max, kind === "data" ? schemaForDatabaseId(this.config.database) : undefined);
      p.on("error", () => {});
      this.pools.set(key, p);
    }
    return p;
  }

  /** Something to close when the command ends. */
  onClose(fn: () => Promise<void>): void {
    this.closers.push(fn);
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.closers.map((f) => f()), ...[...this.pools.values()].map((p) => p.end())]);
    this.closers = [];
    this.pools.clear();
  }

  stepState(s: StepName) {
    return this.store.step(s);
  }
}

/** Postgres URL without the password, for messages. */
export function describePg(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? ":" + u.port : ""}${u.pathname}`;
  } catch {
    return "(unparsable URL)";
  }
}
