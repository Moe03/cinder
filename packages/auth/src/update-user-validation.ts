/**
 * Input checks for POST {basePath}/update-user, the only route where a signed-in browser writes its own `name` and
 * `image` (every other user field is `input: false` in server.ts). Better Auth stores both as given, so without this a
 * session could store a 100 KB name, raw HTML, or any URL (including private addresses) as its profile picture.
 *
 * - name: a string of at most NAME_MAX_LENGTH characters after trimming, without control characters or `<` / `>`.
 *   It is stored trimmed.
 * - image: null (clears it), or an https URL of at most IMAGE_URL_MAX_LENGTH characters whose host is a DNS name:
 *   no IP literals, no localhost / .local / .internal / single-label hosts, no user:password part.
 *
 * Admin writes (admin.ts updateUser, Google sign-in profile data) do not pass through this route and are unchanged.
 */
import { APIError, createAuthMiddleware } from "better-auth/api";

export const NAME_MAX_LENGTH = 120;
export const IMAGE_URL_MAX_LENGTH = 2048;

// Control characters (C0, DEL, C1) and the angle brackets that start markup.
const BAD_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f<>]/;

export function validateDisplayName(value: unknown): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof value !== "string") return { ok: false, message: "name must be a string" };
  const trimmed = value.trim();
  if (trimmed.length > NAME_MAX_LENGTH) return { ok: false, message: `name must be at most ${NAME_MAX_LENGTH} characters` };
  if (BAD_NAME_CHARS.test(trimmed)) return { ok: false, message: "name contains characters that are not allowed" };
  return { ok: true, value: trimmed };
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h || !h.includes(".")) return true; // single label: localhost, intranet names
  if (h.startsWith("[") || /^[\d.]+$/.test(h) || /^0x/i.test(h)) return true; // IPv6 / IPv4 literal (any notation)
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home.arpa")) {
    return true;
  }
  return false;
}

export function validateImageUrl(value: unknown): { ok: true; value: string | null } | { ok: false; message: string } {
  if (value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, message: "image must be a URL string or null" };
  const raw = value.trim();
  if (raw.length > IMAGE_URL_MAX_LENGTH) return { ok: false, message: `image URL must be at most ${IMAGE_URL_MAX_LENGTH} characters` };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "image must be a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, message: "image URL must use https" };
  if (url.username || url.password) return { ok: false, message: "image URL must not contain credentials" };
  if (isBlockedHost(url.hostname)) return { ok: false, message: "image URL host is not allowed" };
  return { ok: true, value: url.toString() };
}

export function updateUserValidationPlugin() {
  return {
    id: "cinder-update-user-validation",
    hooks: {
      before: [
        {
          matcher: (ctx: any) => ctx.path === "/update-user",
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as Record<string, unknown> | undefined;
            if (!body || typeof body !== "object") return;
            if ("name" in body && body.name !== undefined) {
              const r = validateDisplayName(body.name);
              if (!r.ok) throw new APIError("BAD_REQUEST", { code: "INVALID_NAME", message: r.message });
              body.name = r.value;
            }
            if ("image" in body && body.image !== undefined) {
              const r = validateImageUrl(body.image);
              if (!r.ok) throw new APIError("BAD_REQUEST", { code: "INVALID_IMAGE_URL", message: r.message });
              body.image = r.value;
            }
            return { context: { body } };
          }),
        },
      ],
    },
  } as const;
}
