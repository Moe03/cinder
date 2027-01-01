// FirestoreError with the same `code` strings as firebase/firestore, so existing
// `catch (e) { if (e.code === 'permission-denied') ... }` blocks keep working.

export type FirestoreErrorCode =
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

const KNOWN_CODES = new Set<string>([
  "cancelled",
  "unknown",
  "invalid-argument",
  "deadline-exceeded",
  "not-found",
  "already-exists",
  "permission-denied",
  "resource-exhausted",
  "failed-precondition",
  "aborted",
  "out-of-range",
  "unimplemented",
  "internal",
  "unavailable",
  "data-loss",
  "unauthenticated",
]);

export class FirestoreError extends Error {
  readonly code: FirestoreErrorCode;
  readonly customData?: Record<string, unknown>;
  constructor(code: FirestoreErrorCode, message: string) {
    super(message);
    this.name = "FirebaseError";
    this.code = code;
    Object.setPrototypeOf(this, FirestoreError.prototype);
  }
  override toString(): string {
    return `${this.name}: [code=${this.code}]: ${this.message}`;
  }
}

export function toFirestoreError(code: unknown, message?: unknown): FirestoreError {
  const c = typeof code === "string" && KNOWN_CODES.has(code) ? (code as FirestoreErrorCode) : "unknown";
  return new FirestoreError(c, typeof message === "string" && message ? message : defaultMessage(c));
}

function defaultMessage(code: FirestoreErrorCode): string {
  switch (code) {
    case "permission-denied":
      return "Missing or insufficient permissions.";
    case "not-found":
      return "No document to update.";
    case "unauthenticated":
      return "The request does not have valid authentication credentials.";
    default:
      return code;
  }
}

export function invalidArgument(message: string): FirestoreError {
  return new FirestoreError("invalid-argument", message);
}
