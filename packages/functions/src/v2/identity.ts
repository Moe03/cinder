// firebase-functions/v2/identity for cinder: blocking functions. The auth server calls them through the host's
// blocking endpoint (docs/functions.md, "Blocking functions"); throwing HttpsError refuses the sign-up or sign-in.

import { getGlobalOptions, unsupported, type BlockingFunctionDefinition, type GlobalOptions, type UnsupportedFunctionDefinition } from "../definitions";
import { makeBlocking, type AuthBlockingEvent, type BeforeCreateResponse, type BeforeSignInResponse } from "../auth-triggers";

export { HttpsError, type FunctionsErrorCode } from "../errors";
export type { AuthBlockingEvent, AuthUserRecord, BeforeCreateResponse, BeforeSignInResponse } from "../auth-triggers";

export interface BlockingOptions extends GlobalOptions {
  /** Accepted and ignored: the whole credential is always passed. */
  idToken?: boolean;
  accessToken?: boolean;
  refreshToken?: boolean;
}

type Handler<R> = (event: AuthBlockingEvent) => R | void | Promise<R | void>;

function split<R>(a: BlockingOptions | Handler<R>, b?: Handler<R>): [BlockingOptions, Handler<R>] {
  return typeof a === "function" ? [{}, a] : [a, b!];
}

export function beforeUserCreated(handler: Handler<BeforeCreateResponse>): BlockingFunctionDefinition;
export function beforeUserCreated(options: BlockingOptions, handler: Handler<BeforeCreateResponse>): BlockingFunctionDefinition;
export function beforeUserCreated(a: any, b?: any): BlockingFunctionDefinition {
  const [o, h] = split(a, b);
  return makeBlocking("beforeCreate", { timeoutSeconds: o.timeoutSeconds ?? getGlobalOptions().timeoutSeconds }, h);
}

export function beforeUserSignedIn(handler: Handler<BeforeSignInResponse>): BlockingFunctionDefinition;
export function beforeUserSignedIn(options: BlockingOptions, handler: Handler<BeforeSignInResponse>): BlockingFunctionDefinition;
export function beforeUserSignedIn(a: any, b?: any): BlockingFunctionDefinition {
  const [o, h] = split(a, b);
  return makeBlocking("beforeSignIn", { timeoutSeconds: o.timeoutSeconds ?? getGlobalOptions().timeoutSeconds }, h);
}

export function beforeEmailSent(..._args: unknown[]): UnsupportedFunctionDefinition {
  return unsupported("beforeEmailSent", "the auth server does not call a hook before it sends email");
}

export function beforeSmsSent(..._args: unknown[]): UnsupportedFunctionDefinition {
  return unsupported("beforeSmsSent", "the auth server does not call a hook before it sends SMS");
}
