// firebase-functions shaped definitions for the docstore trigger runner.
//
// Ported handler code keeps its shape. A v2 function such as
//
//   export const syncX = onDocumentWritten({ document: "clients/{clientId}", database: "(default)" }, async (event) => {
//     event.params.clientId; event.data?.before.data(); event.data?.after.exists; ...
//   });
//
// only changes its import from "firebase-functions/v2/firestore" to this module. v1 style handlers
// (`(snap, context)` / `(change, context)`) are supported through `v1Document(...)`.
// onSchedule definitions become cron entries (see runner.ts, `enableSchedules`).

import type { DocumentSnapshot, QueryDocumentSnapshot } from "@cinderdb/admin";

export type TriggerKind = "created" | "updated" | "deleted" | "written";

export class Change<T> {
  constructor(
    readonly before: T,
    readonly after: T
  ) {}
}

/** Mirrors firebase-functions v2 `FirestoreEvent`, plus runner metadata (`version`, `attempt`). */
export interface FirestoreEvent<D, P extends Record<string, string> = Record<string, string>> {
  /** Stable per change: the docstore version of the write. Use it to make handlers idempotent. */
  id: string;
  /** Commit time of the write (ISO 8601). */
  time: string;
  type: string;
  specversion: "1.0";
  source: string;
  subject: string;
  /** Document path relative to the database root, e.g. "users/u1/agents/a1". */
  document: string;
  database: string;
  namespace: string;
  location: string;
  project: string;
  params: P;
  data: D;
  /** docstore version of the write (same value as `id`). */
  version: number;
  /** 1 on first delivery, 2+ on retries. */
  attempt: number;
}

export type CreatedEvent<P extends Record<string, string> = Record<string, string>> = FirestoreEvent<QueryDocumentSnapshot | undefined, P>;
export type DeletedEvent<P extends Record<string, string> = Record<string, string>> = FirestoreEvent<QueryDocumentSnapshot | undefined, P>;
export type UpdatedEvent<P extends Record<string, string> = Record<string, string>> = FirestoreEvent<Change<QueryDocumentSnapshot> | undefined, P>;
export type WrittenEvent<P extends Record<string, string> = Record<string, string>> = FirestoreEvent<Change<DocumentSnapshot> | undefined, P>;

export interface DocumentOptions {
  document: string;
  /** Firestore databaseId the trigger watches. Default "(default)". */
  database?: string;
  /** Accepted and ignored (Cloud Functions placement). */
  region?: string;
  /** Retry failed deliveries (default true here: the runner always retries, then dead-letters). */
  retry?: boolean;
  /** Per-delivery timeout. Default 60s, as Cloud Functions. */
  timeoutSeconds?: number;
  /** Deliveries before an event goes to the dead-letter table. Default 8. */
  maxAttempts?: number;
  /** Name used for the durable cursor. Defaults to the export name when registered through `collectDefinitions`. */
  name?: string;
  [k: string]: unknown;
}

export interface DocumentTriggerDefinition {
  __docstoreTrigger: "document";
  kind: TriggerKind;
  name?: string;
  document: string;
  database: string;
  timeoutSeconds: number;
  maxAttempts: number;
  run(event: FirestoreEvent<any, any>): unknown | Promise<unknown>;
}

export interface ScheduleOptions {
  schedule: string;
  timeZone?: string;
  name?: string;
  timeoutSeconds?: number;
  region?: string;
  [k: string]: unknown;
}

export interface ScheduledEvent {
  jobName: string;
  scheduleTime: string;
}

export interface ScheduleDefinition {
  __docstoreTrigger: "schedule";
  name?: string;
  schedule: string;
  timeZone: string;
  timeoutSeconds: number;
  run(event: ScheduledEvent): unknown | Promise<unknown>;
}

export type TriggerDefinition = DocumentTriggerDefinition | ScheduleDefinition;

function docDef(kind: TriggerKind, opts: string | DocumentOptions, handler: (e: any) => unknown): DocumentTriggerDefinition {
  const o: DocumentOptions = typeof opts === "string" ? { document: opts } : opts;
  return {
    __docstoreTrigger: "document",
    kind,
    name: o.name,
    document: o.document,
    database: o.database ?? "(default)",
    timeoutSeconds: o.timeoutSeconds ?? 60,
    maxAttempts: o.retry === false ? 1 : o.maxAttempts ?? 8,
    run: handler,
  };
}

export function onDocumentCreated<P extends Record<string, string> = Record<string, string>>(
  opts: string | DocumentOptions,
  handler: (event: CreatedEvent<P>) => unknown | Promise<unknown>
): DocumentTriggerDefinition {
  return docDef("created", opts, handler);
}

export function onDocumentUpdated<P extends Record<string, string> = Record<string, string>>(
  opts: string | DocumentOptions,
  handler: (event: UpdatedEvent<P>) => unknown | Promise<unknown>
): DocumentTriggerDefinition {
  return docDef("updated", opts, handler);
}

export function onDocumentDeleted<P extends Record<string, string> = Record<string, string>>(
  opts: string | DocumentOptions,
  handler: (event: DeletedEvent<P>) => unknown | Promise<unknown>
): DocumentTriggerDefinition {
  return docDef("deleted", opts, handler);
}

export function onDocumentWritten<P extends Record<string, string> = Record<string, string>>(
  opts: string | DocumentOptions,
  handler: (event: WrittenEvent<P>) => unknown | Promise<unknown>
): DocumentTriggerDefinition {
  return docDef("written", opts, handler);
}

export function onSchedule(opts: string | ScheduleOptions, handler: (event: ScheduledEvent) => unknown | Promise<unknown>): ScheduleDefinition {
  const o: ScheduleOptions = typeof opts === "string" ? { schedule: opts } : opts;
  return {
    __docstoreTrigger: "schedule",
    name: o.name,
    schedule: o.schedule,
    timeZone: o.timeZone ?? "UTC",
    timeoutSeconds: o.timeoutSeconds ?? 540,
    run: handler,
  };
}

/** v1 compat: `v1Document("users/{uid}").onCreate((snap, context) => ...)`. */
export function v1Document(document: string, options: Omit<DocumentOptions, "document"> = {}) {
  const ctx = (e: FirestoreEvent<any, any>) => ({
    params: e.params,
    eventId: e.id,
    timestamp: e.time,
    eventType: `providers/cloud.firestore/eventTypes/document.${e.type.split(".").pop()}`,
    resource: { name: `projects/${e.project}/databases/${e.database}/documents/${e.document}` },
  });
  const o = { ...options, document };
  return {
    onCreate: (fn: (snap: QueryDocumentSnapshot, context: ReturnType<typeof ctx>) => unknown) =>
      docDef("created", o, (e) => fn(e.data, ctx(e))),
    onDelete: (fn: (snap: QueryDocumentSnapshot, context: ReturnType<typeof ctx>) => unknown) =>
      docDef("deleted", o, (e) => fn(e.data, ctx(e))),
    onUpdate: (fn: (change: Change<QueryDocumentSnapshot>, context: ReturnType<typeof ctx>) => unknown) =>
      docDef("updated", o, (e) => fn(e.data, ctx(e))),
    onWrite: (fn: (change: Change<DocumentSnapshot>, context: ReturnType<typeof ctx>) => unknown) =>
      docDef("written", o, (e) => fn(e.data, ctx(e))),
  };
}

/** Collect definitions from a module's exports (`import * as fns from "./functions"`), naming each by its export. */
export function collectDefinitions(mod: Record<string, unknown>): TriggerDefinition[] {
  const out: TriggerDefinition[] = [];
  for (const [exportName, v] of Object.entries(mod)) {
    if (v && typeof v === "object" && "__docstoreTrigger" in v) {
      const d = v as TriggerDefinition;
      out.push({ ...d, name: d.name ?? exportName });
    }
  }
  return out;
}
