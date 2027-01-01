// Connection lifecycle against the mock gateway behind the fault proxy: signed-out pages,
// rejected tokens (no reconnect loop until the auth state changes) and backoff on every close,
// including sockets that reach `ready` and drop right away.

import { afterEach, describe, expect, test } from "bun:test";
import { DocumentSnapshot, doc, getDoc, getFirestore, notifyDocstoreAuthChanged, onSnapshot, setDocstoreAuthTokenProvider, terminate } from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";
import { STABLE_CONNECTION_MS } from "../transport";
import { FaultProxy } from "./faultProxy";
import { MockGateway } from "./mockGateway";
import { tick, waitFor } from "./harness";

let gw: MockGateway;
let proxy: FaultProxy;
let dbs: Array<ReturnType<typeof getFirestore>> = [];
let seq = 0;

function setup(extra: Record<string, unknown> = {}) {
  _resetDocstoreWebConfig();
  gw = new MockGateway();
  proxy = new FaultProxy(gw.WebSocket as any);
  configureDocstoreWeb({
    url: "ws://mock/docstore/ws",
    WebSocket: proxy.WebSocket as any,
    reconnectInitialMs: 10,
    reconnectMaxMs: 160,
    unsubscribeDelayMs: 0,
    requestTimeoutMs: 0,
    heartbeatMs: 0,
    ...extra,
  });
  const db = getFirestore({ name: `conn-${++seq}` });
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const d of dbs) await terminate(d);
  dbs = [];
  gw.close();
  setDocstoreAuthTokenProvider(null);
  _resetDocstoreWebConfig();
});

describe("connection", () => {
  test("the socket opens while the token is fetched; hello waits for the token and carries it", async () => {
    const db = setup();
    let release: (t: string) => void = () => {};
    setDocstoreAuthTokenProvider(() => new Promise<string>((r) => (release = r)));
    const snaps: DocumentSnapshot[] = [];
    gw.serverSet("a/b", { v: 1 });
    onSnapshot(doc(db, "a/b"), (s) => snaps.push(s));
    await waitFor(() => gw.connectAttempts === 1, 1000, "socket opened before the token");
    await tick(30);
    expect(gw.messages("hello").length).toBe(0);
    release("tok-1");
    await waitFor(() => snaps.length === 1, 1000, "snapshot");
    expect(gw.messages("hello").map((h) => h.token)).toEqual(["tok-1"]);
    expect(gw.connectAttempts).toBe(1);
  });

  test("signed out: one anonymous session, permission errors per listener, no reconnect loop", async () => {
    const db = setup();
    gw.denyRead = () => true;
    setDocstoreAuthTokenProvider(() => null);
    const errors: string[] = [];
    onSnapshot(doc(db, "private/a"), () => errors.push("snap"), (e) => errors.push(e.code));
    await waitFor(() => errors.length === 1, 1000, "error");
    expect(errors).toEqual(["permission-denied"]);
    await tick(300);
    expect(gw.connectAttempts).toBe(1);
    expect(gw.messages("hello")[0].token).toBe("");
  });

  test("a rejected token is retried once with forceRefresh, then the client waits for an auth change", async () => {
    const db = setup();
    gw.validTokens = new Set(["good"]);
    const asked: boolean[] = [];
    let token = "bad";
    setDocstoreAuthTokenProvider(({ forceRefresh }) => {
      asked.push(forceRefresh);
      return token;
    });
    const read = getDoc(doc(db, "a/b"));
    await waitFor(() => (db._c as any).connection.waitingForAuth, 1000, "blocked");
    expect(gw.connectAttempts).toBe(2);
    expect(asked).toEqual([false, true]);
    await tick(400); // several backoff periods: nothing
    expect(gw.connectAttempts).toBe(2);
    gw.serverSet("a/b", { ok: 1 });
    token = "good";
    notifyDocstoreAuthChanged();
    expect((await read).data()).toEqual({ ok: 1 });
    expect(gw.connectAttempts).toBe(3);
  });

  test("a server that accepts and drops right after ready gets exponential backoff, not a tight loop", async () => {
    const db = setup();
    proxy.rules.killAfterIn = (m) => m.t === "ready";
    const seen: DocumentSnapshot[] = [];
    onSnapshot(doc(db, "a/b"), (s) => seen.push(s));
    await tick(1200);
    const times = proxy.attempts;
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    // 10, 20, 40, 80, 160, 160 ... (+-25%): about 10 attempts in 1.2 s, not hundreds.
    expect(times.length).toBeLessThan(16);
    expect(times.length).toBeGreaterThan(4);
    expect(gaps.slice(-3).every((g) => g >= 160 * 0.75 - 5)).toBe(true);
    proxy.rules.killAfterIn = () => false;
    await waitFor(() => seen.length > 0, 1000, "recovers");
  });

  test("a stable connection resets the backoff", async () => {
    const db = setup();
    await getDoc(doc(db, "a/b"));
    const conn = (db._c as any).connection;
    conn.attempt = 6; // as after a long outage
    conn.readyAt = Date.now() - STABLE_CONNECTION_MS - 1;
    const before = proxy.attempts.length;
    const t0 = Date.now();
    proxy.killAll();
    await waitFor(() => proxy.attempts.length > before, 1000, "reconnect");
    expect(Date.now() - t0).toBeLessThan(80); // first step of the backoff, not the cap
  });
});
