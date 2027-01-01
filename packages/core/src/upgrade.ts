// Online data upgrade to the stored form of integers beyond 2^53 and of numeric document ids (docs/ops.md
// "Upgrading"), to be run once no process of the older release is left: its increment would take an "int" tag for a
// map and start again from the operand. New writes are always in that form; this rewrites what an older release left behind:
//
// - rows with a numeric id (`__id7__`), which only an import could write: doc_id becomes its sort key;
// - references to numeric ids: they get the "k" mark, so that they sort by number;
// - whole numbers past 2^53, which an older increment computed exactly and an older write rounded: a plain number
//   becomes the "int" tag (docstore_upgrade_value has the one exception, digits only a double is written with).
//
// It reads the table in batches and updates only the rows that change, each batch in its own short transaction: no
// table lock, and reads and writes go on. The rewrite does not change what a document means, so versions and update
// times stay and neither listeners nor triggers fire (the triggers look at the docstore.upgrading setting).

import type { Pool } from "pg";
import { DEFAULT_SCHEMA, quoteIdent } from "./schema";

const NAME = "int64-numeric-ids";

/** Setting that keeps the change-feed and trigger-log triggers quiet, set for the upgrade's transactions only. */
export const UPGRADING_SETTING = "docstore.upgrading";

export interface UpgradeDataOptions {
  schema?: string;
  /** Also check the rows written since the last run (default: do nothing once a run has finished). */
  recheck?: boolean;
  /**
   * Turn today's stored form back into the older release's instead, before going back to it. Stop every process of
   * this release first: it would go on writing today's form.
   */
  rollback?: boolean;
  /** Rows read per batch (default 2000). */
  batchSize?: number;
  log?: (msg: string) => void;
}

export interface UpgradeDataResult {
  /** True when an earlier run had finished and `recheck` was not set. */
  skipped: boolean;
  /** Triggers of an older release that kept the upgrade from running (skipped is then true too). */
  blockedBy?: string[];
  scanned: number;
  changed: number;
}

/** Whether no upgrade has finished on this schema yet. */
export async function upgradePending(pool: Pool, schema: string = DEFAULT_SCHEMA): Promise<boolean> {
  const S = quoteIdent(schema);
  if (!(await pool.query(`select to_regclass($1) is not null as ok`, [`${S}.docstore_upgrades`])).rows[0].ok) return true;
  return !(await pool.query(`select 1 from ${S}.docstore_upgrades where name = $1`, [NAME])).rows.length;
}

/** Whether the schema holds no document at all: then no older release has left anything to upgrade. */
export async function upgradeIsTrivial(pool: Pool, schema: string = DEFAULT_SCHEMA): Promise<boolean> {
  return !(await pool.query(`select 1 from ${quoteIdent(schema)}.docstore_docs limit 1`)).rows.length;
}

export async function upgradeStoredData(pool: Pool, opts: UpgradeDataOptions = {}): Promise<UpgradeDataResult> {
  const schema = opts.schema ?? DEFAULT_SCHEMA;
  const S = quoteIdent(schema);
  const batch = Math.max(1, opts.batchSize ?? 2000);
  const log = opts.log ?? (() => {});
  await pool.query(
    `create table if not exists ${S}.docstore_upgrades (name text primary key, head bigint not null, scanned bigint not null, changed bigint not null, finished_at timestamptz not null default now())`
  );
  const done = (await pool.query(`select head from ${S}.docstore_upgrades where name = $1`, [NAME])).rows[0];
  if (done && !opts.recheck && !opts.rollback) return { skipped: true, scanned: 0, changed: 0 };
  const loud = await loudTriggers(pool, schema);
  if (loud.length) {
    log(`not upgraded: the triggers ${loud.join(", ")} are from an older release and would report the rewrite as edits. Run cinder db migrate with every role this database serves`);
    return { skipped: true, blockedBy: loud, scanned: 0, changed: 0 };
  }

  const head = (await pool.query(`select last_value::text as v from ${S}.docstore_version_seq`)).rows[0].v as string;
  // A transaction in flight at the last run's head may have committed lower versions since: start a little earlier.
  const margin = (v: string) => String(BigInt(v) - 100_000n);
  let from = done && !opts.rollback ? margin(done.head) : "-1";
  let fromPath = "";
  let scanned = 0;
  let changed = 0;
  const last = `substring(d.path from '[^/]*$')`;
  const docId = opts.rollback ? last : `${S}.docstore_seg(${last})`;
  const data = `${S}.${opts.rollback ? "docstore_downgrade_value" : "docstore_upgrade_value"}(d.data)`;
  // No upper bound: a document written all the time, such as a counter, has always just moved past any `head`. A page
  // that is not full has seen every row there was. The second time round takes the transactions open during the first.
  for (let again = true; ; ) {
    // A cheap text test picks the candidates; the update below checks them exactly.
    const page = await pool.query(
      `select path, version::text as v,
              (strpos(path, '__id') > 0 or strpos(path, chr(1)) > 0 or strpos(t, '__id') > 0 or strpos(t, '\\u0001') > 0 or t ~ '[0-9]{16}') as candidate
         from (select path, version, data::text as t from ${S}.docstore_docs
                where (version, path) > ($1::bigint, $2) order by version, path limit $3) x
        order by version, path`,
      [from, fromPath, batch]
    );
    if (again) scanned += page.rows.length;
    const paths = page.rows.filter((r: any) => r.candidate).map((r: any) => r.path as string);
    if (paths.length) {
      const c = await pool.connect();
      let broken = false;
      try {
        await c.query("begin");
        await c.query(`select set_config('${UPGRADING_SETTING}', 'on', true)`);
        // Lock in path order, like every other multi-row write, so that two of them cannot deadlock.
        const r = await c.query(
          `with l as (select path from ${S}.docstore_docs where path = any($1::text[]) order by path for update)
           update ${S}.docstore_docs d set doc_id = ${docId}, data = ${data}
             from l where d.path = l.path
              and (d.doc_id <> ${docId} or d.data is distinct from ${data})`,
          [paths]
        );
        await c.query("commit");
        changed += r.rowCount ?? 0;
      } catch (e) {
        await c.query("rollback").catch(() => {
          broken = true;
        });
        throw e;
      } finally {
        c.release(broken || undefined);
      }
    }
    if (page.rows.length < batch) {
      if (!again) break;
      again = false;
      from = margin(head);
      fromPath = "";
      continue;
    }
    const end = page.rows[page.rows.length - 1];
    from = end.v;
    fromPath = end.path;
    if (again && scanned % (batch * 50) === 0) log(`checked ${scanned} documents, changed ${changed}`);
  }
  if (opts.rollback) await pool.query(`delete from ${S}.docstore_upgrades where name = $1`, [NAME]);
  else await pool.query(
    `insert into ${S}.docstore_upgrades (name, head, scanned, changed) values ($1, $2, $3, $4)
     on conflict (name) do update set head = excluded.head, scanned = excluded.scanned, changed = excluded.changed, finished_at = now()`,
    [NAME, head, scanned, changed]
  );
  log(`checked ${scanned} documents, changed ${changed}`);
  return { skipped: false, scanned, changed };
}

/** Triggers of an older release, which do not know the setting: the rewrite would reach listeners and functions as edits. */
async function loudTriggers(pool: Pool, schema: string): Promise<string[]> {
  const r = await pool.query(
    `select t.tgname as name from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = to_regclass($1) and t.tgname in ('docstore_rt_version', 'docstore_rt_notify', 'docstore_trigger_log')
        and strpos(p.prosrc, $2) = 0 order by 1`,
    [`${quoteIdent(schema)}.docstore_docs`, UPGRADING_SETTING]
  );
  return r.rows.map((x: any) => x.name);
}
