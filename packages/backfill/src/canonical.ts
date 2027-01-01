// Canonical JSON of stored-encoding values and content hashes, used by verify.ts and tail.ts.
// Object keys are sorted by UTF-16 code units; arrays keep order; numbers use JSON.stringify
// (so -0 and 0 are equal, as they are after a jsonb round trip).

import { createHash } from "node:crypto";

export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v);
    case "number":
      return Number.isFinite(v) ? JSON.stringify(v) : JSON.stringify(String(v));
    case "boolean":
      return v ? "true" : "false";
  }
  if (Array.isArray(v)) {
    let s = "[";
    for (let i = 0; i < v.length; i++) s += (i ? "," : "") + canonicalJson(v[i]);
    return s + "]";
  }
  // A reference's "k" only marks how it sorts; rows of older releases lack it (core values.ts encodeRef).
  const ref = (v as any).__t === "ref";
  const keys = Object.keys(v as object).filter((k) => !(ref && k === "k")).sort();
  let s = "{";
  for (let i = 0; i < keys.length; i++) s += (i ? "," : "") + JSON.stringify(keys[i]) + ":" + canonicalJson((v as any)[keys[i]]);
  return s + "}";
}

export function contentHash(data: unknown): string {
  return createHash("sha256").update(canonicalJson(data)).digest("base64url").slice(0, 32);
}

/** Deterministic sampling by path: the same subset is picked on every run and on both sides. */
export function sampledPath(path: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  // FNV-1a 32 bit
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x100000000 < rate;
}
