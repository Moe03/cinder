// The cinder_events outbox (shared contract A in the build plan) and the blocking-hook wire contract.
//
// Writers (the auth server, the storage server) call `publishEvent(client, kind, subject, data)` with the same
// pg client they use for the write, ideally inside the write's own transaction, so the event commits exactly
// when the write does. The functions host (EventRunner, event-runner.ts) delivers each event at least once,
// in id order, to every handler registered for its kind. docs/functions.md is the reference for both sides.
//
// Table (the contract): cinder_events(id bigserial, kind text, subject text, data jsonb, created_at timestamptz).
//
// Ordering without lost events: a bigserial id is taken at insert time but becomes visible at commit, so id 5
// can become visible after id 6. A reader that moved its cursor to 6 would skip 5 forever. The table therefore
// uses the same exact "safe watermark" as the docstore change feed (realtime/changefeed.ts header): a BEFORE
// INSERT trigger takes a transaction-scoped shared advisory lock keyed by the sequence head before it assigns
// the id, and cinder_events_horizon() returns the highest id below every in-flight lock. Every id <= safe is
// either committed and visible or will never exist, so a cursor can move to safe without skipping anything.
//
// Only kinds someone consumes are stored: a handler registers its kinds in cinder_event_kinds when its runner
// starts, and its cursor starts at the safe head (like deploying a new Cloud Function, it does not see older
// events). publishEvent inserts nothing for a kind no handler has ever registered, and does nothing at all on
// a database where the outbox was never installed, so writers can always call it.

/** Anything with pg's `query(text, values)`: a Pool, a PoolClient or a Client. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** Event kinds with a defined payload. Other kinds are allowed (dotted, lower case). */
export const EVENT_KINDS = {
  authUserCreated: "auth.user.created",
  authUserDeleted: "auth.user.deleted",
  storageObjectFinalized: "storage.object.finalized",
  storageObjectDeleted: "storage.object.deleted",
  storageObjectMetadataUpdated: "storage.object.metadataUpdated",
} as const;

export type KnownEventKind = (typeof EVENT_KINDS)[keyof typeof EVENT_KINDS];

/**
 * Payload of auth.user.created / auth.user.deleted: firebase-admin's `UserRecord.toJSON()` shape
 * (what `@cinderdb/auth/admin` getUser(uid).toJSON() returns). For deleted, the record as it was before the delete.
 * Subject: the uid.
 */
export interface AuthUserEventData {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  photoURL?: string;
  phoneNumber?: string;
  disabled?: boolean;
  metadata?: { creationTime?: string | null; lastSignInTime?: string | null; lastRefreshTime?: string | null };
  providerData?: Array<{ uid: string; providerId: string; email?: string; displayName?: string; photoURL?: string; phoneNumber?: string }>;
  customClaims?: Record<string, unknown>;
  tokensValidAfterTime?: string;
  tenantId?: string | null;
  [k: string]: unknown;
}

/**
 * Payload of storage.object.*: the Cloud Storage object resource (what `@cinderdb/storage` File.getMetadata()
 * returns): at least `bucket` and `name`; `size` is a decimal string, times are ISO 8601.
 * Subject: `${bucket}/${name}`.
 */
export interface StorageObjectEventData {
  bucket: string;
  name: string;
  size?: string;
  contentType?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  cacheControl?: string;
  md5Hash?: string;
  crc32c?: string;
  etag?: string;
  generation?: string;
  metageneration?: string;
  timeCreated?: string;
  updated?: string;
  timeDeleted?: string;
  storageClass?: string;
  metadata?: Record<string, string>;
  [k: string]: unknown;
}

/** Advisory lock namespace of the outbox watermark (first int4 key). "CEVT" in ASCII. */
export const EVENTS_LOCK_NAMESPACE = 0x43455654;
/** NOTIFY channel; the payload is the event kind (a hint only, the runner also polls). */
export const EVENTS_CHANNEL = "cinder_events";
const NOTIFY_KEY = (BigInt(EVENTS_LOCK_NAMESPACE) * 4294967296n + 0x4e54n).toString();

export const EVENTS_SQL = `
create table if not exists cinder_events (
  id          bigserial primary key,
  kind        text not null,
  subject     text not null,
  data        jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists cinder_events_kind_idx on cinder_events (kind, id);
create index if not exists cinder_events_created_idx on cinder_events (created_at);

do $$
begin
  if (select cache_size from pg_sequences where sequencename = 'cinder_events_id_seq' and schemaname = current_schema()) <> 1 then
    raise exception 'cinder_events_id_seq must have CACHE 1 for ordered delivery';
  end if;
end $$;

create table if not exists cinder_event_kinds (
  kind      text primary key,
  added_at  timestamptz not null default now()
);

create table if not exists cinder_event_cursors (
  handler          text primary key,
  position         bigint not null,         -- every event <= position is done (delivered or dead-lettered)
  attempts         int not null default 0,  -- failed deliveries of the event right after position
  next_attempt_at  timestamptz,
  last_error       text,
  lease_owner      text,
  lease_until      timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table if not exists cinder_event_dead_letters (
  id           bigserial primary key,
  handler      text not null,
  event_id     bigint not null,
  kind         text not null,
  subject      text not null,
  attempts     int not null,
  error        text,
  event        jsonb,
  created_at   timestamptz not null default now(),
  replayed_at  timestamptz
);
create index if not exists cinder_event_dead_letters_handler_idx on cinder_event_dead_letters (handler, created_at);
-- Replay on request (the console's replay action), as for docstore_trigger_dead_letters (schema.ts).
alter table cinder_event_dead_letters
  add column if not exists replay_requested_at timestamptz,
  add column if not exists replay_requested_by text,
  add column if not exists replay_lease_until  timestamptz,
  add column if not exists replay_attempted_at timestamptz,
  add column if not exists replay_error        text;
create index if not exists cinder_event_dead_letters_replay_idx on cinder_event_dead_letters (handler, event_id) where replay_requested_at is not null;

create or replace function cinder_events_before_insert() returns trigger
language plpgsql as $fn$
declare lv bigint; k bigint;
begin
  if coalesce(current_setting('cinder.events_locked', true), '') <> 'on' then
    select last_value into lv from cinder_events_id_seq;
    k := lv % 4294967296;
    if k >= 2147483648 then k := k - 4294967296; end if;
    perform pg_advisory_xact_lock_shared(${EVENTS_LOCK_NAMESPACE}, k::int4);
    perform set_config('cinder.events_locked', 'on', true);
  end if;
  -- The column default ran before the lock was taken; take a fresh id above the locked key.
  new.id := nextval('cinder_events_id_seq');
  return new;
end $fn$;

create or replace function cinder_events_notify() returns trigger
language plpgsql as $fn$
begin
  if pg_try_advisory_xact_lock(${NOTIFY_KEY}::bigint) then
    perform pg_notify('${EVENTS_CHANNEL}', new.kind);
  end if;
  return null;
end $fn$;

do $$
begin
  if not exists (select 1 from pg_trigger where tgrelid = to_regclass('cinder_events') and tgname = 'cinder_events_id') then
    create trigger cinder_events_id before insert on cinder_events for each row execute function cinder_events_before_insert();
  end if;
  if not exists (select 1 from pg_trigger where tgrelid = to_regclass('cinder_events') and tgname = 'cinder_events_notify') then
    create trigger cinder_events_notify after insert on cinder_events for each row execute function cinder_events_notify();
  end if;
end $$;

create or replace function cinder_events_horizon(out head bigint, out safe bigint)
language plpgsql volatile as $fn$
declare called boolean; min_key bigint;
begin
  select last_value, is_called into head, called from cinder_events_id_seq;
  if not called then head := head - 1; end if;
  select min(head - (((head - objid::bigint) % 4294967296) + 4294967296) % 4294967296)
    into min_key
    from pg_locks
   where locktype = 'advisory' and classid = ${EVENTS_LOCK_NAMESPACE} and objsubid = 2
     and database = (select oid from pg_database where datname = current_database());
  safe := head;
  if min_key is not null and min_key - 1 < head then safe := min_key - 1; end if;
end $fn$;
`;

/** Creates the outbox tables, triggers and functions. Idempotent and safe to run from several processes at once. */
export async function installEventsSchema(pool: { connect(): Promise<Queryable & { release(): void }> }): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`select pg_advisory_xact_lock(${EVENTS_LOCK_NAMESPACE}, -1)`);
    await c.query(EVENTS_SQL);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const KIND_RE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/;
const installed = new WeakSet<object>();

/**
 * Appends one event to the outbox. Returns the event id, or null when nothing was stored (no handler consumes
 * this kind, or the outbox was never installed on this database). Pass the client of the write's own transaction
 * so the event commits with it; a rollback then drops the event too.
 */
export async function publishEvent(client: Queryable, kind: string, subject: string, data: unknown): Promise<string | null> {
  if (typeof kind !== "string" || !KIND_RE.test(kind)) throw new Error(`publishEvent: bad event kind ${JSON.stringify(kind)}`);
  if (typeof subject !== "string" || !subject) throw new Error("publishEvent: subject must be a non-empty string");
  if (!installed.has(client)) {
    const r = await client.query(`select to_regclass('cinder_event_kinds') is not null and to_regclass('cinder_events') is not null as ok`);
    if (!r.rows[0]?.ok) return null;
    installed.add(client);
  }
  const r = await client.query(
    `insert into cinder_events (kind, subject, data)
     select $1, $2, $3::jsonb where exists (select 1 from cinder_event_kinds where kind = $1)
     returning id`,
    [kind, subject, JSON.stringify(data ?? {})]
  );
  return r.rows.length ? String(r.rows[0].id) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Blocking hooks (beforeUserCreated / beforeUserSignedIn): the auth server asks the functions host before it
// creates a user or finishes a sign-in, and must refuse the operation when the hook throws or cannot be reached.
// ---------------------------------------------------------------------------------------------------------------

export type BlockingEventName = "beforeCreate" | "beforeSignIn";

export interface BlockingHookRequest {
  /** The user as it will be created, or as it is signing in (AuthUserEventData shape). */
  user: AuthUserEventData;
  /** Firebase provider id of the method used: "password", "google.com", "emailLink", "custom", "anonymous", ... */
  providerId: string;
  ipAddress?: string;
  userAgent?: string;
  locale?: string;
  additionalUserInfo?: { providerId: string; profile?: Record<string, unknown>; username?: string; isNewUser: boolean };
  credential?: {
    providerId: string;
    signInMethod: string;
    claims?: Record<string, unknown>;
    idToken?: string;
    accessToken?: string;
    refreshToken?: string;
    expirationTime?: string;
    secret?: string;
  };
  /** Optional stable id; the host generates one when missing. */
  eventId?: string;
}

/** Changes a hook may ask for. beforeCreate: everything but sessionClaims. beforeSignIn: all of them. */
export interface BlockingHookResponse {
  displayName?: string;
  photoURL?: string;
  emailVerified?: boolean;
  disabled?: boolean;
  customClaims?: Record<string, unknown>;
  sessionClaims?: Record<string, unknown>;
}

/** The functions host side, also what an in-process host exposes (host.blockingHooks). */
export interface BlockingHooks {
  /** Resolves with the changes to apply (null: none); rejects with BlockingHookError to refuse. */
  beforeCreate?(req: BlockingHookRequest): Promise<BlockingHookResponse | null>;
  beforeSignIn?(req: BlockingHookRequest): Promise<BlockingHookResponse | null>;
}

/**
 * A hook refused the operation, or could not be asked. `code` is a callable error code ("permission-denied",
 * "invalid-argument", "unavailable", ...), `status` its canonical name. The auth server answers the client with
 * Firebase's `auth/internal-error` plus this message, as Identity Platform does for a blocking function error.
 */
export class BlockingHookError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = "BlockingHookError";
  }
  get status(): string {
    return this.code.replace(/-/g, "_").toUpperCase();
  }
}

export interface BlockingHookClientConfig {
  /** Base URL of the functions host, e.g. "http://functions:8080". Env CINDER_FUNCTIONS_URL. */
  url: string;
  /** Shared secret, the host's CINDER_FUNCTIONS_HOOK_SECRET. */
  secret: string;
  /** Per call. Default 7000 ms (Identity Platform's limit). */
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Which hooks the host serves. Default: both. A hook not listed resolves null without a request. */
  events?: BlockingEventName[];
}

/**
 * HTTP client for the host's blocking endpoint: POST {url}/__cinder/blocking/{event}, Authorization: Bearer {secret},
 * body {"data": BlockingHookRequest}; 200 {"result": BlockingHookResponse | null}, or an error status with
 * {"error": {"status", "message", "details"}} (the callable protocol). A 404 means no hook is defined for that event,
 * so it resolves null. Network errors and timeouts reject with code "unavailable" / "deadline-exceeded", so the
 * auth server fails closed, as Firebase does.
 */
export function createBlockingHookClient(cfg: BlockingHookClientConfig): Required<BlockingHooks> {
  if (!cfg.url) throw new Error("createBlockingHookClient: url is required");
  if (!cfg.secret) throw new Error("createBlockingHookClient: secret is required");
  const f = cfg.fetch ?? fetch;
  const base = cfg.url.replace(/\/+$/, "");
  const enabled = new Set<BlockingEventName>(cfg.events ?? ["beforeCreate", "beforeSignIn"]);
  const call = async (event: BlockingEventName, req: BlockingHookRequest): Promise<BlockingHookResponse | null> => {
    if (!enabled.has(event)) return null;
    let res: Response;
    try {
      res = await f(`${base}/__cinder/blocking/${event}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.secret}` },
        body: JSON.stringify({ data: req }),
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 7000),
      });
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
      throw new BlockingHookError(timedOut ? "deadline-exceeded" : "unavailable", `blocking function ${event} could not be reached: ${(e as Error)?.message ?? e}`);
    }
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (res.status === 404 && body?.error?.status === "NOT_FOUND") return null;
    if (res.ok && body && "result" in body) return (body.result ?? null) as BlockingHookResponse | null;
    const err = body?.error;
    const code = typeof err?.status === "string" ? err.status.toLowerCase().replace(/_/g, "-") : res.ok ? "internal" : "internal";
    throw new BlockingHookError(code, typeof err?.message === "string" ? err.message : `blocking function ${event} failed with HTTP ${res.status}`, err?.details);
  };
  return { beforeCreate: (r) => call("beforeCreate", r), beforeSignIn: (r) => call("beforeSignIn", r) };
}
