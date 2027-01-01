// End to end from the web SDK: collection-group queries and signed-out writes reach the policy only when the
// gateway opts in (allowCollectionGroupList / allowAnonymousWrites); with the flag off they are refused.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import * as shim from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const cleanup: (() => unknown)[] = [];
let urls: { off: string; on: string };

beforeAll(async () => {
  const { createTestDb } = await import("@cinderdb/realtime/__tests__/helpers");
  const { ChangeFeed } = await import("@cinderdb/realtime/changefeed");
  const { SubscriptionHub } = await import("@cinderdb/realtime/subscriptions");
  const { createPgGatewayStore, startStandaloneGateway } = await import("@cinderdb/realtime/gateway");
  const { loadCoreEngine } = await import("@cinderdb/realtime/engine");
  const { createPolicy } = await import("@cinderdb/policy");
  const core: any = await import("@cinderdb/core");
  const tdb = await createTestDb(10);
  cleanup.push(() => tdb.drop());
  const store = new core.DocStore(tdb.pool);
  await store.ensureSchema();
  await store.commit([
    { op: "set", path: "rooms/r1/messages/m1", data: { to: "alice", text: "hi" } },
    { op: "set", path: "rooms/r2/messages/m2", data: { to: "bob", text: "yo" } },
    { op: "set", path: "rooms/r2/messages/m3", data: { to: "alice", text: "hey" } },
  ]);
  const engine = await loadCoreEngine();
  const feed = new ChangeFeed({ pool: tdb.pool, listen: tdb.url, onError: () => {} });
  await feed.start();
  cleanup.unshift(() => feed.stop());
  const hub = new SubscriptionHub({ feed, engine, debounceMs: 5 });
  cleanup.unshift(() => hub.close());
  const policy = createPolicy({
    rules: [
      { name: "guestbook", pattern: "guestbook/{id}", read: () => true, create: (_r: any, after: any) => typeof after.text === "string" },
      {
        name: "inbox",
        pattern: "**",
        read: (r: any) => !!r.v.uid,
        listGroup: (r: any) => r.spec.collectionId === "messages" && r.spec.where.some((f: any) => f.field === "to" && f.op === "==" && f.value === r.v.uid),
      },
    ],
    data: { getDoc: async (p: string) => (await store.get(p))?.data ?? null },
    allowAnonymousWrites: true,
  });
  const make = (flags: Record<string, boolean>) =>
    startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: tdb.pool, engine, commitWrites: (ops: any, meta: any) => core.commitWireOps(store, ops, meta ? { idempotency: meta } : {}) }),
      authenticate: async (token: string) => (token ? { uid: token, claims: {} } : null),
      policy,
      onError: () => {},
      ...flags,
    });
  const off = await make({});
  const on = await make({ allowCollectionGroupList: true, allowAnonymousWrites: true });
  cleanup.unshift(() => off.close(), () => on.close());
  urls = { off: off.url, on: on.url };
}, 30000);

afterAll(async () => {
  for (const fn of cleanup) {
    try {
      await fn();
    } catch {
      // keep going
    }
  }
  shim.setDocstoreAuthTokenProvider(null);
  _resetDocstoreWebConfig();
}, 30000);

async function withDb<T>(url: string, token: string | null, name: string, fn: (db: shim.Firestore) => Promise<T>): Promise<T> {
  _resetDocstoreWebConfig();
  configureDocstoreWeb({ url, unsubscribeDelayMs: 0, heartbeatMs: 0, releaseTimeoutMs: 500, requestTimeoutMs: 5000 });
  shim.setDocstoreAuthTokenProvider(() => token);
  const db = shim.getFirestore({ name } as any);
  try {
    return await fn(db);
  } finally {
    await shim.terminate(db);
  }
}

const err = (p: Promise<unknown>) => p.then(() => null, (e: any) => e?.code);

describe("allowCollectionGroupList from the browser", () => {
  const inbox = (db: shim.Firestore) => shim.query(shim.collectionGroup(db, "messages"), shim.where("to", "==", "alice"));

  test("on: the policy-allowed collection-group query succeeds, an unproven one is denied", async () => {
    await withDb(urls.on, "alice", "cg-on", async (db) => {
      const s = await shim.getDocs(inbox(db));
      expect(s.docs.map((d) => d.ref.path).sort()).toEqual(["rooms/r1/messages/m1", "rooms/r2/messages/m3"]);
      expect((await shim.getCountFromServer(inbox(db))).data().count).toBe(2);
      expect(await err(shim.getDocs(shim.collectionGroup(db, "messages")))).toBe("permission-denied");
    });
  });

  test("off: the same query is denied", async () => {
    await withDb(urls.off, "alice", "cg-off", async (db) => {
      expect(await err(shim.getDocs(inbox(db)))).toBe("permission-denied");
    });
  });
});

describe("allowAnonymousWrites from the browser", () => {
  test("off: a signed-out write is refused; on: the policy decides", async () => {
    await withDb(urls.off, null, "anon-off", async (db) => {
      expect(await err(shim.setDoc(shim.doc(db, "guestbook/g1"), { text: "hello" }))).toBe("permission-denied");
    });
    await withDb(urls.on, null, "anon-on", async (db) => {
      await shim.setDoc(shim.doc(db, "guestbook/g2"), { text: "hello" });
      expect((await shim.getDocFromServer(shim.doc(db, "guestbook/g2"))).get("text")).toBe("hello");
      expect(await err(shim.setDoc(shim.doc(db, "guestbook/g3"), { text: 5 }))).toBe("permission-denied");
    });
  });
});
