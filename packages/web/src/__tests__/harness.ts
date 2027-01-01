// Test harness: one mock gateway + one isolated Firestore instance per test.

import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";
import { Firestore, getFirestore, terminate } from "../api";
import { MockGateway } from "./mockGateway";

let appSeq = 0;

export interface Env {
  gw: MockGateway;
  db: Firestore;
  app: { name: string };
  newDb(databaseId?: string): Firestore;
  cleanup(): Promise<void>;
}

export function setup(overrides: Record<string, unknown> = {}): Env {
  _resetDocstoreWebConfig();
  const gw = new MockGateway();
  configureDocstoreWeb({
    url: "ws://mock/docstore/ws",
    WebSocket: gw.WebSocket as any,
    reconnectInitialMs: 5,
    reconnectMaxMs: 30,
    unsubscribeDelayMs: 0,
    releaseTimeoutMs: 150,
    requestTimeoutMs: 1500,
    heartbeatMs: 0,
    ...overrides,
  });
  const app = { name: `test-app-${++appSeq}` };
  const dbs: Firestore[] = [];
  const newDb = (databaseId?: string) => {
    const d = getFirestore({ name: `test-app-${++appSeq}` }, databaseId ?? "(default)");
    dbs.push(d);
    return d;
  };
  const db = getFirestore(app, "(default)");
  dbs.push(db);
  return {
    gw,
    db,
    app,
    newDb,
    async cleanup() {
      for (const d of dbs) await terminate(d);
      gw.close();
      _resetDocstoreWebConfig();
    },
  };
}

/** Polls until cond() (sync or async) is truthy or throws after timeoutMs (tests never hang). */
export async function waitFor<T>(cond: () => T | Promise<T>, timeoutMs = 1000, label = "condition"): Promise<T> {
  const start = Date.now();
  for (;;) {
    let v: T | undefined;
    try {
      v = await cond();
    } catch {
      v = undefined;
    }
    if (v && typeof (v as { then?: unknown }).then === "function") v = await (v as unknown as Promise<T>).catch(() => undefined);
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
