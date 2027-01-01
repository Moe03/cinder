// The console's audit log: one row per state-changing admin action that is audited (today: dead-letter replay
// requests), written in the same transaction as the change, so an action without its audit row never commits.
// The table lives in the database the action changes (cinder_console_audit, on the search path), and every row is
// also handed to ConsoleOptions.onAudit (cinder serve logs it as `console.audit`).

import type { Pool, PoolClient } from "pg";

export const AUDIT_TABLE = "cinder_console_audit";

export const AUDIT_SQL = `
create table if not exists ${AUDIT_TABLE} (
  id      bigserial primary key,
  at      timestamptz not null default now(),
  action  text not null,
  actor   text not null,
  ip      text,
  target  jsonb not null default '{}'::jsonb,
  result  jsonb not null default '{}'::jsonb
);
create index if not exists ${AUDIT_TABLE}_at_idx on ${AUDIT_TABLE} (at);
`;

/** Who did it: the admin session (which admin token, which session) and the client address. */
export interface AuditActor {
  /** "admin-token-<n>/<session id>". */
  actor: string;
  ip: string | null;
}

export interface ConsoleAuditEvent extends AuditActor {
  id: number;
  at: string;
  action: string;
  target: Record<string, unknown>;
  result: Record<string, unknown>;
}

const ready = new WeakMap<Pool, Promise<void>>();

/** Creates the audit table once per pool (idempotent). */
export function ensureAuditTable(pool: Pool): Promise<void> {
  let p = ready.get(pool);
  if (!p) {
    p = pool.query(AUDIT_SQL).then(() => {});
    p.catch(() => ready.delete(pool));
    ready.set(pool, p);
  }
  return p;
}

/** Inserts one audit row inside the caller's transaction. */
export async function writeAudit(c: PoolClient, who: AuditActor, action: string, target: Record<string, unknown>, result: Record<string, unknown>): Promise<ConsoleAuditEvent> {
  const r = await c.query(
    `insert into ${AUDIT_TABLE} (action, actor, ip, target, result) values ($1, $2, $3, $4, $5) returning id, at`,
    [action, who.actor, who.ip, JSON.stringify(target), JSON.stringify(result)]
  );
  return { id: Number(r.rows[0].id), at: new Date(r.rows[0].at).toISOString(), action, actor: who.actor, ip: who.ip, target, result };
}
