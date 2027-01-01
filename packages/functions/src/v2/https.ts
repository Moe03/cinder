// firebase-functions/v2/https for cinder: onRequest and onCall, served by the cinder-functions host.
//
//   import { onCall, onRequest, HttpsError } from "firebase-functions/v2/https"
//   ->  import { onCall, onRequest, HttpsError } from "@cinderdb/functions/v2/https"

import { getGlobalOptions, type CallableFunctionDefinition, type CorsOption, type GlobalOptions, type HttpsFunctionDefinition } from "../definitions";
import type { Request, Response } from "../express";
import { makeCallableFunction, makeHttpsFunction, type CallableRequest, type CallableResponse } from "../https-core";

export { HttpsError, type FunctionsErrorCode } from "../errors";
export type { AuthData, CallableRequest, CallableResponse } from "../https-core";
export type { Request, Response } from "../express";

export interface HttpsOptions extends GlobalOptions {
  /** Default false for onRequest, true for onCall. */
  cors?: CorsOption;
}

export interface CallableOptions extends HttpsOptions {
  /** Accepted and ignored: App Check is not verified on Cinder. */
  enforceAppCheck?: boolean;
  consumeAppCheckToken?: boolean;
  /** Seconds between keep-alive comments on a streamed response (null: none). Default 30. */
  heartbeatSeconds?: number | null;
}

export type HttpsFunction = HttpsFunctionDefinition;
export type CallableFunction<_Req = any, _Res = any> = CallableFunctionDefinition;

function opts<T extends HttpsOptions>(o: T | undefined, corsDefault: CorsOption) {
  const g = getGlobalOptions();
  return { cors: o?.cors ?? (g.cors as CorsOption | undefined) ?? corsDefault, timeoutSeconds: o?.timeoutSeconds ?? g.timeoutSeconds ?? 60 };
}

export function onRequest(handler: (req: Request, res: Response) => void | Promise<void>): HttpsFunction;
export function onRequest(options: HttpsOptions, handler: (req: Request, res: Response) => void | Promise<void>): HttpsFunction;
export function onRequest(a: any, b?: any): HttpsFunction {
  const handler = typeof a === "function" && b === undefined ? a : b;
  const o = typeof a === "function" && b === undefined ? undefined : (a as HttpsOptions);
  if (typeof handler !== "function") throw new TypeError("onRequest: a handler function is required");
  return makeHttpsFunction(opts(o, false), handler);
}

export type CallableHandler<T = any, R = any, S = unknown> = (request: CallableRequest<T>, response: CallableResponse<S>) => R | Promise<R>;

export function onCall<T = any, R = any, S = unknown>(handler: CallableHandler<T, R, S>): CallableFunction<T, R>;
export function onCall<T = any, R = any, S = unknown>(options: CallableOptions, handler: CallableHandler<T, R, S>): CallableFunction<T, R>;
export function onCall(a: any, b?: any): CallableFunction {
  const handler = typeof a === "function" && b === undefined ? a : b;
  const o = typeof a === "function" && b === undefined ? undefined : (a as CallableOptions);
  if (typeof handler !== "function") throw new TypeError("onCall: a handler function is required");
  return makeCallableFunction({ ...opts(o, true), heartbeatSeconds: o?.heartbeatSeconds }, handler);
}

/** Deprecated in firebase-functions too; kept so old code loads. */
export function hasClaim(claim: string, value?: string) {
  return (token: Record<string, unknown>) => (value === undefined ? claim in token : token[claim] === value);
}
