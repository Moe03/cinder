// Shared types for the backfill tools (export reader, API reader, loader, verifier, tail).

import type { Encoded } from "@cinderdb/core";

export type EncodedMap = { [k: string]: Encoded };

/** One source document, already in the stored encoding of @cinderdb/core. */
export interface SourceDoc {
  /** Full document path without a leading slash: 'users/abc/orders/xyz'. */
  path: string;
  data: EncodedMap;
  /** Microseconds since the epoch. Unknown for export files (the loader then uses the snapshot time). */
  createMicros?: number;
  updateMicros?: number;
}

/**
 * A unit of parallel work with a strictly ordered, resumable read position.
 * Export reader: one shard per output file (cursor = byte offset).
 * API reader: one shard per query partition (cursor = last document path read).
 */
export interface ShardDescriptor {
  id: string;
  [k: string]: unknown;
}

export interface ReadItem {
  doc: SourceDoc;
  /** Resume position after this document. */
  cursor: string;
}

export interface DocSource {
  readonly kind: "export" | "api";
  /** Stable list of shards; persisted in the checkpoint on the first run. */
  listShards(): Promise<ShardDescriptor[]>;
  readShard(shard: ShardDescriptor, resumeCursor: string | null): AsyncIterable<ReadItem>;
  /** Default create/update time (microseconds) for documents that carry none (export snapshot start). */
  snapshotMicros?(): Promise<number | undefined>;
  close?(): Promise<void>;
}

export interface Logger {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  info: (msg, extra) => console.log(`[backfill] ${msg}${extra ? " " + JSON.stringify(extra) : ""}`),
  warn: (msg, extra) => console.warn(`[backfill] WARN ${msg}${extra ? " " + JSON.stringify(extra) : ""}`),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {} };
