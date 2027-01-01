/**
 * Object key helpers shared by the server and browser sides.
 * Runtime-neutral: no Node or Bun APIs here.
 */

/** Normalise an object name the way Cloud Storage treats it: no leading slash, no "." or ".." segments. */
export function normalizeKey(name: string): string {
  const raw = `${name ?? ""}`.replace(/\\/g, "/");
  const key = raw.replace(/^\/+/, "");
  if (!key) throw new Error("cinder storage: object name must not be empty");
  if (key.includes("\0")) throw new Error("cinder storage: object name must not contain NUL");
  for (const seg of key.split("/")) {
    if (seg === "." || seg === "..") {
      throw new Error(`cinder storage: object name may not contain "${seg}" segments: ${name}`);
    }
  }
  return key;
}

/** Percent-encode each path segment, keep the slashes. */
export function encodeKeyPath(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function joinPrefix(prefix: string | undefined, key: string): string {
  if (!prefix) return key;
  const p = prefix.replace(/^\/+/, "").replace(/\/*$/, "/");
  return p + key;
}

export function stripPrefix(prefix: string | undefined, key: string): string | null {
  if (!prefix) return key;
  const p = prefix.replace(/^\/+/, "").replace(/\/*$/, "/");
  return key.startsWith(p) ? key.slice(p.length) : null;
}

const EXT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  json: "application/json",
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "application/javascript",
  mjs: "application/javascript",
  xml: "application/xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  webm: "video/webm",
  mp4: "video/mp4",
  mov: "video/quicktime",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Content type guess from the file extension, like Cloud Storage does when none is given. */
export function guessContentType(key: string): string | undefined {
  const last = key.split("/").pop() || "";
  const dot = last.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return EXT_TYPES[last.slice(dot + 1).toLowerCase()];
}

/** Cloud Storage `expires` accepts a ms number, a Date or a date string. Returns unix seconds. */
export function expiresToUnixSeconds(expires: number | string | Date): number {
  let ms: number;
  if (expires instanceof Date) ms = expires.getTime();
  else if (typeof expires === "number") ms = expires;
  else ms = new Date(expires).getTime();
  if (!Number.isFinite(ms)) throw new Error(`cinder storage: invalid expires value: ${String(expires)}`);
  return Math.floor(ms / 1000);
}

/** Characters of base64url HMAC kept in a private object's capability token: 32 chars = 192 bits. */
export const CAP_TOKEN_LEN = 32;
