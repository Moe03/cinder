// End to end from the web SDK: a firestore.rules file runs as the gateway policy (createRulesPolicy, and the
// compiled @cinderdb/policy rule), with collection-group queries and signed-out writes turned on in the gateway.
// Needs local Postgres (skipped otherwise, like the other database tests).
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import * as web from "@cinderdb/web";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "@cinderdb/web/config";
import { compileFirestorePolicyRules, createRulesPolicy } from "../firestore";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /rooms/{room} {
      allow read: if request.auth.uid in resource.data.members;
      match /messages/{m} {
        allow read: if request.auth.uid in get(/databases/$(database)/documents/rooms/$(room)).data.members;
        allow create: if request.auth.uid in get(/databases/$(database)/documents/rooms/$(room)).data.members
          && request.resource.data.from == request.auth.uid
          && request.resource.data.at == request.time;
      }
    }
    match /{path=**}/messages/{m} {
      allow list: if resource.data.to == request.auth.uid;
    }
    match /guestbook/{id} {
      allow create: if request.resource.data.text is string && request.resource.data.text.size() <= 20;
      allow read: if true;
    }
  }
}`;

const cleanup: (() => unknown)[] = [];
const urls: Record<string, string> = {};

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
    { op: "set", path: "rooms/r1", data: { members: ["alice", "bob"] } },
    { op: "set", path: "rooms/r1/messages/m1", data: { from: "alice", to: "bob", text: "hi" } },
    { op: "set", path: "rooms/r2", data: { members: ["carol"] } },
    { op: "set", path: "rooms/r2/messages/m2", data: { from: "carol", to: "bob", text: "yo" } },
  ]);
  const engine = await loadCoreEngine();
  const feed = new ChangeFeed({ pool: tdb.pool, listen: tdb.url, onError: () => {} });
  await feed.start();
  cleanup.unshift(() => feed.stop());
  const hub = new SubscriptionHub({ feed, engine, debounceMs: 5 });
  cleanup.unshift(() => hub.close());
  const data = { getDoc: async (p: string) => (await store.get(p))?.data ?? null };
  const policies = {
    rules: createRulesPolicy(RULES, { data }),
    compiled: createPolicy({ rules: compileFirestorePolicyRules(RULES), data, allowAnonymousWrites: true }),
  };
  for (const [name, policy] of Object.entries(policies)) {
    const gw = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: tdb.pool, engine, commitWrites: (ops: any, meta: any) => core.commitWireOps(store, ops, meta ? { idempotency: meta } : {}) }),
      authenticate: async (token: string) => (token ? { uid: token, claims: { sub: token } } : null),
      policy,
      onError: () => {},
      allowCollectionGroupList: true,
      allowAnonymousWrites: true,
    });
    cleanup.unshift(() => gw.close());
    urls[name] = gw.url;
  }
}, 30000);

afterAll(async () => {
  for (const fn of cleanup) {
    try {
      await fn();
    } catch {
      // keep going
    }
  }
  web.setDocstoreAuthTokenProvider(null);
  _resetDocstoreWebConfig();
}, 30000);

async function withDb<T>(url: string, token: string | null, name: string, fn: (db: web.Firestore) => Promise<T>): Promise<T> {
  _resetDocstoreWebConfig();
  configureDocstoreWeb({ url, unsubscribeDelayMs: 0, heartbeatMs: 0, releaseTimeoutMs: 500, requestTimeoutMs: 5000 });
  web.setDocstoreAuthTokenProvider(() => token);
  const db = web.getFirestore({ name } as any);
  try {
    return await fn(db);
  } finally {
    await web.terminate(db);
  }
}

const code = (p: Promise<unknown>) => p.then(() => null, (e: any) => e?.code);

for (const name of ["rules", "compiled"]) {
  describe(`${name} policy from the browser`, () => {
    test("document reads with get() of the parent room", async () => {
      await withDb(urls[name], "bob", `${name}-get`, async (db) => {
        expect((await web.getDocFromServer(web.doc(db, "rooms/r1/messages/m1"))).get("text")).toBe("hi");
        expect(await code(web.getDocFromServer(web.doc(db, "rooms/r2/messages/m2")))).toBe("permission-denied");
      });
    });

    test("collection-group query proven by its filter", async () => {
      await withDb(urls[name], "bob", `${name}-cg`, async (db) => {
        const mine = await web.getDocs(web.query(web.collectionGroup(db, "messages"), web.where("to", "==", "bob")));
        expect(mine.docs.map((d) => d.ref.path).sort()).toEqual(["rooms/r1/messages/m1", "rooms/r2/messages/m2"]);
        expect(await code(web.getDocs(web.collectionGroup(db, "messages")))).toBe("permission-denied");
      });
    });

    test("create with serverTimestamp() == request.time", async () => {
      await withDb(urls[name], "alice", `${name}-create`, async (db) => {
        await web.setDoc(web.doc(db, `rooms/r1/messages/${name}-ok`), { from: "alice", to: "dave", at: web.serverTimestamp() });
        expect(await code(web.setDoc(web.doc(db, `rooms/r1/messages/${name}-bad`), { from: "bob", at: web.serverTimestamp() }))).toBe("permission-denied");
        expect(await code(web.setDoc(web.doc(db, `rooms/r2/messages/${name}-x`), { from: "alice", at: web.serverTimestamp() }))).toBe("permission-denied");
      });
    });

    test("signed-out writes decided by the rules", async () => {
      await withDb(urls[name], null, `${name}-anon`, async (db) => {
        await web.setDoc(web.doc(db, `guestbook/${name}`), { text: "hello" });
        expect((await web.getDocFromServer(web.doc(db, `guestbook/${name}`))).get("text")).toBe("hello");
        expect(await code(web.setDoc(web.doc(db, `guestbook/${name}-long`), { text: "x".repeat(30) }))).toBe("permission-denied");
      });
    });
  });
}
