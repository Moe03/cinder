// functions.auth (v1): user().onCreate / onDelete (outbox events) and user().beforeCreate / beforeSignIn (blocking).

import { EVENT_KINDS } from "@cinderdb/triggers/events";
import { makeBlocking, v1UserEvent, type AuthBlockingEvent, type AuthUserRecord, type EventContext } from "../auth-triggers";
import type { BeforeCreateResponse, BeforeSignInResponse } from "../auth-triggers";
import type { BuilderOptions } from "./options";

export { HttpsError } from "../errors";
export type { AuthUserRecord as UserRecord } from "../auth-triggers";

/** v1 AuthEventContext: EventContext plus the blocking request details. */
export interface AuthEventContext extends EventContext {
  locale?: string;
  ipAddress: string;
  userAgent: string;
  additionalUserInfo?: AuthBlockingEvent["additionalUserInfo"];
  credential?: AuthBlockingEvent["credential"];
}

function authContext(e: AuthBlockingEvent): AuthEventContext {
  return {
    eventId: e.eventId,
    timestamp: e.timestamp,
    eventType: e.eventType,
    authType: e.authType,
    resource: e.resource,
    params: {},
    locale: e.locale,
    ipAddress: e.ipAddress,
    userAgent: e.userAgent,
    additionalUserInfo: e.additionalUserInfo,
    credential: e.credential,
  };
}

export function _auth(o: BuilderOptions) {
  const ev = { timeoutSeconds: o.timeoutSeconds };
  return {
    user: (_options?: { blockingOptions?: Record<string, boolean> }) => ({
      onCreate: (handler: (user: AuthUserRecord, context: EventContext) => unknown) => v1UserEvent(EVENT_KINDS.authUserCreated, ev, handler),
      onDelete: (handler: (user: AuthUserRecord, context: EventContext) => unknown) => v1UserEvent(EVENT_KINDS.authUserDeleted, ev, handler),
      beforeCreate: (handler: (user: AuthUserRecord, context: AuthEventContext) => BeforeCreateResponse | void | Promise<BeforeCreateResponse | void>) =>
        makeBlocking("beforeCreate", { timeoutSeconds: o.timeoutSeconds }, (e) => handler(e.data, authContext(e))),
      beforeSignIn: (handler: (user: AuthUserRecord, context: AuthEventContext) => BeforeSignInResponse | void | Promise<BeforeSignInResponse | void>) =>
        makeBlocking("beforeSignIn", { timeoutSeconds: o.timeoutSeconds }, (e) => handler(e.data, authContext(e))),
    }),
  };
}

const d = _auth({});
export const user = d.user;
