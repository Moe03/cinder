// Auth triggers: v1 `auth.user().onCreate/onDelete` (outbox events auth.user.created / auth.user.deleted) and
// the blocking functions beforeUserCreated / beforeUserSignedIn (v2) and `auth.user().beforeCreate/beforeSignIn`
// (v1), which the auth server calls through the host's blocking endpoint before it creates or signs in a user.

import { onCinderEvent, type CinderEvent, type EventTriggerDefinition } from "@cinderdb/triggers/event-runner";
import { EVENT_KINDS, type AuthUserEventData, type BlockingEventName, type BlockingHookRequest, type BlockingHookResponse } from "@cinderdb/triggers/events";
import { projectId, type BlockingFunctionDefinition } from "./definitions";
import { HttpsError } from "./errors";

/** firebase-admin UserRecord shaped object (with toJSON) rebuilt from an event payload. */
export interface AuthUserRecord {
  uid: string;
  email?: string;
  emailVerified: boolean;
  displayName?: string;
  photoURL?: string;
  phoneNumber?: string;
  disabled: boolean;
  metadata: { creationTime: string; lastSignInTime: string; lastRefreshTime?: string | null; toJSON(): object };
  providerData: Array<{ uid: string; providerId: string; email?: string; displayName?: string; photoURL?: string; phoneNumber?: string; toJSON(): object }>;
  customClaims?: Record<string, unknown>;
  tokensValidAfterTime?: string;
  tenantId?: string | null;
  passwordHash?: string;
  passwordSalt?: string;
  multiFactor?: unknown;
  toJSON(): object;
}

function withJSON<T extends object>(o: T): T & { toJSON(): object } {
  const plain = JSON.parse(JSON.stringify(o));
  Object.defineProperty(o, "toJSON", { value: () => plain, enumerable: false });
  return o as T & { toJSON(): object };
}

export function userRecordFrom(d: AuthUserEventData): AuthUserRecord {
  const md = d.metadata ?? {};
  const rec: Record<string, unknown> = {
    uid: d.uid,
    email: d.email ?? undefined,
    emailVerified: !!d.emailVerified,
    displayName: d.displayName ?? undefined,
    photoURL: d.photoURL ?? undefined,
    phoneNumber: d.phoneNumber ?? undefined,
    disabled: !!d.disabled,
    metadata: withJSON({ creationTime: md.creationTime ?? "", lastSignInTime: md.lastSignInTime ?? "", lastRefreshTime: md.lastRefreshTime ?? null }),
    providerData: (d.providerData ?? []).map((p) => withJSON({ ...p })),
    customClaims: d.customClaims ?? undefined,
    tokensValidAfterTime: d.tokensValidAfterTime ?? undefined,
    tenantId: d.tenantId ?? null,
  };
  for (const k of ["passwordHash", "passwordSalt", "multiFactor"]) if (d[k] !== undefined) rec[k] = d[k];
  for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
  return withJSON(rec) as unknown as AuthUserRecord;
}

/** v1 EventContext. */
export interface EventContext {
  eventId: string;
  timestamp: string;
  eventType: string;
  resource: { service: string; name: string; type?: string };
  params: Record<string, string>;
  auth?: { uid: string; token: Record<string, unknown> };
  authType?: string;
}

const V1_USER_EVENT: Record<string, string> = {
  [EVENT_KINDS.authUserCreated]: "providers/firebase.auth/eventTypes/user.create",
  [EVENT_KINDS.authUserDeleted]: "providers/firebase.auth/eventTypes/user.delete",
};

function userContext(e: CinderEvent): EventContext {
  return {
    eventId: e.id,
    timestamp: e.time,
    eventType: V1_USER_EVENT[e.kind] ?? e.kind,
    resource: { service: "firebaseauth.googleapis.com", name: `projects/${projectId()}` },
    params: {},
  };
}

export function v1UserEvent(
  kind: typeof EVENT_KINDS.authUserCreated | typeof EVENT_KINDS.authUserDeleted,
  opts: { timeoutSeconds?: number; maxAttempts?: number; retry?: boolean },
  handler: (user: AuthUserRecord, context: EventContext) => unknown
): EventTriggerDefinition {
  return onCinderEvent({ kinds: kind, timeoutSeconds: opts.timeoutSeconds, maxAttempts: opts.maxAttempts, retry: opts.retry }, (e) =>
    handler(userRecordFrom(e.data as AuthUserEventData), userContext(e))
  );
}

// ---------------- blocking ----------------

/** v2 AuthBlockingEvent (and the v1 AuthEventContext fields). */
export interface AuthBlockingEvent {
  data: AuthUserRecord;
  locale?: string;
  ipAddress: string;
  userAgent: string;
  eventId: string;
  eventType: string;
  authType: "USER";
  resource: { service: string; name: string };
  timestamp: string;
  additionalUserInfo?: BlockingHookRequest["additionalUserInfo"];
  credential?: BlockingHookRequest["credential"];
  params: Record<string, string>;
}

export type BeforeCreateResponse = Omit<BlockingHookResponse, "sessionClaims">;
export type BeforeSignInResponse = BlockingHookResponse;

const RESERVED_CLAIMS = new Set(["acr", "amr", "at_hash", "aud", "auth_time", "azp", "cnf", "c_hash", "exp", "iat", "iss", "jti", "nbf", "nonce", "firebase"]);
const ALLOWED = ["displayName", "photoURL", "emailVerified", "disabled", "customClaims", "sessionClaims"] as const;

/** Firebase's checks on what a blocking function returns (firebase-functions validateAuthResponse). */
export function validateBlockingResponse(event: BlockingEventName, resp: unknown): BlockingHookResponse | null {
  if (resp === undefined || resp === null) return null;
  if (typeof resp !== "object") throw new HttpsError("internal", "the blocking function returned something that is not an object");
  const r = resp as Record<string, unknown>;
  if (event === "beforeCreate" && r.sessionClaims !== undefined) {
    throw new HttpsError("invalid-argument", "The sessionClaims claims are unsupported for beforeCreate events.");
  }
  for (const key of ["customClaims", "sessionClaims"] as const) {
    const c = r[key];
    if (c === undefined) continue;
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new HttpsError("invalid-argument", `${key} must be an object`);
    const bad = Object.keys(c).filter((k) => RESERVED_CLAIMS.has(k));
    if (bad.length) throw new HttpsError("invalid-argument", `The ${key} claims "${bad.join(",")}" are reserved and cannot be specified.`);
  }
  const size = JSON.stringify({ ...((r.customClaims as object) ?? {}), ...((r.sessionClaims as object) ?? {}) }).length;
  if (size > 1000) throw new HttpsError("invalid-argument", "The customClaims and sessionClaims payloads should not exceed 1000 characters combined.");
  const out: BlockingHookResponse = {};
  for (const k of ALLOWED) if (r[k] !== undefined) (out as any)[k] = r[k];
  return Object.keys(out).length ? out : null;
}

export function blockingEvent(event: BlockingEventName, req: BlockingHookRequest): AuthBlockingEvent {
  return {
    data: userRecordFrom(req.user),
    locale: req.locale,
    ipAddress: req.ipAddress ?? "",
    userAgent: req.userAgent ?? "",
    eventId: req.eventId ?? crypto.randomUUID(),
    eventType: `providers/cloud.auth/eventTypes/user.${event}:${req.providerId}`,
    authType: "USER",
    resource: { service: "identitytoolkit.googleapis.com", name: `projects/${projectId()}` },
    timestamp: new Date().toUTCString(),
    additionalUserInfo: req.additionalUserInfo,
    credential: req.credential,
    params: {},
  };
}

export function makeBlocking(
  event: BlockingEventName,
  opts: { timeoutSeconds?: number },
  run: (ev: AuthBlockingEvent) => unknown
): BlockingFunctionDefinition {
  return {
    __docstoreTrigger: "blocking",
    event,
    timeoutSeconds: opts.timeoutSeconds ?? 7,
    async run(req) {
      const resp = await run(blockingEvent(event, req));
      return validateBlockingResponse(event, resp);
    },
  };
}
