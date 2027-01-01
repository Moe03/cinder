/**
 * `firebase/functions` for cinder: getFunctions, httpsCallable, httpsCallableFromURL, connectFunctionsEmulator.
 *
 *   import { getFunctions, httpsCallable } from "firebase/functions"
 *   ->  import { getFunctions, httpsCallable } from "@cinderdb/functions/web"
 *
 * Where calls go, first match wins:
 *   1. connectFunctionsEmulator(functions, host, port)      http://host:port/{projectId}/{region}/{name}
 *   2. getFunctions(app, "https://functions.example.com")    {customDomain}/{name}
 *   3. app.options.cinder.functionsUrl                       {functionsUrl}/{name}
 *   4. configureFunctionsWeb({ url })                        {url}/{name}
 * The signed-in user's ID token goes along as `Authorization: Bearer ...`: from getAuth(app) of @cinderdb/auth/web
 * (through the app, as Firestore and Storage get it), or from configureFunctionsWeb({ getAuthToken }).
 * Only fetch is used: browsers, Node, Bun and edge runtimes. Streaming callables (`.stream()`) are not supported.
 */
import { decode, encodeClient } from "./serializer";

export type FunctionsErrorCode =
  | "ok"
  | "cancelled"
  | "unknown"
  | "invalid-argument"
  | "deadline-exceeded"
  | "not-found"
  | "already-exists"
  | "permission-denied"
  | "resource-exhausted"
  | "failed-precondition"
  | "aborted"
  | "out-of-range"
  | "unimplemented"
  | "internal"
  | "unavailable"
  | "data-loss"
  | "unauthenticated";

export type FunctionsErrorCodeCore = FunctionsErrorCode;

/** Same shape as @firebase/functions FunctionsError: `code` is "functions/permission-denied" and so on. */
export class FunctionsError extends Error {
  readonly name = "FirebaseError";
  readonly code: `functions/${FunctionsErrorCode}`;
  constructor(
    code: FunctionsErrorCode,
    message?: string,
    readonly details?: unknown
  ) {
    super(message || "");
    this.code = `functions/${code}`;
    Object.setPrototypeOf(this, FunctionsError.prototype);
  }
  customData?: Record<string, unknown>;
}

/** Any Firebase-shaped app object (from @cinderdb/web/app, or `{ name, options }`). */
interface AppLike {
  name?: string;
  options?: unknown;
  _cinder?: unknown;
}

function appOptions(app: AppLike): { projectId?: string; functionsUrl?: string } {
  const o = (app.options ?? {}) as { projectId?: unknown; cinder?: { functionsUrl?: unknown } };
  return {
    projectId: typeof o.projectId === "string" ? o.projectId : undefined,
    functionsUrl: typeof o.cinder?.functionsUrl === "string" ? o.cinder.functionsUrl : undefined,
  };
}

export interface Functions {
  app: AppLike;
  region: string;
  customDomain: string | null;
  /** @internal */
  _emulatorOrigin: string | null;
}

export interface HttpsCallableOptions {
  /** Milliseconds; default 70000, as in @firebase/functions. */
  timeout?: number;
  /** Accepted and ignored (App Check is not used). */
  limitedUseAppCheckTokens?: boolean;
}

export interface HttpsCallableResult<R = unknown> {
  readonly data: R;
}

export type HttpsCallable<D = unknown, R = unknown> = ((data?: D | null) => Promise<HttpsCallableResult<R>>) & {
  stream?: never;
};

export interface FunctionsWebConfig {
  /** Base URL of the cinder-functions host, used when the app does not name one. */
  url?: string;
  /** ID token source when the app has none (no getAuth(app)). */
  getAuthToken?: () => Promise<string | null | undefined> | string | null | undefined;
  fetch?: typeof fetch;
}

let config: FunctionsWebConfig = {};

export function configureFunctionsWeb(c: FunctionsWebConfig): void {
  config = { ...config, ...c };
}

const DEFAULT_REGION = "us-central1";
const instances = new Map<string, Functions>();
const DEFAULT_APP: AppLike = { name: "[DEFAULT]", options: {} };

export function getFunctions(app?: AppLike | null, regionOrCustomDomain: string = DEFAULT_REGION): Functions {
  const a = app ?? DEFAULT_APP;
  const key = `${a.name ?? "[DEFAULT]"}|${regionOrCustomDomain}`;
  let f = instances.get(key);
  if (!f || f.app !== a) {
    let customDomain: string | null = null;
    let region = DEFAULT_REGION;
    try {
      const u = new URL(regionOrCustomDomain);
      customDomain = u.origin + u.pathname.replace(/\/+$/, "");
    } catch {
      region = regionOrCustomDomain;
    }
    f = { app: a, region, customDomain, _emulatorOrigin: null };
    instances.set(key, f);
  }
  return f;
}

export function connectFunctionsEmulator(functions: Functions, host: string, port: number): void {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  functions._emulatorOrigin = `http://${h}:${port}`;
}

function urlFor(functions: Functions, name: string): string {
  const projectId = appOptions(functions.app).projectId ?? "cinder";
  if (functions._emulatorOrigin) return `${functions._emulatorOrigin}/${projectId}/${functions.region}/${name}`;
  if (functions.customDomain) return `${functions.customDomain}/${name}`;
  const fromApp = appOptions(functions.app).functionsUrl;
  const base = fromApp ?? config.url;
  if (!base) {
    throw new FunctionsError(
      "internal",
      "cinder functions: no functions URL. Set options.cinder.functionsUrl on the app, pass a URL to getFunctions(app, url), or call configureFunctionsWeb({ url })."
    );
  }
  return `${base.replace(/\/+$/, "")}/${name}`;
}

async function authToken(functions: Functions): Promise<string | null> {
  const hooks = functions.app._cinder as { getToken?: (forceRefresh?: boolean) => Promise<string | null> } | undefined;
  if (typeof hooks?.getToken === "function") {
    const t = await hooks.getToken(false).catch(() => null);
    if (t) return t;
  }
  if (config.getAuthToken) {
    const t = await config.getAuthToken();
    if (t) return t;
  }
  return null;
}

const STATUS_CODE: Record<number, FunctionsErrorCode> = {
  0: "internal",
  200: "ok",
  400: "invalid-argument",
  401: "unauthenticated",
  403: "permission-denied",
  404: "not-found",
  409: "aborted",
  429: "resource-exhausted",
  499: "cancelled",
  500: "internal",
  501: "unimplemented",
  503: "unavailable",
  504: "deadline-exceeded",
};

const CODES = new Set<FunctionsErrorCode>(Object.values(STATUS_CODE).concat(["unknown", "already-exists", "failed-precondition", "out-of-range", "data-loss"]));

function codeForHttpStatus(status: number): FunctionsErrorCode {
  if (status >= 200 && status < 300) return "ok";
  return STATUS_CODE[status] ?? "unknown";
}

/** @firebase/functions _errorForResponse: null when the response is a success. */
function errorForResponse(status: number, body: any): FunctionsError | null {
  let code = codeForHttpStatus(status);
  let description: string = code;
  let details: unknown;
  try {
    const errorJSON = body && body.error;
    if (errorJSON) {
      const st = errorJSON.status;
      if (typeof st === "string") {
        const c = st.toLowerCase().replace(/_/g, "-") as FunctionsErrorCode;
        if (!CODES.has(c)) return new FunctionsError("internal", "internal");
        code = c;
        description = st;
      }
      const message = errorJSON.message;
      if (typeof message === "string") description = message;
      details = errorJSON.details;
      if (details !== undefined) details = decode(details);
    }
  } catch {
    /* use the status-based code */
  }
  if (code === "ok") return null;
  return new FunctionsError(code, description, details);
}

function makeCallable<D, R>(functions: Functions, url: () => string, options: HttpsCallableOptions): HttpsCallable<D, R> {
  return (async (data?: D | null): Promise<HttpsCallableResult<R>> => {
    const target = url();
    const body = { data: encodeClient(data === undefined ? null : data) };
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = await authToken(functions);
    if (token) headers.Authorization = `Bearer ${token}`;
    const timeout = options.timeout ?? 70000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let status = 0;
    let json: any = null;
    try {
      const res = await (config.fetch ?? fetch)(target, { method: "POST", body: JSON.stringify(body), headers, signal: controller.signal });
      status = res.status;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
    } catch (e) {
      if (controller.signal.aborted) throw new FunctionsError("deadline-exceeded", "deadline-exceeded");
      // A network failure (CORS, connection refused) is status 0, as @firebase/functions reports it.
      status = 0;
      json = null;
    } finally {
      clearTimeout(timer);
    }
    const error = errorForResponse(status, json);
    if (error) throw error;
    if (!json) throw new FunctionsError("internal", "Response is not valid JSON object.");
    let responseData = json.data;
    if (typeof responseData === "undefined") responseData = json.result;
    if (typeof responseData === "undefined") throw new FunctionsError("internal", "Response is missing data field.");
    return { data: decode(responseData) as R };
  }) as HttpsCallable<D, R>;
}

export function httpsCallable<D = unknown, R = unknown>(functions: Functions, name: string, options: HttpsCallableOptions = {}): HttpsCallable<D, R> {
  return makeCallable<D, R>(functions, () => urlFor(functions, name), options);
}

export function httpsCallableFromURL<D = unknown, R = unknown>(functions: Functions, url: string, options: HttpsCallableOptions = {}): HttpsCallable<D, R> {
  return makeCallable<D, R>(functions, () => url, options);
}

/** @internal Test helper. */
export function _resetFunctionsInstances(): void {
  instances.clear();
  config = {};
}
