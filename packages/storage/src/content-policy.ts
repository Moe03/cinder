/**
 * Which content types browser uploads may be served inline with.
 *
 * An upload chooses its own Content-Type. Served from a public CDN or bucket domain, an uploaded `text/html` or
 * `image/svg+xml` page runs script on that origin. So the upload handler only keeps the type of uploads whose type is
 * on an inline allowlist (images, audio, video, PDF, plain text by default). Anything else (HTML, SVG, XML,
 * JavaScript, unknown types) is stored download-only: with `Content-Disposition: attachment` on backends that serve a
 * stored disposition, or as `application/octet-stream` on backends that cannot (Bunny). Browsers download both
 * instead of rendering them.
 */
import { guessContentType } from "./paths.js";

export type OtherContentTypes = "attachment" | "octet-stream" | "reject";

export interface ContentTypePolicy {
  /**
   * Types kept as uploaded and served inline. Strings match the type exactly ("image/png") or a whole family
   * ("audio/*"); regular expressions match the bare type. Default: DEFAULT_INLINE_CONTENT_TYPES.
   */
  inline?: Array<string | RegExp>;
  /**
   * What happens to uploads of any other type:
   * "attachment" (default) keeps the type and stores `Content-Disposition: attachment`, falling back to
   * "octet-stream" on adapters that cannot store a disposition; "octet-stream" stores the bytes as
   * `application/octet-stream`; "reject" refuses the upload with 415.
   */
  other?: OtherContentTypes;
}

/** Types that browsers render without running script, so they are safe to serve inline from any origin. */
export const DEFAULT_INLINE_CONTENT_TYPES: ReadonlyArray<string> = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/heic",
  "image/heif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "audio/*",
  "video/*",
  "font/*",
  "application/pdf",
  "application/json",
  "application/octet-stream",
  "text/plain",
  "text/csv",
];

const TOKEN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

/** Lower-cased bare type ("text/plain") of a header value, or "" when it is missing or malformed. */
export function essence(contentType: string | undefined | null): string {
  const t = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return TOKEN.test(t) ? t : "";
}

export function isInlineContentType(contentType: string, inline: ReadonlyArray<string | RegExp> = DEFAULT_INLINE_CONTENT_TYPES): boolean {
  const t = essence(contentType);
  if (!t) return false;
  for (const rule of inline) {
    if (rule instanceof RegExp) {
      if (rule.test(t)) return true;
    } else {
      const r = rule.toLowerCase();
      if (r === t || (r.endsWith("/*") && t.startsWith(r.slice(0, -1)))) return true;
    }
  }
  return false;
}

/** `attachment; filename*=UTF-8''<name>` for the last path segment. */
export function attachmentDisposition(name: string): string {
  const base = name.split("/").pop() || "download";
  return `attachment; filename*=UTF-8''${encodeURIComponent(base)}`;
}

export type ContentTypeDecision = { contentType: string; contentDisposition?: string } | { rejected: string };

/**
 * The type (and disposition) an upload is stored with. `requested` is what the client asked for or sent; when it is
 * empty the type is guessed from the name. `allowAny` (from `authorize`) keeps any well-formed type inline.
 */
export function decideContentType(
  requested: string | undefined,
  name: string,
  policy: ContentTypePolicy | undefined,
  adapterStoresDisposition: boolean,
  allowAny = false
): ContentTypeDecision {
  const raw = (requested ?? "").trim();
  const t = essence(raw) || essence(guessContentType(name)) || "application/octet-stream";
  // Keep a charset parameter (text types need it); drop every other parameter.
  const charset = /;\s*charset=("?)([A-Za-z0-9._-]{1,40})\1\s*(;|$)/i.exec(raw)?.[2];
  const full = charset ? `${t}; charset=${charset}` : t;
  if (allowAny || isInlineContentType(t, policy?.inline ?? DEFAULT_INLINE_CONTENT_TYPES)) return { contentType: full };
  const mode = policy?.other ?? "attachment";
  if (mode === "reject") return { rejected: t };
  if (mode === "attachment" && adapterStoresDisposition) return { contentType: full, contentDisposition: attachmentDisposition(name) };
  return { contentType: "application/octet-stream", contentDisposition: adapterStoresDisposition ? attachmentDisposition(name) : undefined };
}
