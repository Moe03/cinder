// functions.storage (v1): object() / bucket(name).object() with onFinalize / onDelete / onMetadataUpdate.

import { EVENT_KINDS } from "@cinderdb/triggers/events";
import { unsupported } from "../definitions";
import type { EventContext } from "../auth-triggers";
import { v1StorageEvent, type ObjectMetadata } from "../storage-triggers";
import type { BuilderOptions } from "./options";

export type { ObjectMetadata } from "../storage-triggers";

type Handler = (object: ObjectMetadata, context: EventContext) => unknown;

function objectBuilder(o: BuilderOptions, bucket?: string) {
  const ev = { bucket, timeoutSeconds: o.timeoutSeconds };
  return {
    onFinalize: (h: Handler) => v1StorageEvent(EVENT_KINDS.storageObjectFinalized, ev, h),
    onDelete: (h: Handler) => v1StorageEvent(EVENT_KINDS.storageObjectDeleted, ev, h),
    onMetadataUpdate: (h: Handler) => v1StorageEvent(EVENT_KINDS.storageObjectMetadataUpdated, ev, h),
    onArchive: (_h: Handler) => unsupported("storage.object().onArchive", "Cinder storage has no object versioning, so objects are never archived"),
  };
}

export function _storage(o: BuilderOptions) {
  return {
    object: () => objectBuilder(o),
    bucket: (name?: string) => ({ object: () => objectBuilder(o, name) }),
  };
}

const d = _storage({});
export const object = d.object;
export const bucket = d.bucket;
