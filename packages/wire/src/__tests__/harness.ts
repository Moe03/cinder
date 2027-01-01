// Boots cinder (throwaway Postgres database, change feed, hub) with a wire server on a free port.
import { createTestDb, type TestDb } from "@cinderdb/core/testing";
import { ensureSchema } from "@cinderdb/core";
import { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";
import { createWireServer, type WireServer, type WireServerOptions } from "../index";

export const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123456789";

export interface Cinder {
  db: TestDb;
  wire: WireServer;
  port: number;
  host: string;
  feed: ChangeFeed;
  hub: SubscriptionHub;
  close(): Promise<void>;
}

export const allowAll = { check: async () => true };

export async function startCinder(over: Partial<WireServerOptions> = {}): Promise<Cinder> {
  const db = await createTestDb();
  await ensureSchema(db.pool);
  await installChangeFeed(db.pool, "public");
  const engine = await loadCoreEngine();
  const feed = new ChangeFeed({ pool: db.pool, listen: db.url, install: false, pollIntervalMs: 200, onError: () => {} });
  await feed.start();
  const hub = new SubscriptionHub({ feed, engine, debounceMs: 5, onError: () => {} } as any);
  const wire = createWireServer({
    pool: db.pool,
    policy: allowAll,
    authenticate: async () => null,
    adminTokens: [ADMIN_TOKEN, "owner"],
    realtime: { hub },
    onError: (e) => console.error("[wire test]", e),
    ...over,
  });
  const { port, host } = await wire.listen(0, "127.0.0.1");
  return {
    db,
    wire,
    port,
    host,
    feed,
    hub,
    async close() {
      await wire.close();
      hub.close();
      await feed.stop().catch(() => {});
      await db.drop();
    },
  };
}
