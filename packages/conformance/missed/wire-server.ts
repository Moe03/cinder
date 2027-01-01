// A Cinder Firestore server for suites in their production mode: every caller holding the run's throwaway service
// account (its self-signed JWT, or the token "owner" from google-front.mjs) is an admin; nobody else is.
//   CINDER_DATABASE_URL=... bun wire-server.ts <port>
import { ensureSchema } from "@cinderdb/core";
import { ChangeFeed, installChangeFeed, loadCoreEngine, SubscriptionHub } from "@cinderdb/realtime";
import { createWireServer } from "@cinderdb/wire";
import pg from "pg";
import { throwawayServiceAccount } from "./lib";

const url = process.env.CINDER_DATABASE_URL!;
const pool = new pg.Pool({ connectionString: url, max: 20 });
pool.on("error", () => {});
// The named databases python-firestore uses next to (default), as they would exist in a real project (the same three
// as packages/conformance/polyglot). The "enterprise" one is a Standard database here: Cinder has no such edition.
const databases: Record<string, string> = { "(default)": "public", "system-tests-named-db": "named_db", "enterprise-db-native": "enterprise_db" };
const engine = await loadCoreEngine();
const hubs: Record<string, SubscriptionHub> = {};
for (const [id, schema] of Object.entries(databases)) {
  await ensureSchema(pool, { schema });
  await installChangeFeed(pool, schema);
  const feed = new ChangeFeed({ pool, listen: url, schema, install: false, pollIntervalMs: 200, onError: () => {} });
  await feed.start();
  hubs[id] = new SubscriptionHub({ feed, engine, debounceMs: 5, onError: () => {} } as any);
}
const wire = createWireServer({
  pool,
  policy: { check: async () => true },
  authenticate: async () => null,
  adminTokens: ["owner"],
  allowAnonymousWrites: true,
  allowCollectionGroupList: true,
  trustedServiceAccounts: [throwawayServiceAccount().json],
  databases,
  realtime: { hub: hubs["(default)"]!, hubs },
  onError: (e) => console.error("[cinder]", (e as Error)?.stack ?? e),
});
await wire.listen(Number(process.argv[2]), "127.0.0.1");
console.log("wire ready");
