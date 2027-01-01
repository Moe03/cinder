// The Realtime Database engine: reads, writes (set, merge, compare-and-set) and rules for any number of namespaces in
// one Postgres database. Transports (the WebSocket protocol, REST) sit on top of it.

import type { Pool, PoolClient } from "pg";
import { RtdbFeed } from "./feed";
import {
  RtdbError,
  containsServerValues,
  hashNode,
  incrementPaths,
  joinPath,
  normalize,
  parsePath,
  resolveServerValues,
  splitPath,
  type Value,
} from "./node";
import {
  LOCKED_RULES_TEXT,
  OPEN_RULES_TEXT,
  canRead,
  canWrite,
  parseRulesText,
  validates,
  writeSource,
  type CompiledRules,
  type RuleAuth,
} from "./rules";
import {
  appendLog,
  encodeData,
  ensureSchema,
  lockNamespace,
  pruneLog,
  readLeaves,
  readRules,
  readValue, readValueAt,
  storageNames,
  writeRules,
  writeValue,
  type StorageNames,
} from "./storage";
import { ruleQueryObject, type QueryParams } from "./query";

/** Who is asking. Admins (trusted servers) skip the rules. */
export type Principal = { admin: true } | { admin: false; auth: RuleAuth | null };

export const ADMIN: Principal = { admin: true };
export const ANONYMOUS: Principal = { admin: false, auth: null };

export interface EngineOptions {
  pool: Pool;
  /** Connection string for the feed's LISTEN connection (a direct connection). */
  listenUrl: string;
  /** Postgres schema of the rtdb tables (default "public"). */
  schema?: string;
  /** Rules of a namespace that has none stored: "locked" (default), "open", or a rules document. */
  defaultRules?: "locked" | "open" | string;
  /** Change log entries are kept this long (default 10 minutes); a process paused for longer resyncs its listeners. */
  logRetentionMs?: number;
  /** Install the tables at start (default true). */
  install?: boolean;
  onError?: (e: unknown) => void;
}

export type WriteOp =
  | { kind: "set"; path: string[]; data: Value }
  | { kind: "merge"; path: string[]; data: Record<string, Value> };

export interface WriteOptions {
  /** Compare-and-set: the write applies only if the current value at the path has this hash (transactions). */
  hash?: string;
}

export class RtdbEngine {
  readonly names: StorageNames;
  readonly feed: RtdbFeed;
  readonly pool: Pool;
  private readonly rulesCache = new Map<string, Promise<CompiledRules>>();
  private readonly rulesListeners = new Set<(ns: string) => void>();
  private readonly defaultRules: CompiledRules;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  readonly onError: (e: unknown) => void;

  constructor(private readonly opts: EngineOptions) {
    this.pool = opts.pool;
    this.names = storageNames(opts.schema);
    this.onError = opts.onError ?? ((e) => console.error("[cinder/database]", e));
    const d = opts.defaultRules ?? "locked";
    this.defaultRules = parseRulesText(d === "locked" ? LOCKED_RULES_TEXT : d === "open" ? OPEN_RULES_TEXT : d);
    this.feed = new RtdbFeed({
      pool: opts.pool,
      listen: opts.listenUrl,
      schema: opts.schema,
      onError: this.onError,
      onRulesChanged: (ns) => {
        this.rulesCache.delete(ns);
        for (const l of this.rulesListeners) l(ns);
      },
    });
  }

  async start(): Promise<void> {
    if (this.opts.install !== false) await ensureSchema(this.pool, this.names.schema);
    await this.feed.start();
    const retention = this.opts.logRetentionMs ?? 10 * 60_000;
    this.pruneTimer = setInterval(() => {
      pruneLog(this.pool, this.names, retention).catch(this.onError);
    }, Math.max(1000, Math.min(retention / 2, 60_000)));
    this.pruneTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    await this.feed.stop();
  }

  /** Called when the rules of a namespace change in any process. */
  onRulesChanged(fn: (ns: string) => void): () => void {
    this.rulesListeners.add(fn);
    return () => this.rulesListeners.delete(fn);
  }

  // ---------------------------------------------------------------- rules

  rules(ns: string): Promise<CompiledRules> {
    let r = this.rulesCache.get(ns);
    if (!r) {
      r = readRules(this.pool, this.names, ns).then((text) => (text ? parseRulesText(text) : this.defaultRules));
      r.catch(() => this.rulesCache.delete(ns));
      this.rulesCache.set(ns, r);
    }
    return r;
  }

  async rulesText(ns: string): Promise<string> {
    return (await this.rules(ns)).source;
  }

  /** Replaces the rules (throws invalid_rules with the parse error). */
  async setRules(ns: string, text: string): Promise<void> {
    parseRulesText(text);
    await writeRules(this.pool, this.names, ns, text);
    this.rulesCache.delete(ns);
    for (const l of this.rulesListeners) l(ns);
  }

  /** Forgets the stored rules of every namespace: each is back to the default rules (cinder emulators:start). */
  async resetRules(): Promise<void> {
    const { rows } = await this.pool.query(`update ${this.names.meta} set rules = null where rules is not null returning ns`);
    for (const { ns } of rows) {
      await this.pool.query(`select pg_notify($1, $2)`, [this.names.channel, `${ns}|rules`]);
      this.rulesCache.delete(ns);
      for (const l of this.rulesListeners) l(ns);
    }
  }

  // ---------------------------------------------------------------- reads

  async read(ns: string, path: string[], db: Pool | PoolClient = this.pool): Promise<Value> {
    return readValue(db, this.names, ns, path);
  }

  /** The value at `path` with the namespace version it reflects (one statement). */
  snapshot(ns: string, path: string[]): Promise<{ value: Value; version: number }> {
    return readValueAt(this.pool, this.names, ns, path);
  }

  /** May `who` read `path` with `query`? */
  async canRead(ns: string, who: Principal, path: string[], query: QueryParams | null, db: Pool | PoolClient = this.pool): Promise<boolean> {
    if (who.admin) return true;
    const rules = await this.rules(ns);
    const source = writeSource((p) => readValue(db, this.names, ns, [...p]), []);
    return canRead(rules, path, { auth: who.auth, now: Date.now(), source: { old: source.old }, query: ruleQueryObject(query) });
  }

  // ---------------------------------------------------------------- writes

  /**
   * Applies one set or merge atomically, after the rules, and records it in the change log. Returns the namespace
   * version of the write (0 when nothing was written: an empty merge).
   */
  async write(ns: string, who: Principal, op: WriteOp, wopts: WriteOptions = {}): Promise<number> {
    const entries: Array<{ path: string[]; value: Value; key?: string }> =
      op.kind === "set"
        ? [{ path: op.path, value: op.data }]
        : Object.entries(op.data).map(([k, v]) => ({ path: [...op.path, ...parsePath(k, "update key")], value: v, key: k }));
    if (op.kind === "merge") {
      for (let i = 0; i < entries.length; i++)
        for (let j = 0; j < entries.length; j++)
          if (i !== j && entries[i].path.length <= entries[j].path.length && entries[i].path.every((s, x) => entries[j].path[x] === s)) {
            throw new RtdbError("invalid_data", `update paths overlap: ${joinPath(entries[i].path)} and ${joinPath(entries[j].path)}`);
          }
    }
    if (!entries.length) return 0;
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const before = await lockNamespace(c, this.names, ns);
      const now = Date.now();
      // Server values: increments add to the stored leaf, timestamps take the server's clock.
      if (entries.some((e) => containsServerValues(e.value))) {
        const paths = entries.flatMap((e) => incrementPaths(e.value, e.path)).map(joinPath);
        const leaves = await readLeaves(c, this.names, ns, paths);
        for (const e of entries) e.value = resolveServerValues(e.value, e.path, now, (p) => leaves.get(joinPath(p)) ?? null);
      }
      if (wopts.hash !== undefined && op.kind === "set") {
        const cur = await readValue(c, this.names, ns, op.path);
        if (hashNode(cur) !== wopts.hash) throw new RtdbError("datastale", "Transaction hash does not match");
      }
      if (!who.admin) {
        const rules = await this.rules(ns);
        const source = writeSource((p) => readValue(c, this.names, ns, [...p]), entries);
        const ctx = { auth: who.auth, now, source };
        for (const e of entries) if (!(await canWrite(rules, e.path, ctx))) throw new RtdbError("permission_denied", "Permission denied");
        if (!(await validates(rules, entries.map((e) => e.path), ctx))) throw new RtdbError("permission_denied", "Permission denied");
      }
      for (const e of entries) await writeValue(c, this.names, ns, e.path, e.value);
      const data =
        op.kind === "set"
          ? entries[0].value
          : Object.fromEntries(entries.map((e) => [e.key!, e.value]));
      const version = await appendLog(c, this.names, ns, before, [{ path: joinPath(op.path), kind: op.kind === "set" ? "s" : "m", data: encodeData(data) }]);
      await c.query("commit");
      this.feed.poke(ns);
      return version;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Emulator-style reset of a namespace's data (admin only, emulator mode). Listeners see the root set to null. */
  async clear(ns: string): Promise<number> {
    return this.write(ns, ADMIN, { kind: "set", path: [], data: null });
  }
}

/** Parses a set payload (throws invalid_data). */
export function parseSetData(d: unknown): Value {
  return normalize(d);
}

/** Parses a merge payload: an object of relative paths to values. */
export function parseMergeData(d: unknown): Record<string, Value> {
  if (d === null || typeof d !== "object" || Array.isArray(d)) throw new RtdbError("invalid_data", "an update must be an object");
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(d)) {
    const segs = parsePath(k, "update key");
    if (!segs.length) throw new RtdbError("invalid_data", "an update key cannot be empty");
    out[segs.join("/")] = normalize(v, "/" + segs.join("/"));
  }
  return out;
}

export { splitPath };
