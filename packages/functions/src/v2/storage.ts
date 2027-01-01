// firebase-functions/v2/storage for cinder: object triggers fed by the storage server through the cinder_events outbox.

import { EVENT_KINDS } from "@cinderdb/triggers/events";
import { getGlobalOptions, unsupported, type GlobalOptions, type UnsupportedFunctionDefinition } from "../definitions";
import { v2StorageEvent, type StorageEvent } from "../storage-triggers";
import type { EventTriggerDefinition } from "@cinderdb/triggers/event-runner";

export type { StorageEvent, StorageObjectData } from "../storage-triggers";

export interface StorageOptions extends GlobalOptions {
  bucket?: string;
  retry?: boolean;
}

type Handler = (event: StorageEvent) => unknown;

function make(kind: Parameters<typeof v2StorageEvent>[0], a: string | StorageOptions | Handler, b?: Handler): EventTriggerDefinition {
  const handler = typeof a === "function" ? a : b!;
  if (typeof handler !== "function") throw new TypeError("a handler function is required");
  const o: StorageOptions = typeof a === "string" ? { bucket: a } : typeof a === "function" ? {} : a;
  return v2StorageEvent(kind, { bucket: o.bucket, timeoutSeconds: o.timeoutSeconds ?? getGlobalOptions().timeoutSeconds, retry: o.retry }, handler);
}

export function onObjectFinalized(handler: Handler): EventTriggerDefinition;
export function onObjectFinalized(bucketOrOptions: string | StorageOptions, handler: Handler): EventTriggerDefinition;
export function onObjectFinalized(a: any, b?: any) {
  return make(EVENT_KINDS.storageObjectFinalized, a, b);
}

export function onObjectDeleted(handler: Handler): EventTriggerDefinition;
export function onObjectDeleted(bucketOrOptions: string | StorageOptions, handler: Handler): EventTriggerDefinition;
export function onObjectDeleted(a: any, b?: any) {
  return make(EVENT_KINDS.storageObjectDeleted, a, b);
}

export function onObjectMetadataUpdated(handler: Handler): EventTriggerDefinition;
export function onObjectMetadataUpdated(bucketOrOptions: string | StorageOptions, handler: Handler): EventTriggerDefinition;
export function onObjectMetadataUpdated(a: any, b?: any) {
  return make(EVENT_KINDS.storageObjectMetadataUpdated, a, b);
}

export function onObjectArchived(..._args: unknown[]): UnsupportedFunctionDefinition {
  return unsupported("onObjectArchived", "Cinder storage has no object versioning, so objects are never archived");
}
