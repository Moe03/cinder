// Runtime of one sync target: its Postgres pool, Firestore and Pub/Sub clients, and the jobs (consumer, reconcile,
// completeness, existence check) wired to its configuration. Every job of every target is independent, so callers
// run targets concurrently and report each failure on its own.

import { createServer, type Server } from "node:http";
import pg from "pg";
import { readAuthority, setAuthority, type Authority } from "./apply";
import { monitoringSource, runCompleteness, type CompletenessReport } from "./completeness";
import { schemaPoolOptions, type SyncTarget } from "./config";
import { CdcConsumer } from "./consumer";
import { firestoreExists, runExistCheck, type ExistCheckReport } from "./existcheck";
import { FirestoreRest } from "./firestore-rest";
import { readModeFile } from "./mode";
import { GoogleAuth, PubsubRest } from "./pubsub-rest";
import { runReconcile, type ReconcileReport } from "./reconcile";
import { ensureCdcSchema } from "./schema";
import { ensureSchema as ensureDocstoreSchema } from "@cinderdb/core";

export type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** JSON lines on stdout: counts only, never document data or secrets. */
export function jsonLogger(target: string): Logger {
  return (msg, extra = {}) => process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), svc: "cinder-sync", target, msg, ...extra }) + "\n");
}

export interface TargetRuntimeOptions {
  /** Default: process.env.PUBSUB_EMULATOR_HOST. */
  pubsubEmulatorHost?: string;
  /** Default: process.env.FIRESTORE_EMULATOR_HOST. */
  firestoreEmulatorHost?: string;
  log?: Logger;
  /** Use this pool instead of creating one from the target's URL (it is not closed by close()). */
  pool?: pg.Pool;
}

export class TargetRuntime {
  readonly pool: pg.Pool;
  readonly log: Logger;
  private readonly ownPool: boolean;
  private readonly pubsubEmu?: string;
  private readonly firestoreEmu?: string;
  private _fs?: FirestoreRest;
  private ready?: Promise<void>;

  constructor(
    readonly cfg: SyncTarget,
    o: TargetRuntimeOptions = {}
  ) {
    this.log = o.log ?? jsonLogger(cfg.name);
    this.pubsubEmu = o.pubsubEmulatorHost ?? process.env.PUBSUB_EMULATOR_HOST;
    this.firestoreEmu = o.firestoreEmulatorHost ?? process.env.FIRESTORE_EMULATOR_HOST;
    if (o.pool) {
      this.pool = o.pool;
      this.ownPool = false;
    } else {
      if (!cfg.pgUrl) throw new Error(`target ${cfg.name}: no Postgres URL (postgres.url, postgres.urlEnv or CINDER_SYNC_PG_URL)`);
      this.pool = new pg.Pool({ connectionString: cfg.pgUrl, max: cfg.pgMax, application_name: `cinder-sync-${cfg.name}`, ...schemaPoolOptions(cfg) });
      this.ownPool = true;
    }
    this.pool.on("error", (e) => this.log("pool error", { error: String(e.message).slice(0, 200) }));
  }

  /** Firestore REST client of this target (the emulator when FIRESTORE_EMULATOR_HOST is set). Read-only use here. */
  get fs(): FirestoreRest {
    return (this._fs ??= new FirestoreRest({
      project: this.cfg.project,
      database: this.cfg.database,
      emulatorHost: this.firestoreEmu,
      keyFile: this.cfg.keyFile,
      tokenFile: this.cfg.tokenFile,
    }));
  }

  /**
   * Create the schema (when not public), the docstore tables (docstore_docs, docstore_version_seq; idempotent, so a
   * database the backfill or the server already set up is left as it is) and the live copy's tables. A non-public schema must exist before the
   * tables are created: with search_path "<schema>,public" an unqualified CREATE TABLE would otherwise land in public.
   */
  ensureSchema(): Promise<void> {
    return (this.ready ??= (async () => {
      if (this.cfg.schema !== "public") await this.pool.query(`create schema if not exists ${this.cfg.schema}`);
      await ensureDocstoreSchema(this.pool, { schema: this.cfg.schema });
      await ensureCdcSchema(this.pool);
    })());
  }

  mode() {
    return readModeFile(this.cfg.modeFile, this.cfg.defaultMode);
  }

  private pubsub(subscription: string): PubsubRest {
    if (!this.pubsubEmu && !this.cfg.keyFile) throw new Error(`target ${this.cfg.name}: credentials.keyFile is required outside the Pub/Sub emulator`);
    return new PubsubRest({ subscription, emulatorHost: this.pubsubEmu, keyFile: this.cfg.keyFile });
  }

  /** The consumer of this target, not started. */
  consumer(o: { stopAfterIdlePulls?: number } = {}): CdcConsumer {
    if (!this.cfg.subscription) throw new Error(`target ${this.cfg.name}: pubsub.subscription is required for the consumer`);
    return new CdcConsumer({
      pool: this.pool,
      apply: this.pubsub(this.cfg.subscription),
      observe: this.cfg.observeSubscription ? this.pubsub(this.cfg.observeSubscription) : undefined,
      modeFile: this.cfg.modeFile,
      defaultMode: this.cfg.defaultMode,
      log: this.log,
      database: this.cfg.database,
      project: this.cfg.project,
      rules: this.cfg.rules,
      receivedRetentionHours: this.cfg.receivedRetentionHours,
      stopAfterIdlePulls: o.stopAfterIdlePulls,
    });
  }

  /** JSON for GET /status. */
  async status(c?: CdcConsumer): Promise<Record<string, unknown>> {
    await this.ensureSchema();
    const q = (sql: string) => this.pool.query(sql);
    const [last, dl, rec, conflicts, authority, comp, exist] = await Promise.all([
      q(`select minute, received, applied, stale, skipped, held, dead, conflict, lag_ms_max, case when received > 0 then lag_ms_sum / greatest(received, 1) end lag_ms_avg
         from cdc_minute_stats order by minute desc limit 10`),
      q(`select count(*)::int n, max(at) last from cdc_dead_letters`),
      q(`select at, sampled, equal, mismatched, unsettled, repaired from cdc_reconcile_runs order by id desc limit 3`),
      q(`select count(*)::int n, count(*) filter (where resolved_at is null)::int open, max(at) last from cdc_conflicts`),
      readAuthority(this.pool),
      q(`select sum(firestore)::bigint f, sum(received)::bigint r, sum(fs_deletes)::bigint fd, sum(recv_deletes)::bigint rd from cdc_completeness where minute > now() - interval '1 hour'`),
      q(`select at, mode, checked, still_exist, gone_delivered, gone_missed, gone_pending, unbaselined, repaired from cdc_exist_runs order by id desc limit 3`),
    ]);
    return {
      target: this.cfg.name,
      database: this.cfg.database,
      schema: this.cfg.schema,
      consumer: c?.status ?? null,
      rules: this.cfg.rules.source,
      authority,
      conflicts: conflicts.rows[0],
      minutes: last.rows,
      deadLetters: dl.rows[0],
      reconcile: rec.rows,
      completenessLastHour: comp.rows[0],
      existCheck: exist.rows,
    };
  }

  /** Run the consumer until stop() (or the signal), with the status server when statusPort is set. */
  async runConsumer(signal?: AbortSignal): Promise<void> {
    await this.ensureSchema();
    const c = this.consumer();
    const server = this.cfg.statusPort ? await this.statusServer(c, this.cfg.statusPort) : null;
    signal?.addEventListener("abort", () => c.stop(), { once: true });
    this.log("consumer starting", {
      database: this.cfg.database,
      schema: this.cfg.schema,
      subscription: this.cfg.subscription?.split("/").pop(),
      status: server ? `127.0.0.1:${this.cfg.statusPort}` : "off",
      rules: this.cfg.rules.source,
    });
    try {
      await c.run();
    } finally {
      // The status server keeps the event loop alive; without this a stop never exits.
      if (server) await new Promise<void>((r) => server.close(() => r()));
      this.log("consumer stopped");
    }
  }

  /** GET /status (JSON counts) and /healthz on 127.0.0.1 only. Works on Node and Bun. */
  private statusServer(c: CdcConsumer, port: number): Promise<Server> {
    const server = createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      if (path !== "/status") return void res.writeHead(404).end("not found");
      this.status(c).then(
        (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body)),
        (e) => res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String((e as Error).message).slice(0, 200) }))
      );
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
  }

  /** One reconcile pass. Skipped once the Postgres side is the write authority (Firestore is no longer the reference). */
  async reconcile(): Promise<ReconcileReport | null> {
    await this.ensureSchema();
    if ((await readAuthority(this.pool)).authority === "postgres") {
      this.log("reconcile skipped: the Postgres side is the write authority, Firestore is no longer the reference");
      return null;
    }
    const rep = await runReconcile({
      pool: this.pool,
      fetch: (paths) => this.fs.batchGet(paths),
      database: this.cfg.database,
      rules: this.cfg.rules,
      modeFile: this.cfg.modeFile,
      defaultMode: this.cfg.defaultMode,
      random: this.cfg.reconcile.random,
      recent: this.cfg.reconcile.recent,
      largeGroups: this.cfg.reconcile.largeGroups,
    });
    this.log("reconcile", { ...rep, applyCounts: undefined });
    return rep;
  }

  /** One completeness pass (Cloud Monitoring, needs credentials.keyFile). */
  async completeness(): Promise<CompletenessReport> {
    await this.ensureSchema();
    if (!this.cfg.keyFile) throw new Error(`target ${this.cfg.name}: credentials.keyFile is required for the completeness check`);
    const auth = new GoogleAuth(this.cfg.keyFile);
    const rep = await runCompleteness(this.pool, monitoringSource(() => auth.accessToken(), this.cfg.project, this.cfg.database));
    this.log("completeness", rep as unknown as Record<string, unknown>);
    if (rep.alert) this.log("ALERT completeness gap (upserts)", { gap: rep.gap, gapPct: rep.gapPct, slack: rep.slack, minutes: rep.minutes });
    return rep;
  }

  /** One existence-check pass (catches deletes that were never delivered). */
  async existCheck(): Promise<ExistCheckReport> {
    await this.ensureSchema();
    const rep = await runExistCheck({
      pool: this.pool,
      exists: firestoreExists(this.fs),
      database: this.cfg.database,
      rules: this.cfg.rules,
      modeFile: this.cfg.modeFile,
      defaultMode: this.cfg.defaultMode,
      newPerRun: this.cfg.existCheck.newPerRun,
      maxWatch: this.cfg.existCheck.maxWatch,
      ratePerSec: this.cfg.existCheck.ratePerSec,
      extraWeights: this.cfg.existCheck.weights,
    });
    const { missedIds, ...counts } = rep;
    this.log("existcheck", counts as unknown as Record<string, unknown>);
    if (rep.goneMissed > 0) this.log("ALERT missed deletes", { n: rep.goneMissed, byColl: rep.missedByColl, ids: missedIds });
    return rep;
  }

  async readAuthority(): Promise<Authority> {
    await this.ensureSchema();
    return readAuthority(this.pool);
  }

  /** Set the write authority ('postgres' = the cutover fence, 'firestore' = rollback). */
  async setAuthority(want: Authority["authority"], note: string): Promise<Authority> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      return await setAuthority(client, want, note);
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.ownPool) await this.pool.end().catch(() => {});
  }
}
