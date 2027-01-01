// TTL policies (firestore.indexes.json fieldOverrides with "ttl": true): a document whose TTL field holds a
// timestamp in the past is deleted. Firestore deletes expired documents "typically within 24 hours"; the sweeper
// here deletes them within one sweep interval.
//
// Rules, as in Firestore: only a timestamp value expires a document (other types, a missing field or a future
// time never do); the policy applies to the collection group, at any depth; the delete is an ordinary delete, so
// listeners, triggers and the change feed see it; a document rewritten after it was picked is left alone
// (each delete carries the update time it was read at as a precondition).

import type { FirestoreIndex, FirestoreIndexesJson } from "./schema";
import type { DocStore } from "./store";
import { DocstoreError } from "./errors";

export interface TtlPolicy {
  collectionGroup: string;
  /** Field path in user form ("expireAt", "meta.expiresAt"). */
  fieldPath: string;
}

/** TTL policies declared in firestore.indexes.json (fieldOverrides entries with `ttl: true`). */
export function ttlPolicies(json: FirestoreIndexesJson | string): TtlPolicy[] {
  const parsed = typeof json === "string" ? (JSON.parse(json) as FirestoreIndexesJson) : json;
  const out: TtlPolicy[] = [];
  for (const o of (parsed?.fieldOverrides ?? []) as any[]) {
    if (!o || o.ttl !== true) continue;
    if (typeof o.collectionGroup !== "string" || !o.collectionGroup || typeof o.fieldPath !== "string" || !o.fieldPath) {
      throw new DocstoreError("invalid-argument", "A TTL field override needs collectionGroup and fieldPath");
    }
    out.push({ collectionGroup: o.collectionGroup, fieldPath: o.fieldPath });
  }
  return out;
}

/** The collection-group index the sweep query uses for each policy (merged into planDocstoreIndexes). */
export function ttlIndexes(policies: readonly TtlPolicy[]): FirestoreIndex[] {
  return policies.map((p) => ({ collectionGroup: p.collectionGroup, queryScope: "COLLECTION_GROUP", fields: [{ fieldPath: p.fieldPath, order: "ASCENDING" }] }));
}

export interface SweepOptions {
  /** "Now" for the expiry comparison (default: the current time). */
  now?: Date;
  /** Documents read per query (default 500). */
  batchSize?: number;
  /** Concurrent deletes (default 16). */
  concurrency?: number;
  /** Stop after this many deletes in one sweep (default unlimited); the next sweep continues. */
  maxDeletes?: number;
}

export interface SweepResult {
  deleted: number;
  /** Documents changed between the read and the delete (kept; the next sweep looks again). */
  skipped: number;
  errors: { path: string; error: unknown }[];
}

/** One pass: delete every expired document of every policy. */
export async function sweepExpired(store: DocStore, policies: readonly TtlPolicy[], opts: SweepOptions = {}): Promise<SweepResult> {
  const now = opts.now ?? new Date();
  const ms = now.getTime();
  const nowTs = { __t: "ts", s: Math.floor(ms / 1000), n: (((ms % 1000) + 1000) % 1000) * 1e6 };
  const batch = Math.max(1, opts.batchSize ?? 500);
  const conc = Math.max(1, opts.concurrency ?? 16);
  const max = opts.maxDeletes ?? Infinity;
  const res: SweepResult = { deleted: 0, skipped: 0, errors: [] };
  for (const p of policies) {
    const seen = new Set<string>();
    for (;;) {
      if (res.deleted >= max) return res;
      // `<` on a timestamp only matches timestamps (Firestore type ordering), so other values never expire.
      const recs = await store.query({
        parent: "",
        collectionId: p.collectionGroup,
        allDescendants: true,
        where: [{ field: p.fieldPath, op: "<", value: nowTs }],
        orderBy: [{ field: p.fieldPath, dir: "asc" }],
        limit: batch,
      });
      const todo = recs.filter((r) => !seen.has(r.path)).slice(0, Math.max(0, max - res.deleted));
      if (!todo.length) break;
      for (let i = 0; i < todo.length; i += conc) {
        const chunk = todo.slice(i, i + conc);
        const settled = await Promise.allSettled(chunk.map((r) => store.delete(r.path, { lastUpdateTime: r.updateTime })));
        settled.forEach((s, j) => {
          const path = chunk[j].path;
          seen.add(path);
          if (s.status === "fulfilled") res.deleted++;
          else if (s.reason instanceof DocstoreError && (s.reason.code === "failed-precondition" || s.reason.code === "not-found")) res.skipped++;
          else res.errors.push({ path, error: s.reason });
        });
      }
      if (recs.length < batch) break;
    }
  }
  return res;
}

export interface TtlSweeper {
  /** Run a sweep now (waits for a running one first). */
  sweep(): Promise<SweepResult>;
  stop(): Promise<void>;
}

/**
 * Sweep every `intervalMs` (default 60 s): expired documents are gone within one interval. Sweeps never overlap.
 * `onSweep` sees each result; `onError` a sweep that failed as a whole (it is retried at the next tick).
 */
export function startTtlSweeper(
  store: DocStore,
  policies: readonly TtlPolicy[],
  opts: SweepOptions & { intervalMs?: number; onSweep?: (r: SweepResult) => void; onError?: (e: unknown) => void } = {}
): TtlSweeper {
  const interval = Math.max(10, opts.intervalMs ?? 60_000);
  let running: Promise<SweepResult> | null = null;
  let stopped = false;
  const run = (): Promise<SweepResult> => {
    if (running) return running.then(() => run());
    running = sweepExpired(store, policies, opts)
      .then((r) => {
        opts.onSweep?.(r);
        return r;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  const timer = setInterval(() => {
    if (!stopped && !running) run().catch((e) => opts.onError?.(e));
  }, interval);
  (timer as any).unref?.();
  return {
    sweep: run,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
