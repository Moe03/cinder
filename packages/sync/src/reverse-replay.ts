// Reverse replay for a rollback after the cutover: Postgres-side writes go back to Firestore.
// One target at a time: the target's Postgres schema is replayed to its Firestore database (config.ts).
//
//   cinder-sync reverse-replay --target main                   dry run (default): counts by collection and action, writes nothing
//   cinder-sync reverse-replay --target main --apply           write to the Firestore emulator (FIRESTORE_EMULATOR_HOST)
//   cinder-sync reverse-replay --target main --apply --i-am-rolling-back-live
//                                                  write to live Firestore (the target's project and database, with its
//                                                  credentials); only for a real rollback, with FIRESTORE_EMULATOR_HOST unset
//   options: --since-version N --fence-time ISO    replay without a fence in cdc_authority (both required together)
//            --batch 500 --rate 500                writes per commit (max 500), writes per second
//            --include-pending                     also replay paths under hold rules
//            --overwrite-newer                     also overwrite documents Firestore changed after the fence
//            --no-firestore-read                   dry run without the (read-only) Firestore freshness check
//
// What is replayed: docstore_docs rows with version > cutover_version (cdc_authority) that the live copy did not apply
// itself (skipped when cdc_ledger.row_version = docstore_docs.version, the same test as the fence). deleted = true
// becomes a Firestore delete, anything else a full document set (replace) with the stored encoding converted back to
// Firestore values (toRestFields). Rows the live copy never copies are not replayed and are reported as skipped:
// protected paths (rules.ts Exclusions), drop rules, and hold rules (they never came from Firestore).
//
// Overwrite policy: the Postgres side was the write authority after the fence, so its row wins over the Firestore state
// at the fence. But a Firestore document whose updateTime is after the fence time changed on Firestore after the
// flip (a late in-flight write, also kept in cdc_conflicts, or a writer that was missed). Overwriting it could lose
// that write, so by default such a document is held: not written, recorded in cdc_reverse_replay with action
// 'held_firestore_newer', and listed for review. --overwrite-newer writes it anyway. Our own earlier replay writes are
// recognised (their Firestore update time is stored in the checkpoint) and never count as "newer". The check reads
// names and update times only (empty field mask). It compares Firestore's clock with the fence time on the Postgres
// server; skew of a few seconds only matters for writes made within seconds of the fence, which are the conflict
// rows anyway.
//
// Idempotent and resumable: cdc_reverse_replay keeps (path, row_version, action). A row already replayed at the same
// version is skipped; a row the Postgres side changed again after its replay is replayed again. Before each commit the
// batch is marked 'pending'; after the commit it becomes 'set'/'delete' with Firestore's update time. A run killed
// between the two re-writes the pending rows (same content), treating their Firestore update time as possibly ours.
// Rows are walked in version order (keyset on the version index); commits are atomic per batch (max 500 writes). A
// batch Firestore rejects (e.g. a document over 1 MiB) is retried write by write and the bad ones are marked 'failed'.
// One replayer per target at a time (advisory lock). Counts and paths only in logs, never document data.

import type pg from "pg";
import type { Encoded } from "@cinderdb/core";
import { unescapeKey } from "@cinderdb/core";
import type { EncodedMap } from "@cinderdb/backfill/types";
import { lockArgs, readAuthority } from "./apply";
import { COPY_ALL, Exclusions, type PathRules } from "./rules";
import { ensureCdcSchema } from "./schema";
import type { SyncTarget } from "./config";
import { FirestoreRest, type TokenSource } from "./firestore-rest";

export const REVERSE_REPLAY_SQL = `
create table if not exists cdc_reverse_replay (
  path          text collate "C" primary key,
  row_version   bigint not null,
  action        text not null,        -- pending | set | delete | held_firestore_newer | failed
  fs_update_us  bigint,               -- Firestore update time of our write (set/delete: the commit time)
  detail        text,
  replayed_at   timestamptz not null default now()
);
create table if not exists cdc_reverse_replay_runs (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  mode        text not null,
  since_version bigint not null,
  counts      jsonb not null
);
`;

// ---------- stored encoding -> Firestore REST Value ----------

function rfc3339(s: number, n: number): string {
  const base = new Date(s * 1000).toISOString().slice(0, 19);
  return `${base}.${String(n).padStart(9, "0")}Z`;
}

/** Inverse of firestore-rest.ts fromValue. Numbers: safe integers become integerValue, everything else doubleValue. */
export function toRestValue(v: Encoded, docsRoot: string): any {
  if (v === null) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "number") {
    if (Number.isSafeInteger(v) && !Object.is(v, -0)) return { integerValue: String(v) };
    return { doubleValue: v };
  }
  if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map((x) => toRestValue(x, docsRoot)) } : {} };
  const o = v as any;
  switch (o.__t) {
    case "ts":
      return { timestampValue: rfc3339(o.s, o.n) };
    case "ref":
      return { referenceValue: `${docsRoot}/${o.p}` };
    case "bytes":
      return { bytesValue: o.b };
    case "geo":
      return { geoPointValue: { latitude: o.lat, longitude: o.lng } };
    case "vec":
      return {
        mapValue: {
          fields: {
            __type__: { stringValue: "__vector__" },
            value: { arrayValue: o.v.length ? { values: o.v.map((x: number) => ({ doubleValue: x })) } : {} },
          },
        },
      };
    case "num":
      return { doubleValue: o.v };
    case "int":
      return { integerValue: o.v };
    case "s0":
      return { stringValue: (o.v as string[]).join("\u0000") };
  }
  return { mapValue: { fields: toRestFields(o as EncodedMap, docsRoot) } };
}

export function toRestFields(m: EncodedMap, docsRoot: string): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of Object.keys(m)) out[unescapeKey(k)] = toRestValue(m[k], docsRoot);
  return out;
}

// ---------- Firestore target ----------

export type Write = { update: { name: string; fields: Record<string, any> } } | { delete: string };

export interface FirestoreTarget {
  project: string;
  database: string;
  /** projects/<p>/databases/<d>/documents */
  docsRoot: string;
  isEmulator: boolean;
  /** Atomic commit; returns the commit time in microseconds. */
  commit(writes: Write[]): Promise<number>;
  /** Update times (microseconds) of the paths that exist; names only, no data. */
  updateTimes(paths: string[]): Promise<Map<string, number>>;
}

/** REST target (firestore-rest.ts). Emulator when emulatorHost is set (token "owner"), else live Firestore. */
export function restTarget(o: { project: string; database?: string; emulatorHost?: string } & TokenSource): FirestoreTarget {
  return new FirestoreRest(o);
}

// ---------- replay ----------

export interface ReplayOptions {
  pool: pg.Pool;
  target: FirestoreTarget;
  apply: boolean;
  /** Without a fence in cdc_authority both must be given. */
  sinceVersion?: number;
  fenceTimeMicros?: number;
  batch?: number;
  ratePerSec?: number;
  overwriteNewer?: boolean;
  /** Also replay paths under hold rules: held back from the migration, so default off. */
  includePending?: boolean;
  /** The target's path rules (default: copy everything). */
  rules?: PathRules;
  /** Dry run only: skip the Firestore freshness read. */
  noFirestoreRead?: boolean;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Tests: called after a successful commit, before the checkpoint is finalised (simulates a crash). */
  afterCommit?: (n: number) => void | Promise<void>;
}

export interface ReplayReport {
  mode: "dry-run" | "apply";
  sinceVersion: number;
  fenceTimeMicros: number;
  scanned: number;
  cdcApplied: number;
  alreadyReplayed: number;
  sets: number;
  deletes: number;
  heldFirestoreNewer: number;
  failed: number;
  commits: number;
  skipped: Record<string, number>;
  byCollection: Record<string, Record<string, number>>;
  /** Paths only, for review (first 200). */
  heldPaths: string[];
  failedPaths: string[];
  openConflicts: number;
}

const collOf = (path: string) => {
  const s = path.split("/");
  return s.length > 2 ? `${s[0]}/*/${s[s.length - 2]}` : s[0];
};

export async function runReverseReplay(o: ReplayOptions): Promise<ReplayReport> {
  const log = o.log ?? (() => {});
  const batch = Math.min(500, Math.max(1, o.batch ?? 500));
  const rate = o.ratePerSec ?? 500;
  await ensureCdcSchema(o.pool);
  await o.pool.query(REVERSE_REPLAY_SQL);

  let since = o.sinceVersion;
  let fenceUs = o.fenceTimeMicros;
  if (since === undefined) {
    const auth = await readAuthority(o.pool);
    if (auth.authority !== "postgres" || auth.cutoverVersion === null) {
      throw new Error("no cutover fence in cdc_authority (authority is firestore): pass --since-version and --fence-time explicitly");
    }
    since = auth.cutoverVersion;
    const r = await o.pool.query(`select ((extract(epoch from set_at) * 1000000)::bigint)::text u from cdc_authority where id`);
    fenceUs = Number(r.rows[0].u);
  }
  if (fenceUs === undefined) throw new Error("--fence-time is required with --since-version");

  const rep: ReplayReport = {
    mode: o.apply ? "apply" : "dry-run",
    sinceVersion: since,
    fenceTimeMicros: fenceUs,
    scanned: 0,
    cdcApplied: 0,
    alreadyReplayed: 0,
    sets: 0,
    deletes: 0,
    heldFirestoreNewer: 0,
    failed: 0,
    commits: 0,
    skipped: {},
    byCollection: {},
    heldPaths: [],
    failedPaths: [],
    openConflicts: Number((await o.pool.query(`select count(*)::int n from cdc_conflicts where resolved_at is null`)).rows[0].n),
  };
  const bump = (path: string, action: string) => {
    const c = collOf(path);
    const m = (rep.byCollection[c] ??= {});
    m[action] = (m[action] ?? 0) + 1;
  };

  const lockClient = await o.pool.connect();
  const got = await lockClient.query(`select pg_try_advisory_lock(${lockArgs(7)}) ok`);
  if (!got.rows[0].ok) {
    lockClient.release();
    throw new Error("another reverse replay holds the lock");
  }
  try {
    const rules = o.rules ?? COPY_ALL;
    const exclusions = await Exclusions.load(o.pool, rules);
    let cursor = since;
    const started = Date.now();
    let written = 0;
    for (;;) {
      const r = await o.pool.query(
        `select d.path, d.version::text v, d.deleted, d.data, l.row_version::text lrv, rr.row_version::text rrv, rr.action ra, rr.fs_update_us::text rfs
         from docstore_docs d
         left join cdc_ledger l on l.path = d.path
         left join cdc_reverse_replay rr on rr.path = d.path
         where d.version > $1
         order by d.version limit $2`,
        [cursor, batch]
      );
      if (!r.rows.length) break;
      cursor = Number(r.rows[r.rows.length - 1].v);
      type Cand = { path: string; v: number; deleted: boolean; data: EncodedMap; ourFsUs: number | null; pending: boolean };
      const cands: Cand[] = [];
      for (const x of r.rows) {
        rep.scanned++;
        const v = Number(x.v);
        if (x.lrv !== null && Number(x.lrv) === v) {
          rep.cdcApplied++;
          continue;
        }
        const reason = exclusions.reason(x.path) ?? (() => {
          const d = rules.decide(x.path);
          if (d.decision === "keep" || (d.decision === "pending" && o.includePending)) return null;
          return `${d.decision}:${d.rule}`;
        })();
        if (reason) {
          rep.skipped[reason] = (rep.skipped[reason] ?? 0) + 1;
          bump(x.path, `skipped`);
          continue;
        }
        if (x.rrv !== null && Number(x.rrv) === v && (x.ra === "set" || x.ra === "delete")) {
          rep.alreadyReplayed++;
          continue;
        }
        // our own earlier write (done, or pending from a killed run) is not a "newer" Firestore change
        cands.push({ path: x.path, v, deleted: x.deleted, data: x.data, ourFsUs: x.rfs !== null ? Number(x.rfs) : null, pending: x.ra === "pending" });
      }
      if (!cands.length) continue;

      // freshness check: Firestore documents changed after the fence (not by us)
      let toWrite = cands;
      if (!(o.noFirestoreRead && !o.apply)) {
        const times = new Map<string, number>();
        for (let i = 0; i < cands.length; i += 100) for (const [k, t] of await o.target.updateTimes(cands.slice(i, i + 100).map((c) => c.path))) times.set(k, t);
        toWrite = [];
        const held: Cand[] = [];
        for (const c of cands) {
          const t = times.get(c.path);
          const ours = c.pending || (c.ourFsUs !== null && t === c.ourFsUs);
          if (t !== undefined && t > fenceUs && !ours && !o.overwriteNewer) held.push(c);
          else toWrite.push(c);
        }
        for (const c of held) {
          rep.heldFirestoreNewer++;
          bump(c.path, "held_firestore_newer");
          if (rep.heldPaths.length < 200) rep.heldPaths.push(c.path);
        }
        if (o.apply && held.length) {
          await o.pool.query(
            `insert into cdc_reverse_replay (path, row_version, action, detail)
             select * from unnest($1::text[], $2::bigint[], $3::text[], $4::text[])
             on conflict (path) do update set row_version = excluded.row_version, action = excluded.action, detail = excluded.detail, replayed_at = now()`,
            [held.map((c) => c.path), held.map((c) => c.v), held.map(() => "held_firestore_newer"), held.map(() => "firestore updateTime after the fence")]
          );
        }
      }

      if (!o.apply) {
        for (const c of toWrite) {
          if (c.deleted) rep.deletes++;
          else rep.sets++;
          bump(c.path, c.deleted ? "delete" : "set");
        }
        continue;
      }
      if (!toWrite.length) continue;

      // rate limit
      written += toWrite.length;
      const wait = (written / rate) * 1000 - (Date.now() - started);
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));

      // The live copy's apply lock is held from 'pending' until the commit time is recorded, so the change events of
      // this commit are applied only once they can be recognised as the replay's own (apply.ts: reverse_replay).
      const applyLock = await o.pool.connect();
      const done: { c: Cand; at: number }[] = [];
      const failed: { c: Cand; reason: string }[] = [];
      try {
        await applyLock.query(`select pg_advisory_lock(${lockArgs(1)})`);
        await applyLock.query(
          `insert into cdc_reverse_replay (path, row_version, action)
           select * from unnest($1::text[], $2::bigint[], $3::text[])
           on conflict (path) do update set row_version = excluded.row_version, action = excluded.action, detail = null, replayed_at = now()`,
          [toWrite.map((c) => c.path), toWrite.map((c) => c.v), toWrite.map(() => "pending")]
        );
        const writeOf = (c: Cand): Write =>
          c.deleted ? { delete: `${o.target.docsRoot}/${c.path}` } : { update: { name: `${o.target.docsRoot}/${c.path}`, fields: toRestFields(c.data ?? {}, o.target.docsRoot) } };
        try {
          const at = await o.target.commit(toWrite.map(writeOf));
          rep.commits++;
          for (const c of toWrite) done.push({ c, at });
        } catch (e) {
          if ((e as any).status !== 400) throw e;
          // one bad document fails the atomic batch: retry one by one
          for (const c of toWrite) {
            try {
              const at = await o.target.commit([writeOf(c)]);
              rep.commits++;
              done.push({ c, at });
            } catch (e2) {
              if ((e2 as any).status !== 400) throw e2;
              failed.push({ c, reason: String((e2 as Error).message).replace(/\{[\s\S]*$/, "").slice(0, 200) });
            }
          }
        }
        await o.afterCommit?.(rep.commits);
        if (done.length) {
          await applyLock.query(
            `update cdc_reverse_replay r set action = x.a, fs_update_us = x.t, replayed_at = now()
             from unnest($1::text[], $2::text[], $3::bigint[], $4::bigint[]) x(p, a, t, v) where r.path = x.p and r.row_version = x.v`,
            [done.map((d) => d.c.path), done.map((d) => (d.c.deleted ? "delete" : "set")), done.map((d) => d.at), done.map((d) => d.c.v)]
          );
        }
        if (failed.length) {
          await applyLock.query(
            `update cdc_reverse_replay r set action = 'failed', detail = x.d, replayed_at = now()
             from unnest($1::text[], $2::text[]) x(p, d) where r.path = x.p`,
            [failed.map((f) => f.c.path), failed.map((f) => f.reason)]
          );
        }
      } finally {
        await applyLock.query(`select pg_advisory_unlock(${lockArgs(1)})`).catch(() => {});
        applyLock.release();
      }
      for (const d of done) {
        if (d.c.deleted) rep.deletes++;
        else rep.sets++;
        bump(d.c.path, d.c.deleted ? "delete" : "set");
      }
      for (const f of failed) {
        rep.failed++;
        bump(f.c.path, "failed");
        if (rep.failedPaths.length < 200) rep.failedPaths.push(f.c.path);
      }
      log("batch", { cursor, sets: rep.sets, deletes: rep.deletes, held: rep.heldFirestoreNewer, failed: rep.failed });
    }
    if (o.apply) {
      await o.pool.query(`insert into cdc_reverse_replay_runs (mode, since_version, counts) values ($1, $2, $3::jsonb)`, [
        rep.mode,
        since,
        JSON.stringify({ ...rep, heldPaths: undefined, failedPaths: undefined }),
      ]);
    }
  } finally {
    await lockClient.query(`select pg_advisory_unlock(${lockArgs(7)})`).catch(() => {});
    lockClient.release();
  }
  return rep;
}

// ---------- target selection ----------

/**
 * The Firestore side of a replay for one sync target; refuses every live write unless explicitly asked for.
 * apply without live needs FIRESTORE_EMULATOR_HOST (the emulator runs under its own demo-* project id, so the
 * project may differ there); live needs FIRESTORE_EMULATOR_HOST unset and writes the target's own project and
 * database with its credentials.
 */
export function chooseTarget(
  target: Pick<SyncTarget, "name" | "project" | "database" | "keyFile" | "tokenFile">,
  o: { apply: boolean; live: boolean; emulatorHost?: string; emulatorProject?: string }
): FirestoreTarget {
  const emu = o.emulatorHost;
  if (o.apply && !emu && !o.live) {
    throw new Error("refusing to write to live Firestore: set FIRESTORE_EMULATOR_HOST, or pass --i-am-rolling-back-live for a real rollback");
  }
  if (o.live && emu) throw new Error("--i-am-rolling-back-live with FIRESTORE_EMULATOR_HOST set: pick one");
  if (o.live && !o.apply) throw new Error("--i-am-rolling-back-live needs --apply");
  if (emu) return restTarget({ project: o.emulatorProject ?? target.project, database: target.database, emulatorHost: emu });
  return restTarget({ project: target.project, database: target.database, keyFile: target.keyFile, tokenFile: target.tokenFile });
}
