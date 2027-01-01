// Config for the Storage conformance run (packages/conformance/storage/run-storage.ts): `cinder serve` with the
// wire, auth and storage roles, storage.rules from this folder enforced through @cinderdb/rules on every browser
// storage request. Database, secrets, ports and the storage folder come from the environment the runner sets.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createStorageAuthorize, metadataReader } from "@cinderdb/rules";
import { createStorage, fsAdapter } from "@cinderdb/storage";
import type { PolicyContext } from "@cinderdb/policy";
import type { CinderConfig } from "@cinderdb/server";

const dir = process.env.CINDER_STORAGE_DIR;
if (!dir) throw new Error("CINDER_STORAGE_DIR is required");
const adapter = fsAdapter({ root: dir });
// The same backend the storage role serves, for the rules' `resource` (stored object metadata).
const reader = createStorage({ adapter, defaultBucket: process.env.CINDER_STORAGE_BUCKET ?? "default" });

// The server verifies the caller's ID token and passes it as `auth`; the rules engine asks for it by request.
const callers = new WeakMap<Request, PolicyContext | null>();
const rules = createStorageAuthorize(readFileSync(join(import.meta.dir, "storage.rules"), "utf8"), {
  auth: (request) => callers.get(request) ?? null,
  getMetadata: metadataReader(reader),
  // Firebase serves every content type inline.
  allowAnyContentType: true,
});

const config: CinderConfig = {
  rules: [],
  allowAnonymous: true,
  auth: { options: { rateLimit: false, passwordSignUp: true, anonymous: true } },
  storage: {
    adapter,
    authorize: (ctx) => {
      callers.set(ctx.request, ctx.auth);
      return rules(ctx);
    },
  },
};

export default config;
