// Caller identity and the memoised document loader rules use.

import type { Doc, PolicyContext, PolicyData } from "./types";

export class Viewer {
  /** Signed-in user id, or null for anonymous callers. */
  readonly uid: string | null;
  /** Lower-cased email, only when the claims say it is verified (an unverified address could belong to anyone). */
  readonly email: string | null;
  /** All verified claims as the auth layer provided them. */
  readonly claims: Record<string, unknown>;

  constructor(ctx: PolicyContext) {
    const c = (ctx && ctx.claims) || {};
    this.claims = c;
    this.uid = isId(ctx?.uid) ? (ctx.uid as string) : null;
    this.email =
      typeof c.email === "string" && c.email.trim() && c.email_verified === true ? c.email.trim().toLowerCase() : null;
  }
}

/** Memoised reader: each path is fetched at most once per check. */
export class Loader {
  private cache = new Map<string, Promise<Doc | null>>();
  constructor(
    private data: PolicyData,
    /** When given (and the reader reports versions), path -> version of every document read. */
    private reads?: Map<string, number>
  ) {}
  get(path: string): Promise<Doc | null> {
    let p = this.cache.get(path);
    if (!p) {
      const clean = (d: unknown) => (d && typeof d === "object" ? (d as Doc) : null);
      if (this.reads && typeof this.data.getDocWithVersion === "function") {
        const reads = this.reads;
        p = this.data.getDocWithVersion(path).then((r) => {
          reads.set(path, r && Number.isInteger(r.version) ? r.version : 0);
          return clean(r?.data);
        });
      } else p = this.data.getDoc(path).then(clean);
      this.cache.set(path, p);
    }
    return p;
  }
}

/** A single, non-empty path segment (no slash). Use it before putting a client value into a path. */
export function isId(x: unknown): x is string {
  return typeof x === "string" && x.length > 0 && x.length <= 1500 && !x.includes("/");
}

/** Lower-cased strings of an array field (e.g. a member email list); anything else gives []. */
export function lowerEmails(x: unknown): string[] {
  return Array.isArray(x) ? x.filter((e) => typeof e === "string").map((e) => (e as string).trim().toLowerCase()) : [];
}

export interface Env {
  v: Viewer;
  L: Loader;
  ctx: PolicyContext;
}
