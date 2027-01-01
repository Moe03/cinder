// Function definitions the host serves, and the collector that finds them in a functions module.
//
// Every definition carries a `__docstoreTrigger` marker (the same marker @cinderdb/triggers uses):
//   document, schedule  -> @cinderdb/triggers TriggerRunner (change feed, cron)
//   event               -> @cinderdb/triggers EventRunner (cinder_events outbox: auth and storage triggers)
//   https, callable     -> the host's HTTP server
//   blocking            -> the host's blocking endpoint (beforeUserCreated / beforeUserSignedIn)
//   unsupported         -> listed at startup with the reason; the rest of the module still runs

import type { DocumentTriggerDefinition, EventTriggerDefinition, ScheduleDefinition } from "@cinderdb/triggers";
import type { BlockingEventName, BlockingHookRequest, BlockingHookResponse } from "@cinderdb/triggers/events";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Options accepted on every function. Placement and sizing options are accepted and ignored. */
export interface GlobalOptions {
  region?: string | string[];
  memory?: string | number;
  cpu?: number | "gcf_gen1";
  concurrency?: number;
  minInstances?: number;
  maxInstances?: number;
  timeoutSeconds?: number;
  serviceAccount?: string;
  secrets?: unknown[];
  labels?: Record<string, string>;
  invoker?: string | string[];
  ingressSettings?: string;
  vpcConnector?: string;
  vpcConnectorEgressSettings?: string;
  omit?: boolean;
  preserveExternalChanges?: boolean;
  [k: string]: unknown;
}

let globalOptions: GlobalOptions = {};

/** v2 `setGlobalOptions`: defaults for every function defined after the call. */
export function setGlobalOptions(options: GlobalOptions): void {
  globalOptions = { ...options };
}

export function getGlobalOptions(): GlobalOptions {
  return globalOptions;
}

export type CorsOption = boolean | string | RegExp | Array<string | RegExp>;

export interface HttpsFunctionDefinition {
  /** node:http entry; `basePath` (the URL part that names the function) is cut from req.url. */
  (req: IncomingMessage, res: ServerResponse, basePath?: string): Promise<void>;
  __docstoreTrigger: "https";
  name?: string;
  cors: CorsOption;
  timeoutSeconds: number;
  /** The user's handler, given Express-shaped req/res. */
  handler: (req: any, res: any) => unknown;
}

export interface CallableFunctionDefinition {
  (req: IncomingMessage, res: ServerResponse, basePath?: string): Promise<void>;
  __docstoreTrigger: "callable";
  name?: string;
  cors: CorsOption;
  timeoutSeconds: number;
  /** Runs the user's handler with a v2 CallableRequest (what firebase-functions-test `wrap` calls). */
  run(request: any): unknown;
}

export interface BlockingFunctionDefinition {
  __docstoreTrigger: "blocking";
  name?: string;
  event: BlockingEventName;
  timeoutSeconds: number;
  run(req: BlockingHookRequest): Promise<BlockingHookResponse | null>;
}

export interface UnsupportedFunctionDefinition {
  __docstoreTrigger: "unsupported";
  name?: string;
  /** The Firebase API that made it, e.g. "functions.pubsub.topic(...).onPublish". */
  api: string;
  reason: string;
}

export type FunctionDefinition =
  | DocumentTriggerDefinition
  | ScheduleDefinition
  | EventTriggerDefinition
  | HttpsFunctionDefinition
  | CallableFunctionDefinition
  | BlockingFunctionDefinition
  | UnsupportedFunctionDefinition;

export interface CollectedFunction {
  /** Export name; grouped exports (`exports.admin = { create }`) are joined with "-": "admin-create". */
  name: string;
  def: FunctionDefinition;
}

const KINDS = new Set(["document", "schedule", "event", "https", "callable", "blocking", "unsupported"]);

function isDefinition(v: unknown): v is FunctionDefinition {
  return !!v && (typeof v === "object" || typeof v === "function") && KINDS.has((v as any).__docstoreTrigger);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === null || p === Object.prototype;
}

/**
 * Every definition exported by a functions module, recursing into plain-object groups as the Firebase CLI does.
 * A module namespace's `default` export (CommonJS `module.exports`) is walked too; definitions reachable twice
 * are listed once.
 */
export function collectFunctions(mod: Record<string, unknown>): CollectedFunction[] {
  const out: CollectedFunction[] = [];
  const seen = new Set<unknown>();
  const names = new Set<string>();
  const walk = (obj: Record<string, unknown>, prefix: string, depth: number) => {
    for (const key of Object.keys(obj)) {
      const v = obj[key];
      if (isDefinition(v)) {
        if (seen.has(v)) continue;
        seen.add(v);
        // Plain definitions may set `name` (the cursor name); https and callable definitions are functions, whose
        // built-in `name` is not the export name.
        const name: string = typeof v !== "function" && (v as any).name ? (v as any).name : `${prefix}${key}`;
        if (names.has(name)) throw new Error(`two functions are named ${name}`);
        names.add(name);
        out.push({ name, def: v });
      } else if (depth < 8 && isPlainObject(v)) {
        walk(v, key === "default" && !prefix ? "" : `${prefix}${key}-`, depth + 1);
      }
    }
  };
  walk(mod, "", 0);
  return out;
}

/** Firebase function names: letters, digits, "-" and "_", starting with a letter, at most 63 characters. */
export function assertFunctionName(name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(name)) throw new Error(`invalid function name "${name}"`);
}

export function unsupported(api: string, reason: string): UnsupportedFunctionDefinition {
  return { __docstoreTrigger: "unsupported", api, reason };
}

let projectOverride: string | null = null;

/** Set by the host from its `projectId` option. */
export function setProjectId(id: string | null): void {
  projectOverride = id;
}

/** The project id used in event resource names: the host's, CINDER_PROJECT_ID, GCLOUD_PROJECT, FIREBASE_CONFIG, else "cinder". */
export function projectId(): string {
  if (projectOverride) return projectOverride;
  const env = process.env;
  if (env.CINDER_PROJECT_ID) return env.CINDER_PROJECT_ID;
  if (env.GCLOUD_PROJECT) return env.GCLOUD_PROJECT;
  try {
    const c = env.FIREBASE_CONFIG ? JSON.parse(env.FIREBASE_CONFIG) : null;
    if (c?.projectId) return c.projectId;
  } catch {
    /* not JSON */
  }
  return "cinder";
}

/** Default bucket for storage triggers without `bucket`: CINDER_STORAGE_BUCKET, FIREBASE_CONFIG.storageBucket, or none (any bucket). */
export function defaultBucket(): string | undefined {
  const env = process.env;
  if (env.CINDER_STORAGE_BUCKET) return env.CINDER_STORAGE_BUCKET;
  try {
    const c = env.FIREBASE_CONFIG ? JSON.parse(env.FIREBASE_CONFIG) : null;
    if (c?.storageBucket) return c.storageBucket;
  } catch {
    /* not JSON */
  }
  return undefined;
}
