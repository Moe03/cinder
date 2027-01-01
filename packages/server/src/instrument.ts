// The metrics a cinder process exports on /metrics, and the taps that feed them.
//
//   gateway    connections, sessions, subscriptions; messages by type; request latency by type and outcome
//              (time from a request arriving to its answer: `res` for get / query / count / write, the initial
//              snapshot for `sub`, the `auth` answer for token refreshes); writes, write ops, policy denials and
//              rejected tokens (from the gateway's audit hook)
//   rest       requests by route and status, latency by route, write ops
//   http       requests and latency of the other roles (auth, storage, console), by role and status class
//   changefeed watermark, head version, lag in versions and seconds, events, reconnects
//   postgres   reachability, ping time, pool connections by state
//   functions  deliveries, failures, dead letters, schedule runs
//   process    CPU, resident memory, heap, start time, event loop lag
//
// The gateway tap reads only each message's type and request id (from the first and last bytes of the frame, with a
// full parse only for small frames that do not match the usual layout). It never looks at document data.

import type { Pool } from "pg";
import type { ChangeFeed, Gateway } from "@cinderdb/realtime";
import type { GatewayAuditEvent } from "@cinderdb/realtime/gateway";
import type { RestRequestInfo } from "@cinderdb/rest";
import { Metrics, type Counter, type Histogram } from "./metrics";

const MESSAGE_TYPES = new Set(["hello", "auth", "ping", "get", "query", "count", "write", "sub", "unsub"]);
const TIMED_TYPES = new Set(["get", "query", "count", "write", "sub", "auth"]);
const MAX_PENDING_PER_SOCKET = 1024;
const HEAD_RE = /^\{"t":"([a-z_]{1,16})"(?:,"id":"([^"\\]{1,64})")?/;
const TAIL_ID_RE = /,"id":"([^"\\]{1,64})"\}$/;
const REPLY_RE = /^\{"t":"(res|auth|snap)","id":"([^"\\]{1,64})"(?:,"ok":(true|false))?/;

export interface EventStatsSource {
  readonly stats: { delivered: number; failed: number; deadLettered: number };
}

export interface TriggerStatsSource {
  readonly stats: { delivered: number; failed: number; deadLettered: number; scheduleRuns: number };
}

export interface ServerMetrics {
  readonly registry: Metrics;
  /** Feed the gateway's audit events in (compose with your own onAudit). */
  onAudit(e: GatewayAuditEvent): void;
  /** Feed REST request infos in (compose with your own onRestRequest). */
  onRest(info: RestRequestInfo): void;
  /** One finished HTTP request of another role. */
  observeHttp(role: string, status: number, seconds: number): void;
  attachGateway(gateway: Gateway): void;
  attachFeed(feed: ChangeFeed, pool: Pool): void;
  attachPool(pool: Pool, name: string): void;
  attachTriggers(source: TriggerStatsSource): void;
  /** Counts auth and storage event deliveries of the functions host (cinder_events outbox). */
  attachEvents(source: EventStatsSource): void;
  /** Records one TTL sweep: deleted and skipped documents, errors, duration. */
  recordTtlSweep(r: { deleted: number; skipped: number; errors: number; seconds: number; failed?: boolean }): void;
  setRoles(roles: readonly string[]): void;
  render(): Promise<string>;
}

function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

export function createServerMetrics(opts: { version?: string } = {}): ServerMetrics {
  const m = new Metrics();

  m.gauge("cinder_build_info", "Cinder build information (always 1).", ["version"]).set({ version: opts.version ?? "dev" }, 1);
  const roleGauge = m.gauge("cinder_role_enabled", "Roles this process serves (1 = on).", ["role"]);

  // gateway
  const gwConnections = m.gauge("cinder_gateway_connections", "Open WebSocket connections.");
  const gwSessions = m.gauge("cinder_gateway_sessions", "Browser sessions, connected or parked for resume.");
  const gwParked = m.gauge("cinder_gateway_parked_sessions", "Sessions whose socket dropped, kept for resume.");
  const gwSubs = m.gauge("cinder_gateway_subscriptions", "Live listeners (document and query subscriptions).");
  const gwMessages = m.counter("cinder_gateway_messages_total", "WebSocket messages received, by message type.", ["type"]);
  const gwLatency = m.histogram("cinder_gateway_request_duration_seconds", "Time from a gateway request to its answer, by type and outcome.", ["type", "outcome"]);
  const gwWrites = m.counter("cinder_gateway_writes_total", "Browser write batches, by outcome (committed, denied, failed).", ["outcome"]);
  const gwWriteOps = m.counter("cinder_gateway_write_ops_total", "Operations in committed browser writes, by op.", ["op"]);
  const denies = m.counter("cinder_policy_denies_total", "Requests the access policy denied, by access kind.", ["access"]);
  const unauth = m.counter("cinder_gateway_unauthenticated_total", "Rejected or expired browser tokens.");

  // rest
  const restReqs = m.counter("cinder_rest_requests_total", "REST API requests, by route and status class.", ["route", "status"]);
  const restLatency = m.histogram("cinder_rest_request_duration_seconds", "REST API latency, by route.", ["route"]);
  const restOps = m.counter("cinder_rest_write_ops_total", "Operations in REST commits, by op.", ["op"]);

  // other roles
  const ttlSweeps = m.counter("cinder_ttl_sweeps_total", "TTL sweeps, by outcome (ok, partial, failed).", ["outcome"]);
  const ttlDeleted = m.counter("cinder_ttl_deleted_total", "Documents the TTL sweeper deleted because their TTL field is in the past.");
  const ttlSkipped = m.counter("cinder_ttl_skipped_total", "Expired documents left in place because they changed during the sweep.");
  const ttlDuration = m.histogram("cinder_ttl_sweep_duration_seconds", "Duration of one TTL sweep.");
  const httpReqs = m.counter("cinder_http_requests_total", "HTTP requests of the auth, storage and console roles, by role and status class.", ["role", "status"]);
  const httpLatency = m.histogram("cinder_http_request_duration_seconds", "HTTP latency of the auth, storage and console roles, by role.", ["role"]);

  const observeHttp = (role: string, status: number, seconds: number) => {
    httpReqs.inc({ role, status: statusClass(status) });
    httpLatency.observe({ role }, seconds);
  };

  // process
  const cpu = m.counter("process_cpu_seconds_total", "User and system CPU time spent, in seconds.");
  const rss = m.gauge("process_resident_memory_bytes", "Resident memory size, in bytes.");
  const heap = m.gauge("process_heap_bytes", "JavaScript heap in use, in bytes.");
  m.gauge("process_start_time_seconds", "Start time of the process since the Unix epoch, in seconds.").set(Math.round(Date.now() / 1000 - process.uptime()));
  const loopLag = m.gauge("nodejs_eventloop_lag_seconds", "Event loop lag: how late a 500 ms timer fired, last sample, in seconds.");
  let lagSample = 0;
  let expected = performance.now() + 500;
  const lagTimer = setInterval(() => {
    const now = performance.now();
    lagSample = Math.max(0, now - expected) / 1000;
    expected = now + 500;
  }, 500);
  lagTimer.unref?.();
  m.onCollect(() => {
    const u = process.cpuUsage();
    cpu.setTotal({}, (u.user + u.system) / 1e6);
    const mem = process.memoryUsage();
    rss.set(mem.rss);
    heap.set(mem.heapUsed);
    loopLag.set(lagSample);
  });

  return {
    registry: m,

    onAudit(e) {
      if (e.kind === "denied") {
        denies.inc({ access: String(e.access ?? "unknown") });
        if (e.access === "write") gwWrites.inc({ outcome: "denied" });
      }
      else if (e.kind === "unauthenticated") unauth.inc();
      else if (e.kind === "write") {
        gwWrites.inc({ outcome: "committed" });
        for (const op of e.ops ?? []) gwWriteOps.inc({ op: op.op });
      } else if (e.kind === "write_failed") gwWrites.inc({ outcome: "failed" });
    },

    onRest(info) {
      restReqs.inc({ route: info.route, status: statusClass(info.status) });
      restLatency.observe({ route: info.route }, info.ms / 1000);
      for (const [op, n] of Object.entries(info.ops ?? {})) restOps.inc({ op }, n);
    },

    observeHttp,

    attachGateway(gateway) {
      m.onCollect(() => {
        const s = gateway.stats;
        gwConnections.set(s.connections);
        gwSessions.set(s.sessions);
        gwParked.set(s.parkedSessions);
        gwSubs.set(s.subs);
      });
      tapGateway(gateway, gwMessages, gwLatency);
    },

    attachFeed(feed, pool) {
      const watermark = m.gauge("cinder_changefeed_watermark", "Highest docstore version the change feed has delivered.", ["schema"]);
      const headG = m.gauge("cinder_changefeed_head_version", "Highest docstore version written.", ["schema"]);
      const lagV = m.gauge("cinder_changefeed_lag_versions", "Versions written but not yet delivered by the change feed.", ["schema"]);
      const lagS = m.gauge("cinder_changefeed_lag_seconds", "Age of the oldest write the change feed has not delivered yet (0 when caught up).", ["schema"]);
      const events = m.counter("cinder_changefeed_events_total", "Document changes the change feed delivered.", ["schema"]);
      const reconnects = m.counter("cinder_changefeed_reconnects_total", "Reconnects of the change feed's LISTEN connection.", ["schema"]);
      const schema = feed.schema;
      const T = `"${schema.replace(/"/g, '""')}".docstore_docs`;
      m.onCollect(async () => {
        const wm = feed.watermark;
        watermark.set({ schema }, wm);
        events.setTotal({ schema }, feed.stats.events);
        reconnects.setTotal({ schema }, feed.stats.reconnects);
        const r = await pool.query(
          `select (select coalesce(max(version), 0) from ${T}) as head,
                  (select extract(epoch from now() - update_time) from ${T} where version > $1 order by version limit 1) as age`,
          [wm]
        );
        const head = Number(r.rows[0].head);
        headG.set({ schema }, head);
        lagV.set({ schema }, Math.max(0, head - wm));
        lagS.set({ schema }, Math.max(0, Number(r.rows[0].age ?? 0)));
      });
    },

    attachPool(pool, name) {
      const conns = m.gauge("cinder_pg_pool_connections", "Postgres pool connections, by pool and state.", ["pool", "state"]);
      const up = m.gauge("cinder_pg_up", "Whether Postgres answered the last scrape's ping (1) or not (0).", ["pool"]);
      const ping = m.gauge("cinder_pg_ping_seconds", "Round trip of the last scrape's ping to Postgres, in seconds.", ["pool"]);
      m.onCollect(async () => {
        conns.set({ pool: name, state: "total" }, pool.totalCount);
        conns.set({ pool: name, state: "idle" }, pool.idleCount);
        conns.set({ pool: name, state: "waiting" }, pool.waitingCount);
        const t0 = performance.now();
        try {
          await Promise.race([pool.query("select 1"), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000).unref?.())]);
          up.set({ pool: name }, 1);
          ping.set({ pool: name }, (performance.now() - t0) / 1000);
        } catch {
          up.set({ pool: name }, 0);
        }
      });
    },

    attachTriggers(source) {
      const delivered = m.counter("cinder_functions_delivered_total", "Trigger events delivered to a handler that succeeded.");
      const failed = m.counter("cinder_functions_failed_total", "Failed trigger deliveries (each retry counts).");
      const dead = m.counter("cinder_functions_dead_lettered_total", "Trigger events moved to the dead-letter table.");
      const runs = m.counter("cinder_functions_schedule_runs_total", "Scheduled function runs.");
      m.onCollect(() => {
        delivered.setTotal({}, source.stats.delivered);
        failed.setTotal({}, source.stats.failed);
        dead.setTotal({}, source.stats.deadLettered);
        runs.setTotal({}, source.stats.scheduleRuns);
      });
    },

    attachEvents(source) {
      const delivered = m.counter("cinder_events_delivered_total", "Auth and storage events delivered to a handler that succeeded.");
      const failed = m.counter("cinder_events_failed_total", "Failed auth and storage event deliveries (each retry counts).");
      const dead = m.counter("cinder_events_dead_lettered_total", "Auth and storage events moved to the dead-letter table.");
      m.onCollect(() => {
        delivered.setTotal({}, source.stats.delivered);
        failed.setTotal({}, source.stats.failed);
        dead.setTotal({}, source.stats.deadLettered);
      });
    },

    recordTtlSweep(r) {
      ttlSweeps.inc({ outcome: r.failed ? "failed" : r.errors ? "partial" : "ok" });
      ttlDeleted.inc({}, r.deleted);
      ttlSkipped.inc({}, r.skipped);
      ttlDuration.observe({}, r.seconds);
    },

    setRoles(roles) {
      roleGauge.reset();
      for (const r of roles) roleGauge.set({ role: r }, 1);
    },

    render: () => m.render(),
  };
}

function frameText(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (raw instanceof Buffer) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return null;
}

/** Message type and request id of an incoming frame, without parsing large frames. */
export function peekRequest(text: string): { t: string; id?: string } | null {
  const head = HEAD_RE.exec(text.length > 256 ? text.slice(0, 256) : text);
  if (head) {
    const id = head[2] ?? TAIL_ID_RE.exec(text.length > 128 ? text.slice(-128) : text)?.[1];
    return { t: head[1], id };
  }
  if (text.length > 8192) return null;
  try {
    const m = JSON.parse(text);
    if (m && typeof m === "object" && typeof m.t === "string") return { t: m.t, id: typeof m.id === "string" ? m.id : undefined };
  } catch {
    // not JSON: the gateway answers it
  }
  return null;
}

function tapGateway(gateway: Gateway, messages: Counter, latency: Histogram): void {
  gateway.wss.on("connection", (ws: any) => {
    const pending = new Map<string, { t: string; at: number }>();
    ws.prependListener("message", (raw: unknown) => {
      const text = frameText(raw);
      if (text === null) return;
      const req = peekRequest(text);
      if (!req) return;
      messages.inc({ type: MESSAGE_TYPES.has(req.t) ? req.t : "other" });
      if (req.id && TIMED_TYPES.has(req.t) && pending.size < MAX_PENDING_PER_SOCKET) pending.set(req.id, { t: req.t, at: performance.now() });
    });
    const send = ws.send.bind(ws);
    ws.send = (data: unknown, ...rest: unknown[]) => {
      if (pending.size && typeof data === "string") {
        const r = REPLY_RE.exec(data.length > 160 ? data.slice(0, 160) : data);
        if (r) {
          const p = pending.get(r[2]);
          // A subscription is answered by its first snapshot, or by a failed `res`.
          if (p && (r[1] !== "snap" || p.t === "sub") && (r[1] !== "res" || p.t !== "sub" || r[3] === "false")) {
            pending.delete(r[2]);
            latency.observe({ type: p.t, outcome: r[3] === "false" ? "error" : "ok" }, (performance.now() - p.at) / 1000);
          }
        }
      }
      return send(data, ...rest);
    };
    ws.once("close", () => pending.clear());
  });
}

