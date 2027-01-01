// Parallel streaming reader over the Firestore API (firebase-admin), the alternative to export files.
//
// Shards: for every collection id, `collectionGroup(id).getPartitions(n)` splits the group into
// ranges of document names; each range is read in pages ordered by __name__ with cursors
// (resume cursor = last document path read). A shared token bucket caps documents per second.
//
// Cost: one billed document read per document returned (plus one per empty page and roughly one per
// partition returned by PartitionQuery). So 1M documents = about 1M reads, $0.30 to $0.60 at the
// list prices of $0.03 (regional) to $0.06 (multi-region) per 100k reads. A managed export bills the
// same one read per document, so the two paths cost the same in reads; the export is gentler on the
// live database and gives a single snapshot time.
//
// Collection ids: pass `collectionIds` (preferred, from the measured schema). `discoverCollectionIds`
// finds them by listing subcollections of sampled documents, which can miss ids that exist only under
// unsampled documents; verify against an export to be sure.

import type { Firestore, DocumentSnapshot } from "firebase-admin/firestore";
import { DocumentReference, FieldPath, GeoPoint, Timestamp } from "firebase-admin/firestore";
import type { Encoded } from "@cinderdb/core";
import { bytesToBase64, encodeInteger, encodeRef, encodeString, escapeKey } from "@cinderdb/core";
import type { DocSource, EncodedMap, ReadItem, ShardDescriptor, SourceDoc } from "./types";

export interface ApiSourceOptions {
  /** Collection ids to copy (each read as a collection group). Default: discoverCollectionIds() plus `alsoCollectionIds`. */
  collectionIds?: string[];
  /**
   * Ids added to the discovered ones when `collectionIds` is not given. verify passes the collection ids already in
   * Postgres, so a collection discovery misses is still read instead of every document in it counting as extra.
   */
  alsoCollectionIds?: string[];
  /** Desired partitions per collection group (default 16). */
  partitionsPerGroup?: number;
  /** Page size per query (default 1000). */
  pageSize?: number;
  /** Max documents per second across all shards (default unlimited). */
  maxDocsPerSecond?: number;
  /** Skip whole collection groups up front (saves reads); doc-level filters still apply in the loader. */
  skipCollectionIds?: string[];
}

// ---------- value conversion ----------

export interface ConvertStats {
  lossyIntegers: number;
}

export function toEncoded(v: unknown, stats?: ConvertStats): Encoded {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case "string":
      return encodeString(v);
    case "boolean":
      return v;
    case "number":
      if (Number.isNaN(v)) return { __t: "num", v: "NaN" };
      if (v === Infinity) return { __t: "num", v: "Infinity" };
      if (v === -Infinity) return { __t: "num", v: "-Infinity" };
      return v;
    case "bigint": {
      const e = encodeInteger(v)!;
      if (stats && typeof e === "number" && !Number.isSafeInteger(e)) stats.lossyIntegers++;
      return e;
    }
  }
  if (v instanceof Timestamp) return { __t: "ts", s: v.seconds, n: v.nanoseconds };
  if (v instanceof GeoPoint) return { __t: "geo", lat: v.latitude, lng: v.longitude };
  if (v instanceof DocumentReference) return encodeRef(v.path);
  // VectorValue is not exported by firebase-admin's ESM entry; recognise it by shape.
  if ((v as any).constructor?.name === "VectorValue" && typeof (v as any).toArray === "function") return { __t: "vec", v: (v as any).toArray() };
  if (v instanceof Uint8Array) return { __t: "bytes", b: bytesToBase64(v) };
  if (Array.isArray(v)) return v.map((e) => toEncoded(e, stats));
  const out: EncodedMap = Object.create(null);
  for (const k of Object.keys(v as object)) out[escapeKey(k)] = toEncoded((v as any)[k], stats);
  return out;
}

export function timestampMicros(t: Timestamp | undefined): number | undefined {
  if (!t) return undefined;
  return t.seconds * 1e6 + Math.floor(t.nanoseconds / 1000);
}

export function snapshotToSourceDoc(snap: DocumentSnapshot, stats?: ConvertStats): SourceDoc {
  return {
    path: snap.ref.path,
    data: toEncoded(snap.data() ?? {}, stats) as EncodedMap,
    createMicros: timestampMicros(snap.createTime),
    updateMicros: timestampMicros(snap.updateTime),
  };
}

// ---------- rate limit ----------

export class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly ratePerSec: number) {
    this.tokens = ratePerSec;
  }
  async take(n: number): Promise<void> {
    if (!Number.isFinite(this.ratePerSec) || this.ratePerSec <= 0) return;
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.ratePerSec, this.tokens + ((now - this.last) / 1000) * this.ratePerSec);
      this.last = now;
      if (this.tokens >= n || this.tokens >= this.ratePerSec) {
        this.tokens -= n;
        return;
      }
      await new Promise((r) => setTimeout(r, Math.ceil(((n - this.tokens) / this.ratePerSec) * 1000)));
    }
  }
}

// ---------- discovery ----------

/** Finds collection ids by listing subcollections of up to `samplePerGroup` documents per group. */
export async function discoverCollectionIds(db: Firestore, samplePerGroup = 50): Promise<string[]> {
  const found = new Set<string>();
  const queue: string[] = [];
  for (const c of await db.listCollections()) {
    if (!found.has(c.id)) {
      found.add(c.id);
      queue.push(c.id);
    }
  }
  while (queue.length) {
    const id = queue.shift()!;
    const snap = await db.collectionGroup(id).select().limit(samplePerGroup).get();
    const lists = await Promise.allSettled(snap.docs.map((d) => d.ref.listCollections()));
    for (const r of lists) {
      if (r.status !== "fulfilled") continue;
      for (const c of r.value) {
        if (!found.has(c.id)) {
          found.add(c.id);
          queue.push(c.id);
        }
      }
    }
  }
  return [...found].sort();
}

// ---------- partitions ----------

export interface Range {
  /** First document path (inclusive), or null for the beginning. */
  start: string | null;
  /** End document path (exclusive), or null for the end. */
  end: string | null;
}

/**
 * Splits a collection group into about `n` ranges of document names with PartitionQuery.
 * The emulator does not implement PartitionQuery; there (and only there) the fallback reads all
 * names with a select() scan and cuts every size/n documents, which costs one read per document.
 */
export async function partitionGroup(db: Firestore, collectionId: string, n: number): Promise<Range[]> {
  if (n <= 1) return [{ start: null, end: null }];
  const out: Range[] = [];
  try {
    for await (const p of db.collectionGroup(collectionId).getPartitions(n)) {
      out.push({
        start: p.startAt ? (p.startAt[0] as DocumentReference).path : null,
        end: p.endBefore ? (p.endBefore[0] as DocumentReference).path : null,
      });
    }
    return out;
  } catch (e) {
    if ((e as { code?: number }).code !== 12) throw e; // 12 = UNIMPLEMENTED
  }
  const names: string[] = [];
  let q = db.collectionGroup(collectionId).select().orderBy(FieldPath.documentId()).limit(5000);
  for (;;) {
    const snap = await q.get();
    for (const d of snap.docs) names.push(d.ref.path);
    if (snap.size < 5000) break;
    q = db.collectionGroup(collectionId).select().orderBy(FieldPath.documentId()).startAfter(snap.docs[snap.size - 1].ref).limit(5000);
  }
  const step = Math.ceil(names.length / n);
  if (!names.length || step >= names.length) return [{ start: null, end: null }];
  const cuts: string[] = [];
  for (let i = step; i < names.length; i += step) cuts.push(names[i]);
  for (let i = 0; i <= cuts.length; i++) out.push({ start: i === 0 ? null : cuts[i - 1], end: i < cuts.length ? cuts[i] : null });
  return out;
}

// ---------- source ----------

export class ApiSource implements DocSource {
  readonly kind = "api" as const;
  readonly stats: ConvertStats & { reads: number; pages: number } = { lossyIntegers: 0, reads: 0, pages: 0 };
  private readonly bucket: TokenBucket;

  /** `db` needs settings({ useBigInt: true }): firebase-admin otherwise rounds integers beyond 2^53 before we see them. */
  constructor(
    readonly db: Firestore,
    readonly opts: ApiSourceOptions = {}
  ) {
    this.bucket = new TokenBucket(opts.maxDocsPerSecond ?? Infinity);
  }

  async listShards(): Promise<ShardDescriptor[]> {
    const ids = this.opts.collectionIds ?? [...new Set([...(await discoverCollectionIds(this.db)), ...(this.opts.alsoCollectionIds ?? [])])].sort();
    const skip = new Set(this.opts.skipCollectionIds ?? []);
    const n = this.opts.partitionsPerGroup ?? 16;
    const shards: ShardDescriptor[] = [];
    const perGroup = await Promise.allSettled(
      ids
        .filter((id) => !skip.has(id))
        .map(async (id) => (await partitionGroup(this.db, id, n)).map((p, i) => ({ id: `${id}#${i}`, collectionId: id, start: p.start, end: p.end })))
    );
    for (const r of perGroup) {
      if (r.status === "rejected") throw r.reason;
      shards.push(...r.value);
    }
    return shards;
  }

  async *readShard(shard: ShardDescriptor, resumeCursor: string | null): AsyncGenerator<ReadItem> {
    const pageSize = this.opts.pageSize ?? 1000;
    const id = String(shard.collectionId);
    let base = this.db.collectionGroup(id).orderBy(FieldPath.documentId());
    if (shard.end) base = base.endBefore(this.db.doc(String(shard.end)));
    let after: string | null = resumeCursor;
    let first = !resumeCursor;
    for (;;) {
      let q = base;
      if (after) q = q.startAfter(this.db.doc(after));
      else if (first && shard.start) q = q.startAt(this.db.doc(String(shard.start)));
      first = false;
      await this.bucket.take(pageSize);
      const snap = await q.limit(pageSize).get();
      this.stats.pages++;
      this.stats.reads += Math.max(1, snap.size);
      for (const d of snap.docs) {
        yield { doc: snapshotToSourceDoc(d, this.stats), cursor: d.ref.path };
      }
      if (snap.size < pageSize) return;
      after = snap.docs[snap.docs.length - 1].ref.path;
    }
  }
}
