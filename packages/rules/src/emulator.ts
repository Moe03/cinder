// The rules side of the Firebase emulators, for local development and tests only.
//
// The Firestore and Storage emulators let tools swap the rules at run time; @firebase/rules-unit-testing does that
// in initializeTestEnvironment() and every team's rules tests depend on it:
//
//   PUT /emulator/v1/projects/{project}:securityRules   {"rules": {"files": [{"content": "..."}]}}     (Firestore)
//   GET /emulator/v1/projects/{project}:securityRules                                                  (Firestore)
//   PUT /internal/setRules   {"rules": {"files": [{"name", "content", "resource"?}]}}                   (Storage)
//
// createRulesEmulator() keeps the current rules, answers those endpoints with the emulators' status codes and
// messages, and gives the policy (for @cinderdb/wire's Firestore service) and the storage `authorize` (for
// @cinderdb/storage) that always enforce the latest rules through this package's engine, so a rules file loaded
// this way is judged exactly as createRulesPolicy / createStorageAuthorize would judge it in production.
//
// Emulator conventions kept here, because test helpers rely on them:
//   - without Firestore rules every request is allowed (the Firestore emulator's default without a rules file);
//   - without Storage rules every request is denied;
//   - the bearer token "owner" skips the storage rules (withSecurityRulesDisabled); for Firestore the wire server
//     does that when "owner" is one of its adminTokens.
// None of this belongs on a production server: mount it only in a development stack (`cinder emulators:start`).

import type { IncomingMessage, ServerResponse } from "node:http";
import type { CheckOptions, PolicyContext, PolicyData, WriteOp } from "@cinderdb/policy";
import { checkRules } from "./check";
import { createRulesPolicy, type RulesPolicy } from "./firestore";
import { compileRules, type CompiledRules } from "./ruleset";
import { StorageEngine, type StorageAuthorizeContext, type StorageAuthorizeResult, type StorageRulesOptions } from "./storage";

export interface RulesEmulatorOptions {
  /** The project the server serves; rules loaded for other projects are kept but judge nothing here. */
  projectId: string;
  /** Trusted reader for get() / exists() in Firestore rules and firestore.get() in storage rules. */
  data: PolicyData;
  /** Firestore database id (default "(default)"). */
  database?: string;
  /** Initial firestore.rules source (firebase.json "firestore.rules"); none = allow everything. */
  firestoreRules?: string;
  /** Initial storage.rules: one source for every bucket, or one per bucket (firebase.json "storage" as a list). */
  storageRules?: string | Array<{ bucket: string; rules: string }>;
  /** Storage: the caller of a request and stored object metadata (see createStorageAuthorize). */
  storage?: Pick<StorageRulesOptions, "auth" | "getMetadata" | "allowAnyContentType">;
  /** Path of every compile error and rules change (default: stderr). */
  log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

export interface RulesEmulator {
  /** Firestore policy for @cinderdb/wire (`policy`), always on the latest rules of `projectId`. */
  readonly policy: Pick<RulesPolicy, "check" | "checkWrites" | "redact">;
  /** Storage `authorize` for @cinderdb/storage / @cinderdb/wire's Firebase Storage handler. */
  authorize(ctx: StorageAuthorizeContext): Promise<StorageAuthorizeResult>;
  /** Replaces a project's Firestore rules; throws RulesLoadError (with the problems) when they do not compile. */
  setFirestoreRules(projectId: string, source: string): void;
  /** The Firestore rules source of a project (null when none was loaded). */
  firestoreRules(projectId: string): string | null;
  /** Replaces the storage rules (one source, or one per bucket); throws RulesLoadError when one does not compile. */
  setStorageRules(rules: string | Array<{ bucket: string; rules: string }>): void;
  /** Node HTTP handler for the endpoints above; resolves false for any other request. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

export class RulesLoadError extends Error {
  constructor(
    message: string,
    readonly problems: Array<{ line?: number; col?: number; message: string }>
  ) {
    super(message);
  }
}

/** Compiles a rules file the way the emulators load one: syntax and deploy-time errors refuse it. */
function compile(source: string, service: "firestore" | "storage"): CompiledRules {
  const checked = checkRules(source);
  const errors = checked.problems.filter((p) => p.severity === "error");
  if (!errors.length && checked.service && checked.service !== service) {
    errors.push({ severity: "error", message: `expected a ${service === "firestore" ? "cloud.firestore" : "firebase.storage"} service block`, line: 1, col: 1 });
  }
  if (errors.length) throw new RulesLoadError(errors.map((p) => `${p.line ?? 0}:${p.col ?? 0}: ${p.message}`).join("\n"), errors);
  try {
    return compileRules(source, service);
  } catch (e) {
    throw new RulesLoadError((e as Error).message, [{ message: (e as Error).message }]);
  }
}

const OWNER = "owner";

function bearerOf(request: Request): string | null {
  const h = request.headers.get("authorization") ?? "";
  const m = /^(?:Bearer|Firebase)\s+(.+)$/i.exec(h.trim());
  return m ? m[1]!.trim() : null;
}

function readBody(req: IncomingMessage, max = 4 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        reject(new Error("request body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): true {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) }).end(text);
  return true;
}

/** The google.rpc error body the Firestore emulator answers with. */
function rpcError(res: ServerResponse, status: number, code: string, message: string): true {
  return json(res, status, { error: { code: status, message, status: code } });
}

export function createRulesEmulator(opts: RulesEmulatorOptions): RulesEmulator {
  if (process.env.NODE_ENV === "production") {
    throw new Error("createRulesEmulator: anyone can replace the rules through it: it is for development only and is refused with NODE_ENV=production");
  }
  if (!opts.projectId) throw new Error("createRulesEmulator: projectId is required");
  const log =
    opts.log ??
    ((level, msg, extra) => {
      process.stderr.write(JSON.stringify({ level, svc: "cinder-rules-emulator", msg, ...extra }) + "\n");
    });
  const firestoreSources = new Map<string, string>();
  const policies = new Map<string, RulesPolicy>();
  // Storage: rules for every bucket (key "") or per bucket.
  let storageEngines = new Map<string, StorageEngine>();
  let storageDefault: StorageEngine | null = null;

  const setFirestoreRules = (projectId: string, source: string) => {
    const rules = compile(source, "firestore");
    policies.set(projectId, createRulesPolicy(rules, { data: opts.data, database: opts.database }));
    firestoreSources.set(projectId, source);
    log("info", "firestore_rules_loaded", { projectId });
  };

  const setStorageRules = (rules: string | Array<{ bucket: string; rules: string }>) => {
    const storage = opts.storage;
    if (!storage) throw new RulesLoadError("storage is not served here", [{ message: "storage is not served here" }]);
    const engineOf = (src: string) => new StorageEngine(compile(src, "storage"), { ...storage, firestore: opts.data, database: opts.database });
    if (typeof rules === "string") {
      const e = engineOf(rules);
      storageDefault = e;
      storageEngines = new Map();
    } else {
      const next = new Map<string, StorageEngine>();
      for (const r of rules) next.set(r.bucket, engineOf(r.rules));
      storageEngines = next;
      storageDefault = null;
    }
    log("info", "storage_rules_loaded", { buckets: typeof rules === "string" ? "all" : rules.map((r) => r.bucket) });
  };

  if (opts.firestoreRules !== undefined) setFirestoreRules(opts.projectId, opts.firestoreRules);
  if (opts.storageRules !== undefined) setStorageRules(opts.storageRules);

  const current = () => policies.get(opts.projectId) ?? null;
  const policy: RulesEmulator["policy"] = {
    async check(ctx: PolicyContext, access: "read" | "write" | "list", pathOrSpec: unknown, data?: unknown, copts?: CheckOptions) {
      const p = current();
      return p ? p.check(ctx, access, pathOrSpec, data, copts) : true;
    },
    async checkWrites(ctx: PolicyContext, ops: readonly WriteOp[], copts?: CheckOptions) {
      const p = current();
      return p ? p.checkWrites(ctx, ops, copts) : true;
    },
    async redact<T>(_path: string, data: T): Promise<T> {
      return data;
    },
  };

  const authorize = async (ctx: StorageAuthorizeContext): Promise<StorageAuthorizeResult> => {
    if (bearerOf(ctx.request) === OWNER) return { allowAnyContentType: true };
    const engine = storageEngines.get(ctx.bucket) ?? storageDefault;
    if (!engine) return false;
    const ok = await engine.decide(ctx).catch((e) => {
      log("warn", "storage_rules_error", { error: (e as Error)?.message ?? String(e) });
      return false;
    });
    if (!ok) return false;
    return ctx.action === "upload" && opts.storage?.allowAnyContentType ? { allowAnyContentType: true } : true;
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = (req.url ?? "/").split("?")[0]!;
    const fm = /^\/emulator\/v1\/projects\/([^/:]+):securityRules$/.exec(path);
    if (fm) {
      const projectId = decodeURIComponent(fm[1]!);
      if (req.method === "GET") {
        const source = firestoreSources.get(projectId);
        return json(res, 200, { rulesSource: source !== undefined ? { files: [{ content: source }] } : {} });
      }
      if (req.method !== "PUT" && req.method !== "POST") return rpcError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed");
      let body: any;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return rpcError(res, 400, "INVALID_ARGUMENT", "Invalid JSON payload received.");
      }
      const files = body?.rules?.files;
      const content = Array.isArray(files) && files.length ? files[0]?.content : undefined;
      if (typeof content !== "string") return rpcError(res, 400, "INVALID_ARGUMENT", "Request body must include rules.files[0].content");
      try {
        setFirestoreRules(projectId, content);
      } catch (e) {
        if (e instanceof RulesLoadError) {
          log("warn", "firestore_rules_rejected", { projectId, error: e.message });
          return rpcError(res, 400, "INVALID_ARGUMENT", `Error compiling rules:\n${e.message}`);
        }
        throw e;
      }
      return json(res, 200, { rulesSource: { files: [{ content }] } });
    }
    if (path === "/internal/setRules") {
      if (req.method !== "PUT") return false;
      let body: any;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        body = {};
      }
      const raw = body?.rules;
      if (!(raw && Array.isArray(raw.files) && raw.files.length > 0)) return json(res, 400, { message: "Request body must include 'rules.files' array" });
      const isFile = (f: any) => f && typeof f === "object" && typeof f.name === "string" && typeof f.content === "string";
      let rules: string | Array<{ bucket: string; rules: string }>;
      if (raw.files.length === 1) {
        if (!isFile(raw.files[0])) return json(res, 400, { message: "Each member of 'rules.files' array must contain 'name' and 'content'" });
        rules = raw.files[0].content;
      } else {
        if (!raw.files.every((f: any) => isFile(f) && typeof f.resource === "string" && f.resource)) {
          return json(res, 400, { message: "Each member of 'rules.files' array must contain 'name', 'content', and 'resource'" });
        }
        rules = raw.files.map((f: any) => ({ bucket: f.resource, rules: f.content }));
      }
      try {
        setStorageRules(rules);
      } catch (e) {
        if (e instanceof RulesLoadError) {
          log("warn", "storage_rules_rejected", { error: e.message });
          return json(res, 400, { message: "There was an error updating rules, see logs for more details" });
        }
        throw e;
      }
      return json(res, 200, { message: "Rules updated successfully" });
    }
    return false;
  }

  return {
    policy,
    authorize,
    setFirestoreRules,
    firestoreRules: (p) => firestoreSources.get(p) ?? null,
    setStorageRules,
    handle,
  };
}
