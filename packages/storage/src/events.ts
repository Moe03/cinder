/**
 * Object change events, for storage triggers (`onObjectFinalized`, `onObjectDeleted`, `onObjectMetadataUpdated`).
 *
 * Every write path of the Storage layer (save, write streams, resumable uploads, copy, move, setMetadata, delete)
 * hands one event to `StorageOptions.onEvent`. Wire it to the shared cinder_events outbox, which the functions host
 * delivers to storage triggers:
 *
 *   import { outboxEventSink } from "@cinderdb/storage/outbox";
 *   createStorage({ adapter, onEvent: outboxEventSink(eventsPool) });
 *
 * The event is recorded after the object write succeeded. A sink that fails is retried twice; if it still fails the
 * operation rejects with a StorageApiError whose `eventNotRecorded` is true (the object itself was written).
 */
import type { ObjectInfo } from "./adapters/types.js";
import { StorageApiError } from "./errors.js";

export type StorageEventKind = "storage.object.finalized" | "storage.object.deleted" | "storage.object.metadataUpdated";

/** The Cloud Storage object resource, as storage triggers receive it (`event.data`). */
export interface StorageObjectData {
  kind: "storage#object";
  /** "<bucket>/<name>/<generation>". */
  id: string;
  bucket: string;
  name: string;
  generation: string;
  metageneration: string;
  contentType?: string;
  /** Decimal string, like the JSON API. */
  size: string;
  md5Hash?: string;
  crc32c?: string;
  etag?: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  metadata?: Record<string, string>;
  timeCreated?: string;
  updated?: string;
  storageClass: "STANDARD";
  /** Only on storage.object.deleted. */
  timeDeleted?: string;
}

export interface StorageEvent {
  kind: StorageEventKind;
  /** "<bucket>/<object name>" (bucket names contain no slash, so the first "/" splits them). */
  subject: string;
  data: StorageObjectData;
}

export type StorageEventSink = (event: StorageEvent) => void | Promise<void>;

/** The object resource of an object at `bucket`/`name` from adapter info. */
export function objectData(bucket: string, name: string, info: ObjectInfo, generation: string, metageneration: string): StorageObjectData {
  const data: StorageObjectData = {
    kind: "storage#object",
    id: `${bucket}/${name}/${generation}`,
    bucket,
    name,
    generation,
    metageneration,
    contentType: info.contentType,
    size: String(info.size),
    md5Hash: info.md5Hash,
    crc32c: info.crc32c,
    etag: info.etag,
    cacheControl: info.cacheControl,
    contentDisposition: info.contentDisposition,
    contentEncoding: info.contentEncoding,
    contentLanguage: info.contentLanguage,
    metadata: info.metadata,
    timeCreated: (info.created ?? info.updated)?.toISOString(),
    updated: (info.updated ?? info.created)?.toISOString(),
    storageClass: "STANDARD",
  };
  for (const k of Object.keys(data) as (keyof StorageObjectData)[]) if (data[k] === undefined) delete data[k];
  return data;
}

/** Hands one event to the sink: up to 3 attempts, then a StorageApiError with `eventNotRecorded: true`. */
export async function deliverEvent(sink: StorageEventSink | undefined, event: StorageEvent): Promise<void> {
  if (!sink) return;
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await sink(event);
      return;
    } catch (e) {
      last = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 50 * 4 ** attempt));
    }
  }
  console.error(`[cinder storage] ${event.kind} event for ${event.subject} was not recorded:`, last);
  const err = new StorageApiError(500, `cinder storage: ${event.kind} event for ${event.subject} was not recorded (the object change itself succeeded): ${(last as Error)?.message ?? last}`);
  (err as StorageApiError & { eventNotRecorded: boolean }).eventNotRecorded = true;
  throw err;
}

let lastGeneration = 0n;

/**
 * A new object generation: microseconds since the epoch like Cloud Storage, with a random sub-millisecond part so
 * two processes writing in the same millisecond do not collide, and strictly increasing inside one process.
 */
export function newGeneration(): string {
  let g = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  if (g <= lastGeneration) g = lastGeneration + 1n;
  lastGeneration = g;
  return g.toString();
}
