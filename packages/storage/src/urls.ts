/**
 * Recognise the Google Cloud Storage / Firebase Storage URL shapes apps tend to store.
 * Runtime-neutral (used by the browser `ref(storage, url)` too).
 */

export interface ParsedGoogleUrl {
  bucket: string;
  path: string;
  kind: "gs" | "firebase" | "gcs-path" | "gcs-host" | "gcs-api" | "gcs-console";
  /** Signed URL expiry (unix seconds) when the URL carries a V2 or V4 signature. */
  signedExpires?: number;
  /** URL carried a signature (X-Goog-Signature / Signature) - the bucket is not publicly readable. */
  signed: boolean;
}

function v4Expiry(params: URLSearchParams): number | undefined {
  const date = params.get("X-Goog-Date") || params.get("x-goog-date");
  const exp = params.get("X-Goog-Expires") || params.get("x-goog-expires");
  if (!date || !exp) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date);
  if (!m) return undefined;
  const start = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
  return start + Number(exp);
}

function signatureInfo(params: URLSearchParams): { signed: boolean; signedExpires?: number } {
  if (params.has("X-Goog-Signature") || params.has("x-goog-signature")) {
    return { signed: true, signedExpires: v4Expiry(params) };
  }
  if (params.has("Signature") && params.has("Expires")) {
    const e = Number(params.get("Expires"));
    return { signed: true, signedExpires: Number.isFinite(e) ? e : undefined };
  }
  return { signed: false };
}

function decodePath(p: string): string {
  return p
    .split("/")
    .map((s) => decodeURIComponent(s))
    .join("/");
}

export function parseGoogleStorageUrl(input: string): ParsedGoogleUrl | null {
  const raw = `${input ?? ""}`.trim();
  if (!raw) return null;
  if (raw.startsWith("gs://")) {
    const rest = raw.slice(5);
    const slash = rest.indexOf("/");
    if (slash <= 0) return rest ? { bucket: rest, path: "", kind: "gs", signed: false } : null;
    return { bucket: rest.slice(0, slash), path: rest.slice(slash + 1), kind: "gs", signed: false };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  const sig = signatureInfo(u.searchParams);
  try {
    if (host === "firebasestorage.googleapis.com") {
      // /v0/b/{bucket}/o/{encodedPath}
      const m = /^\/v0\/b\/([^/]+)\/o\/?(.*)$/.exec(u.pathname);
      if (!m) return null;
      return { bucket: decodeURIComponent(m[1]), path: decodeURIComponent(m[2]), kind: "firebase", ...sig };
    }
    if (host === "storage.googleapis.com" || host === "www.googleapis.com") {
      // JSON API media links: /download/storage/v1/b/{b}/o/{enc} and /storage/v1/b/{b}/o/{enc}
      const api = /^\/(?:download\/)?storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(u.pathname);
      if (api) return { bucket: decodeURIComponent(api[1]), path: decodeURIComponent(api[2]), kind: "gcs-api", ...sig };
      if (host === "www.googleapis.com") return null;
      const m = /^\/([^/]+)\/(.+)$/.exec(u.pathname);
      if (!m) return null;
      return { bucket: decodeURIComponent(m[1]), path: decodePath(m[2]), kind: "gcs-path", ...sig };
    }
    if (host === "storage.cloud.google.com") {
      const m = /^\/([^/]+)\/(.+)$/.exec(u.pathname);
      if (!m) return null;
      return { bucket: decodeURIComponent(m[1]), path: decodePath(m[2]), kind: "gcs-console", ...sig };
    }
    if (host.endsWith(".storage.googleapis.com")) {
      const bucket = host.slice(0, -".storage.googleapis.com".length);
      const path = decodePath(u.pathname.replace(/^\//, ""));
      if (!bucket || !path) return null;
      return { bucket, path, kind: "gcs-host", ...sig };
    }
  } catch {
    // Malformed percent-encoding.
    return null;
  }
  return null;
}

/**
 * Finds Google storage URLs inside free text (markdown, HTML, JSON strings).
 * Stops at whitespace, quotes, angle brackets, and closing ) or ].
 */
export const GOOGLE_STORAGE_URL_RE =
  /https?:\/\/(?:(?:[a-z0-9][a-z0-9._-]*\.)?storage\.googleapis\.com|firebasestorage\.googleapis\.com|www\.googleapis\.com\/(?:download\/)?storage\/v1|storage\.cloud\.google\.com)\/[^\s"'<>)\]\\`]+/gi;
