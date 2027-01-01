// Tables and the row trigger behind the trigger runner.
//
// Why a log table and not just the realtime feed: the realtime feed reads the CURRENT row of
// each changed document, so two quick writes to one document can coalesce into one event and
// the previous state is gone. Firestore triggers need every write with its before AND after
// state. So an AFTER row trigger on docstore_docs copies OLD/NEW into docstore_trigger_log,
// keyed by the write's docstore version, in the same transaction as the write.
//
// Ordering and "no lost events" reuse the realtime machinery unchanged: the realtime BEFORE
// trigger assigns the version under a shared advisory lock, and docstore_rt_horizon() gives
// the safe watermark (every version <= safe is either committed and visible or will never
// exist). The runner only reads log rows with version <= safe, so a lower version that
// commits late is never skipped. Wake-ups come from the realtime NOTIFY channel.
//
// Only collections someone has a trigger on are logged (docstore_trigger_collections), so
// unrelated writes cost one primary-key probe.

import type { Pool } from "pg";
import { installChangeFeed, LOCK_NAMESPACE } from "@cinderdb/realtime/changefeed";

export const TRIGGER_SQL = `
create table if not exists docstore_trigger_collections (
  coll_id   text collate "C" primary key,   -- last collection id of a pattern, or '*' for any
  added_at  timestamptz not null default now()
);

create table if not exists docstore_trigger_log (
  version          bigint primary key,      -- docstore version of the write (event id)
  path             text collate "C" not null,
  coll_id          text collate "C" not null,
  before_data      jsonb,                   -- null: the document did not exist before
  after_data       jsonb,                   -- null: the write deleted the document
  before_create_us bigint,
  before_update_us bigint,
  after_create_us  bigint,
  after_update_us  bigint,
  logged_at        timestamptz not null default now()
);
create index if not exists docstore_trigger_log_coll_idx on docstore_trigger_log (coll_id, version);

create table if not exists docstore_trigger_cursors (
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

create table if not exists docstore_trigger_dead_letters (
  id           bigserial primary key,
  handler      text not null,
  version      bigint not null,
  path         text not null,
  kind         text not null,
  attempts     int not null,
  error        text,
  event        jsonb,                         -- the log row, so it can be replayed
  created_at   timestamptz not null default now(),
  replayed_at  timestamptz
);
create index if not exists docstore_trigger_dead_letters_handler_idx on docstore_trigger_dead_letters (handler, created_at);
-- Replay on request (the console's replay action): a runner that has the handler re-delivers the event once, under
-- a short lease so a crash mid-delivery lets another runner take it, then records replayed_at or replay_error.
alter table docstore_trigger_dead_letters
  add column if not exists replay_requested_at timestamptz,
  add column if not exists replay_requested_by text,
  add column if not exists replay_lease_until  timestamptz,
  add column if not exists replay_attempted_at timestamptz,
  add column if not exists replay_error        text;
create index if not exists docstore_trigger_dead_letters_replay_idx on docstore_trigger_dead_letters (handler, version) where replay_requested_at is not null;

create table if not exists docstore_trigger_schedules (
  name         text primary key,
  last_slot    timestamptz,                   -- last schedule slot claimed (exactly one runner per slot)
  last_status  text,
  last_error   text,
  last_run_at  timestamptz,
  last_ms      int
);

create or replace function docstore_trigger_log_write() returns trigger
language plpgsql as $fn$
declare had boolean; has boolean;
begin
  -- A rewrite of the stored form only (@cinderdb/core upgrade.ts): not a change of the document.
  if current_setting('docstore.upgrading', true) = 'on' then return null; end if;
  if not exists (select 1 from docstore_trigger_collections where coll_id in (new.coll_id, '*')) then
    return null;
  end if;
  had := tg_op = 'UPDATE' and not old.deleted;
  has := not new.deleted;
  -- tombstone placeholders (transaction reads of missing docs) and delete-of-deleted are no-ops
  if not had and not has then return null; end if;
  -- metadata-only rewrites do not fire, as in Firestore
  if had and has and old.data = new.data then return null; end if;
  insert into docstore_trigger_log (version, path, coll_id, before_data, after_data,
                                    before_create_us, before_update_us, after_create_us, after_update_us)
  values (new.version, new.path, new.coll_id,
          case when had then old.data end,
          case when has then new.data end,
          case when had then (extract(epoch from old.create_time) * 1000000)::bigint end,
          case when had then (extract(epoch from old.update_time) * 1000000)::bigint end,
          case when has then (extract(epoch from new.create_time) * 1000000)::bigint end,
          case when has then (extract(epoch from new.update_time) * 1000000)::bigint end)
  on conflict (version) do nothing;
  return null;
end $fn$;

drop trigger if exists docstore_trigger_log on docstore_docs;
create trigger docstore_trigger_log after insert or update on docstore_docs
  for each row execute function docstore_trigger_log_write();
`;

/** Installs the realtime feed (version trigger, NOTIFY, horizon) and the trigger tables. Idempotent. */
export async function installTriggerSchema(pool: Pool): Promise<void> {
  await installChangeFeed(pool);
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`select pg_advisory_xact_lock(${LOCK_NAMESPACE}, -2)`);
    await c.query(TRIGGER_SQL);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
