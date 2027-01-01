// functions.https (v1): onRequest(handler) and onCall((data, context) => ...).

import type { CallableFunctionDefinition, HttpsFunctionDefinition } from "../definitions";
import type { Request, Response } from "../express";
import { makeCallableFunction, makeHttpsFunction, type AuthData } from "../https-core";
import type { BuilderOptions } from "./options";

export { HttpsError, type FunctionsErrorCode } from "../errors";
export type { Request, Response } from "../express";

/** v1 CallableContext. */
export interface CallableContext {
  auth?: AuthData;
  /** App Check is not verified on Cinder; always undefined. */
  app?: undefined;
  instanceIdToken?: string;
  rawRequest: Request;
}

export type HttpsFunction = HttpsFunctionDefinition;
export type CallableFunction = CallableFunctionDefinition;

export function _https(o: BuilderOptions) {
  const timeoutSeconds = o.timeoutSeconds ?? 60;
  return {
    onRequest(handler: (req: Request, res: Response) => void | Promise<void>): HttpsFunction {
      if (typeof handler !== "function") throw new TypeError("https.onRequest: a handler function is required");
      return makeHttpsFunction({ cors: false, timeoutSeconds }, handler);
    },
    onCall(handler: (data: any, context: CallableContext) => any | Promise<any>): CallableFunction {
      if (typeof handler !== "function") throw new TypeError("https.onCall: a handler function is required");
      const fn = makeCallableFunction({ cors: true, timeoutSeconds }, (req) =>
        handler(req.data, { auth: req.auth, app: undefined, instanceIdToken: req.instanceIdToken, rawRequest: req.rawRequest }),
        "v1"
      );
      // v1 shape for firebase-functions-test: run(data, context)
      fn.run = (data: any, context?: Partial<CallableContext>) => handler(data, { rawRequest: undefined as any, ...context });
      return fn;
    },
  };
}

const d = _https({});
export const onRequest = d.onRequest;
export const onCall = d.onCall;
