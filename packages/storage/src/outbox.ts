/**
 * Storage events into the shared `cinder_events` outbox (contract A), where the functions host picks them up and
 * runs `onObjectFinalized`, `onObjectDeleted` and `onObjectMetadataUpdated` triggers.
 *
 *   import pg from "pg";
 *   import { outboxEventSink } from "@cinderdb/storage/outbox";
 *
 *   const events = new pg.Pool({ connectionString: process.env.CINDER_EVENTS_DATABASE_URL });
 *   createStorage({ adapter, onEvent: outboxEventSink(events) });
 *
 * The pool must reach the database the functions host reads events from (its CINDER_EVENTS_DATABASE_URL). The
 * outbox schema is installed by the host (or `installEventsSchema` from `@cinderdb/triggers/events` in a migrate
 * step); until then, and for kinds no trigger consumes, publishing is a no-op.
 *
 * Objects do not live in Postgres, so an event cannot commit in the same transaction as its write: it is published
 * right after the object write succeeds, retried, and if it still cannot be recorded the Storage call rejects with
 * `eventNotRecorded: true` (the object is written; the caller decides whether to retry the call).
 *
 * Needs the optional peer dependency `@cinderdb/triggers`.
 */
import { publishEvent, type Queryable } from "@cinderdb/triggers/events";
import type { StorageEventSink } from "./events.js";

export type { Queryable };

/** A StorageOptions.onEvent sink writing to the cinder_events outbox through `client` (a pg Pool, Client or PoolClient). */
export function outboxEventSink(client: Queryable): StorageEventSink {
  return async (event) => {
    await publishEvent(client, event.kind, event.subject, event.data);
  };
}
