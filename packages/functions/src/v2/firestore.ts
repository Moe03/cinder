// firebase-functions/v2/firestore for cinder: document triggers off the Postgres change feed (@cinderdb/triggers).
//
// The *WithAuthContext variants deliver the same events with `authType: "unknown"` and no `authId`: the change
// feed does not record who made a write. "unknown" is one of the values Firebase itself documents.

import {
  onDocumentCreated,
  onDocumentDeleted,
  onDocumentUpdated,
  onDocumentWritten,
  type CreatedEvent,
  type DeletedEvent,
  type DocumentOptions,
  type DocumentTriggerDefinition,
  type UpdatedEvent,
  type WrittenEvent,
} from "@cinderdb/triggers";

export {
  Change,
  onDocumentCreated,
  onDocumentDeleted,
  onDocumentUpdated,
  onDocumentWritten,
  type CreatedEvent,
  type DeletedEvent,
  type DocumentOptions,
  type FirestoreEvent,
  type UpdatedEvent,
  type WrittenEvent,
} from "@cinderdb/triggers";
export type { DocumentSnapshot, QueryDocumentSnapshot } from "@cinderdb/admin";

export type AuthType = "app_user" | "admin" | "unauthenticated" | "unknown";
export type WithAuthContext<E> = E & { authType: AuthType; authId?: string };
type P = Record<string, string>;

const withAuth = <E extends object>(e: E): WithAuthContext<E> => ({ ...e, authType: "unknown" as const, authId: undefined });

export const onDocumentCreatedWithAuthContext = <T extends P = P>(opts: string | DocumentOptions, h: (e: WithAuthContext<CreatedEvent<T>>) => unknown): DocumentTriggerDefinition =>
  onDocumentCreated<T>(opts, (e) => h(withAuth(e)));
export const onDocumentUpdatedWithAuthContext = <T extends P = P>(opts: string | DocumentOptions, h: (e: WithAuthContext<UpdatedEvent<T>>) => unknown): DocumentTriggerDefinition =>
  onDocumentUpdated<T>(opts, (e) => h(withAuth(e)));
export const onDocumentDeletedWithAuthContext = <T extends P = P>(opts: string | DocumentOptions, h: (e: WithAuthContext<DeletedEvent<T>>) => unknown): DocumentTriggerDefinition =>
  onDocumentDeleted<T>(opts, (e) => h(withAuth(e)));
export const onDocumentWrittenWithAuthContext = <T extends P = P>(opts: string | DocumentOptions, h: (e: WithAuthContext<WrittenEvent<T>>) => unknown): DocumentTriggerDefinition =>
  onDocumentWritten<T>(opts, (e) => h(withAuth(e)));
