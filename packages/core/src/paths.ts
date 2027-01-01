// Document and field paths (see docs/PROTOCOL.md).
// Document paths have an even number of segments ('users/u1'), collection paths an odd number ('users').
// Stored paths never have a leading or trailing slash.

import { DocstoreError } from "./errors";

export function splitPath(path: string): string[] {
  if (typeof path !== "string") throw new DocstoreError("invalid-argument", `Path must be a string, got ${typeof path}`);
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return [];
  const segs = trimmed.split("/");
  for (const s of segs) {
    if (!s) throw new DocstoreError("invalid-argument", `Paths must not contain "//": "${path}"`);
  }
  return segs;
}

export function normalizePath(path: string): string {
  return splitPath(path).join("/");
}

export function isDocumentPath(path: string): boolean {
  const n = splitPath(path).length;
  return n > 0 && n % 2 === 0;
}

export function isCollectionPath(path: string): boolean {
  return splitPath(path).length % 2 === 1;
}

export function assertDocumentPath(path: string): string {
  const segs = splitPath(path);
  if (segs.length === 0 || segs.length % 2 !== 0) {
    throw new DocstoreError(
      "invalid-argument",
      `Value for argument "documentPath" must point to a document, but was "${path}". Your path does not contain an even number of components.`
    );
  }
  return segs.join("/");
}

export function assertCollectionPath(path: string): string {
  const segs = splitPath(path);
  if (segs.length % 2 !== 1) {
    throw new DocstoreError(
      "invalid-argument",
      `Value for argument "collectionPath" must point to a collection, but was "${path}". Your path does not contain an odd number of components.`
    );
  }
  return segs.join("/");
}

export interface DocPathParts {
  path: string;
  parent: string;
  collId: string;
  docId: string;
  /** What the doc_id column stores: the id's sort key, which is the id itself except for numeric ids. */
  docKey: string;
}

export function docParts(path: string): DocPathParts {
  const segs = splitPath(assertDocumentPath(path));
  return {
    path: segs.join("/"),
    parent: segs.slice(0, -1).join("/"),
    collId: segs[segs.length - 2],
    docId: segs[segs.length - 1],
    docKey: segmentSortKey(segs[segs.length - 1]),
  };
}

export function parentOf(path: string): string {
  const segs = splitPath(path);
  return segs.slice(0, -1).join("/");
}

export function lastSegment(path: string): string {
  const segs = splitPath(path);
  return segs[segs.length - 1] ?? "";
}

export function joinPath(...parts: string[]): string {
  return parts.filter((p) => p !== "").map(normalizePath).filter(Boolean).join("/");
}

// ---------- numeric document ids ----------

/** The one spelling Firestore accepts: no plus sign, no leading zeros, no "-0". */
const NUMERIC_ID = /^__id(0|-?[1-9]\d{0,18})__$/;
export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;

/** The number in a numeric (Datastore-style) document id, `__id<int64>__`, or null when `seg` is not one. */
export function numericIdOf(seg: string): bigint | null {
  if (!seg.startsWith("__id")) return null;
  const m = NUMERIC_ID.exec(seg);
  if (!m) return null;
  const n = BigInt(m[1]);
  return n >= INT64_MIN && n <= INT64_MAX ? n : null;
}

export function isNumericId(seg: string): boolean {
  return numericIdOf(seg) !== null;
}

/** Looks like a numeric id but is not a valid one (`__id__`, `__id007__`, `__idx__`): Firestore refuses these. */
export function isMalformedNumericId(seg: string): boolean {
  return seg.startsWith("__id") && seg.endsWith("__") && seg.length >= 6 && numericIdOf(seg) === null;
}

/** Firestore's message for `__id007__`, `__id__` and the like. */
export function malformedNumericIdMessage(seg: string): string {
  return `A long document ID string must be formatted like '__id{LONG}__', where LONG is a 64-bit integer. Found: '${seg}'.`;
}

/**
 * The sort key of one path segment as text: C-collation order of the keys is Firestore's order of the segments.
 * Firestore sorts numeric ids before every string id, by number. A numeric id becomes U+0001 U+0001 and 16 hex
 * digits (the number with its sign bit flipped); a string starting with U+0001 becomes U+0001 U+0002 and the rest, so
 * it still sorts after every number; anything else is its own key. `docstore_docs.doc_id` holds this key, and the SQL
 * functions docstore_seg() and docstore_name() compute the same one.
 */
export function segmentSortKey(seg: string): string {
  const c = seg.charCodeAt(0);
  if (c === 1) return "\u0001\u0002" + seg.slice(1);
  if (c !== 95) return seg;
  const n = numericIdOf(seg);
  return n === null ? seg : "\u0001\u0001" + (n - INT64_MIN).toString(16).padStart(16, "0");
}

/** True when a path holds a segment whose sort key is not the segment itself. */
export function hasSortKeySegment(path: string): boolean {
  if (!path.includes("__id") && !path.includes("\u0001")) return false;
  return path.split("/").some((s) => segmentSortKey(s) !== s);
}

/** Order of two path segments: numeric ids first, by number, then strings by UTF-8 bytes. */
export function compareSegments(a: string, b: string): number {
  if (a === b) return 0;
  const x = numericIdOf(a);
  const y = numericIdOf(b);
  if (x !== null || y !== null) {
    if (x === null) return 1;
    if (y === null) return -1;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return compareUtf8(a, b);
}

/** Firestore document-name ordering, segment by segment (compareSegments). */
export function comparePaths(a: string, b: string): number {
  if (a === b) return 0;
  const as = a.split("/");
  const bs = b.split("/");
  const n = Math.min(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const c = compareSegments(as[i], bs[i]);
    if (c !== 0) return c;
  }
  return as.length - bs.length < 0 ? -1 : as.length === bs.length ? 0 : 1;
}

/** Compare strings by Unicode code point, which equals UTF-8 byte order (Firestore's string order). */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca === cb) continue;
    // Surrogates (0xD800-0xDFFF) encode code points above 0xFFFF, which sort after every BMP char.
    const sa = ca >= 0xd800 && ca <= 0xdfff;
    const sb = cb >= 0xd800 && cb <= 0xdfff;
    if (sa === sb) return ca < cb ? -1 : 1;
    return sa ? 1 : -1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

// ---------- field paths ----------

/** The reserved field path for the document name (FieldPath.documentId()). */
export const DOCUMENT_ID = "__name__";

const SIMPLE_SEGMENT = /^[a-zA-Z_][a-zA-Z_0-9]*$/;

/**
 * Parse a field path string. Dots separate segments; a segment may be wrapped in backticks to
 * contain dots or other characters (`a.\`b.c\`.d`), as in Firestore's canonical form.
 */
export function parseFieldPath(field: string): string[] {
  if (typeof field !== "string" || field === "") {
    throw new DocstoreError("invalid-argument", `Field path must be a non-empty string`);
  }
  if (field === DOCUMENT_ID) return [DOCUMENT_ID];
  const segs: string[] = [];
  let cur = "";
  let inTicks = false;
  let quotedSeg = false;
  for (let i = 0; i < field.length; i++) {
    const ch = field[i];
    if (inTicks) {
      if (ch === "\\" && i + 1 < field.length) {
        cur += field[++i];
      } else if (ch === "`") {
        inTicks = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "`") {
      inTicks = true;
      quotedSeg = true;
    } else if (ch === ".") {
      if (cur === "" && !quotedSeg) throw new DocstoreError("invalid-argument", `Invalid field path "${field}": empty segment`);
      segs.push(cur);
      cur = "";
      quotedSeg = false;
    } else {
      cur += ch;
    }
  }
  if (inTicks) throw new DocstoreError("invalid-argument", `Invalid field path "${field}": unterminated backtick`);
  if (cur === "" && !quotedSeg) throw new DocstoreError("invalid-argument", `Invalid field path "${field}": empty segment`);
  segs.push(cur);
  return segs;
}

/** Canonical string for a list of segments (inverse of parseFieldPath). */
export function canonicalFieldPath(segs: readonly string[]): string {
  if (segs.length === 1 && segs[0] === DOCUMENT_ID) return DOCUMENT_ID;
  return segs
    .map((s) => (SIMPLE_SEGMENT.test(s) ? s : "`" + s.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`"))
    .join(".");
}

export function isDocumentIdField(field: string | readonly string[]): boolean {
  if (typeof field === "string") return field === DOCUMENT_ID;
  return field.length === 1 && field[0] === DOCUMENT_ID;
}

export function compareFieldPaths(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = compareUtf8(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

const AUTO_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** 20-character random id, same alphabet and length as Firestore auto ids. */
export function autoId(): string {
  const bytes = new Uint8Array(40);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length && out.length < 20; i++) {
    // 62 * 4 = 248: reject bytes >= 248 to avoid modulo bias.
    if (bytes[i] < 248) out += AUTO_ID_CHARS[bytes[i] % 62];
  }
  while (out.length < 20) out += autoId().slice(0, 20 - out.length);
  return out;
}
