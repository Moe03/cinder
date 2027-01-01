// What the live copy does with a document path, per target.
//
// Decisions (PathRules.decide):
//   keep     applied to Postgres
//   drop     ignored (counted as skipped). Use it for collections you never want in Postgres.
//   pending  held: the newest event per path is kept in cdc_held, never applied automatically. Use it for
//            collections you want to look at before they are copied (review cdc_held, then apply or drop them).
//
// Declarative rules (RulesConfig) use the same collection patterns as @cinderdb/backfill (FilterConfig include /
// exclude), so the live copy sees exactly the document set the backfill loaded:
//   "notifications"           a collection id at any depth (and everything under it)
//   "users/*/notifications"   a collection path; "*" is one segment, "**" any number of segments
// Exclude wins over include; with no include patterns everything is included. `hold` uses the same patterns.
// For anything else (content rules, ids), pass your own `decide` function in code.
//
// Exclusions: paths the live copy never writes because your app owns them on Postgres already (rows you created
// there during the migration, test data, a copied workspace). Sources, all optional:
//   - RulesConfig.protect: document paths; a listed document also protects its whole subtree
//   - the table cdc_protected_paths (path text primary key), which your app or a script may fill
//   - code: Exclusions.addRoot(rootCollection, docId) protects one top-level document and its subtree

import type pg from "pg";
import { DocFilter } from "@cinderdb/backfill/filters";

export interface LoadDecision {
  decision: "keep" | "drop" | "pending";
  /** Short rule name for counters and cdc_held ("" for keep). */
  rule: string;
}

/** What a content rule may look at. Deletes and path-only callers pass nothing. */
export interface LiveDoc {
  /** Stored (encoded) document fields of an upsert. */
  data?: Record<string, unknown> | null;
  /** Firestore update time, microseconds. */
  updateMicros?: number;
}

export type LiveDecider = (path: string, doc?: LiveDoc) => LoadDecision;

export interface RulesConfig {
  /** Collection patterns to copy (default: everything). */
  include?: string[];
  /** Collection patterns never copied (decision drop). */
  exclude?: string[];
  /** Collection patterns held in cdc_held instead of being applied (decision pending). */
  hold?: string[];
  /** Document paths (and their subtrees) the live copy never writes. */
  protect?: string[];
  /** Custom decision, called after include / exclude / hold said keep. */
  decide?: LiveDecider;
}

export const KEEP: LoadDecision = { decision: "keep", rule: "" };

/** The compiled rules of one target. */
export class PathRules {
  private readonly filter: DocFilter;
  private readonly hold: DocFilter | null;
  private readonly custom?: LiveDecider;
  readonly protect: string[];
  /** Short description for logs and /status. */
  readonly source: string;

  constructor(readonly config: RulesConfig = {}) {
    this.filter = new DocFilter({ include: config.include, exclude: config.exclude });
    this.hold = config.hold?.length ? new DocFilter({ include: config.hold }) : null;
    this.custom = config.decide;
    this.protect = config.protect ?? [];
    const parts: string[] = [];
    if (config.include?.length) parts.push(`include ${config.include.length}`);
    if (config.exclude?.length) parts.push(`exclude ${config.exclude.length}`);
    if (config.hold?.length) parts.push(`hold ${config.hold.length}`);
    if (this.protect.length) parts.push(`protect ${this.protect.length}`);
    if (this.custom) parts.push("custom");
    this.source = parts.length ? parts.join(", ") : "copy everything";
  }

  decide(path: string, doc?: LiveDoc): LoadDecision {
    if (!this.filter.pathAllowed(path)) return { decision: "drop", rule: "excluded_collection" };
    if (this.hold?.pathAllowed(path)) return { decision: "pending", rule: "hold" };
    return this.custom ? this.custom(path, doc) : KEEP;
  }
}

/** Rules that copy everything (the default). */
export const COPY_ALL = new PathRules();

/** Paths and subtrees the live copy never writes (your app owns them on Postgres). */
export class Exclusions {
  paths = new Set<string>();
  /** root collection -> ids whose whole subtree is excluded */
  roots = new Map<string, Set<string>>();
  loadedAt = 0;

  addRoot(root: string, id: string) {
    let s = this.roots.get(root);
    if (!s) this.roots.set(root, (s = new Set()));
    s.add(id);
  }

  reason(path: string): string | null {
    if (this.paths.has(path)) return "excluded_path";
    const segs = path.split("/");
    for (let i = 1; i < segs.length; i += 2) {
      // any ancestor document path listed explicitly also excludes its subtree
      if (i < segs.length - 1 && this.paths.has(segs.slice(0, i + 1).join("/"))) return "excluded_subtree";
    }
    if (this.roots.get(segs[0])?.has(segs[1])) return "excluded_scope";
    return null;
  }

  /** Build from the rules' protect list and the cdc_protected_paths table (when it exists). */
  static async load(pool: pg.Pool | pg.PoolClient, rules: PathRules = COPY_ALL): Promise<Exclusions> {
    const ex = new Exclusions();
    for (const p of rules.protect) ex.paths.add(p.replace(/^\/+|\/+$/g, ""));
    const r = await pool.query(`select to_regclass('cdc_protected_paths') is not null ok`);
    if (r.rows[0].ok) {
      for (const row of (await pool.query(`select path from cdc_protected_paths`)).rows) ex.paths.add(row.path);
    }
    ex.loadedAt = Date.now();
    return ex;
  }
}
