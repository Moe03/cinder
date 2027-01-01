// Errors with Firestore's FirestoreError.code strings so existing catch blocks keep working.

export type DocstoreErrorCode =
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

/** gRPC numeric codes, which firebase-admin exposes as `err.code` (number) on server errors. */
const GRPC_CODES: Record<DocstoreErrorCode, number> = {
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

export class DocstoreError extends Error {
  /** Firestore string code ('not-found', ...). */
  readonly code: DocstoreErrorCode;
  /** gRPC numeric code, as firebase-admin server errors carry it (5 = NOT_FOUND, 6 = ALREADY_EXISTS). */
  readonly grpcCode: number;
  /**
   * True when Firestore rejects this on the server (with a gRPC code), false for argument checks
   * the firebase-admin SDK does client-side (plain Error without a code). admin/ uses this.
   */
  readonly serverSide: boolean;
  constructor(code: DocstoreErrorCode, message: string, opts: { serverSide?: boolean } = {}) {
    super(message);
    this.name = "DocstoreError";
    this.code = code;
    this.grpcCode = GRPC_CODES[code];
    this.serverSide = opts.serverSide ?? code !== "invalid-argument";
  }
}

export function isDocstoreError(e: unknown): e is DocstoreError {
  return e instanceof DocstoreError;
}
