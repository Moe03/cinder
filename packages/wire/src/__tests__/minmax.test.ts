// maximum / minimum field transforms over REST commit, against the Firestore emulator (WIRE_EMULATOR_HOST) and
// cinder: stored values, transform results, mixed integer and double, missing and non-numeric fields, NaN, zeros.
// Then a policy judges the value that will be written. Skips without Postgres; the parity part without the emulator.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { ADMIN_TOKEN, startCinder, type Cinder } from "./harness";

const EMU = process.env.WIRE_EMULATOR_HOST || "127.0.0.1:18999";
const emuUp = await fetch(`http://${EMU}/`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
if (!emuUp) console.warn(`[wire tests] Firestore emulator not reachable at ${EMU}: maximum/minimum parity skipped`);
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const parityTest = emuUp ? test : (T.skip as typeof T);
const DB = "projects/demo-wire/databases/(default)";

async function commit(base: string, token: string, writes: unknown[]) {
  const r = await fetch(`${base}/v1/${DB}/documents:commit`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ writes }) });
  const j: any = await r.json();
  return r.ok ? { results: j.writeResults.map((w: any) => w.transformResults ?? []) } : { error: j.error?.status };
}
async function get(base: string, token: string, path: string) {
  const r = await fetch(`${base}/v1/${DB}/documents/${path}`, { headers: { authorization: `Bearer ${token}` } });
  return ((await r.json()) as any).fields ?? null;
}

async function scenario(base: string, token: string, rec: (l: string, v: unknown) => void, p: string) {
  const doc = `${DB}/documents/mm/${p}`;
  const tf = (fieldTransforms: unknown[]) => ({ transform: { document: doc, fieldTransforms } });
  await commit(base, token, [{ update: { name: doc, fields: { i: { integerValue: "5" }, d: { doubleValue: 2.5 }, s: { stringValue: "x" }, z: { integerValue: "0" }, nested: { mapValue: { fields: { k: { integerValue: "1" } } } } } } }]);
  rec("max int vs int", await commit(base, token, [tf([{ fieldPath: "i", maximum: { integerValue: "7" } }])]));
  rec("max keeps larger", await commit(base, token, [tf([{ fieldPath: "i", maximum: { integerValue: "3" } }])]));
  rec("min double vs int", await commit(base, token, [tf([{ fieldPath: "i", minimum: { doubleValue: 1.5 } }])]));
  rec("max on non-numeric", await commit(base, token, [tf([{ fieldPath: "s", maximum: { integerValue: "4" } }])]));
  rec("min on missing", await commit(base, token, [tf([{ fieldPath: "missing", minimum: { integerValue: "-2" } }])]));
  rec("max nested", await commit(base, token, [tf([{ fieldPath: "nested.k", maximum: { integerValue: "9" } }])]));
  rec("equal zeros keep stored", await commit(base, token, [tf([{ fieldPath: "z", maximum: { doubleValue: 0 } }])]));
  rec("max with NaN", await commit(base, token, [tf([{ fieldPath: "d", maximum: { doubleValue: "NaN" } }])]));
  rec("two transforms in one write", await commit(base, token, [tf([{ fieldPath: "a", maximum: { integerValue: "1" } }, { fieldPath: "b", minimum: { integerValue: "2" } }])]));
  rec("update with max (merge)", await commit(base, token, [{ update: { name: doc, fields: { u: { integerValue: "1" } } }, updateMask: { fieldPaths: ["u"] }, updateTransforms: [{ fieldPath: "i", maximum: { integerValue: "100" } }] }]));
  rec("set with max (overwrite)", await commit(base, token, [{ update: { name: `${doc}x`, fields: { u: { integerValue: "1" } } }, updateTransforms: [{ fieldPath: "i", maximum: { integerValue: "-1" } }] }]));
  rec("non-numeric operand", await commit(base, token, [tf([{ fieldPath: "i", maximum: { stringValue: "big" } }])]));
  rec("stored", await get(base, token, `mm/${p}`));
  rec("stored overwrite", await get(base, token, `mm/${p}x`));
}

describe("maximum / minimum transforms", () => {
  let c: Cinder;
  beforeAll(async () => {
    c = await startCinder({
      policy: {
        async check(ctx: any, access: string, _path: unknown, op?: any) {
          if (!ctx.uid) return false;
          if (access !== "write") return true;
          // Scores may only go up to 100: the policy sees the value the transform will write.
          const n = op?.data?.score;
          return n === undefined || (typeof n === "number" && n <= 100);
        },
      } as any,
      authenticate: async (t: string) => (t === "user-token" ? { uid: "u1", claims: {}, expiresAt: Date.now() + 60_000 } : null),
    });
  });
  afterAll(async () => {
    await c?.close();
  });

  parityTest("Firestore emulator vs cinder", async () => {
    const p = `mm${Date.now().toString(36)}`;
    const out: Record<string, unknown[]> = { emulator: [], cinder: [] };
    await scenario(`http://${EMU}`, "owner", (l, v) => out.emulator.push([l, v]), p);
    await scenario(`http://127.0.0.1:${c.port}`, ADMIN_TOKEN, (l, v) => out.cinder.push([l, v]), p);
    expect(out.cinder).toEqual(out.emulator);
  });

  test("a policy judges the value maximum / minimum will write", async () => {
    const base = `http://127.0.0.1:${c.port}`;
    const doc = `${DB}/documents/scores/${Date.now().toString(36)}`;
    const tf = (n: string, kind = "maximum") => [{ transform: { document: doc, fieldTransforms: [{ fieldPath: "score", [kind]: { integerValue: n } }] } }];
    expect(await commit(base, "user-token", tf("50"))).toEqual({ results: [[{ integerValue: "50" }]] });
    expect(await commit(base, "user-token", tf("500"))).toEqual({ error: "PERMISSION_DENIED" });
    expect(await commit(base, "user-token", tf("20"))).toEqual({ results: [[{ integerValue: "50" }]] });
    expect(await commit(base, "user-token", tf("10", "minimum"))).toEqual({ results: [[{ integerValue: "10" }]] });
    await commit(base, ADMIN_TOKEN, [{ update: { name: doc, fields: { score: { integerValue: "1000" } } } }]);
    // The stored 1000 stays 1000 under maximum(20): the write is judged at 1000 and refused.
    expect(await commit(base, "user-token", tf("20"))).toEqual({ error: "PERMISSION_DENIED" });
  });
});
