/**
 * Resumable upload sessions, staged in the backend itself.
 *
 * A session is a signed token (see SessionTokenPayload) plus a staging folder in the backend:
 *
 *   <stagingPrefix><exp>-<id>/part-<offset>-<length>   one object per received chunk, written atomically
 *   <stagingPrefix><exp>-<id>/lock                      held while the chunks are assembled (finalize)
 *   <stagingPrefix><exp>-<id>/done.json                 the upload result, kept until the session expires
 *
 * The committed offset is derived from the chunk objects that exist (the longest contiguous chain from 0), so the
 * server keeps no session table: a session survives restarts and works across processes behind a load balancer.
 * A chunk that was cut off mid-request is never stored; the client asks for the offset and sends it again.
 * Assembly streams the chunks into the final object (adapter `putStream`: an S3 multipart upload, a file rename),
 * so memory stays at one chunk whatever the object size.
 */
import type { Storage } from "./admin.js";
import type { ObjectInfo, StorageAdapter } from "./adapters/types.js";
import { crc32c, crc32cToBase64 } from "./crc32c.js";
import { StorageApiError } from "./errors.js";
import { DEFAULT_UPLOAD_STAGING_PREFIX } from "./options.js";
import type { SessionTokenPayload } from "./signing.js";

export interface StagedPart {
  key: string;
  start: number;
  length: number;
}

export interface SessionState {
  /** Bytes received contiguously from offset 0. */
  committed: number;
  /** The chain of parts that covers [0, committed). */
  chain: StagedPart[];
  /** Every staged key of the session (parts, lock, marker). */
  keys: string[];
  /** The stored upload result once the session finished. */
  done: unknown | null;
}

const PART_RE = /\/part-(\d{16})-(\d{16})$/;
const pad = (n: number) => String(n).padStart(16, "0");

export function stagingPrefixOf(storage: Storage): string {
  return storage.options.uploadStagingPrefix ?? DEFAULT_UPLOAD_STAGING_PREFIX;
}

export function sessionDir(storage: Storage, s: Pick<SessionTokenPayload, "id" | "exp">): string {
  return `${stagingPrefixOf(storage)}${s.exp}-${s.id}/`;
}

export function partKey(dir: string, start: number, length: number): string {
  return `${dir}part-${pad(start)}-${pad(length)}`;
}

/** Longest contiguous chain of parts from offset 0 (parts may overlap or repeat after retries). */
export function chainOf(parts: StagedPart[]): StagedPart[] {
  const byStart = new Map<number, StagedPart[]>();
  for (const p of parts) {
    if (p.length <= 0) continue;
    const list = byStart.get(p.start) ?? [];
    list.push(p);
    byStart.set(p.start, list);
  }
  // Reachable end offsets, with the part that reached each one first.
  const via = new Map<number, StagedPart | null>([[0, null]]);
  const starts = [...byStart.keys()].sort((a, b) => a - b);
  for (const s of starts) {
    if (!via.has(s)) continue;
    for (const p of byStart.get(s)!) {
      const end = p.start + p.length;
      if (!via.has(end)) via.set(end, p);
    }
  }
  let best = 0;
  for (const end of via.keys()) if (end > best) best = end;
  const chain: StagedPart[] = [];
  for (let at = best; at > 0; ) {
    const p = via.get(at)!;
    chain.push(p);
    at = p.start;
  }
  return chain.reverse();
}

export async function readState(adapter: StorageAdapter, dir: string): Promise<SessionState> {
  const listed = await adapter.list({ prefix: dir });
  const keys = listed.items.map((i) => i.key);
  const parts: StagedPart[] = [];
  let doneKey: string | null = null;
  for (const k of keys) {
    const m = PART_RE.exec(k);
    if (m) parts.push({ key: k, start: Number(m[1]), length: Number(m[2]) });
    else if (k === `${dir}done.json`) doneKey = k;
  }
  let done: unknown = null;
  if (doneKey) {
    const got = await adapter.get(doneKey);
    if (got) done = JSON.parse(new TextDecoder().decode(got.body));
  }
  const chain = chainOf(parts);
  const committed = chain.length ? chain[chain.length - 1].start + chain[chain.length - 1].length : 0;
  return { committed, chain, keys, done };
}

/** The bytes of a chain, chunk by chunk, read through the adapter's streaming read when it has one. */
export async function* chainBytes(adapter: StorageAdapter, chain: StagedPart[]): AsyncGenerator<Uint8Array> {
  for (const part of chain) {
    if (adapter.getStream) {
      const got = await adapter.getStream(part.key);
      if (!got) throw new StorageApiError(500, `cinder storage: staged chunk ${part.key} disappeared`);
      let n = 0;
      for await (const c of got.stream as unknown as AsyncIterable<Uint8Array>) {
        n += c.byteLength;
        yield c;
      }
      if (n !== part.length) throw new StorageApiError(500, `cinder storage: staged chunk ${part.key} has ${n} bytes, expected ${part.length}`);
    } else {
      const got = await adapter.get(part.key);
      if (!got || got.body.byteLength !== part.length) throw new StorageApiError(500, `cinder storage: staged chunk ${part.key} is missing or short`);
      yield got.body;
    }
  }
}

/** CRC-32C of a chain (for clients that did not send one). */
export async function chainCrc32c(adapter: StorageAdapter, chain: StagedPart[]): Promise<string> {
  let crc = 0;
  for await (const c of chainBytes(adapter, chain)) crc = crc32c(c, crc);
  return crc32cToBase64(crc);
}

/** Deletes keys, ignoring failures (staging cleanup is best effort; the sweeper catches what is left). */
export async function deleteQuietly(adapter: StorageAdapter, keys: string[]): Promise<void> {
  const results = await Promise.allSettled(keys.map((k) => adapter.delete(k)));
  for (const r of results) if (r.status === "rejected") console.warn("[cinder storage] staging cleanup failed:", (r.reason as Error)?.message ?? r.reason);
}

/**
 * Deletes staging folders of sessions that expired more than `graceSec` ago (their chunks can never be used).
 * Returns the number of sessions removed. Safe to run from several processes at once.
 */
export async function sweepUploadSessions(storage: Storage, opts: { nowUnix?: number; graceSec?: number } = {}): Promise<number> {
  const adapter = storage.adapter;
  const prefix = stagingPrefixOf(storage);
  const now = opts.nowUnix ?? Math.floor(Date.now() / 1000);
  const grace = opts.graceSec ?? 3600;
  const top = await adapter.list({ prefix, delimiter: "/" });
  let removed = 0;
  const expired = top.prefixes.filter((p) => {
    const m = /^(\d+)-[A-Za-z0-9_-]+\/$/.exec(p.slice(prefix.length));
    return m && Number(m[1]) + grace < now;
  });
  const results = await Promise.allSettled(
    expired.map(async (dir) => {
      const all = await adapter.list({ prefix: dir });
      await deleteQuietly(
        adapter,
        all.items.map((i) => i.key)
      );
      removed++;
    })
  );
  for (const r of results) if (r.status === "rejected") console.warn("[cinder storage] upload session sweep failed:", (r.reason as Error)?.message ?? r.reason);
  return removed;
}

/** In-process finalize locks, by session id. */
const finalizing = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` as the only finalizer of a session: one at a time in this process, and across processes through a lock
 * object created with `ifGenerationMatch: 0` on adapters that enforce preconditions. When another process holds the
 * lock, `onBusy` decides the answer (usually: wait for its result marker).
 */
export async function withFinalizeLock<T>(adapter: StorageAdapter, dir: string, id: string, fn: () => Promise<T>, onBusy: () => Promise<T>): Promise<T> {
  const prev = finalizing.get(id);
  if (prev) {
    await prev.catch(() => undefined);
    return onBusy();
  }
  const run = (async () => {
    const lockKey = `${dir}lock`;
    if (adapter.supportsPreconditions) {
      try {
        await adapter.put(lockKey, new TextEncoder().encode(String(Date.now())), { contentType: "text/plain", preconditions: { ifGenerationMatch: 0 } });
      } catch (e) {
        if ((e as StorageApiError)?.code === 412) {
          // A finalizer that died leaves its lock behind: a lock older than 15 minutes is taken over.
          const info: ObjectInfo | null = await adapter.head(lockKey);
          const age = info?.updated ? Date.now() - info.updated.getTime() : 0;
          if (age < 15 * 60 * 1000) return onBusy();
          await adapter.delete(lockKey).catch(() => undefined);
          return withFinalizeLock(adapter, dir, `${id}:retry`, fn, onBusy);
        }
        throw e;
      }
    }
    try {
      return await fn();
    } finally {
      if (adapter.supportsPreconditions) await adapter.delete(lockKey).catch(() => undefined);
    }
  })();
  finalizing.set(id, run);
  try {
    return await run;
  } finally {
    if (finalizing.get(id) === run) finalizing.delete(id);
  }
}

/** Parsed Content-Range of a session PUT. */
export type ContentRange =
  | { kind: "chunk"; start: number; end: number; total: number | null }
  | { kind: "query"; total: number | null }
  | { kind: "whole" };

/** "bytes S-E/T", "bytes S-E/*", "bytes *\/T", "bytes *\/*"; no header = the body is the whole object. */
export function parseContentRange(h: string | null): ContentRange | "bad" {
  if (h === null || h.trim() === "") return { kind: "whole" };
  const v = h.trim();
  let m = /^bytes \*\/(\d+|\*)$/.exec(v);
  if (m) return { kind: "query", total: m[1] === "*" ? null : Number(m[1]) };
  m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(v);
  if (!m) return "bad";
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === "*" ? null : Number(m[3]);
  if (end < start || (total !== null && end >= total)) return "bad";
  return { kind: "chunk", start, end, total };
}
