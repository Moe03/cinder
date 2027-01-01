// storage.rules on Cinder: compiles a Firebase Storage rules file into the `authorize` callback of
// @cinderdb/storage's handler (createStorageHandler({ authorize })).
//
// Semantics follow the Storage emulator's rules engine:
//   - the service root is `match /b/{bucket}/o`, the request path is /b/<bucket>/o/<object path>;
//   - "read" (download URL, metadata, bytes) is `get`, "list" is `list` on the folder (the file name is unknown, so a
//     `{file}` wildcard used in a list condition is an error; rules_version 1 files never allow lists), "upload" is
//     `create` (also when it overwrites an object, then with `resource` set), "update" (metadata) is `update` and
//     "delete" is `delete` (both with a null resource when the object is missing);
//   - `resource` is the stored object's metadata (null when there is none), `request.resource` the object as it
//     would be after the write: name, bucket, size, contentType, timeCreated, updated, and for metadata updates the
//     stored fields with the new content type;
//   - `firestore.get(path)` / `firestore.exists(path)` read Firestore documents through `firestore` (any PolicyData);
//   - `request.method` does not exist in storage rules (using it is an error, as in the emulator).
//
// @cinderdb/storage passes the custom metadata of uploads and metadata updates as `customMetadata`. The md5Hash /
// crc32c / etag of bytes that have not arrived yet cannot be seen here; rules that read them error (so deny), never
// allow by accident. A caller that leaves `customMetadata` out gets the same: request.resource.metadata is an error.

import type { PolicyContext, PolicyData } from "@cinderdb/policy";
import { Loader } from "@cinderdb/policy";
import type { DocAccess, EvalContext } from "./evaluator";
import { authValue, Session, tsValue } from "./firestore";
import { compileRules, decide, ONE, type CompiledRules, type Decision, type RequestMethod, type TargetSeg } from "./ruleset";
import { fail, RMap, RPath, RTimestamp, type Value } from "./values";

/** The `authorize` context of @cinderdb/storage (StorageHandlerOptions.authorize), structurally. */
export interface StorageAuthorizeContext {
  request: Request;
  action: "upload" | "read" | "delete" | "list" | "update";
  bucket: string;
  /** Object path, or the folder for "list" ("" for the root). */
  path: string;
  contentType?: string;
  size?: number;
  /**
   * Custom metadata of the upload, or the custom metadata changes of a metadata update (null removes a key).
   * @cinderdb/storage passes it ({} when there is none); without it `request.resource.metadata` is an error (so it denies).
   */
  customMetadata?: Record<string, string | null>;
}

/** What `authorize` returns: false to deny, true or a result object to allow. */
export type StorageAuthorizeResult = boolean | { maxBytes?: number; context?: string; allowAnyContentType?: boolean };

/** Stored object metadata, in the shape GCS (and @cinderdb/storage's `file.getMetadata()`) returns. */
export interface StoredObjectMetadata {
  name?: string;
  bucket?: string;
  size?: number | string;
  contentType?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  cacheControl?: string;
  md5Hash?: string;
  crc32c?: string;
  etag?: string;
  generation?: number | string;
  metageneration?: number | string;
  timeCreated?: string | Date;
  updated?: string | Date;
  /** Custom metadata (Firebase `customMetadata`). */
  metadata?: Record<string, unknown> | null;
}

export interface StorageRulesOptions {
  /**
   * Who is asking: the verified Firebase ID token of the request as {uid, claims} (claims = the token payload), or
   * null when signed out. Typically the same verifier the rest of the server uses.
   */
  auth: (request: Request) => PolicyContext | null | Promise<PolicyContext | null>;
  /** Metadata of a stored object, or null when it does not exist. See metadataReader() for a @google-cloud/storage-style client. */
  getMetadata: (bucket: string, path: string) => Promise<StoredObjectMetadata | null>;
  /** Firestore documents for `firestore.get()` / `firestore.exists()`. Without it those calls are errors. */
  firestore?: PolicyData;
  /** Firestore database id for firestore.get() paths, default "(default)". */
  database?: string;
  /**
   * Keep the uploaded content type inline even when @cinderdb/storage's content type policy would serve it as a
   * download (Firebase serves every type inline). Only for files whose type the rules check. Default false.
   */
  allowAnyContentType?: boolean;
  now?: () => Date;
  onDecision?: (info: { method: RequestMethod; bucket: string; path: string; decision: Decision }) => void;
}

/** A getMetadata for any client shaped like @google-cloud/storage (`bucket(b).file(p).getMetadata()`, 404 = missing). */
export function metadataReader(storage: {
  bucket(name: string): { file(path: string): { getMetadata(): Promise<unknown> } };
}): StorageRulesOptions["getMetadata"] {
  return async (bucket, path) => {
    try {
      const r = await storage.bucket(bucket).file(path).getMetadata();
      const md = Array.isArray(r) ? r[0] : r;
      return md && typeof md === "object" ? (md as StoredObjectMetadata) : null;
    } catch (e) {
      if ((e as { code?: unknown })?.code === 404) return null;
      throw e;
    }
  };
}

export function compileStorageRules(source: string | CompiledRules): CompiledRules {
  return typeof source === "string" ? compileRules(source, "storage") : source;
}

const intOf = (v: number | string | undefined): Value => {
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  return null;
};

const timeOf = (v: string | Date | undefined): Value => {
  if (v === undefined) return null;
  const ms = v instanceof Date ? v.getTime() : Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  // Keep microseconds when the ISO string has them.
  let ns = BigInt(ms) * 1_000_000n;
  if (typeof v === "string") {
    const frac = /\.(\d+)Z?$/i.exec(v.replace(/[+-]\d\d:\d\d$/, ""))?.[1];
    if (frac && frac.length > 3) ns = BigInt(Math.floor(ms / 1000)) * 1_000_000_000n + BigInt(frac.padEnd(9, "0").slice(0, 9));
  }
  return new RTimestamp(ns);
};

function customMap(m: Record<string, unknown> | null | undefined): RMap {
  const out = new Map<string, Value>();
  for (const [k, v] of Object.entries(m ?? {})) if (v !== null && v !== undefined) out.set(k, String(v));
  return new RMap(out);
}

/** The `resource` map of a stored object. Fields the store does not report are left out (reading them is an error). */
export function objectResource(bucket: string, path: string, md: StoredObjectMetadata): RMap {
  const m = new Map<string, Value>();
  const put = (k: string, v: Value | undefined) => {
    if (v !== undefined && v !== null) m.set(k, v);
  };
  put("name", md.name ?? path);
  put("bucket", md.bucket ?? bucket);
  put("generation", intOf(md.generation));
  put("metageneration", intOf(md.metageneration));
  put("size", intOf(md.size) ?? 0n);
  put("timeCreated", timeOf(md.timeCreated));
  put("updated", timeOf(md.updated));
  put("md5Hash", md.md5Hash);
  put("crc32c", md.crc32c);
  put("etag", md.etag);
  put("contentDisposition", md.contentDisposition);
  put("contentEncoding", md.contentEncoding);
  put("contentLanguage", md.contentLanguage);
  put("cacheControl", md.cacheControl);
  put("contentType", md.contentType || "application/octet-stream");
  m.set("metadata", customMap(md.metadata));
  return new RMap(m);
}

const NO_DOCS: DocAccess = {
  get: async () => fail("get() / exists() are not available in storage rules; use firestore.get() / firestore.exists()"),
};

export class StorageEngine {
  constructor(
    readonly rules: CompiledRules,
    readonly opts: StorageRulesOptions
  ) {}

  /** Decides one storage request. */
  async decide(ctx: StorageAuthorizeContext): Promise<boolean> {
    const path = ctx.path.replace(/^\/+|\/+$/g, "");
    const segs = path ? path.split("/") : [];
    if (segs.some((s) => !s) || (ctx.action !== "list" && !segs.length)) return false;
    const [auth, existing] = await Promise.all([
      this.opts.auth(ctx.request),
      ctx.action === "list" ? Promise.resolve(null) : this.opts.getMetadata(ctx.bucket, path),
    ]);
    const now = this.opts.now ? this.opts.now() : new Date();
    const resource = existing ? objectResource(ctx.bucket, path, existing) : null;
    let method: RequestMethod;
    let after: Value = null;
    switch (ctx.action) {
      case "read":
        method = "get";
        break;
      case "list":
        method = "list";
        break;
      case "delete":
        method = "delete";
        break;
      case "upload": {
        method = "create";
        const m = new Map<string, Value>([
          ["name", path],
          ["bucket", ctx.bucket],
          ["size", BigInt(Math.max(0, Math.floor(ctx.size ?? 0)))],
          ["contentType", ctx.contentType || "application/octet-stream"],
          ["timeCreated", tsValue(now)],
          ["updated", tsValue(now)],
        ]);
        if (ctx.customMetadata) m.set("metadata", customMap(ctx.customMetadata));
        after = new RMap(m);
        break;
      }
      case "update": {
        method = "update";
        const m = new Map(resource?.m ?? [["name", path], ["bucket", ctx.bucket]]);
        // Without the requested custom metadata changes, leave the field out so reading it is an error.
        if (ctx.customMetadata) {
          const merged = new Map((resource?.get("metadata") as RMap | undefined)?.m ?? []);
          for (const [k, v] of Object.entries(ctx.customMetadata)) {
            if (v === null) merged.delete(k);
            else merged.set(k, String(v));
          }
          m.set("metadata", new RMap(merged));
        } else m.delete("metadata");
        if (ctx.contentType) m.set("contentType", ctx.contentType);
        m.set("updated", tsValue(now));
        if (typeof m.get("metageneration") === "bigint") m.set("metageneration", (m.get("metageneration") as bigint) + 1n);
        after = new RMap(m);
        break;
      }
      default:
        return false;
    }
    // Listing needs rules_version 2 in Firebase Storage.
    if (method === "list" && this.rules.version !== "2") return false;
    const target: TargetSeg[] = ["b", ctx.bucket, "o", ...segs];
    if (method === "list") target.push(ONE);
    const request = RMap.of({
      auth: authValue(auth),
      path: new RPath(["b", ctx.bucket, "o", ...segs]),
      time: tsValue(now),
      resource: after,
    });
    const decision = await decide(this.rules, {
      method,
      target,
      globals: { request, resource },
      docs: NO_DOCS,
      extraNamespaces: this.firestoreNamespace(now),
    });
    this.opts.onDecision?.({ method, bucket: ctx.bucket, path, decision });
    return decision.allowed;
  }

  private firestoreNamespace(now: Date): EvalContext["extraNamespaces"] {
    const data = this.opts.firestore;
    const session = data ? new Session({ data, database: this.opts.database, now: () => now }, new Loader(data), false) : null;
    const docs = session?.docs();
    return new Map([
      [
        "firestore",
        async (fn: string, args: Value[]) => {
          if (fn !== "get" && fn !== "exists") fail(`firestore.${fn}() does not exist`);
          if (args.length !== 1 || !(args[0] instanceof RPath)) fail(`firestore.${fn}() takes one path`);
          if (!docs) fail("firestore.get() / firestore.exists() need the `firestore` option");
          const doc = await docs!.get(args[0] as RPath, false);
          return fn === "exists" ? doc !== null : doc;
        },
      ],
    ]);
  }
}

/**
 * The `authorize` callback for createStorageHandler(): `authorize: createStorageAuthorize(rulesSource, options)`.
 * Allowed uploads return `{ allowAnyContentType: true }` when that option is on, otherwise `true`.
 */
export function createStorageAuthorize(
  source: string | CompiledRules,
  opts: StorageRulesOptions
): (ctx: StorageAuthorizeContext) => Promise<StorageAuthorizeResult> {
  const engine = new StorageEngine(compileStorageRules(source), opts);
  return async (ctx) => {
    const ok = await engine.decide(ctx);
    if (!ok) return false;
    if (ctx.action === "upload" && opts.allowAnyContentType) return { allowAnyContentType: true };
    return true;
  };
}
