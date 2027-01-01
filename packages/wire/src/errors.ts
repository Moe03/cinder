// Firestore / gRPC status codes. Errors carry the canonical lower-case code string used across cinder
// ("not-found", "permission-denied", ...); each transport maps it to its own form (gRPC status number, HTTP status
// and Google's REST error body).

export type Code =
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

export const GRPC_CODES: Record<Code, number> = {
  ok: 0,
  cancelled: 1,
  unknown: 2,
  "invalid-argument": 3,
  "deadline-exceeded": 4,
  "not-found": 5,
  "already-exists": 6,
  "permission-denied": 7,
  "resource-exhausted": 8,
  "failed-precondition": 9,
  aborted: 10,
  "out-of-range": 11,
  unimplemented: 12,
  internal: 13,
  unavailable: 14,
  "data-loss": 15,
  unauthenticated: 16,
};

const HTTP_STATUS: Record<Code, number> = {
  ok: 200,
  cancelled: 499,
  unknown: 500,
  "invalid-argument": 400,
  "deadline-exceeded": 504,
  "not-found": 404,
  "already-exists": 409,
  "permission-denied": 403,
  "resource-exhausted": 429,
  "failed-precondition": 400,
  aborted: 409,
  "out-of-range": 400,
  unimplemented: 501,
  internal: 500,
  unavailable: 503,
  "data-loss": 500,
  unauthenticated: 401,
};

export class WireError extends Error {
  constructor(
    public readonly code: Code,
    message: string
  ) {
    super(message);
    this.name = "WireError";
  }
}

const KNOWN = new Set(Object.keys(GRPC_CODES));

/** The canonical code of any error (cinder DocstoreError, WireError, pg errors). Unknown errors are internal. */
export function codeOf(e: unknown): Code {
  const c = (e as any)?.code;
  if (typeof c === "string" && KNOWN.has(c)) return c as Code;
  // Postgres serialization failure / deadlock: the client retries, as for Firestore's ABORTED.
  if (c === "40001" || c === "40P01") return "aborted";
  return "internal";
}

export function grpcStatusOf(e: unknown): number {
  return GRPC_CODES[codeOf(e)];
}

export function httpStatusOf(code: Code): number {
  return HTTP_STATUS[code];
}

/** Google's REST error body: { error: { code, message, status } }. */
export function restErrorBody(e: unknown): { status: number; body: { error: { code: number; message: string; status: string } } } {
  const code = codeOf(e);
  const status = httpStatusOf(code);
  const message = code === "internal" && !(e instanceof WireError) ? "internal error" : (e as Error)?.message ?? String(e);
  return { status, body: { error: { code: status, message, status: code.toUpperCase().replace(/-/g, "_") } } };
}

/** Message safe to send to a client: internal errors are not described. */
export function publicMessage(e: unknown): string {
  return codeOf(e) === "internal" && !(e instanceof WireError) ? "internal error" : (e as Error)?.message ?? String(e);
}
