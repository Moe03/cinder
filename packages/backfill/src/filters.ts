// Include / exclude collection filters and age filters, shared by load, verify and tail so all three
// see exactly the same document set.
//
// Collection patterns:
//   "notifications"                 a collection id at any depth (and everything under it)
//   "users/*/notifications"         a collection path; "*" is one segment, "**" any number of segments
// A document matches a pattern when any collection on its path (its own or an ancestor) matches.
// Exclude wins over include. With no include patterns everything is included.
//
// Age filters skip documents whose timestamp field is older than a cutoff, for example
//   { collections: ["notifications"], field: "createdAt", olderThan: "2026-09-01T00:00:00Z" }
// `field` may be a dotted path, or "__update_time__" / "__create_time__" (API reader only).
// Values may be Firestore timestamps, epoch numbers (seconds or milliseconds) or ISO strings.
// Documents without a readable value are kept.

import type { EncodedMap, SourceDoc } from "./types";

export interface AgeFilter {
  collections: string[];
  field: string;
  olderThan: string | Date | number;
}

export interface FilterConfig {
  include?: string[];
  exclude?: string[];
  ageFilters?: AgeFilter[];
}

type Matcher = (collPathSegs: string[]) => boolean;

function compilePattern(p: string): Matcher {
  const pat = p.replace(/^\/+|\/+$/g, "");
  if (!pat.includes("/")) return (segs) => segs[segs.length - 1] === pat;
  let src = "^";
  // A slash is needed before a segment unless nothing precedes it or only a leading "**" does.
  let needSlash = false;
  for (const x of pat.split("/")) {
    if (x === "**") {
      // zero or more whole segments
      src += needSlash ? "(?:/[^/]+)*" : "(?:[^/]+/)*";
      continue;
    }
    const seg = x === "*" ? "[^/]+" : x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    src += (needSlash ? "/" : "") + seg;
    needSlash = true;
  }
  const re = new RegExp(src + "$");
  return (segs) => re.test(segs.join("/"));
}

function toCutoffMicros(v: string | Date | number): number {
  const ms = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v);
  if (!Number.isFinite(ms)) throw new Error(`age filter: invalid olderThan ${String(v)}`);
  return ms * 1000;
}

function valueMicros(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "number") return v > 1e11 ? v * 1000 : v * 1e6; // ms vs seconds
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms * 1000 : undefined;
  }
  if (typeof v === "object" && (v as any).__t === "ts") return (v as any).s * 1e6 + Math.floor((v as any).n / 1000);
  return undefined;
}

function getField(data: EncodedMap, field: string): unknown {
  let cur: unknown = data;
  for (const seg of field.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as any)[seg];
  }
  return cur;
}

/** Collection paths (as segment arrays) that contain this document: 'a/1/b/2' -> [a], [a,1,b]. */
function collectionPrefixes(path: string): string[][] {
  const segs = path.split("/");
  const out: string[][] = [];
  for (let i = 1; i <= segs.length; i += 2) out.push(segs.slice(0, i));
  return out;
}

export class DocFilter {
  private readonly include: Matcher[];
  private readonly exclude: Matcher[];
  private readonly ages: { matchers: Matcher[]; field: string; cutoff: number }[];
  readonly isNoop: boolean;
  /** Counters of skipped documents by reason, for logs and reports. */
  readonly skipped = { excluded: 0, notIncluded: 0, tooOld: 0 };

  constructor(readonly config: FilterConfig = {}) {
    this.include = (config.include ?? []).map(compilePattern);
    this.exclude = (config.exclude ?? []).map(compilePattern);
    this.ages = (config.ageFilters ?? []).map((a) => ({ matchers: a.collections.map(compilePattern), field: a.field, cutoff: toCutoffMicros(a.olderThan) }));
    this.isNoop = !this.include.length && !this.exclude.length && !this.ages.length;
  }

  /** Path-only check (used where data is not loaded, e.g. listing target extras). */
  pathAllowed(path: string): boolean {
    if (this.isNoop) return true;
    const prefixes = collectionPrefixes(path);
    if (this.exclude.length && prefixes.some((p) => this.exclude.some((m) => m(p)))) return false;
    if (this.include.length && !prefixes.some((p) => this.include.some((m) => m(p)))) return false;
    return true;
  }

  /** True if the document should be copied. Updates `skipped`. */
  accept(doc: SourceDoc): boolean {
    if (this.isNoop) return true;
    const prefixes = collectionPrefixes(doc.path);
    if (this.exclude.length && prefixes.some((p) => this.exclude.some((m) => m(p)))) {
      this.skipped.excluded++;
      return false;
    }
    if (this.include.length && !prefixes.some((p) => this.include.some((m) => m(p)))) {
      this.skipped.notIncluded++;
      return false;
    }
    const own = prefixes[prefixes.length - 1];
    for (const a of this.ages) {
      if (!a.matchers.some((m) => m(own))) continue;
      const v =
        a.field === "__update_time__" ? doc.updateMicros : a.field === "__create_time__" ? doc.createMicros : valueMicros(getField(doc.data, a.field));
      if (v !== undefined && v < a.cutoff) {
        this.skipped.tooOld++;
        return false;
      }
    }
    return true;
  }
}
