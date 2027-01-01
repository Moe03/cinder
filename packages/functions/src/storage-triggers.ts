// Storage triggers off the cinder_events outbox: v2 onObjectFinalized / onObjectDeleted / onObjectMetadataUpdated
// and v1 storage.object().onFinalize / onDelete / onMetadataUpdate.
//
// Bucket filter: a trigger with `bucket` fires for that bucket only. One without it fires for the default bucket
// (CINDER_STORAGE_BUCKET, else FIREBASE_CONFIG.storageBucket), as on Firebase; with no default bucket configured
// it fires for every bucket.

import { onCinderEvent, type CinderEvent, type EventTriggerDefinition } from "@cinderdb/triggers/event-runner";
import { EVENT_KINDS, type StorageObjectEventData } from "@cinderdb/triggers/events";
import { defaultBucket } from "./definitions";
import type { EventContext } from "./auth-triggers";

export type StorageKind = typeof EVENT_KINDS.storageObjectFinalized | typeof EVENT_KINDS.storageObjectDeleted | typeof EVENT_KINDS.storageObjectMetadataUpdated;

/** v2 StorageEvent (a CloudEvent with `bucket`). */
export interface StorageEvent {
  id: string;
  source: string;
  specversion: "1.0";
  type: string;
  time: string;
  subject: string;
  bucket: string;
  data: StorageObjectData;
  /** 1 on first delivery, 2+ on retries (Cinder addition). */
  attempt: number;
}

export type StorageObjectData = StorageObjectEventData;
/** v1 name of the same payload. */
export type ObjectMetadata = StorageObjectEventData;

const V2_TYPE: Record<StorageKind, string> = {
  [EVENT_KINDS.storageObjectFinalized]: "google.cloud.storage.object.v1.finalized",
  [EVENT_KINDS.storageObjectDeleted]: "google.cloud.storage.object.v1.deleted",
  [EVENT_KINDS.storageObjectMetadataUpdated]: "google.cloud.storage.object.v1.metadataUpdated",
};

const V1_TYPE: Record<StorageKind, string> = {
  [EVENT_KINDS.storageObjectFinalized]: "google.storage.object.finalize",
  [EVENT_KINDS.storageObjectDeleted]: "google.storage.object.delete",
  [EVENT_KINDS.storageObjectMetadataUpdated]: "google.storage.object.metadataUpdate",
};

function bucketFilter(bucket: string | undefined): (e: CinderEvent) => boolean {
  return (e) => {
    const want = (bucket ?? defaultBucket())?.replace(/^gs:\/\//, "").replace(/\/+$/, "");
    if (!want) return true;
    return (e.data as StorageObjectEventData | undefined)?.bucket === want;
  };
}

function normalize(d: StorageObjectEventData): StorageObjectData {
  const o: StorageObjectData = { kind: "storage#object", ...d };
  if (!o.id && d.generation) o.id = `${d.bucket}/${d.name}/${d.generation}`;
  return o;
}

export function v2StorageEvent(
  kind: StorageKind,
  opts: { bucket?: string; timeoutSeconds?: number; maxAttempts?: number; retry?: boolean },
  handler: (event: StorageEvent) => unknown
): EventTriggerDefinition {
  return onCinderEvent(
    { kinds: kind, filter: bucketFilter(opts.bucket), timeoutSeconds: opts.timeoutSeconds, maxAttempts: opts.maxAttempts, retry: opts.retry },
    (e) => {
      const data = normalize(e.data as StorageObjectEventData);
      return handler({
        id: e.id,
        source: `//storage.googleapis.com/projects/_/buckets/${data.bucket}`,
        specversion: "1.0",
        type: V2_TYPE[kind],
        time: e.time,
        subject: `objects/${data.name}`,
        bucket: data.bucket,
        data,
        attempt: e.attempt,
      });
    }
  );
}

export function v1StorageEvent(
  kind: StorageKind,
  opts: { bucket?: string; timeoutSeconds?: number; maxAttempts?: number; retry?: boolean },
  handler: (object: ObjectMetadata, context: EventContext) => unknown
): EventTriggerDefinition {
  return onCinderEvent(
    { kinds: kind, filter: bucketFilter(opts.bucket), timeoutSeconds: opts.timeoutSeconds, maxAttempts: opts.maxAttempts, retry: opts.retry },
    (e) => {
      const data = normalize(e.data as StorageObjectEventData);
      return handler(data, {
        eventId: e.id,
        timestamp: e.time,
        eventType: V1_TYPE[kind],
        resource: { service: "storage.googleapis.com", name: `projects/_/buckets/${data.bucket}/objects/${data.name}`, type: "storage#object" },
        params: {},
      });
    }
  );
}
