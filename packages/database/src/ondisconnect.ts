// onDisconnect(): writes a client registers to run when its connection ends.
//
// Each operation is kept in memory with its connection and also stored in rtdb_ondisconnect under this process's
// owner id. When the socket closes, the process runs the connection's operations in order and deletes them. If the
// process dies instead, its owner row stops being refreshed; any other process sharing the database notices the
// stale heartbeat, claims the dead owner (one claimant wins the delete) and runs its operations. So presence data
// ("online: false", "lastSeen: TIMESTAMP") is written even when the server holding the socket crashes.
//
// Rules: an operation is checked when it is registered (as a write would be at that moment) and again when it runs,
// with the credential the client had when it registered it.

import { randomBytes } from "node:crypto";
import type { RtdbEngine, Principal, WriteOp } from "./engine";
import { RtdbError, contains, joinPath, splitPath, type Value } from "./node";
import { canWrite, writeSource } from "./rules";

export interface ConnectionRef {
  readonly id: string;
  readonly ns: string;
}

interface Op {
  id: number | null;
  op: WriteOp;
  principal: Principal;
}

export interface OnDisconnectOptions {
  engine: RtdbEngine;
  /** Heartbeat interval (default 10 s); an owner silent for 6 intervals is considered dead. */
  heartbeatMs?: number;
}

export class OnDisconnectStore {
  readonly owner = `${process.pid}-${randomBytes(6).toString("hex")}`;
  private readonly ops = new Map<string, Op[]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly heartbeatMs: number;

  constructor(private readonly o: OnDisconnectOptions) {
    this.heartbeatMs = o.heartbeatMs ?? 10_000;
  }

  private get n() {
    return this.o.engine.names;
  }

  async start(): Promise<void> {
    await this.o.engine.pool.query(`insert into ${this.n.owners} (owner) values ($1) on conflict (owner) do update set heartbeat = now()`, [this.owner]);
    this.timer = setInterval(() => void this.tick().catch(this.o.engine.onError), this.heartbeatMs);
    this.timer.unref?.();
    await this.reap();
  }

  /** Stops the heartbeat. Open connections' operations are run by closedByPeer as their sockets close. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Operations of connections still registered (sockets not closed cleanly) are run now.
    for (const conn of [...this.ops.keys()]) await this.runConn(conn).catch(this.o.engine.onError);
    await this.o.engine.pool.query(`delete from ${this.n.owners} where owner = $1`, [this.owner]).catch(() => {});
  }

  private async tick(): Promise<void> {
    await this.o.engine.pool.query(`update ${this.n.owners} set heartbeat = now() where owner = $1`, [this.owner]);
    await this.reap();
  }

  /** Runs the operations of owners whose heartbeat stopped. */
  async reap(): Promise<number> {
    const pool = this.o.engine.pool;
    const dead = await pool.query(
      `delete from ${this.n.owners} where owner <> $1 and heartbeat < now() - ($2::double precision * interval '1 millisecond') returning owner`,
      [this.owner, this.heartbeatMs * 6]
    );
    let ran = 0;
    for (const { owner } of dead.rows) {
      const rows = await pool.query(`select id, conn, ns, kind, path, data, auth from ${this.n.ondisconnect} where owner = $1 order by id`, [owner]);
      for (const r of rows.rows) {
        const principal: Principal = r.auth?.admin ? { admin: true } : { admin: false, auth: r.auth?.auth ?? null };
        const op: WriteOp = r.kind === "s" ? { kind: "set", path: splitPath(r.path), data: r.data as Value } : { kind: "merge", path: splitPath(r.path), data: r.data };
        await this.execute(r.ns, op, principal);
        ran++;
      }
      await pool.query(`delete from ${this.n.ondisconnect} where owner = $1`, [owner]);
    }
    // Rows of owners that no longer exist at all (deleted without running, e.g. a crash during reap).
    await pool.query(`delete from ${this.n.ondisconnect} d where not exists (select 1 from ${this.n.owners} o where o.owner = d.owner) and d.created < now() - interval '1 hour'`);
    return ran;
  }

  async add(conn: ConnectionRef, op: WriteOp, principal: Principal): Promise<void> {
    if (!principal.admin) {
      const rules = await this.o.engine.rules(conn.ns);
      const paths = op.kind === "set" ? [op.path] : Object.keys(op.data).map((k) => [...op.path, ...splitPath(k)]);
      const source = writeSource((p) => this.o.engine.read(conn.ns, [...p]), []);
      for (const p of paths) {
        if (!(await canWrite(rules, p, { auth: principal.auth, now: Date.now(), source: { old: source.old, next: source.old } }))) {
          throw new RtdbError("permission_denied", "Permission denied");
        }
      }
    }
    const r = await this.o.engine.pool.query(
      `insert into ${this.n.ondisconnect} (owner, conn, ns, kind, path, data, auth) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb) returning id`,
      [this.owner, conn.id, conn.ns, op.kind === "set" ? "s" : "m", joinPath(op.path), JSON.stringify(op.data), JSON.stringify(principal)]
    );
    let list = this.ops.get(conn.id);
    if (!list) this.ops.set(conn.id, (list = []));
    list.push({ id: Number(r.rows[0].id), op, principal });
  }

  /** onDisconnect().cancel() at `path`: drops the operations at or below it. */
  async cancel(conn: ConnectionRef, path: string[]): Promise<void> {
    const list = this.ops.get(conn.id);
    if (!list) return;
    const keep: Op[] = [];
    const drop: number[] = [];
    for (const o of list) {
      if (contains(path, o.op.path)) {
        if (o.id !== null) drop.push(o.id);
      } else keep.push(o);
    }
    this.ops.set(conn.id, keep);
    if (drop.length) await this.o.engine.pool.query(`delete from ${this.n.ondisconnect} where id = any($1::bigint[])`, [drop]);
  }

  /** The connection ended: run its operations in order. */
  async run(conn: ConnectionRef): Promise<void> {
    await this.runConn(conn.id, conn.ns);
  }

  private async runConn(connId: string, ns?: string): Promise<void> {
    const list = this.ops.get(connId);
    this.ops.delete(connId);
    if (!list?.length) return;
    const rows = await this.o.engine.pool.query(`select ns from ${this.n.ondisconnect} where owner = $1 and conn = $2 limit 1`, [this.owner, connId]);
    const target = ns ?? rows.rows[0]?.ns;
    for (const o of list) if (target) await this.execute(target, o.op, o.principal);
    await this.o.engine.pool.query(`delete from ${this.n.ondisconnect} where owner = $1 and conn = $2`, [this.owner, connId]);
  }

  private async execute(ns: string, op: WriteOp, principal: Principal): Promise<void> {
    try {
      await this.o.engine.write(ns, principal, op);
    } catch (e: any) {
      // A write the rules now refuse is dropped, as Firebase does.
      if (e?.code !== "permission_denied" && e?.code !== "invalid_data") this.o.engine.onError(e);
    }
  }
}
