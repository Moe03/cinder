/**
 * Auth events and blocking functions, on the contract of `@cinderdb/triggers/events` (docs/functions.md).
 *
 * Events: `auth.user.created` and `auth.user.deleted`, one per user, subject the uid, data the firebase-admin
 * `UserRecord.toJSON()` (for deleted: the record as it was before the delete). By default they are written with
 * `publishEvent` into the `cinder_events` outbox of the auth database (a no-op until `installEventsSchema` ran there
 * and a handler consumes the kind). `onEvent` replaces the sink; `onEvent: null` turns events off.
 *
 * `client` is the transaction the change runs in (admin createUser, deleteUser, deleteUsers, importUsers, and
 * deleteUser from the browser), so the outbox row commits or rolls back with the change. A sign-up through the auth
 * server is written by Better Auth in its own transaction; its event is published right after that commit, retried
 * a few times, and logged if it still fails (a crash in between loses that one event).
 *
 * Blocking functions (Firebase beforeUserCreated / beforeUserSignedIn): `blockingHooks` is the `BlockingHooks`
 * interface of `@cinderdb/triggers/events`, either a functions host in the same process (`host.blockingHooks`) or
 * the HTTP client `createBlockingHookClient({ url, secret })`, which the server builds from env CINDER_FUNCTIONS_URL
 * and CINDER_FUNCTIONS_HOOK_SECRET. `beforeCreate` runs before any sign-up path of the auth server writes the user
 * (not admin createUser, as in Firebase), `beforeSignIn` before every new session. Any rejection refuses the
 * operation (fail closed); the client gets auth/internal-error with the hook's message.
 */
import type { PoolClient } from "pg";
import { publishEvent, type Queryable } from "@cinderdb/triggers/events";

export {
  BlockingHookError,
  createBlockingHookClient,
  type AuthUserEventData,
  type BlockingHookRequest,
  type BlockingHookResponse,
  type BlockingHooks,
} from "@cinderdb/triggers/events";

export type AuthEventKind = "auth.user.created" | "auth.user.deleted";

export interface AuthEvent {
  kind: AuthEventKind;
  /** The uid. */
  subject: string;
  /** The user record as firebase-admin's UserRecord JSON. */
  data: Record<string, unknown>;
}

/** Receives auth events. Throwing inside a transaction (`client` set) rolls the change back. */
export type AuthEventSink = (event: AuthEvent, client?: PoolClient) => void | Promise<void>;

/** The default sink: the `cinder_events` outbox of `db`, inside the change's transaction when there is one. */
export function outboxEventSink(db: Queryable): AuthEventSink {
  return async (event, client) => {
    await publishEvent(client ?? db, event.kind, event.subject, event.data);
  };
}

/** Calls the sink outside a transaction: three tries, then a log line instead of an error. */
export async function sendEventSafely(sink: AuthEventSink | null | undefined, event: AuthEvent): Promise<void> {
  if (!sink) return;
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 100 * 4 ** attempt));
    try {
      await sink(event);
      return;
    } catch (e) {
      last = e;
    }
  }
  console.warn(`[cinder/auth] ${event.kind} event for a user could not be delivered:`, (last as Error)?.message ?? last);
}
