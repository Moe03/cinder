/**
 * Error type shaped like `ApiError` from `@google-cloud/storage`, so existing
 * `catch (e) { if (e.code === 404) ... }` blocks keep working.
 */
export class StorageApiError extends Error {
  /** HTTP-style status code, same meaning as Cloud Storage ApiError.code (404, 403, 409, 412, 501, ...). */
  code: number;
  errors: { message: string; reason?: string }[];
  response?: { status: number; body?: string };

  constructor(code: number, message: string, response?: { status: number; body?: string }) {
    super(message);
    this.name = "StorageApiError";
    this.code = code;
    this.errors = [{ message, reason: reasonFor(code) }];
    this.response = response;
  }
}

function reasonFor(code: number): string {
  switch (code) {
    case 400:
      return "invalid";
    case 401:
      return "required";
    case 403:
      return "forbidden";
    case 404:
      return "notFound";
    case 409:
      return "conflict";
    case 412:
      return "conditionNotMet";
    case 501:
      return "notImplemented";
    default:
      return "backendError";
  }
}

export function notFound(bucket: string, key: string): StorageApiError {
  return new StorageApiError(404, `No such object: ${bucket}/${key}`);
}

export function notSupported(what: string): StorageApiError {
  return new StorageApiError(501, `cinder storage: ${what} is not supported`);
}

export function isNotFound(e: unknown): boolean {
  return (e as { code?: unknown })?.code === 404;
}
