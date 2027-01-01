// Tables of the live copy, in the target's schema next to docstore_docs (the pool's search_path starts there).
// cdc_ledger is the origin ledger shared with @cinderdb/backfill (ORIGIN_LEDGER_SQL); everything else is ours.

import type pg from "pg";
import { ORIGIN_LEDGER_SQL } from "@cinderdb/backfill/pg-util";

export const CDC_SCHEMA_SQL = ORIGIN_LEDGER_SQL + `
-- Write authority, one row. Absent or 'firestore': Firestore is the source of truth (mirror phase).
-- 'postgres': set at the cutover write freeze. cutover_version is docstore_version_seq at that moment; a row
-- with version > cutover_version that CDC did not write belongs to the Postgres side and CDC never overwrites it.
create table if not exists cdc_authority (
  id              boolean primary key default true check (id),
  authority       text not null check (authority in ('firestore', 'postgres')),
  cutover_version bigint,
  set_at          timestamptz not null default now(),
  note            text
);

-- Late Firestore writes refused because the Postgres side owns the row. Kept for review; never applied automatically.
create table if not exists cdc_conflicts (
  id              bigserial primary key,
  at              timestamptz not null default now(),
  path            text collate "C" not null,
  event_id        text not null,
  src_us          bigint not null,
  deleted         boolean not null,
  create_us       bigint,
  data            jsonb,
  row_version     bigint,
  row_deleted     boolean,
  row_update_time timestamptz,
  resolved_at     timestamptz,
  unique (path, event_id)
);

-- Rows the Postgres side wrote that a CDC write replaced (before the fence Firestore wins), kept as they were so
-- nothing the Postgres side wrote is lost. One copy per (path, row version). Never pruned automatically.
create table if not exists cdc_overwritten (
  path         text collate "C" not null,
  row_version  bigint not null,
  deleted      boolean not null,
  data         jsonb not null,
  create_time  timestamptz,
  update_time  timestamptz,
  event_id     text,
  at           timestamptz not null default now(),
  primary key (path, row_version)
);

-- Paths (and their subtrees) the live copy never writes: rows your app owns on Postgres (rules.ts Exclusions).
create table if not exists cdc_protected_paths (
  path        text collate "C" primary key,
  note        text,
  added_at    timestamptz not null default now()
);

create table if not exists cdc_held (
  path        text collate "C" primary key,   -- events under "pending" (hold) rules, newest per path
  rule        text not null,
  src_us      bigint not null,
  deleted     boolean not null,
  create_us   bigint,
  data        jsonb,
  held_at     timestamptz not null default now()
);

create table if not exists cdc_dead_letters (
  id          bigserial primary key,
  event_id    text,
  path        text collate "C",
  reason      text not null,
  attributes  jsonb,
  raw         bytea,
  at          timestamptz not null default now()
);

-- per-minute counters by event (source) minute, for lag and the completeness check
create table if not exists cdc_minute_stats (
  minute        timestamptz primary key,
  received      bigint not null default 0,   -- distinct events decoded (first delivery of an event id counts once per batch)
  upserts       bigint not null default 0,
  deletes       bigint not null default 0,
  applied       bigint not null default 0,
  stale         bigint not null default 0,   -- older or equal to the ledger: no-op
  skipped       bigint not null default 0,   -- drop rules, exclusions, other databases
  held          bigint not null default 0,
  dead          bigint not null default 0,
  conflict      bigint not null default 0,   -- refused: the Postgres side owns the row (after the cutover fence)
  lag_ms_max    bigint not null default 0,
  lag_ms_sum    bigint not null default 0
);
alter table cdc_minute_stats add column if not exists conflict bigint not null default 0;

-- Every received event, by id: the path-level completeness log (paths and ids only, never document data).
-- Written in observe and apply. Lets a Firestore-side list of written paths (audit log, collection sweep) be
-- diffed against what Eventarc delivered. Pruned after the target's receivedRetentionHours (default 72).
create table if not exists cdc_received_events (
  event_id     text collate "C" primary key,
  path         text collate "C" not null,
  kind         text not null,           -- upsert | delete | undecodable
  src_us       bigint,                  -- Firestore time (update_time, or the delete commit time)
  outcome      text,                    -- applied | stale | skipped | held | dead | conflict (would-be in observe)
  mode         text not null,
  received_at  timestamptz not null default now()
);
create index if not exists cdc_received_events_src_idx on cdc_received_events (src_us);
create index if not exists cdc_received_events_path_idx on cdc_received_events (path);

create table if not exists cdc_completeness (
  minute        timestamptz primary key,
  firestore     bigint not null,       -- write_ops CREATE + UPDATE of the target database: the alert basis
  received      bigint not null,       -- received upsert events (distinct ids, cdc_received_events)
  checked_at    timestamptz not null default now()
);
-- information only: delete_ops counts no-op deletes of missing documents, which emit no event
alter table cdc_completeness add column if not exists fs_deletes bigint not null default 0;
alter table cdc_completeness add column if not exists recv_deletes bigint not null default 0;

-- Existence check (existcheck.ts): watched docstore paths re-checked in Firestore to catch undelivered deletes.
create table if not exists cdc_exist_watch (
  path          text collate "C" primary key,
  coll          text not null,
  added_us      bigint not null,
  last_seen_us  bigint,               -- last time the document existed in Firestore (null: gone at first check)
  checks        int not null default 0,
  status        text not null,        -- watching | gone_pending | gone_delivered | gone_missed | gone_postgres | unbaselined | expired
  gone_seen_us  bigint,
  resolved_us   bigint,
  repaired      boolean not null default false
);
create index if not exists cdc_exist_watch_status_idx on cdc_exist_watch (status);

create table if not exists cdc_exist_runs (
  id              bigserial primary key,
  at              timestamptz not null default now(),
  mode            text not null,
  sampled_new     int not null,
  checked         int not null,
  still_exist     int not null,
  gone_delivered  int not null,
  gone_missed     int not null,
  gone_pending    int not null,
  unbaselined     int not null,
  repaired        int not null,
  expired         int not null,
  missed_by_coll  jsonb not null default '{}',
  weights         jsonb not null default '{}'
);

create table if not exists cdc_reconcile_runs (
  id            bigserial primary key,
  at            timestamptz not null default now(),
  sampled       int not null,
  equal         int not null,
  mismatched    int not null,
  unsettled     int not null,
  repaired      int not null,
  by_group      jsonb not null default '{}'
);

create table if not exists cdc_reconcile_mismatches (
  id            bigserial primary key,
  at            timestamptz not null default now(),
  path          text collate "C" not null,
  kind          text not null,      -- data | missing_in_docstore | missing_in_firestore | deleted_flag
  firestore_us  bigint,
  docstore_us   bigint,
  repaired      boolean not null default false
);
`;

export async function ensureCdcSchema(pool: pg.Pool | pg.PoolClient): Promise<void> {
  await pool.query(CDC_SCHEMA_SQL);
}

export const CDC_DROP_SQL = `drop table if exists cdc_ledger, cdc_protected_paths, cdc_authority, cdc_conflicts, cdc_overwritten, cdc_received_events, cdc_exist_watch, cdc_exist_runs, cdc_held, cdc_dead_letters, cdc_minute_stats, cdc_completeness, cdc_reconcile_runs, cdc_reconcile_mismatches, cdc_reverse_replay, cdc_reverse_replay_runs`;
