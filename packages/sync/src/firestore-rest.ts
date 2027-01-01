// Firestore REST client for the live copy's checks (reconcile, existence check, sweep) and the replay back.
//
// Why REST and not firebase-admin: these jobs run as small CLIs next to Postgres with a short-lived access token
// (a service account key exchanged for a token, a token file refreshed from outside, or the emulator). The value
// conversion matches @cinderdb/backfill api-reader `toEncoded` and the @cinderdb/core stored encoding: timestamps
// truncated to microseconds, vectors as {"__t":"vec"}, NaN/Infinity tagged, strings through core encodeString
// (NUL-safe) and map keys through core escapeKey (reserved keys).
//
// One instance per Firestore database. Never logs document data; callers print counts only.

import { readFileSync, statSync } from "node:fs";
import type { Encoded } from "@cinderdb/core";
import { encodeInteger, encodeRef, encodeString, escapeKey } from "@cinderdb/core";
import type { EncodedMap, SourceDoc } from "@cinderdb/backfill/types";
import { GoogleAuth } from "./pubsub-rest";

export const DATASTORE_SCOPE = "https://www.googleapis.com/auth/datastore";

/** Where the access token comes from. */
export interface TokenSource {
  /** Service account key JSON (exchanged for a datastore-scoped token, cached until 5 minutes before expiry). */
  keyFile?: string;
  /** A file holding an access token, re-read when it changes (refreshed by something else). */
  tokenFile?: string;
  /** Any other source. */
  tokenProvider?: () => Promise<string>;
}

export interface FirestoreRestOptions extends TokenSource {
  project: string;
  database?: string;
  /** host:port of the Firestore emulator (no auth, token "owner"). */
  emulatorHost?: string;
}

export const restStats = { requests: 0, retries: 0, throttled: 0, docsRead: 0 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fileToken(file: string): () => Promise<string> {
  let token = "";
  let mtime = 0;
  return async () => {
    const st = statSync(file);
    if (st.mtimeMs !== mtime || !token) {
      token = readFileSync(file, "utf8").trim();
      mtime = st.mtimeMs;
    }
    return token;
  };
}

/** A token function for a TokenSource (throws on first use when none is configured). */
export function tokenFunction(src: TokenSource, scope = DATASTORE_SCOPE): () => Promise<string> {
  if (src.tokenProvider) return src.tokenProvider;
  if (src.keyFile) {
    const auth = new GoogleAuth(src.keyFile, scope);
    return () => auth.accessToken();
  }
  if (src.tokenFile) return fileToken(src.tokenFile);
  return async () => {
    throw new Error("no Firestore credentials: set credentials.keyFile or credentials.tokenFile for this target");
  };
}

export class FirestoreRest {
  readonly project: string;
  readonly database: string;
  /** projects/<p>/databases/<d> */
  readonly dbRoot: string;
  /** projects/<p>/databases/<d>/documents */
  readonly docsRoot: string;
  readonly isEmulator: boolean;
  private readonly base: string;
  private readonly token: () => Promise<string>;

  constructor(o: FirestoreRestOptions) {
    this.project = o.project;
    this.database = o.database ?? "(default)";
    this.dbRoot = `projects/${this.project}/databases/${this.database}`;
    this.docsRoot = `${this.dbRoot}/documents`;
    this.isEmulator = !!o.emulatorHost;
    this.base = o.emulatorHost ? `http://${o.emulatorHost}/v1/` : "https://firestore.googleapis.com/v1/";
    this.token = o.emulatorHost ? async () => "owner" : tokenFunction(o);
  }

  /** POST/GET with retries on 429, 5xx, RESOURCE_EXHAUSTED, UNAVAILABLE, ABORTED, network errors and 401. */
  async call<T = any>(method: "GET" | "POST", url: string, body?: unknown, attempt = 0): Promise<T> {
    restStats.requests++;
    let res: Response;
    try {
      res = await fetch(this.base + url, {
        method,
        headers: { Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (attempt >= 12) throw e;
      restStats.retries++;
      await sleep(Math.min(60_000, 500 * 2 ** attempt));
      return this.call(method, url, body, attempt + 1);
    }
    if (res.ok) return (await res.json()) as T;
    const text = await res.text();
    const retryable = res.status === 429 || res.status >= 500 || res.status === 401 || /RESOURCE_EXHAUSTED|UNAVAILABLE|ABORTED|DEADLINE/.test(text);
    if (retryable && attempt < 12) {
      restStats.retries++;
      if (res.status === 429 || /RESOURCE_EXHAUSTED/.test(text)) restStats.throttled++;
      // 401: a token file may be mid-refresh; wait a bit and re-read it.
      await sleep(res.status === 401 ? 5_000 : Math.min(60_000, 1000 * 2 ** attempt + Math.random() * 500));
      return this.call(method, url, body, attempt + 1);
    }
    // Error bodies from Firestore never echo document data.
    const err = new Error(`firestore ${method} ${url.split("?")[0]} -> ${res.status}: ${text.slice(0, 300)}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  /** Batch get by path (up to ~300 per call). Missing docs are omitted. */
  async batchGet(paths: string[]): Promise<Map<string, SourceDoc>> {
    const out = new Map<string, SourceDoc>();
    if (!paths.length) return out;
    const r = await this.call<any[]>("POST", `${this.docsRoot}:batchGet`, { documents: paths.map((p) => `${this.docsRoot}/${p}`) });
    for (const x of r) if (x.found) out.set(refPath(x.found.name), restDocToSource(x.found));
    restStats.docsRead += paths.length;
    return out;
  }

  /** The subset of `paths` that exist, names only (an empty field mask: no document data is read). */
  async exists(paths: string[]): Promise<Set<string>> {
    return new Set((await this.updateTimes(paths)).keys());
  }

  /** Update times (microseconds) of the paths that exist; names only, no data. */
  async updateTimes(paths: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!paths.length) return out;
    const r = await this.call<any[]>("POST", `${this.docsRoot}:batchGet`, {
      documents: paths.map((p) => `${this.docsRoot}/${p}`),
      // A field that no document has: Firestore returns names and times only.
      mask: { fieldPaths: ["cinderNameOnlyX9"] },
    });
    for (const x of r) if (x.found) out.set(refPath(x.found.name), tsMicros(x.found.updateTime)!);
    restStats.docsRead += paths.length;
    return out;
  }

  /** Atomic commit; returns the commit time in microseconds. */
  async commit(writes: unknown[]): Promise<number> {
    const r = await this.call("POST", `${this.docsRoot}:commit`, { writes });
    return tsMicros(r.commitTime)!;
  }

  /** runQuery on a parent (null = root), returns the documents. */
  async runQuery(parentDocPath: string | null, structuredQuery: unknown): Promise<any[]> {
    const parent = parentDocPath ? `${this.docsRoot}/${parentDocPath}` : this.docsRoot;
    const r = await this.call<any[]>("POST", `${parent}:runQuery`, { structuredQuery });
    return r.filter((x) => x.document).map((x) => x.document);
  }
}

// ---------- value conversion (REST Value JSON -> stored encoding) ----------

export const convertStats = { lossyIntegers: 0 };

function parseTimestamp(s: string): Encoded {
  // RFC 3339 with up to 9 fractional digits, always UTC ("Z") from Firestore.
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m) throw new Error(`bad timestamp ${s}`);
  const secs = Math.floor(Date.parse(m[1] + m[3]) / 1000);
  const nanos = m[2] ? Number(m[2].padEnd(9, "0")) : 0;
  return { __t: "ts", s: secs, n: nanos - (nanos % 1000) };
}

export function refPath(name: string): string {
  const i = name.indexOf("/documents/");
  return i >= 0 ? name.slice(i + "/documents/".length) : name;
}

export function fromValue(v: any): Encoded {
  if ("stringValue" in v) return encodeString(v.stringValue);
  if ("integerValue" in v) {
    const n = encodeInteger(BigInt(v.integerValue))!;
    if (typeof n === "number" && !Number.isSafeInteger(n)) convertStats.lossyIntegers++;
    return n;
  }
  if ("doubleValue" in v) {
    const d = v.doubleValue;
    if (typeof d === "number") return d;
    if (d === "NaN") return { __t: "num", v: "NaN" };
    if (d === "Infinity") return { __t: "num", v: "Infinity" };
    if (d === "-Infinity") return { __t: "num", v: "-Infinity" };
    return Number(d);
  }
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return parseTimestamp(v.timestampValue);
  if ("mapValue" in v) {
    const f = v.mapValue.fields ?? {};
    if (f.__type__?.stringValue === "__vector__" && f.value && "arrayValue" in f.value && Object.keys(f).length === 2) {
      return { __t: "vec", v: (f.value.arrayValue.values ?? []).map((x: any) => fromValue(x) as number) };
    }
    return fromFields(f);
  }
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(fromValue);
  if ("referenceValue" in v) return encodeRef(refPath(v.referenceValue));
  if ("bytesValue" in v) return { __t: "bytes", b: v.bytesValue };
  if ("geoPointValue" in v) return { __t: "geo", lat: v.geoPointValue.latitude ?? 0, lng: v.geoPointValue.longitude ?? 0 };
  throw new Error(`unknown value type ${Object.keys(v).join(",")}`);
}

export function fromFields(fields: Record<string, any> | undefined): EncodedMap {
  const out: EncodedMap = {};
  if (!fields) return out;
  for (const k of Object.keys(fields)) out[escapeKey(k)] = fromValue(fields[k]);
  return out;
}

export function tsMicros(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const t = parseTimestamp(s) as any;
  return t.s * 1e6 + Math.floor(t.n / 1000);
}

export function restDocToSource(d: any): SourceDoc {
  return { path: refPath(d.name), data: fromFields(d.fields), createMicros: tsMicros(d.createTime), updateMicros: tsMicros(d.updateTime) };
}

export class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly ratePerSec: number) {
    this.tokens = ratePerSec;
  }
  async take(n: number): Promise<void> {
    if (!Number.isFinite(this.ratePerSec) || this.ratePerSec <= 0) return;
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.ratePerSec, this.tokens + ((now - this.last) / 1000) * this.ratePerSec);
      this.last = now;
      if (this.tokens >= n || this.tokens >= this.ratePerSec) {
        this.tokens -= n;
        return;
      }
      await sleep(Math.ceil(((n - this.tokens) / this.ratePerSec) * 1000));
    }
  }
}
