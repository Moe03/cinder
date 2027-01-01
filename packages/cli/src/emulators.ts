// cinder emulators:start / cinder emulators:exec: Cinder's stand-in for `firebase emulators:start|exec`, for local
// development and tests. It reads the same firebase.json and serves, on the ports in its `emulators` block:
//
//   firestore   Firestore (gRPC, REST, WebChannel) on Postgres, firestore.rules enforced by @cinderdb/rules
//   storage     Firebase Storage REST (+ the Cloud Storage JSON API), in memory, storage.rules enforced
//   auth        the Identity Toolkit and Secure Token REST APIs (what firebase/auth and firebase-admin call) on
//               @cinderdb/auth in the same database: email/password, anonymous, custom tokens; email links and codes
//               are printed instead of sent, as in the Auth emulator, and served on /emulator/v1/...; auth.user.created/deleted feed auth triggers
//   functions   the functions folder (functions.source) on @cinderdb/functions: HTTPS and callable functions at
//               /{project}/{region}/{name}, Firestore, auth and storage triggers through the cinder_events outbox
//   database    the Realtime Database (WebSocket, long polling, REST) on @cinderdb/database in the same Postgres,
//               every namespace, database.rules.json enforced (open without a rules file, as in the emulator)
//   hub         GET /emulators, PUT /functions/disableBackgroundTriggers and /functions/enableBackgroundTriggers
//
// plus the emulator-only endpoints test tools use: PUT /emulator/v1/projects/{p}:securityRules,
// DELETE /emulator/v1/projects/{p}/databases/(default)/documents (Firestore port), PUT /internal/setRules and
// POST /internal/reset (Storage port), PUT /.settings/rules.json (Database port), and the emulators' trust model: the token "owner" skips the rules and unsigned mockUserToken JWTs
// are accepted. That is why this is a development command only: it never starts from `cinder serve`, it binds
// 127.0.0.1 by default, it refuses NODE_ENV=production, and it refuses a database URL that does not point at localhost
// unless --allow-remote-db.
//
//   cinder emulators:start [--only firestore,storage,functions] [--project demo-x] [--config firebase.json]
//   cinder emulators:exec [--only ...] "<command>"    starts, runs the command with the emulator env vars, stops
//
// Env: CINDER_DATABASE_URL (local Postgres; holds the emulated data), CINDER_EMULATORS_DEBUG=1 (functions host
// info logs: deliveries, starts).

import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import pg from "pg";

export const EMULATOR_USAGE = `usage: cinder emulators:start [options]
       cinder emulators:exec [options] "<command>"

  --only a,b          services to start (firestore, storage, functions, auth, database; default: every one in firebase.json)
  --project ID        project id (default: .firebaserc "default", GCLOUD_PROJECT, else demo-cinder)
  --config FILE       firebase.json (default ./firebase.json)
  --allow-remote-db   allow a CINDER_DATABASE_URL that is not on localhost

Env: CINDER_DATABASE_URL (local Postgres), CINDER_EMULATORS_DEBUG=1 (functions host info logs).
Development only: the rules can be swapped and the data wiped by anyone who reaches the ports.
`;

type Service = "firestore" | "storage" | "functions" | "auth" | "database";
const SERVED: Service[] = ["firestore", "storage", "functions", "auth", "database"];

export interface EmulatorsOptions {
  /** Folder of firebase.json (paths in it are relative to it). */
  configFile: string;
  only?: Service[];
  projectId?: string;
  databaseUrl?: string;
  allowRemoteDb?: boolean;
  host?: string;
  log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

export interface RunningEmulators {
  projectId: string;
  ports: Partial<Record<Service | "hub", number>>;
  /** FIRESTORE_EMULATOR_HOST, FIREBASE_STORAGE_EMULATOR_HOST, FIREBASE_EMULATOR_HUB, ... */
  env: Record<string, string>;
  stop(): Promise<void>;
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"));
}

function defaultProject(dir: string): string {
  const rc = join(dir, ".firebaserc");
  if (existsSync(rc)) {
    try {
      const p = readJson(rc)?.projects?.default;
      if (typeof p === "string" && p) return p;
    } catch {}
  }
  return process.env.GCLOUD_PROJECT || process.env.CINDER_PROJECT_ID || "demo-cinder";
}

function isLocalDb(url: string): boolean {
  try {
    const u = new URL(url);
    return ["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(u.hostname);
  } catch {
    return false;
  }
}

function listenHttp(handler: (req: IncomingMessage, res: ServerResponse) => void, port: number, host: string): Promise<Server> {
  return new Promise((resolveP, reject) => {
    const s = createServer(handler);
    s.once("error", reject);
    s.listen(port, host, () => resolveP(s));
  });
}

const closeHttp = (s: Server) =>
  new Promise<void>((r) => {
    s.close(() => r());
    s.closeAllConnections?.();
  });

/** Storage rules from firebase.json: `"storage": {"rules": f}` or `"storage": [{"bucket": b, "rules": f}, ...]`. */
function storageRulesOf(cfg: any, dir: string): string | Array<{ bucket: string; rules: string }> | undefined {
  const s = cfg.storage;
  if (!s) return undefined;
  const read = (f: string) => readFileSync(isAbsolute(f) ? f : join(dir, f), "utf8");
  if (Array.isArray(s)) return s.filter((x) => x?.rules).map((x) => ({ bucket: String(x.bucket ?? x.target), rules: read(x.rules) }));
  return s.rules ? read(s.rules) : undefined;
}

/** Database rules from firebase.json: `"database": {"rules": f}`, or `[{"instance": ns, "rules": f}, ...]`. */
function databaseRulesOf(cfg: any, dir: string): { all?: string; byInstance: Array<{ ns: string; rules: string }> } {
  const d = cfg.database;
  const read = (f: string) => readFileSync(isAbsolute(f) ? f : join(dir, f), "utf8");
  if (Array.isArray(d)) return { byInstance: d.filter((x) => x?.rules).map((x) => ({ ns: String(x.instance ?? x.target), rules: read(x.rules) })) };
  return { all: d?.rules ? read(d.rules) : undefined, byInstance: [] };
}

export async function startEmulators(o: EmulatorsOptions): Promise<RunningEmulators> {
  const log = o.log ?? ((level, msg, extra) => process.stderr.write(`${level === "info" ? "i" : level === "warn" ? "!" : "x"}  emulators: ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`));
  if (process.env.NODE_ENV === "production") throw new Error("cinder emulators: anyone who reaches the ports is an admin, so this is refused with NODE_ENV=production");
  const dir = dirname(resolve(o.configFile));
  const cfg = readJson(resolve(o.configFile));
  const emu = cfg.emulators ?? {};
  const projectId = o.projectId ?? defaultProject(dir);
  const host = o.host ?? "127.0.0.1";
  const configured = (Object.keys(emu) as string[]).filter((k) => (SERVED as string[]).includes(k)) as Service[];
  const wanted = (o.only ?? configured).filter((s) => configured.includes(s) || o.only);
  for (const s of wanted) {
    if (!SERVED.includes(s)) throw new Error(`cinder emulators: the ${s} emulator is not available in Cinder (it serves ${SERVED.join(", ")})`);
    if (!emu[s]?.port) throw new Error(`cinder emulators: firebase.json has no emulators.${s}.port`);
  }
  const ports: RunningEmulators["ports"] = {};
  for (const s of wanted) ports[s] = Number(emu[s].port);
  ports.hub = Number(emu.hub?.port ?? 4400);

  const closers: Array<() => Promise<unknown>> = [];
  const stop = async () => {
    for (const c of closers.splice(0)) await c().catch((e) => log("warn", "stop failed", { error: String(e) }));
  };
  try {
    const needDb = wanted.some((s) => s !== "storage") || wanted.includes("storage");
    const databaseUrl = o.databaseUrl ?? process.env.CINDER_DATABASE_URL;
    let pool: pg.Pool | null = null;
    if (needDb) {
      if (!databaseUrl) throw new Error("cinder emulators: set CINDER_DATABASE_URL to a local Postgres database (it holds the emulated data)");
      if (!isLocalDb(databaseUrl) && !o.allowRemoteDb) throw new Error("cinder emulators: CINDER_DATABASE_URL is not on localhost; pass --allow-remote-db if that is really a development database");
      pool = new pg.Pool({ connectionString: databaseUrl, max: 20 });
      pool.on("error", () => {});
      closers.unshift(() => pool!.end());
    }

    const [{ DocStore, decodeData, ensureSchema }, { installChangeFeed, ChangeFeed, SubscriptionHub, loadCoreEngine }, { createRulesEmulator }, wire] = await Promise.all([
      import("@cinderdb/core"),
      import("@cinderdb/realtime"),
      import("@cinderdb/rules/emulator"),
      import("@cinderdb/wire"),
    ]);
    const { decodeEmulatorToken, emulatorTokenAuth, createFirestoreEmulatorHandler } = await import("@cinderdb/wire/emulator");
    if (pool) {
      await ensureSchema(pool);
      await installChangeFeed(pool, "public");
    }
    const store = pool ? new DocStore(pool, { schema: "public" }) : null;
    const data = {
      async getDoc(path: string) {
        const d = store ? await store.get(path) : null;
        return d ? (decodeData(d.data as any) as Record<string, unknown>) : null;
      },
    };

    // Storage, in memory like the Storage emulator; its events feed storage triggers.
    let storage: any = null;
    let resetStorage = () => {};
    if (wanted.includes("storage")) {
      const [{ createStorage }, { MemoryAdapter }, { outboxEventSink }] = await Promise.all([
        import("@cinderdb/storage"),
        import("@cinderdb/storage/adapters/memory"),
        import("@cinderdb/storage/outbox"),
      ]);
      const adapter = new MemoryAdapter();
      resetStorage = () => adapter.objects.clear();
      storage = createStorage({ adapter, defaultBucket: cfg.storage?.bucket ?? `${projectId}.appspot.com`, onEvent: pool ? outboxEventSink(pool) : undefined });
    }
    const { metadataReader } = await import("@cinderdb/rules");
    const firestoreRulesFile = wanted.includes("firestore") ? cfg.firestore?.rules : undefined;
    const rules = createRulesEmulator({
      projectId,
      data,
      firestoreRules: firestoreRulesFile ? readFileSync(isAbsolute(firestoreRulesFile) ? firestoreRulesFile : join(dir, firestoreRulesFile), "utf8") : undefined,
      storageRules: storage ? storageRulesOf(cfg, dir) : undefined,
      storage: storage
        ? {
            auth: (request: Request) => {
              const t = /^(?:Bearer|Firebase)\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
              const d = t ? decodeEmulatorToken(t) : null;
              return d ? { uid: d.uid, claims: d.claims } : null;
            },
            getMetadata: metadataReader(storage),
          }
        : undefined,
      log: (level, msg, extra) => log(level, msg, extra),
    });
    if (!firestoreRulesFile && wanted.includes("firestore")) log("warn", "no firestore.rules in firebase.json: every Firestore request is allowed (as in the Firestore emulator)");

    if (wanted.includes("firestore")) {
      const feed = new ChangeFeed({ pool: pool!, listen: databaseUrl!, install: false, onError: () => {} });
      await feed.start();
      const hub = new SubscriptionHub({ feed, engine: await loadCoreEngine(), onError: () => {} } as any);
      closers.unshift(async () => {
        hub.close();
        await feed.stop();
      });
      const server = wire.createWireServer({
        pool: pool!,
        projectId,
        policy: rules.policy,
        authenticate: emulatorTokenAuth(),
        adminTokens: ["owner"],
        allowCollectionGroupList: true,
        allowAnonymousWrites: true,
        realtime: { hub },
        http: [rules.handle, createFirestoreEmulatorHandler({ pool: pool!, projectId })],
        onError: (e) => log("warn", "firestore error", { error: e instanceof Error ? e.message : String(e) }),
      });
      await server.listen(ports.firestore!, host);
      closers.unshift(() => server.close());
    }

    if (storage) {
      const { createHmac, randomBytes } = await import("node:crypto");
      const secret = randomBytes(32).toString("hex");
      const handlers = [
        rules.handle,
        wire.createFirebaseStorageHandler({ storage, secret, authorize: rules.authorize as any, onError: (e) => log("warn", "storage error", { error: String(e) }) }),
        wire.createGcsJsonApiHandler({ storage, secret: createHmac("sha256", secret).update("gcs").digest("hex"), access: { tokens: [], ownerFrom: ["127.0.0.1", "::1"] }, devBuckets: true }),
      ];
      const s = await listenHttp(
        (req, res) =>
          void (async () => {
            // The Storage emulator's own endpoint: test suites empty every bucket with it between tests.
            if (req.method === "POST" && req.url === "/internal/reset") {
              resetStorage();
              res.writeHead(200, { "content-type": "text/plain" }).end("OK");
              return;
            }
            for (const h of handlers) if (await h(req, res)) return;
            res.writeHead(501, { "content-type": "text/plain" }).end("Not Implemented");
          })().catch((e) => {
            log("warn", "storage error", { error: String(e) });
            if (!res.headersSent) res.writeHead(500).end();
          }),
        ports.storage!,
        host
      );
      closers.unshift(() => closeHttp(s));
    }

    if (wanted.includes("database")) {
      const { createDatabaseServer } = await import("@cinderdb/database");
      const rtdbRules = databaseRulesOf(cfg, dir);
      const server = createDatabaseServer({
        pool: pool!,
        listenUrl: databaseUrl!,
        namespaces: "any",
        defaultNamespace: `${projectId}-default-rtdb`,
        emulatorMode: true,
        ...(rtdbRules.all !== undefined ? { defaultRules: rtdbRules.all } : {}),
        onError: (e) => log("warn", "database error", { error: e instanceof Error ? e.message : String(e) }),
      });
      closers.unshift(() => server.close());
      await server.start();
      // The data stays in Postgres; the rules are the ones of firebase.json again, not what an earlier run loaded.
      await server.engine.resetRules();
      for (const x of rtdbRules.byInstance) await server.engine.setRules(x.ns, x.rules);
      if (rtdbRules.all === undefined && !rtdbRules.byInstance.length) log("warn", "no database rules in firebase.json: every Realtime Database request is allowed (as in the Database emulator)");
      await server.listen(ports.database!, host);
    }

    let functionsHost: import("@cinderdb/functions/host").FunctionsHost | null = null;
    if (wanted.includes("functions")) {
      const source = cfg.functions?.source ?? (Array.isArray(cfg.functions) ? cfg.functions[0]?.source : undefined) ?? "functions";
      const [{ FunctionsHost }, { loadFunctionsModule }] = await Promise.all([import("@cinderdb/functions/host"), import("@cinderdb/functions/load")]);
      const loaded = await loadFunctionsModule(isAbsolute(source) ? source : join(dir, source));
      process.env.GCLOUD_PROJECT ??= projectId;
      functionsHost = new FunctionsHost({
        module: loaded.module,
        pool: pool!,
        eventsPool: pool!,
        listen: databaseUrl,
        eventsListen: databaseUrl,
        port: ports.functions!,
        hostname: host,
        projectId,
        enableSchedules: false,
        verifyIdToken: async (t) => {
          const d = decodeEmulatorToken(t);
          if (!d || !d.uid) throw new Error("invalid token");
          return { ...(d.claims as Record<string, unknown>), uid: d.uid };
        },
        triggerOptions: { pollIntervalMs: 200 },
        eventOptions: { pollIntervalMs: 200 },
        log: (level, msg, extra) => (level === "info" && !process.env.CINDER_EMULATORS_DEBUG ? undefined : log(level, `functions ${msg}`, extra)),
      });
      await functionsHost.start();
      const h = functionsHost;
      closers.unshift(() => h.stop());
    }

    if (wanted.includes("auth")) {
      const [{ createAuthServer }, { Auth }, { createIdentityToolkitHandler, createAuthEmulatorStore }, { createHash }] = await Promise.all([
        import("@cinderdb/auth"),
        import("@cinderdb/auth/admin"),
        import("@cinderdb/wire"),
        import("node:crypto"),
      ]);
      const baseURL = `http://${host}:${ports.auth}`;
      // The users stay in the database across restarts (like the Firestore data), and so do the signing keys, which
      // are encrypted with this secret: it is derived from the project and database, so a restart can read them.
      // Development only; anyone who knows the database URL can derive it.
      const secret = createHash("sha256").update(`cinder-emulators-auth:${projectId}:${databaseUrl}`).digest("hex");
      const kept = createAuthEmulatorStore();
      const printLink = (what: string, keep?: (i: any) => unknown) => (i: { email: string; url?: string; otp?: string }) => {
        keep?.(i);
        log("info", `${what} for ${i.email}: ${i.url ?? i.otp}`);
      };
      const fh = () => functionsHost;
      const server = createAuthServer({
        pool: pool!,
        baseURL,
        secret,
        // The Auth emulator's issuer: firebase-admin checks it in the ID tokens.
        issuer: `https://securetoken.google.com/${projectId}`,
        emulator: true,
        audience: projectId,
        projectId,
        // Any page and any continue URL, like the Auth emulator (the app under test runs on some localhost port).
        trustedOrigins: [baseURL, "http://*", "https://*"],
        rateLimit: false,
        passwordSignUp: true,
        anonymous: true,
        emailEnumerationProtection: false,
        email: {
          sendSignInLink: printLink("sign-in link", kept.email.sendSignInLink),
          sendResetPassword: printLink("password reset link", kept.email.sendResetPassword),
          sendVerificationEmail: printLink("verification link", kept.email.sendVerificationEmail),
          sendVerifyAndChangeEmail: printLink("email change link", kept.email.sendVerifyAndChangeEmail),
          sendOtp: printLink("code"),
        },
        phone: {
          sendSms: (i: any) => {
            kept.sendSms(i);
            log("info", `SMS code for ${i.phoneNumber}: ${i.code}`);
          },
          appVerification: false,
          perNumber: null,
        },
        firebaseBridge: null,
        audit: null,
        blockingHooks: functionsHost
          ? { beforeCreate: (r: any) => fh()!.blockingHooks.beforeCreate(r), beforeSignIn: (r: any) => fh()!.blockingHooks.beforeSignIn(r) }
          : null,
      } as any);
      await server.migrate();
      const admin = new Auth({ pool: pool!, secret: server.options.secret, issuer: server.issuer, audience: server.audience, audit: null, emulator: true } as any);
      const idtk = createIdentityToolkitHandler({
        server,
        admin,
        projectId,
        emulator: kept,
        onError: (e) => log("warn", "auth error", { error: e instanceof Error ? e.message : String(e) }),
      });
      const s = await listenHttp(
        (req, res) =>
          void (async () => {
            if (await idtk(req, res)) return;
            res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 404, message: "Not Found" } }));
          })().catch((e) => {
            log("warn", "auth error", { error: String(e) });
            if (!res.headersSent) res.writeHead(500).end();
          }),
        ports.auth!,
        host
      );
      closers.unshift(() => closeHttp(s));
    }

    // The hub: discovery and the background-trigger switch.
    const info = (name: string, port: number) => ({ name, host, port, listen: [{ address: host, family: "IPv4", port }], pid: process.pid });
    const hubServer = await listenHttp(
      (req, res) =>
        void (async () => {
          const path = (req.url ?? "/").split("?")[0];
          const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
          if (req.method === "GET" && (path === "/emulators" || path === "/")) {
            if (path === "/") return send(200, { message: "Cinder emulator hub" });
            const out: Record<string, unknown> = { hub: info("hub", ports.hub!) };
            for (const s of wanted) out[s] = info(s, ports[s]!);
            return send(200, out);
          }
          if (req.method === "PUT" && (path === "/functions/disableBackgroundTriggers" || path === "/functions/enableBackgroundTriggers")) {
            if (!functionsHost) return send(400, { error: "The Cloud Functions emulator is not running." });
            const enabled = path.endsWith("enableBackgroundTriggers");
            await functionsHost.setBackgroundTriggersEnabled(enabled);
            log("info", enabled ? "Cloud Functions triggers enabled" : "Cloud Functions triggers disabled");
            return send(200, { enabled });
          }
          send(404, { error: "Not Found" });
        })().catch((e) => {
          if (!res.headersSent) res.writeHead(500).end(String(e));
        }),
      ports.hub,
      host
    );
    closers.unshift(() => closeHttp(hubServer));

    const env: Record<string, string> = { FIREBASE_EMULATOR_HUB: `${host}:${ports.hub}`, GCLOUD_PROJECT: projectId };
    if (ports.firestore) env.FIRESTORE_EMULATOR_HOST = `${host}:${ports.firestore}`;
    if (ports.auth) env.FIREBASE_AUTH_EMULATOR_HOST = `${host}:${ports.auth}`;
    if (ports.database) env.FIREBASE_DATABASE_EMULATOR_HOST = `${host}:${ports.database}`;
    if (ports.storage) {
      env.FIREBASE_STORAGE_EMULATOR_HOST = `${host}:${ports.storage}`;
      env.STORAGE_EMULATOR_HOST = `http://${host}:${ports.storage}`;
    }
    log("info", `all emulators ready (project ${projectId})`, { ports });
    return { projectId, ports, env, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** `cinder emulators:start|exec ...`; returns the exit code. */
export async function runEmulatorsCommand(cmd: "start" | "exec", args: string[]): Promise<number> {
  const opts: EmulatorsOptions = { configFile: "firebase.json" };
  let script: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--only") opts.only = (args[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean) as Service[];
    else if (a === "--project" || a === "-P") opts.projectId = args[++i];
    else if (a === "--config" || a === "-c") opts.configFile = args[++i] ?? "firebase.json";
    else if (a === "--allow-remote-db") opts.allowRemoteDb = true;
    else if (a === "-h" || a === "--help") {
      process.stdout.write(EMULATOR_USAGE);
      return 0;
    } else if (!a.startsWith("-") && cmd === "exec" && script === undefined) script = a;
    else {
      process.stderr.write(`unknown option ${a}\n${EMULATOR_USAGE}`);
      return 64;
    }
  }
  if (cmd === "exec" && !script) {
    process.stderr.write(EMULATOR_USAGE);
    return 64;
  }
  if (!existsSync(opts.configFile)) {
    process.stderr.write(`cinder emulators: ${opts.configFile} not found\n`);
    return 66;
  }
  const running = await startEmulators(opts);
  if (cmd === "exec") {
    const { spawn } = await import("node:child_process");
    const code = await new Promise<number>((r) => {
      const child = spawn(script!, { shell: true, env: { ...process.env, ...running.env }, stdio: "inherit" });
      child.on("exit", (c, sig) => r(c ?? (sig ? 1 : 0)));
      child.on("error", () => r(127));
    });
    await running.stop();
    return code;
  }
  await new Promise<void>((r) => {
    process.once("SIGINT", () => r());
    process.once("SIGTERM", () => r());
  });
  await running.stop();
  return 0;
}
