// v1 RuntimeOptions (functions.runWith) and the shared EventContext type.

export interface RuntimeOptions {
  timeoutSeconds?: number;
  /** v1 failurePolicy: `true` or `{ retry: {} }` retries failed event deliveries. Cinder retries by default either way. */
  failurePolicy?: boolean | { retry?: Record<string, never> | object };
  memory?: string;
  minInstances?: number;
  maxInstances?: number;
  secrets?: unknown[];
  serviceAccount?: string;
  ingressSettings?: string;
  invoker?: string | string[];
  vpcConnector?: string;
  labels?: Record<string, string>;
  enforceAppCheck?: boolean;
  [k: string]: unknown;
}

export interface BuilderOptions extends RuntimeOptions {
  regions?: string[];
}

export type { EventContext } from "../auth-triggers";
