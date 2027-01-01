// FunctionsHost: serves every function a functions module exports.
//
//   https, callable  -> HTTP: /{name} and /{name}/... (the rest of the path is req.url), and the emulator layout
//                       /{projectId}/{region}/{name}/... that connectFunctionsEmulator() clients use
//   blocking         -> POST /__cinder/blocking/{beforeCreate|beforeSignIn} for the auth server (shared secret),
//                       and host.blockingHooks for an auth server in the same process
//   document, schedule -> @cinderdb/triggers TriggerRunner on the docstore database
//   event (auth, storage) -> @cinderdb/triggers EventRunner on the events database (cinder_events)
//   unsupported      -> logged at start with the reason; everything else still runs
// GET /__cinder/health answers 200 with the function list once the host is started.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { TriggerRunner, type DocumentTriggerDefinition, type ScheduleDefinition, type TriggerRunnerOptions } from "@cinderdb/triggers";
import { EventRunner, type EventRunnerOptions, type EventTriggerDefinition } from "@cinderdb/triggers/event-runner";
import type { BlockingEventName, BlockingHookRequest, BlockingHookResponse, BlockingHooks } from "@cinderdb/triggers/events";
import { BlockingHookError } from "@cinderdb/triggers/events";
import { setTokenVerifier, type TokenVerifier } from "./auth-context";
import {
  collectFunctions,
  projectId as envProjectId,
  setProjectId,
  type BlockingFunctionDefinition,
  type CallableFunctionDefinition,
  type CollectedFunction,
  type HttpsFunctionDefinition,
} from "./definitions";
import { HttpsError } from "./errors";
import { runInitCallbacks } from "./init";

export interface FunctionsHostOptions {
  /** The loaded functions module (its exports), or the collected functions. */
  module?: Record<string, unknown>;
  functions?: CollectedFunction[];
  /** Docstore pool for Firestore triggers and schedules. Default: CINDER_DATABASE_URL when such functions exist. */
  pool?: pg.Pool;
  /** Pool for the cinder_events outbox. Default: CINDER_EVENTS_DATABASE_URL, else the docstore pool. */
  eventsPool?: pg.Pool;
  /** Direct connections for LISTEN (when the pools go through PgBouncer). */
  listen?: string;
  eventsListen?: string;
  /** HTTP port (0: any free port). Default PORT, else 8080. `false`: no HTTP server (use `host.handle`). */
  port?: number | false;
  hostname?: string;
  /** Secret the auth server sends to the blocking endpoint. Default CINDER_FUNCTIONS_HOOK_SECRET. */
  hookSecret?: string;
  projectId?: string;
  /** Region in emulator-style URLs; any region is accepted. */
  region?: string;
  /** Replaces the default ID token check (@cinderdb/auth/admin getAuth().verifyIdToken). */
  verifyIdToken?: TokenVerifier;
  /** Run schedules here (default true unless CINDER_TRIGGERS_SCHEDULES=off). */
  enableSchedules?: boolean;
  triggerOptions?: Partial<TriggerRunnerOptions>;
  eventOptions?: Partial<EventRunnerOptions>;
  log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

type Routed = { name: string; def: HttpsFunctionDefinition | CallableFunctionDefinition };

function defaultLog(level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) {
  try {
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level, svc: "cinder-functions", msg, ...extra }) + "\n");
  } catch {
    /* ignore */
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  res.end(text);
}

function sendHttpsError(res: ServerResponse, e: HttpsError) {
  sendJson(res, e.httpErrorCode.status, { error: e.toJSON() });
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = typeof c === "string" ? Buffer.from(c) : (c as Buffer);
    size += b.length;
    if (size > limit) throw new HttpsError("resource-exhausted", "request too large");
    chunks.push(b);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpsError("invalid-argument", "Bad Request");
  }
}

export class FunctionsHost {
  readonly functions: CollectedFunction[];
  /** In-process blocking hooks (same contract as createBlockingHookClient). */
  readonly blockingHooks: Required<BlockingHooks>;
  triggers: TriggerRunner | null = null;
  events: EventRunner | null = null;
  private readonly routes = new Map<string, Routed>();
  private readonly blocking = new Map<BlockingEventName, { name: string; def: BlockingFunctionDefinition }>();
  private readonly log: NonNullable<FunctionsHostOptions["log"]>;
  private readonly project: string;
  private server: Server | null = null;
  private ownedPools: pg.Pool[] = [];
  private started = false;
  private ready = false;
  private _url: string | null = null;

  constructor(private readonly opts: FunctionsHostOptions) {
    this.log = opts.log ?? defaultLog;
    this.project = opts.projectId ?? envProjectId();
    this.functions = opts.functions ?? collectFunctions(opts.module ?? {});
    for (const f of this.functions) {
      const d = f.def;
      if (d.__docstoreTrigger === "https" || d.__docstoreTrigger === "callable") this.routes.set(f.name, { name: f.name, def: d });
      else if (d.__docstoreTrigger === "blocking") {
        const prev = this.blocking.get(d.event);
        if (prev) throw new Error(`only one ${d.event} blocking function is allowed (${prev.name} and ${f.name})`);
        this.blocking.set(d.event, { name: f.name, def: d });
      }
    }
    this.blockingHooks = {
      beforeCreate: (req) => this.runBlocking("beforeCreate", req),
      beforeSignIn: (req) => this.runBlocking("beforeSignIn", req),
    };
  }

  /** Base URL of the HTTP server once started (null without one). */
  get url(): string | null {
    return this._url;
  }

  private of<K extends string>(kind: K) {
    return this.functions.filter((f) => f.def.__docstoreTrigger === kind);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.opts.verifyIdToken) setTokenVerifier(this.opts.verifyIdToken);
    if (this.opts.projectId) setProjectId(this.opts.projectId);

    for (const f of this.of("unsupported")) {
      const d = f.def as { api: string; reason: string };
      this.log("warn", "function_not_supported", { function: f.name, api: d.api, reason: d.reason });
    }

    await runInitCallbacks();

    const triggerDefs = [...this.of("document"), ...this.of("schedule")].map((f) => ({ ...(f.def as DocumentTriggerDefinition | ScheduleDefinition), name: f.name }));
    const eventDefs = this.of("event").map((f) => ({ ...(f.def as EventTriggerDefinition), name: f.name }));
    let pool = this.opts.pool;
    const dbUrl = process.env.CINDER_DATABASE_URL;
    const needPool = triggerDefs.length > 0 || (eventDefs.length > 0 && !this.opts.eventsPool && !process.env.CINDER_EVENTS_DATABASE_URL);
    if (!pool && needPool) {
      if (!dbUrl) throw new Error("CINDER_DATABASE_URL is required: the module has Firestore, schedule or event triggers");
      pool = this.ownPool(dbUrl);
    }
    if (triggerDefs.length) {
      this.triggers = new TriggerRunner({
        pool: pool!,
        listen: this.opts.listen ?? process.env.CINDER_LISTEN_URL ?? dbUrl,
        definitions: triggerDefs,
        project: this.project,
        enableSchedules: this.opts.enableSchedules,
        log: this.opts.log,
        ...this.opts.triggerOptions,
      });
    }
    if (eventDefs.length) {
      const evUrl = process.env.CINDER_EVENTS_DATABASE_URL;
      const eventsPool = this.opts.eventsPool ?? (evUrl ? this.ownPool(evUrl) : pool!);
      this.events = new EventRunner({
        pool: eventsPool,
        listen: this.opts.eventsListen ?? process.env.CINDER_EVENTS_LISTEN_URL ?? evUrl ?? this.opts.listen ?? process.env.CINDER_LISTEN_URL ?? dbUrl,
        definitions: eventDefs,
        log: this.opts.log,
        ...this.opts.eventOptions,
      });
    }
    await Promise.all([this.triggers?.start(), this.events?.start()]);

    if (this.blocking.size && !this.secret()) {
      this.log("warn", "blocking_endpoint_disabled", { hint: "set CINDER_FUNCTIONS_HOOK_SECRET (at least 16 characters) on the host and the auth server" });
    }

    const port = this.opts.port === undefined ? Number(process.env.PORT || 8080) : this.opts.port;
    if (port !== false) {
      const server = createServer((req, res) => void this.handle(req, res));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, this.opts.hostname ?? "0.0.0.0", () => resolve());
      });
      this.server = server;
      const a = server.address() as AddressInfo;
      const host = this.opts.hostname && this.opts.hostname !== "0.0.0.0" ? this.opts.hostname : "127.0.0.1";
      this._url = `http://${host.includes(":") ? `[${host}]` : host}:${a.port}`;
    }
    this.ready = true;
    this.log("info", "started", {
      url: this._url,
      https: this.of("https").map((f) => f.name),
      callable: this.of("callable").map((f) => f.name),
      blocking: [...this.blocking.values()].map((b) => `${b.name} (${b.def.event})`),
      triggers: triggerDefs.map((d) => d.name),
      events: eventDefs.map((d) => d.name),
      unsupported: this.of("unsupported").map((f) => f.name),
    });
  }

  private ownPool(url: string): pg.Pool {
    const p = new pg.Pool({ connectionString: url, max: Number(process.env.CINDER_FUNCTIONS_POOL_MAX || 10) });
    p.on("error", () => {});
    this.ownedPools.push(p);
    return p;
  }

  private secret(): string | null {
    const s = this.opts.hookSecret ?? process.env.CINDER_FUNCTIONS_HOOK_SECRET ?? "";
    return s.length >= 16 ? s : null;
  }

  /** Stops the HTTP server (waiting for open requests), the runners, and closes pools the host opened. */
  async stop(): Promise<void> {
    this.ready = false;
    const s = this.server;
    this.server = null;
    if (s) {
      await new Promise<void>((resolve) => {
        s.close(() => resolve());
        (s as any).closeIdleConnections?.();
      });
    }
    await Promise.allSettled([this.triggers?.stop(), this.events?.stop()]);
    await Promise.allSettled(this.ownedPools.splice(0).map((p) => p.end()));
  }

  /** Waits until trigger and event handlers caught up with everything committed so far (tests, drains). */
  async drain(timeoutMs = 10_000): Promise<void> {
    await Promise.all([this.triggers?.drain(timeoutMs), this.events?.drain(timeoutMs)]);
  }

  /**
   * Turns Firestore, auth and storage triggers off and on, like the emulator hub's disableBackgroundTriggers /
   * enableBackgroundTriggers (development only). Events committed before turning them off are delivered first;
   * events committed while they are off are consumed without running any handler, so they never run.
   */
  async setBackgroundTriggersEnabled(enabled: boolean, timeoutMs = 10_000): Promise<void> {
    const runners = [this.triggers, this.events].filter((r): r is TriggerRunner | EventRunner => !!r);
    if (!enabled) {
      await Promise.allSettled(runners.map((r) => r.drain(timeoutMs)));
      for (const r of runners) r.skipDelivery = true;
      return;
    }
    // Consume what was committed while off (still skipped), then deliver again.
    await Promise.allSettled(runners.map((r) => r.drain(timeoutMs)));
    for (const r of runners) r.skipDelivery = false;
  }

  /** Whether background triggers run (see setBackgroundTriggersEnabled). */
  get backgroundTriggersEnabled(): boolean {
    return ![this.triggers, this.events].some((r) => r?.skipDelivery);
  }

  private async runBlocking(event: BlockingEventName, req: BlockingHookRequest): Promise<BlockingHookResponse | null> {
    const b = this.blocking.get(event);
    if (!b) return null;
    const timeoutMs = b.def.timeoutSeconds * 1000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        Promise.resolve().then(() => b.def.run({ ...req, eventId: req.eventId ?? randomUUID() })),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new HttpsError("deadline-exceeded", `${b.name} took longer than ${b.def.timeoutSeconds}s`)), timeoutMs);
        }),
      ]);
    } catch (e) {
      if (e instanceof HttpsError) throw new BlockingHookError(e.code, e.message, e.details);
      this.log("error", "blocking_function_failed", { function: b.name, error: e instanceof Error ? e.stack ?? e.message : String(e) });
      throw new BlockingHookError("internal", "INTERNAL");
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async handleBlocking(event: string, req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") return sendHttpsError(res, new HttpsError("invalid-argument", "Bad Request"));
    const secret = this.secret();
    if (!secret) return sendHttpsError(res, new HttpsError("unavailable", "blocking functions are not enabled on this host"));
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
    if (!m || !safeEqual(m[1]!, secret)) return sendHttpsError(res, new HttpsError("unauthenticated", "Unauthenticated"));
    if (event !== "beforeCreate" && event !== "beforeSignIn") return sendHttpsError(res, new HttpsError("not-found", `unknown blocking event ${event}`));
    if (!this.blocking.has(event)) return sendHttpsError(res, new HttpsError("not-found", `no ${event} blocking function is defined`));
    const body = (await readJson(req, 1024 * 1024)) as { data?: BlockingHookRequest };
    const data = body?.data;
    if (!data || typeof data !== "object" || !data.user || typeof data.user.uid !== "string" || typeof data.providerId !== "string") {
      return sendHttpsError(res, new HttpsError("invalid-argument", "Bad Request"));
    }
    try {
      const result = await this.runBlocking(event, data);
      sendJson(res, 200, { result: result ?? null });
    } catch (e) {
      const err = e as BlockingHookError;
      const code = err.code as ConstructorParameters<typeof HttpsError>[0];
      sendHttpsError(res, new HttpsError(code, err.message, err.details));
    }
  }

  /** node:http request handler; mount it in your own server when `port: false`. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = req.url ?? "/";
      const path = url.split("?")[0]!;
      if (path === "/__cinder/health") {
        return sendJson(res, this.ready ? 200 : 503, { ok: this.ready, functions: this.functions.map((f) => ({ name: f.name, kind: f.def.__docstoreTrigger })) });
      }
      const bm = /^\/__cinder\/blocking\/([A-Za-z]+)$/.exec(path);
      if (bm) return await this.handleBlocking(bm[1]!, req, res);

      const segs = path.split("/").slice(1);
      let route: Routed | undefined;
      let base = "";
      // Emulator layout first: /{project}/{region}/{name}
      if (segs.length >= 3 && segs[0] === this.project && (route = this.routes.get(safeDecode(segs[2]!)))) {
        base = `/${segs[0]}/${segs[1]}/${segs[2]}`;
      } else if (segs[0] && (route = this.routes.get(safeDecode(segs[0])))) {
        base = `/${segs[0]}`;
      }
      if (!route) return sendHttpsError(res, new HttpsError("not-found", "Function not found"));
      await route.def(req, res, base);
    } catch (e) {
      if (e instanceof HttpsError) {
        if (!res.headersSent) sendHttpsError(res, e);
        return;
      }
      this.log("error", "request_failed", { error: e instanceof Error ? e.stack ?? e.message : String(e) });
      if (!res.headersSent) sendJson(res, 500, { error: { status: "INTERNAL", message: "INTERNAL" } });
      else res.end();
    }
  }
}
