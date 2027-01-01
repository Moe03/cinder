// HttpsError and the callable error codes, as firebase-functions defines them (common/providers/https.ts).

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

export type CanonicalErrorCodeName =
  | "OK"
  | "CANCELLED"
  | "UNKNOWN"
  | "INVALID_ARGUMENT"
  | "DEADLINE_EXCEEDED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "PERMISSION_DENIED"
  | "UNAUTHENTICATED"
  | "RESOURCE_EXHAUSTED"
  | "FAILED_PRECONDITION"
  | "ABORTED"
  | "OUT_OF_RANGE"
  | "UNIMPLEMENTED"
  | "INTERNAL"
  | "UNAVAILABLE"
  | "DATA_LOSS";

/** HTTP status for each code (firebase-functions errorCodeMap). */
export const ERROR_CODE_STATUS: Record<FunctionsErrorCode, { canonicalName: CanonicalErrorCodeName; status: number }> = {
  ok: { canonicalName: "OK", status: 200 },
  cancelled: { canonicalName: "CANCELLED", status: 499 },
  unknown: { canonicalName: "UNKNOWN", status: 500 },
  "invalid-argument": { canonicalName: "INVALID_ARGUMENT", status: 400 },
  "deadline-exceeded": { canonicalName: "DEADLINE_EXCEEDED", status: 504 },
  "not-found": { canonicalName: "NOT_FOUND", status: 404 },
  "already-exists": { canonicalName: "ALREADY_EXISTS", status: 409 },
  "permission-denied": { canonicalName: "PERMISSION_DENIED", status: 403 },
  unauthenticated: { canonicalName: "UNAUTHENTICATED", status: 401 },
  "resource-exhausted": { canonicalName: "RESOURCE_EXHAUSTED", status: 429 },
  "failed-precondition": { canonicalName: "FAILED_PRECONDITION", status: 400 },
  aborted: { canonicalName: "ABORTED", status: 409 },
  "out-of-range": { canonicalName: "OUT_OF_RANGE", status: 400 },
  unimplemented: { canonicalName: "UNIMPLEMENTED", status: 501 },
  internal: { canonicalName: "INTERNAL", status: 500 },
  unavailable: { canonicalName: "UNAVAILABLE", status: 503 },
  "data-loss": { canonicalName: "DATA_LOSS", status: 500 },
};

export function isFunctionsErrorCode(code: unknown): code is FunctionsErrorCode {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(ERROR_CODE_STATUS, code);
}

/** An explicit error a function can throw to send a specific error code to the client. */
export class HttpsError extends Error {
  readonly code: FunctionsErrorCode;
  readonly details: unknown;
  readonly httpErrorCode: { canonicalName: CanonicalErrorCodeName; status: number };

  constructor(code: FunctionsErrorCode, message: string, details?: unknown) {
    super(message);
    if (!isFunctionsErrorCode(code)) throw new Error(`Unknown error code: ${code}.`);
    this.code = code;
    this.details = details;
    this.httpErrorCode = ERROR_CODE_STATUS[code];
  }

  /** The `error` member of a callable error response. */
  toJSON(): { status: CanonicalErrorCodeName; message: string; details?: unknown } {
    const { details, httpErrorCode, message } = this;
    return { status: httpErrorCode.canonicalName, message, ...(details === undefined ? {} : { details }) };
  }
}
