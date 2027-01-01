// Console API client: same-origin JSON calls under {base}/api, with the CSRF header on every call.

export const BASE: string = document.getElementById("root")?.dataset.base ?? "/console";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

let onUnauthenticated: () => void = () => {};
export function setUnauthenticatedHandler(fn: () => void) {
  onUnauthenticated = fn;
}

export function apiUrl(path: string, params: Record<string, string | number | boolean | undefined | null> = {}): string {
  const u = new URL(BASE + "/api" + path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
  return u.pathname + u.search;
}

export async function api<T = any>(
  method: string,
  path: string,
  opts: { params?: Record<string, string | number | boolean | undefined | null>; body?: unknown; raw?: BodyInit; contentType?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = { "x-cinder-console": "1" };
  let body: BodyInit | undefined;
  if (opts.raw !== undefined) {
    body = opts.raw;
    headers["content-type"] = opts.contentType || "application/octet-stream";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(apiUrl(path, opts.params), { method, headers, body, credentials: "same-origin" });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    if (res.status === 401 && path !== "/login") onUnauthenticated();
    throw new ApiError(res.status, data?.code ?? "unknown", data?.message ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export const get = <T = any>(path: string, params?: Record<string, string | number | boolean | undefined | null>) => api<T>("GET", path, { params });
