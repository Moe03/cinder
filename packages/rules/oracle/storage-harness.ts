// Runs storage rules suites against the Storage emulator and against Cinder: createStorageAuthorize() on its own,
// and end to end through @cinderdb/storage's real createStorageHandler (memory backend seeded like the emulator).

import type { OracleAuth, Verdict } from "./firestore";
import { tokenPayload } from "./firestore";
import { StorageOracle, type SeedObject, type StorageOp } from "./storage";
import { createStorage, MemoryAdapter, type Storage } from "@cinderdb/storage";
import { createStorageHandler } from "@cinderdb/storage/server";
import { createStorageAuthorize, metadataReader, type StorageAuthorizeContext } from "../src/storage";

export interface StorageCase {
  name: string;
  auth: OracleAuth | null;
  op: StorageOp;
  expect?: Verdict;
  /**
   * Set when Cinder cannot match Firebase by design (what @cinderdb/storage does not pass to authorize, such as the
   * custom metadata of an upload). Cinder must then deny; the case documents the gap.
   */
  cinderDenies?: string;
}

export interface StorageSuite {
  name: string;
  rules: string;
  seed: Record<string, SeedObject>;
  cases: StorageCase[];
}

export interface StorageResult {
  suite: string;
  case: StorageCase;
  emulator: Verdict;
  cinder: Verdict;
  /** With no customMetadata in the context: may deny more than the emulator, never allow more. */
  cinderWithoutMetadata: Verdict;
  /** Through createStorageHandler: the context @cinderdb/storage itself builds for authorize. */
  handler: Verdict;
  ok: boolean;
}

function ctxFor(op: StorageOp, bucket: string): Omit<StorageAuthorizeContext, "request"> {
  switch (op.kind) {
    case "upload":
      // As @cinderdb/storage builds it: the upload's custom metadata, {} when it has none.
      return { action: "upload", bucket, path: op.path, contentType: op.contentType ?? "", size: op.size, customMetadata: { ...(op.metadata ?? {}) } };
    case "read":
      return { action: "read", bucket, path: op.path };
    case "delete":
      return { action: "delete", bucket, path: op.path };
    case "list":
      return { action: "list", bucket, path: op.folder.replace(/^\/+|\/+$/g, "") };
    case "update":
      return { action: "update", bucket, path: op.path, contentType: op.contentType, customMetadata: { ...(op.metadata ?? {}) } };
  }
}

const HANDLER_SECRET = "rules-diff-handler-secret-0123456789abcdef";

/** createStorageHandler on a memory backend, authorized by the suite's rules; the caller is named by x-uid. */
function cinderHandler(suite: StorageSuite, oracle: StorageOracle, authFor: (uid: string) => OracleAuth | null) {
  const adapter = new MemoryAdapter();
  const storage: Storage = createStorage({ adapter, defaultBucket: oracle.bucket });
  const authorize = createStorageAuthorize(suite.rules, {
    auth: (req) => {
      const uid = req.headers.get("x-uid");
      const a = uid ? authFor(uid) : null;
      return a ? { uid: a.uid, claims: tokenPayload(oracle.projectId, a) } : null;
    },
    getMetadata: metadataReader(storage),
  });
  const handler = createStorageHandler({ secret: HANDLER_SECRET, storage, authorize, maxBytes: 64 * 1024 * 1024 });
  const call = (route: string, auth: OracleAuth | null, body: unknown) =>
    handler(
      new Request(`http://cinder.test/storage${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { "x-uid": auth.uid } : {}) },
        body: JSON.stringify(body),
      })
    );
  return {
    async reseed() {
      adapter.objects.clear();
      await Promise.all(
        Object.entries(suite.seed).map(([path, o]) =>
          storage
            .bucket(oracle.bucket)
            .file(path)
            .save("x".repeat(o.size ?? 1), { contentType: o.contentType ?? "application/octet-stream", metadata: o.metadata ? { metadata: o.metadata } : undefined })
        )
      );
    },
    async run(op: StorageOp, auth: OracleAuth | null): Promise<Verdict> {
      const bucket = oracle.bucket;
      let r: Response;
      switch (op.kind) {
        case "upload": {
          const contentType = op.contentType ?? "";
          r = await call("/sign", auth, { bucket, path: op.path, contentType, size: op.size, ...(op.metadata ? { customMetadata: op.metadata } : {}) });
          if (r.ok) {
            // Finish the upload, so later cases see the object as the emulator does.
            const { uploadUrl } = (await r.json()) as { uploadUrl: string };
            r = await handler(new Request(`http://cinder.test${uploadUrl}`, { method: "PUT", headers: contentType ? { "content-type": contentType } : {}, body: "x".repeat(op.size) }));
          }
          break;
        }
        case "read":
          r = await call("/metadata", auth, { bucket, path: op.path });
          break;
        case "delete":
          r = await call("/delete", auth, { bucket, path: op.path });
          break;
        case "list":
          r = await call("/list", auth, { bucket, path: op.folder.replace(/^\/+|\/+$/g, "") });
          break;
        case "update":
          r = await call("/update-metadata", auth, {
            bucket,
            path: op.path,
            metadata: { ...(op.contentType ? { contentType: op.contentType } : {}), ...(op.metadata ? { customMetadata: op.metadata } : {}) },
          });
          break;
      }
      const text = r.bodyUsed ? "" : await r.text();
      if (r.status === 403) return "deny";
      // 404 (missing object), 413 / 415 (size and content type policy, decided after the rules allowed) are allows.
      if (r.ok || r.status === 404 || r.status === 413 || r.status === 415) return "allow";
      throw new Error(`handler ${op.kind} ${"path" in op ? op.path : op.folder}: unexpected status ${r.status} ${text}`);
    },
  };
}

export async function runStorageSuite(oracle: StorageOracle, suite: StorageSuite): Promise<StorageResult[]> {
  await oracle.setRules(suite.rules);
  const users = new Map<string, OracleAuth>();
  for (const c of suite.cases) if (c.auth) users.set(c.auth.uid, c.auth);
  const viaHandler = cinderHandler(suite, oracle, (uid) => users.get(uid) ?? null);
  const reseed = async () => {
    await oracle.reset();
    await Promise.all([oracle.seed(suite.seed), viaHandler.reseed()]);
  };
  await reseed();
  const out: StorageResult[] = [];
  for (const c of suite.cases) {
    const authorize = createStorageAuthorize(suite.rules, {
      auth: () => (c.auth ? { uid: c.auth.uid, claims: tokenPayload(oracle.projectId, c.auth) } : null),
      getMetadata: (_bucket, path) => oracle.metadata(path),
    });
    const ctx = { ...ctxFor(c.op, oracle.bucket), request: new Request("http://cinder.test/storage") };
    const cinder: Verdict = (await authorize(ctx)) ? "allow" : "deny";
    // Without customMetadata in the context (a caller that does not pass it) the engine must never allow more.
    const { customMetadata: _omit, ...bare } = ctx as StorageAuthorizeContext;
    const cinderWithoutMetadata: Verdict = (await authorize(bare)) ? "allow" : "deny";
    const [{ verdict: emulator }, handler] = await Promise.all([oracle.run(c.op, c.auth), viaHandler.run(c.op, c.auth)]);
    const expectedCinder = c.cinderDenies ? "deny" : emulator;
    // The engine with the context @cinderdb/storage builds, and the real handler, must match the emulator exactly.
    out.push({
      suite: suite.name,
      case: c,
      emulator,
      cinder,
      cinderWithoutMetadata,
      handler,
      ok: cinder === expectedCinder && handler === expectedCinder && !(cinderWithoutMetadata === "allow" && emulator === "deny"),
    });
    if (emulator === "allow" && c.op.kind !== "read" && c.op.kind !== "list") await reseed();
  }
  return out;
}
