// Default config of the Docker image and the Helm chart.
//
// Rules: CINDER_RULES_MODULE names a module (absolute path, or relative to this file) whose `rules` (or default
// export) is the gateway's rule list. Without it the gateway refuses every browser read and write, which still
// leaves the REST API (CINDER_SERVER_TOKEN), auth, storage and the console usable.
// Storage: CINDER_STORAGE_OWNER_PREFIX=users lets a signed-in user read and write under users/{uid}/ only;
// unset, browsers get no storage access (the console and server keys still have it).
// Functions: CINDER_FUNCTIONS names your functions folder. TTL: CINDER_INDEXES_FILE names a firestore.indexes.json.
//
// For anything else, mount your own cinder.config.ts and set CINDER_CONFIG to its path.

import { isAbsolute, resolve } from "node:path";
import type { CinderConfig } from "@cinderdb/server";

const here = import.meta.dir;
const at = (p: string) => (isAbsolute(p) ? p : resolve(here, p));

async function loadRules(): Promise<CinderConfig["rules"]> {
  const mod = process.env.CINDER_RULES_MODULE;
  if (!mod) return [];
  const m = await import(at(mod));
  const arrays = Object.values(m).filter(Array.isArray);
  const rules = m.rules ?? m.default ?? (arrays.length === 1 ? arrays[0] : undefined);
  if (!Array.isArray(rules)) throw new Error(`CINDER_RULES_MODULE ${mod} exports no rules array (export const rules = [...])`);
  return rules;
}

const prefix = process.env.CINDER_STORAGE_OWNER_PREFIX?.replace(/^\/+|\/+$/g, "");

const config: CinderConfig = {
  rules: await loadRules(),
  ...(process.env.CINDER_INDEXES_FILE ? { indexesFile: at(process.env.CINDER_INDEXES_FILE) } : {}),
  storage: {
    authorize: ({ auth, path }) => !!prefix && !!auth && path.startsWith(`${prefix}/${auth.uid}/`),
  },
};

export default config;
