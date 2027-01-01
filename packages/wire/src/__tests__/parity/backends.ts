// Two firebase-admin backends for wire parity: the Firestore emulator, and cinder through @cinderdb/wire. Both are
// the real, unmodified SDK; only the endpoint differs.
import { initializeApp, deleteApp, type App } from "firebase-admin/app";
import { getFirestore, FieldValue, FieldPath, Timestamp, Filter, GeoPoint, AggregateField } from "firebase-admin/firestore";
import type { Backend } from "@cinderdb/parity-tests/lib/backends";
import { startCinder, ADMIN_TOKEN, type Cinder } from "../harness";

export const EMULATOR_HOST = process.env.WIRE_EMULATOR_HOST || "127.0.0.1:18980";
export const PROJECT = "demo-wire";

const fs = { FieldValue, FieldPath, Timestamp, Filter, GeoPoint, AggregateField } as any;

let n = 0;
function adminDb(host: string, token: string, useBigInt = false): { app: App; db: FirebaseFirestore.Firestore } {
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const app = initializeApp({ projectId: PROJECT }, `wire-parity-${++n}`);
  const db = getFirestore(app);
  db.settings({ host, ssl: false, customHeaders: { Authorization: `Bearer ${token}` }, useBigInt });
  return { app, db: db as any };
}

export async function emulatorUp(): Promise<boolean> {
  try {
    return (await fetch(`http://${EMULATOR_HOST}/`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

export async function emulatorBackend(): Promise<Backend> {
  const { app, db } = adminDb(EMULATOR_HOST, "owner");
  const big = adminDb(EMULATOR_HOST, "owner", true);
  const reset = async () => {
    const r = await fetch(`http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
    if (!r.ok) throw new Error(`emulator reset failed: ${r.status}`);
  };
  return {
    name: "emulator",
    db: db as any,
    exact: big.db as any,
    fs,
    reset,
    close: async () => {
      await Promise.allSettled([(db as any).terminate(), (big.db as any).terminate()]);
      await Promise.allSettled([deleteApp(app), deleteApp(big.app)]);
    },
    info: { host: EMULATOR_HOST },
  };
}

export async function wireBackend(): Promise<Backend & { cinder: Cinder }> {
  const cinder = await startCinder();
  const { app, db } = adminDb(`127.0.0.1:${cinder.port}`, ADMIN_TOKEN);
  const big = adminDb(`127.0.0.1:${cinder.port}`, ADMIN_TOKEN, true);
  return {
    name: "docstore",
    db: db as any,
    exact: big.db as any,
    fs,
    cinder,
    reset: async () => {
      await cinder.db.pool.query("delete from docstore_docs");
    },
    close: async () => {
      await Promise.allSettled([(db as any).terminate(), (big.db as any).terminate()]);
      await Promise.allSettled([deleteApp(app), deleteApp(big.app)]);
      await cinder.close();
    },
    info: { port: cinder.port },
  };
}
