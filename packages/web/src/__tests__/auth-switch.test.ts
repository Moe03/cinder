// Sign-in on a live connection: reads, writes and listeners made right after the auth change belong to the new
// user, as in Firebase. Before the fix, a write made right after sign-in was filed under the old (signed-out) user
// and parked forever, and a read went out on the old socket as the old user.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import * as shim from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const cleanup: (() => unknown)[] = [];
let url = "";
let store: any;
let sockets = 0;
const authMsgs: string[] = [];

beforeAll(async () => {
  const { createTestDb } = await import("@cinderdb/realtime/__tests__/helpers");
  const { ChangeFeed } = await import("@cinderdb/realtime/changefeed");
  const { SubscriptionHub } = await import("@cinderdb/realtime/subscriptions");
  const { createPgGatewayStore, startStandaloneGateway } = await import("@cinderdb/realtime/gateway");
  const { loadCoreEngine } = await import("@cinderdb/realtime/engine");
  const core: any = await import("@cinderdb/core");
  const tdb = await createTestDb(10);
  cleanup.push(() => tdb.drop());
  store = new core.DocStore(tdb.pool);
  await store.ensureSchema();
  await store.commit([{ op: "set", path: "notes/seed", data: { a: 0 } }]);
  const engine = await loadCoreEngine();
  const feed = new ChangeFeed({ pool: tdb.pool, listen: tdb.url, onError: () => {} });
  await feed.start();
  cleanup.unshift(() => feed.stop());
  const hub = new SubscriptionHub({ feed, engine, debounceMs: 5 });
  cleanup.unshift(() => hub.close());
  const gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({ pool: tdb.pool, engine, commitWrites: (ops: any, meta: any) => core.commitWireOps(store, ops, meta ? { idempotency: meta } : {}) }),
    // "<uid>.<n>": the same user with different token versions.
    authenticate: async (token: string) => {
      authMsgs.push(token);
      return token ? { uid: token.split(".")[0], claims: {} } : null;
    },
    policy: { check: async (ctx: any) => !!ctx.uid },
    onError: () => {},
  });
  cleanup.unshift(() => gw.close());
  url = gw.url;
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

const code = (p: Promise<unknown>) => p.then(() => "ok", (e: any) => e?.code ?? String(e));
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);

describe("auth change on a live connection", () => {
  test("a write and a read right after sign-in settle as the new user; listeners keep running", async () => {
    _resetDocstoreWebConfig();
    const WS = globalThis.WebSocket;
    // Counts sockets, to tell a token refresh on the open socket from a reconnect.
    const Counting = class extends WS {
      constructor(u: string | URL, p?: string | string[]) {
        super(u, p);
        sockets++;
      }
    };
    configureDocstoreWeb({ url, WebSocket: Counting as any, unsubscribeDelayMs: 0, heartbeatMs: 0, releaseTimeoutMs: 500, requestTimeoutMs: 5000 });
    let token: string | null = null;
    shim.setDocstoreAuthTokenProvider(() => (token ? { token, uid: token.split(".")[0] } : null));
    const db = shim.getFirestore({ name: "auth-switch" } as any);
    try {
      // Signed out: denied, and the socket is live.
      expect(await code(shim.getDoc(shim.doc(db, "notes/seed")))).toBe("permission-denied");
      const events: string[] = [];
      const off = shim.onSnapshot(
        shim.doc(db, "notes/w1"),
        (s) => events.push(s.exists() ? `data:${s.get("a")}` : "missing"),
        (e) => events.push(`error:${(e as any).code}`)
      );
      await new Promise((r) => setTimeout(r, 100));

      // Sign in, then write and read at once, without waiting for anything.
      token = "alice.1";
      shim.notifyDocstoreAuthChanged();
      const write = shim.setDoc(shim.doc(db, "notes/w1"), { a: 1 });
      const read = shim.getDoc(shim.doc(db, "notes/seed"));
      expect(await within(write, 3000)).toBeUndefined();
      expect((await read).get("a")).toBe(0);
      expect((await store.get("notes/w1"))?.data).toEqual({ a: 1 });
      // The listener was refused as the signed-out user and is denied (as in Firebase); a new one works.
      const live = await new Promise<string>((res) => {
        const off2 = shim.onSnapshot(shim.doc(db, "notes/w1"), (s) => {
          off2();
          res(`data:${s.get("a")}`);
        });
      });
      expect(live).toBe("data:1");
      off();

      // A token refresh for the same user stays on the same socket and a write right after it settles.
      const before = sockets;
      token = "alice.2";
      shim.notifyDocstoreAuthChanged();
      expect(await within(shim.setDoc(shim.doc(db, "notes/w2"), { a: 2 }), 3000)).toBeUndefined();
      await new Promise((r) => setTimeout(r, 50));
      expect(sockets).toBe(before);
      expect(authMsgs).toContain("alice.2");

      // Switching user: the write right after belongs to bob.
      token = "bob.1";
      shim.notifyDocstoreAuthChanged();
      expect(await within(shim.setDoc(shim.doc(db, "notes/w3"), { by: "bob" }), 3000)).toBeUndefined();
      expect((await store.get("notes/w3"))?.data).toEqual({ by: "bob" });

      // Signing out: a write right after is the signed-out user's and is denied (not parked).
      token = null;
      shim.notifyDocstoreAuthChanged();
      expect(await within(code(shim.setDoc(shim.doc(db, "notes/w4"), { a: 4 })), 3000)).toBe("permission-denied");
    } finally {
      await shim.terminate(db);
    }
  }, 20000);

  test("a listener started right after sign-in runs as the new user", async () => {
    _resetDocstoreWebConfig();
    configureDocstoreWeb({ url, unsubscribeDelayMs: 0, heartbeatMs: 0, releaseTimeoutMs: 500, requestTimeoutMs: 5000 });
    let token: string | null = null;
    shim.setDocstoreAuthTokenProvider(() => (token ? { token, uid: token.split(".")[0] } : null));
    const db = shim.getFirestore({ name: "auth-switch-listen" } as any);
    try {
      expect(await code(shim.getDoc(shim.doc(db, "notes/seed")))).toBe("permission-denied");
      token = "carol.1";
      shim.notifyDocstoreAuthChanged();
      const first = await within(
        new Promise<string>((res) => {
          const off = shim.onSnapshot(
            shim.doc(db, "notes/seed"),
            (s) => {
              off();
              res(`data:${s.get("a")}`);
            },
            (e) => res(`error:${(e as any).code}`)
          );
        }),
        3000
      );
      expect(first).toBe("data:0");
    } finally {
      await shim.terminate(db);
    }
  }, 20000);
});
