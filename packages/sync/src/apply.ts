// Apply live-copy events (and repairs from reconcile / existcheck) to docstore_docs through the normal row path.
//
// Rule: newer Firestore source time wins, per document path.
// - Source time: the after document's update_time for an upsert, the delete commit time (ce-time) for a delete.
// - Baseline: cdc_ledger.src_us when the path has a ledger row (the origin ledger: written by this live copy and by
//   @cinderdb/backfill for every row it loads); otherwise the docstore row's update_time when the row has version 1
//   (a trigger-less bulk load); otherwise nothing (the event applies). So a stray Postgres-side write to a mirrored
//   path never blocks a later Firestore change.
//   The baseline is raised to the version @cinderdb/switch's dual-write mirror recorded for the path
//   (cinder_mirror_versions in the same schema, the Firestore update time of the state it copied), so dual write
//   and the live copy can run together: a late event never lands on top of a newer mirrored row.
// - An event whose source time is <= the baseline is a no-op ("stale"): redeliveries and out-of-order older
//   events change nothing.
// - Echoes of the reverse replay (rollback): an event for a path the replay wrote to Firestore, at or before the
//   replay's own commit time (cdc_reverse_replay.fs_update_us), carries a state that is already in Postgres (or is
//   older than it); so does a delete event for a path the replay deleted whose row is still that tombstone. It is
//   skipped with reason "reverse_replay", even while the fence is still set, and when the row is unchanged since the
//   replay the origin ledger records it as Firestore's again. The replay holds the apply lock from marking a batch
//   pending until its commit time is recorded, so its events are never decided before they can be recognised.
// - Upserts write data, create_time and update_time from Firestore with deleted = false. Deletes leave a
//   tombstone (deleted = true, data = '{}', update_time = delete time); a delete for a path docstore never
//   had inserts a tombstone row so an older backfill line can never bring it back.
// - Writes are plain INSERT .. ON CONFLICT DO UPDATE in the default session_replication_role, so the
//   realtime BEFORE trigger assigns a new version and the AFTER trigger NOTIFYs: listeners on Postgres
//   see every applied change.
// - Write authority (cdc_authority). Before the cutover it is 'firestore' and the rule above is the whole rule.
//   At the cutover write freeze the fence is set: authority 'postgres' and cutover_version = the docstore
//   version sequence at that moment. From then on a row with version > cutover_version that the live copy did not
//   write itself (cdc_ledger.row_version differs) belongs to the Postgres side: a late Firestore event for that
//   path is refused with outcome "conflict" and stored in cdc_conflicts, never applied. No clocks are compared:
//   the version sequence is the only order, so clock skew between Google and your servers cannot matter. Rows
//   the Postgres side has not touched since the fence still take late Firestore writes (in-flight writes from
//   before the flip are their only copy). The check sits in the upsert's ON CONFLICT .. WHERE, so a Postgres-side
//   write that lands between the read and the write is still never overwritten.
// - Nothing the Postgres side wrote is lost: before the live copy overwrites a row whose last writer was not
//   Firestore (not version 1 and not the ledger's row_version), the row as it was is copied to cdc_overwritten
//   (once per row version). The copy and the overwrite run under the same row lock.
// - Every apply transaction takes one transaction-scoped advisory lock per schema (lockArgs), so the consumer and
//   the reconcile / existcheck repairs never interleave on the same path.
//
// Data is never logged; only counts.

import { segmentSortKey } from "@cinderdb/core/paths";
import type pg from "pg";
import type { EncodedMap } from "@cinderdb/backfill/types";
import { jsonHasNul } from "@cinderdb/backfill/pg-util";
import type { CdcEvent } from "./event-decode";
import { COPY_ALL, Exclusions, type PathRules } from "./rules";

/**
 * SQL arguments of an advisory lock of the live copy: the namespace is derived from the connection's schema
 * (the first on the search_path), so targets in different schemas of one database never block each other.
 *   key 0  the consumer (session lock: one consumer per target)
 *   key 1  apply transactions and authority changes
 *   key 7  the replay back to Firestore
 */
export const lockArgs = (key: number) => `hashtext('cinder-sync:' || current_schema()), ${key}`;

export type Outcome = "applied" | "stale" | "skipped" | "held" | "dead" | "conflict";

export interface ApplyCounts {
  applied: number;
  stale: number;
  skipped: number;
  held: number;
  dead: number;
  conflict: number;
  upserts: number;
  deletes: number;
  skipReasons: Record<string, number>;
}

export function emptyCounts(): ApplyCounts {
  return { applied: 0, stale: 0, skipped: 0, held: 0, dead: 0, conflict: 0, upserts: 0, deletes: 0, skipReasons: {} };
}

export interface ApplyOptions {
  exclusions: Exclusions;
  /** The target's path rules (default: copy everything). */
  rules?: PathRules;
  /** observe: decide and count, write nothing to docstore or the ledger. */
  mode: "apply" | "observe";
  /** Source label for the ledger event id of reconcile / existcheck writes. */
  source?: string;
  /** Firestore database this target copies (config.ts); events for any other database are skipped. Default "(default)". */
  database?: string;
}

export interface ApplyResult {
  counts: ApplyCounts;
  /** Per input index outcome (same order as the input). */
  outcomes: Outcome[];
  /** Dead-lettered inputs (index + reason). */
  dead: { index: number; reason: string }[];
}

/** The path columns of a row; docId is the id's sort key, as the doc_id column stores it. */
function splitPath(path: string): { parent: string; collId: string; docId: string } | null {
  const segs = path.split("/");
  if (segs.length < 2 || segs.length % 2 !== 0 || segs.some((s) => s === "")) return null;
  return { parent: segs.slice(0, -1).join("/"), collId: segs[segs.length - 2], docId: segmentSortKey(segs[segs.length - 1]) };
}

export interface Authority {
  authority: "firestore" | "postgres";
  /** docstore_version_seq at the fence; set when authority is postgres. */
  cutoverVersion: number | null;
}

export async function readAuthority(client: pg.PoolClient | pg.Pool): Promise<Authority> {
  const r = await client.query(`select authority, cutover_version::text v from cdc_authority where id`);
  if (!r.rows.length || r.rows[0].authority !== "postgres") return { authority: "firestore", cutoverVersion: null };
  return { authority: "postgres", cutoverVersion: Number(r.rows[0].v) };
}

/**
 * Set the write authority. 'postgres' records the current head of docstore_version_seq as the fence; call it
 * during the cutover write freeze with the live copy's lag at 0. Takes the CDC lock so no apply batch straddles the change.
 * 'firestore' (rollback) clears the fence.
 */
export async function setAuthority(client: pg.PoolClient, authority: Authority["authority"], note: string): Promise<Authority> {
  await client.query("begin");
  try {
    await client.query(`select pg_advisory_xact_lock(${lockArgs(1)})`);
    let v: number | null = null;
    if (authority === "postgres") {
      const r = await client.query(`select (case when is_called then last_value else last_value - 1 end)::text v from docstore_version_seq`);
      v = Number(r.rows[0].v);
    }
    await client.query(
      `insert into cdc_authority (id, authority, cutover_version, note) values (true, $1, $2, $3)
       on conflict (id) do update set authority = excluded.authority, cutover_version = excluded.cutover_version, note = excluded.note, set_at = now()`,
      [authority, v, note]
    );
    await client.query("commit");
    return { authority, cutoverVersion: v };
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  }
}

const tsExpr = (p: string) => `(timestamptz 'epoch' + (${p})::bigint * interval '1 microsecond')`;

/**
 * Decide and apply a batch of events in one transaction on `client` (which must not be inside a transaction).
 * Events for the same path inside the batch collapse to the newest.
 */
export async function applyEvents(client: pg.PoolClient, events: CdcEvent[], opts: ApplyOptions): Promise<ApplyResult> {
  const counts = emptyCounts();
  const outcomes: Outcome[] = new Array(events.length);
  const dead: { index: number; reason: string }[] = [];
  const skip = (i: number, reason: string) => {
    outcomes[i] = "skipped";
    counts.skipped++;
    counts.skipReasons[reason] = (counts.skipReasons[reason] ?? 0) + 1;
  };

  // ---- path decisions ----
  const keep = new Map<string, number>(); // path -> index of newest event
  const held = new Map<string, { i: number; rule: string }>();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === "upsert") counts.upserts++;
    else counts.deletes++;
    if (e.database !== (opts.database ?? "(default)")) {
      skip(i, "other_database");
      continue;
    }
    if (!splitPath(e.path)) {
      outcomes[i] = "dead";
      dead.push({ index: i, reason: "bad_path" });
      continue;
    }
    const ex = opts.exclusions.reason(e.path);
    if (ex) {
      skip(i, ex);
      continue;
    }
    if (e.kind === "upsert") {
      const json = JSON.stringify(e.data ?? {});
      if (jsonHasNul(json)) {
        outcomes[i] = "dead";
        dead.push({ index: i, reason: "nul_in_json" });
        continue;
      }
    }
    const d = (opts.rules ?? COPY_ALL).decide(e.path, e.kind === "upsert" ? { data: (e.data ?? {}) as Record<string, unknown>, updateMicros: e.srcMicros } : undefined);
    if (d.decision === "drop") {
      skip(i, `drop:${d.rule}`);
      continue;
    }
    const target = d.decision === "pending" ? held : keep;
    const prev = d.decision === "pending" ? held.get(e.path)?.i : keep.get(e.path);
    if (prev !== undefined) {
      // collapse: keep the newer, the other one is stale
      const older = events[prev].srcMicros >= e.srcMicros ? i : prev;
      const newer = older === i ? prev : i;
      outcomes[older] = "stale";
      counts.stale++;
      if (d.decision === "pending") held.set(e.path, { i: newer, rule: d.rule });
      else keep.set(e.path, newer);
      continue;
    }
    if (d.decision === "pending") (target as Map<string, { i: number; rule: string }>).set(e.path, { i, rule: d.rule });
    else (target as Map<string, number>).set(e.path, i);
  }
  counts.dead = dead.length;

  if (!keep.size && !held.size) return { counts, outcomes, dead };

  await client.query("begin");
  try {
    await client.query(`select pg_advisory_xact_lock(${lockArgs(1)})`);

    // ---- held (pending rules): newest per path into cdc_held ----
    for (const [path, { i, rule }] of held) {
      const e = events[i];
      if (opts.mode === "observe") {
        outcomes[i] = "held";
        counts.held++;
        continue;
      }
      const r = await client.query(
        `insert into cdc_held (path, rule, src_us, deleted, create_us, data) values ($1, $2, $3, $4, $5, $6::jsonb)
         on conflict (path) do update set rule = excluded.rule, src_us = excluded.src_us, deleted = excluded.deleted,
           create_us = excluded.create_us, data = excluded.data, held_at = now()
         where cdc_held.src_us < excluded.src_us`,
        [path, rule, e.srcMicros, e.kind === "delete", e.createMicros ?? null, e.kind === "delete" ? null : JSON.stringify(e.data ?? {})]
      );
      outcomes[i] = r.rowCount ? "held" : "stale";
      if (r.rowCount) counts.held++;
      else counts.stale++;
    }

    // ---- baselines ----
    const paths = [...keep.keys()].sort();
    const base = new Map<string, number>();
    const ledgerRowVersion = new Map<string, number>();
    const replayed = new Map<string, { us: number; rowVersion: number; sameDelete: boolean }>();
    const auth = paths.length ? await readAuthority(client) : { authority: "firestore" as const, cutoverVersion: null };
    const fence = auth.authority === "postgres" ? auth.cutoverVersion : null;
    const rowsNow = new Map<string, { version: number; deleted: boolean; updateTime: Date }>();
    if (paths.length) {
      const led = await client.query(`select path, src_us::text s, row_version::text rv from cdc_ledger where path = any($1::text[])`, [paths]);
      for (const r of led.rows) {
        base.set(r.path, Number(r.s));
        if (r.rv !== null) ledgerRowVersion.set(r.path, Number(r.rv));
      }
      if (fence !== null) {
        const rows = await client.query(`select path, version::text v, deleted, update_time from docstore_docs where path = any($1::text[])`, [paths]);
        for (const r of rows.rows) rowsNow.set(r.path, { version: Number(r.v), deleted: r.deleted, updateTime: r.update_time });
      }
      const extra = (
        await client.query(
          `select to_regclass(quote_ident(current_schema()) || '.cinder_mirror_versions') is not null as mirror,
                  to_regclass(quote_ident(current_schema()) || '.cdc_reverse_replay') is not null as replay`
        )
      ).rows[0] as { mirror: boolean; replay: boolean };
      if (extra.mirror) {
        const mv = await client.query(
          `select path, (v_seconds * 1000000 + v_nanos / 1000)::bigint::text us from cinder_mirror_versions
           where path = any($1::text[]) and v_seconds >= 0`,
          [paths]
        );
        for (const r of mv.rows) {
          const us = Number(r.us);
          if (!(base.get(r.path)! >= us)) base.set(r.path, us);
        }
      }
      if (extra.replay) {
        const rr = await client.query(
          `select r.path, r.fs_update_us::text us, r.row_version::text rv, r.action = 'delete' and d.deleted and d.version = r.row_version as same_delete
           from cdc_reverse_replay r left join docstore_docs d using (path)
           where r.path = any($1::text[]) and r.action in ('set', 'delete') and r.fs_update_us is not null`,
          [paths]
        );
        for (const r of rr.rows) replayed.set(r.path, { us: Number(r.us), rowVersion: Number(r.rv), sameDelete: !!r.same_delete });
      }
      const missing = paths.filter((p) => !base.has(p));
      // The docstore table must be in this connection's own schema (the first on the search_path): with
      // "docstore_mydb,public" a schema without the table would otherwise resolve to public.docstore_docs.
      // Observe before the backfill created the table (the live copy may start while the backfill runs): no table
      // yet means no baseline, so every kept event reads as "would apply". Apply refuses (the batch is nacked and
      // retried later).
      const haveDocs = (
        await client.query(`select exists (select 1 from pg_tables where schemaname = current_schema() and tablename = 'docstore_docs') ok`)
      ).rows[0].ok as boolean;
      if (!haveDocs && opts.mode === "apply") throw new Error("docstore_docs is not in the target schema (current_schema()); refusing to apply");
      if (missing.length && haveDocs) {
        const rows = await client.query(
          `select path, ((extract(epoch from update_time) * 1000000)::bigint)::text u from docstore_docs
           where path = any($1::text[]) and version = 1 and not deleted`,
          [missing]
        );
        for (const r of rows.rows) base.set(r.path, Number(r.u));
      }
    }

    // ---- echoes of the reverse replay ----
    // A delete event is also an echo when the replay deleted the path and the row is still that tombstone: applying it
    // could not change anything, whatever its time (the emulator's delete events carry whole seconds only).
    const echo = (p: string) => {
      const r = replayed.get(p);
      const e = events[keep.get(p)!];
      return !!r && (e.srcMicros <= r.us || (e.kind === "delete" && r.sameDelete));
    };
    const echoes = paths.filter(echo);
    if (echoes.length && opts.mode === "apply") {
      // The row still holds what was replayed: Firestore has the same state now, so the ledger takes it as Firestore's.
      await client.query(
        `insert into cdc_ledger (path, src_us, deleted, event_id, row_version)
         select d.path, r.fs_update_us, d.deleted, 'reverse-replay', d.version
           from docstore_docs d join cdc_reverse_replay r using (path)
          where d.path = any($1::text[]) and d.version = r.row_version
         on conflict (path) do update set src_us = greatest(cdc_ledger.src_us, excluded.src_us), deleted = excluded.deleted,
           event_id = excluded.event_id, row_version = excluded.row_version, applied_at = now()`,
        [echoes]
      );
    }
    for (const p of echoes) skip(keep.get(p)!, "reverse_replay");

    // ---- preserve: copy rows last written by the Postgres side before CDC overwrites them ----
    if (opts.mode === "apply") {
      const toWrite = paths.filter((p) => {
        const b = base.get(p);
        return !echo(p) && !(b !== undefined && events[keep.get(p)!].srcMicros <= b);
      });
      if (toWrite.length) await preserveOverwritten(client, toWrite, ledgerRowVersion, fence, keep, events, opts.source);
    }

    // ---- apply ----
    for (const path of paths) {
      if (echo(path)) continue;
      const i = keep.get(path)!;
      const e = events[i];
      const b = base.get(path);
      if (b !== undefined && e.srcMicros <= b) {
        outcomes[i] = "stale";
        counts.stale++;
        continue;
      }
      const lrv = ledgerRowVersion.get(path) ?? null;
      const row = rowsNow.get(path);
      if (fence !== null && row && postgresOwns(row.version, fence, lrv)) {
        outcomes[i] = "conflict";
        counts.conflict++;
        if (opts.mode === "apply") await recordConflict(client, e, opts.source, row);
        continue;
      }
      if (opts.mode === "observe") {
        outcomes[i] = "applied";
        counts.applied++;
        continue;
      }
      const sp = splitPath(path)!;
      let w: pg.QueryResult;
      if (e.kind === "upsert") {
        w = await client.query(
          `insert into docstore_docs as d (path, parent, coll_id, doc_id, data, create_time, update_time)
           values ($1, $2, $3, $4, $5::jsonb, ${tsExpr("$6")}, ${tsExpr("$7")})
           on conflict (path) do update set doc_id = excluded.doc_id, data = excluded.data, deleted = false,
             create_time = excluded.create_time, update_time = excluded.update_time
           where ${GUARD("$8", "$9")}
           returning version::text v`,
          [path, sp.parent, sp.collId, sp.docId, JSON.stringify(e.data ?? ({} as EncodedMap)), e.createMicros ?? e.srcMicros, e.srcMicros, fence, lrv]
        );
      } else {
        w = await client.query(
          `insert into docstore_docs as d (path, parent, coll_id, doc_id, data, deleted, create_time, update_time)
           values ($1, $2, $3, $4, '{}'::jsonb, true, ${tsExpr("$5")}, ${tsExpr("$5")})
           on conflict (path) do update set doc_id = excluded.doc_id, data = '{}'::jsonb, deleted = true, update_time = excluded.update_time
           where ${GUARD("$6", "$7")}
           returning version::text v`,
          [path, sp.parent, sp.collId, sp.docId, e.srcMicros, fence, lrv]
        );
      }
      if (!w.rowCount) {
        // A Postgres-side write landed after the read above: the guard refused to overwrite it.
        const r = await client.query(`select version::text v, deleted, update_time from docstore_docs where path = $1`, [path]);
        const cur = r.rows[0];
        outcomes[i] = "conflict";
        counts.conflict++;
        await recordConflict(client, e, opts.source, cur ? { version: Number(cur.v), deleted: cur.deleted, updateTime: cur.update_time } : undefined);
        continue;
      }
      await client.query(
        `insert into cdc_ledger (path, src_us, deleted, event_id, row_version) values ($1, $2, $3, $4, $5)
         on conflict (path) do update set src_us = excluded.src_us, deleted = excluded.deleted, event_id = excluded.event_id,
           row_version = excluded.row_version, applied_at = now()`,
        [path, e.srcMicros, e.kind === "delete", opts.source ? `${opts.source}:${e.id}` : e.id, w.rows[0].v]
      );
      outcomes[i] = "applied";
      counts.applied++;
    }
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  }
  return { counts, outcomes, dead };
}

/**
 * Lock the rows about to be written (path order, no deadlocks with other appliers) and copy the ones whose last
 * writer was not Firestore into cdc_overwritten. Rows the fence protects are not copied: they are refused, not
 * overwritten. Holding the row locks until commit means the copy is exactly the version the upsert replaces.
 */
async function preserveOverwritten(
  client: pg.PoolClient,
  paths: string[],
  ledgerRowVersion: Map<string, number>,
  fence: number | null,
  keep: Map<string, number>,
  events: CdcEvent[],
  source: string | undefined
): Promise<void> {
  const lrv = paths.map((p) => (ledgerRowVersion.has(p) ? String(ledgerRowVersion.get(p)) : null));
  const ids = paths.map((p) => {
    const e = events[keep.get(p)!];
    return source ? `${source}:${e.id}` : e.id;
  });
  await client.query(
    `with want as (select * from unnest($1::text[], $2::bigint[], $3::text[]) as w(path, lrv, event_id)),
     locked as (
       select d.path, d.version, d.deleted, d.data, d.create_time, d.update_time, w.event_id
       from docstore_docs d join want w on w.path = d.path
       where d.version <> 1 and d.version is distinct from w.lrv
         and ($4::bigint is null or d.version <= $4::bigint or d.version = w.lrv)
       order by d.path
       for update of d
     )
     insert into cdc_overwritten (path, row_version, deleted, data, create_time, update_time, event_id)
     select path, version, deleted, data, create_time, update_time, event_id from locked
     on conflict (path, row_version) do nothing`,
    [paths, lrv, ids, fence]
  );
}

/** True when the row was written by the Postgres side after the fence (not by CDC itself). */
export function postgresOwns(rowVersion: number, fence: number, ledgerRowVersion: number | null): boolean {
  return rowVersion > fence && rowVersion !== ledgerRowVersion;
}

// Same test as postgresOwns, inside the upsert, on the locked conflicting row. $fence null = firestore authority.
const GUARD = (fence: string, lrv: string) =>
  `(${fence}::bigint is null or d.version <= ${fence}::bigint or d.version = ${lrv}::bigint)`;

async function recordConflict(
  client: pg.PoolClient,
  e: CdcEvent,
  source: string | undefined,
  row: { version: number; deleted: boolean; updateTime: Date } | undefined
): Promise<void> {
  await client.query(
    `insert into cdc_conflicts (path, event_id, src_us, deleted, create_us, data, row_version, row_deleted, row_update_time)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9) on conflict (path, event_id) do nothing`,
    [
      e.path,
      source ? `${source}:${e.id}` : e.id,
      e.srcMicros,
      e.kind === "delete",
      e.createMicros ?? null,
      e.kind === "delete" ? null : JSON.stringify(e.data ?? {}),
      row?.version ?? null,
      row?.deleted ?? null,
      row?.updateTime ?? null,
    ]
  );
}
