// Durable retry queue for mirror writes that failed (docstore down, timeout, bug).
//
// A failure never fails the caller's write: Firestore already has it. We record (databaseId, path) in
// the docstore Postgres table `cinder_mirror_failures`. Because the mirror always copies the
// document's CURRENT Firestore state, a retry only needs the path: it re-reads Firestore and applies
// that state, so retries are idempotent and can never resurrect old data.
//
// If the queue table itself cannot be written (Postgres unreachable) the entry is appended to a JSONL
// file (CINDER_MIRROR_FAILURE_FILE) and kept in memory; the retry worker imports the file into the
// table once Postgres is back.

import * as fs from "node:fs";
import pg from "pg";
import { getConfig } from "./config";

export const QUEUE_DDL = `
create table if not exists cinder_mirror_failures (
  id              bigserial primary key,
  database_id     text not null,
  path            text not null,
  attempts        integer not null default 1,
  last_error      text,
  first_failed_at timestamptz not null default now(),
  last_failed_at  timestamptz not null default now(),
  next_attempt_at timestamptz not null default now(),
  unique (database_id, path)
);
create index if not exists cinder_mirror_failures_due_idx on cinder_mirror_failures (next_attempt_at);
`;

export interface FailureRow {
  id: number;
  database_id: string;
  path: string;
  attempts: number;
  last_error: string | null;
}

let pool: pg.Pool | null = null;
let poolUrl: string | null = null;
let schemaReady: Promise<void> | null = null;

/** Local entries that could not reach the table yet ("db|path"). */
export const localPending = new Map<string, { databaseId: string; path: string; error: string }>();

function queuePool(): pg.Pool | null {
  const url = getConfig().queueUrl;
  if (!url) return null;
  if (pool && poolUrl === url) return pool;
  if (pool) pool.end().catch(() => {});
  pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10000 });
  pool.on("error", () => {});
  poolUrl = url;
  schemaReady = null;
  return pool;
}

async function ensureQueue(p: pg.Pool): Promise<void> {
  if (!schemaReady) {
    schemaReady = p.query(QUEUE_DDL).then(
      () => undefined,
      (e) => {
        schemaReady = null;
        throw e;
      }
    );
  }
  return schemaReady;
}

/** Backoff before the next attempt, in seconds: 2^attempts capped at 10 minutes. */
const BACKOFF_SQL = `least(power(2, least(q.attempts, 10)), 600)`;

function errText(e: unknown): string {
  const s = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return s.slice(0, 500);
}

/** The failure file must be a regular file (not a symlink, device or directory) when it exists. */
function regularOrMissing(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch (e: any) {
    if (e?.code === "ENOENT") return true;
    throw e;
  }
}

/** Append to the failure file, created 0600 (it holds document paths, which are often emails or phone numbers). */
function appendPrivate(file: string, body: string): void {
  if (!regularOrMissing(file)) throw new Error(`${file} is not a regular file`);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, body);
  } finally {
    fs.closeSync(fd);
  }
}

function appendFile(entries: { databaseId: string; path: string; error: string }[]): void {
  try {
    const lines = entries.map((e) => JSON.stringify({ ...e, at: new Date().toISOString() })).join("\n") + "\n";
    appendPrivate(getConfig().failureFile, lines);
  } catch (e) {
    console.error(`[cinder-mirror] could not write failure file: ${(e as Error).message}`);
  }
}

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Record failed mirror paths. Never throws. */
export async function recordFailure(databaseId: string, paths: string[], error: unknown): Promise<void> {
  const msg = errText(error);
  console.error(`[cinder-mirror] mirror failed db=${databaseId} paths=${paths.length} error=${msg}`);
  const p = queuePool();
  try {
    if (!p) throw new Error("no queue database configured (CINDER_MIRROR_QUEUE_URL, CINDER_DATABASE_URL or DOCSTORE_DATABASE_URL)");
    await ensureQueue(p);
    await p.query(
      `insert into cinder_mirror_failures as q (database_id, path, last_error)
       select $1, unnest($2::text[]), $3
       on conflict (database_id, path) do update set
         attempts = q.attempts + 1,
         last_error = excluded.last_error,
         last_failed_at = now(),
         next_attempt_at = now() + make_interval(secs => ${BACKOFF_SQL})`,
      [databaseId, paths, msg]
    );
  } catch (e) {
    const entries = paths.map((path) => ({ databaseId, path, error: msg }));
    for (const en of entries) localPending.set(`${databaseId}|${en.path}`, en);
    appendFile(entries);
    console.error(`[cinder-mirror] queue table unreachable, kept ${paths.length} in memory and ${getConfig().failureFile}: ${(e as Error).message}`);
  }
}

/** Move JSONL fallback entries and in-memory entries into the table. Returns how many were imported. */
export async function importLocalFailures(): Promise<number> {
  const p = queuePool();
  if (!p) return 0;
  await ensureQueue(p);
  const entries = new Map(localPending);
  const file = getConfig().failureFile;
  let importing: string | null = null;
  let unparsable = 0;
  if (fs.existsSync(file) || isLink(file)) {
    if (!regularOrMissing(file)) throw new Error(`[cinder-mirror] ${file} is not a regular file; not importing it`);
    importing = `${file}.importing-${process.pid}`;
    fs.renameSync(file, importing);
    for (const line of fs.readFileSync(importing, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.databaseId && e.path) entries.set(`${e.databaseId}|${e.path}`, { databaseId: e.databaseId, path: e.path, error: e.error ?? "" });
      } catch {
        unparsable++; // a torn line, or not a failure file at all
      }
    }
  }
  if (entries.size === 0) {
    if (importing) {
      // Delete only a file that was ours: an unparsable one is put back untouched.
      if (unparsable === 0) fs.unlinkSync(importing);
      else {
        if (fs.existsSync(file)) {
          appendPrivate(file, fs.readFileSync(importing, "utf8"));
          fs.unlinkSync(importing);
        } else fs.renameSync(importing, file);
        console.error(`[cinder-mirror] ${file} holds no failure entries (${unparsable} unparsable lines); left as it is`);
      }
    }
    return 0;
  }
  try {
    const list = [...entries.values()];
    await p.query(
      `insert into cinder_mirror_failures as q (database_id, path, last_error)
       select * from unnest($1::text[], $2::text[], $3::text[])
       on conflict (database_id, path) do update set last_error = excluded.last_error, next_attempt_at = now()`,
      [list.map((e) => e.databaseId), list.map((e) => e.path), list.map((e) => e.error)]
    );
    for (const k of entries.keys()) localPending.delete(k);
    if (importing) fs.unlinkSync(importing);
    return list.length;
  } catch (e) {
    // Put the file back so nothing is lost.
    if (importing) {
      const body = fs.readFileSync(importing, "utf8");
      appendPrivate(file, body);
      fs.unlinkSync(importing);
    }
    throw e;
  }
}

/** Claim due rows for this process (leased for 5 minutes so other processes skip them). */
export async function claimDue(databaseIds: string[], limit: number): Promise<FailureRow[]> {
  const p = queuePool();
  if (!p || databaseIds.length === 0) return [];
  await ensureQueue(p);
  const r = await p.query(
    `update cinder_mirror_failures set next_attempt_at = now() + interval '5 minutes'
     where id in (
       select id from cinder_mirror_failures
       where next_attempt_at <= now() and database_id = any($1::text[])
       order by next_attempt_at
       limit $2
       for update skip locked
     )
     returning id, database_id, path, attempts, last_error`,
    [databaseIds, limit]
  );
  return r.rows.map((x: any) => ({ ...x, id: Number(x.id) }));
}

export async function resolveRows(ids: number[]): Promise<void> {
  const p = queuePool();
  if (!p || ids.length === 0) return;
  await p.query(`delete from cinder_mirror_failures where id = any($1::bigint[])`, [ids]);
}

export async function failRows(ids: number[], error: unknown): Promise<void> {
  const p = queuePool();
  if (!p || ids.length === 0) return;
  await p.query(
    `update cinder_mirror_failures as q set attempts = q.attempts + 1, last_error = $2, last_failed_at = now(),
       next_attempt_at = now() + make_interval(secs => ${BACKOFF_SQL})
     where id = any($1::bigint[])`,
    [ids, errText(error)]
  );
}

/** Rows still queued (tests, an admin endpoint). */
export async function listFailures(databaseId?: string): Promise<FailureRow[]> {
  const p = queuePool();
  if (!p) return [];
  await ensureQueue(p);
  const r = await p.query(
    `select id, database_id, path, attempts, last_error from cinder_mirror_failures ${databaseId ? "where database_id = $1" : ""} order by id`,
    databaseId ? [databaseId] : []
  );
  return r.rows.map((x: any) => ({ ...x, id: Number(x.id) }));
}

/** Make every queued row due now (tests, manual "retry now"). */
export async function makeAllDue(): Promise<void> {
  const p = queuePool();
  if (!p) return;
  await ensureQueue(p);
  await p.query(`update cinder_mirror_failures set next_attempt_at = now()`);
}

export async function closeQueue(): Promise<void> {
  const p = pool;
  pool = null;
  poolUrl = null;
  schemaReady = null;
  if (p) await p.end().catch(() => {});
}
