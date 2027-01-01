// The official `firebase` web SDK (modular, its Node build talks gRPC) against the Firestore emulator and against
// cinder's wire server, connected the same way (connectFirestoreEmulator). Every scenario records what the SDK
// returned on both and the records must be identical. Skips when the emulator (WIRE_EMULATOR_HOST, default
// 127.0.0.1:18980) or Postgres is not running.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { getFirestore, connectFirestoreEmulator, terminate, type Firestore } from "firebase/firestore";
import { norm, scenarios, resumeScenario, type Rec } from "./web-scenarios";
import { startCinder, type Cinder } from "./harness";
import { emulatorUp, EMULATOR_HOST, PROJECT } from "./parity/backends";

const up = await emulatorUp();
const gated = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const { afterAll, beforeAll, describe } = gated;
const test = up ? gated.test : (T.skip as typeof T);
if (!up) console.warn(`[wire tests] Firestore emulator not reachable at ${EMULATOR_HOST}: web SDK parity skipped`);

describe("firebase web SDK: emulator vs cinder", () => {
  let cinder: Cinder;
  const apps: FirebaseApp[] = [];
  const dbs: Record<string, Firestore[]> = { emulator: [], cinder: [] };
  beforeAll(async () => {
    if (!up) return;
    cinder = await startCinder({ allowAnonymousWrites: true, allowCollectionGroupList: true });
    const [eh, ep] = EMULATOR_HOST.split(":");
    for (const [name, host, port] of [
      ["emulator", eh, Number(ep)],
      ["cinder", "127.0.0.1", cinder.port],
    ] as const) {
      for (let k = 0; k < 2; k++) {
        const app = initializeApp({ projectId: PROJECT, apiKey: "fake-api-key", appId: "1:1:web:1" }, `${name}-${k}-${Math.random()}`);
        apps.push(app);
        const db = getFirestore(app);
        connectFirestoreEmulator(db, host, port);
        dbs[name].push(db);
      }
    }
  });
  afterAll(async () => {
    for (const list of Object.values(dbs)) for (const db of list) await terminate(db).catch(() => {});
    for (const a of apps) await deleteApp(a).catch(() => {});
    await cinder?.close();
  });

  const run = async (name: string, fn: (db: Firestore, other: Firestore, rec: Rec, p: string) => Promise<void>) => {
    const p = `web_${name}_${Date.now().toString(36)}`;
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await Promise.all(
      (["emulator", "cinder"] as const).map((b) => fn(dbs[b][0], dbs[b][1], (label, v) => out[b].push([label, norm(v)]), p))
    );
    expect(out.cinder).toEqual(out.emulator);
    return out.cinder;
  };

  for (const [name, s] of Object.entries(scenarios)) {
    test(name, async () => {
      await run(name, (db, _o, rec, p) => s(db, rec, p));
    }, 60_000);
  }
  test("resume after offline changes", async () => {
    const rec = await run("resume", resumeScenario);
    expect(rec).toContainEqual(["resumed ids", ["a", "c", "d"]]);
  }, 60_000);
});
