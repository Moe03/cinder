// orderBy with a direction other than "asc" / "desc". Firebase's web SDK (checked on the emulator, 10.14) accepts it in
// orderBy() and query() without an error, but getDocs and onSnapshot of such a query never settle and the SDK hits an
// internal assertion that breaks the instance. Cinder accepts it at the same places and rejects it, with
// invalid-argument, when the query runs.
import { afterAll, expect, test } from "bun:test";
import * as shim from "../index";
import { _resetDocstoreWebConfig, configureDocstoreWeb } from "../config";

_resetDocstoreWebConfig();
configureDocstoreWeb({ url: "ws://127.0.0.1:9/docstore/ws", reconnectInitialMs: 60_000, requestTimeoutMs: 500 });
const db = shim.getFirestore({ name: "order-direction" } as any);
afterAll(() => shim.terminate(db));

test("an unknown direction is accepted when building the query and rejected when it runs", async () => {
  const c = shim.collection(db, "c");
  const q = shim.query(c, shim.orderBy("n", "sideways" as any));
  expect(shim.queryEqual(q, shim.query(c, shim.orderBy("n", "sideways" as any)))).toBe(true);
  expect(shim.queryEqual(q, shim.query(c, shim.orderBy("n")))).toBe(false);
  for (const run of [() => shim.getDocs(q), () => shim.getDocsFromCache(q), () => shim.getDocsFromServer(q), () => shim.getCountFromServer(q)]) {
    const e: any = await run().then(() => null, (x) => x);
    expect(e?.code).toBe("invalid-argument");
    expect(e.message).toContain("unknown direction 'sideways'");
  }
  let syncThrow = false;
  const err = await new Promise<any>((res) => {
    try {
      shim.onSnapshot(q, () => res(null), (e) => res(e));
    } catch {
      syncThrow = true;
      res(null);
    }
  });
  expect(syncThrow).toBe(false);
  expect(err?.code).toBe("invalid-argument");
  // "asc" and "desc" are the only accepted spellings, as in Firebase's web SDK (firebase-admin also takes "DESC").
  const upper: any = await shim.getDocs(shim.query(c, shim.orderBy("n", "DESC" as any))).then(() => null, (x) => x);
  expect(upper?.code).toBe("invalid-argument");
});
