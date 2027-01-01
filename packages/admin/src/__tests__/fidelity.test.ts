// Fidelity: strings and map keys with U+0000, and user maps whose keys collide with the reserved
// tag keys ("__t", "__fv"), must round-trip through every codec and query correctly in SQL.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { DocStore, compareValues, decodeValue, encodeValue, matches, type QuerySpec } from "@cinderdb/core";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { closeDocstore, createFirestore, type Firestore } from "..";
import { fromTypedFields, toTypedFields } from "@cinderdb/rest/firestore-json";
import { decodeValue as webDecode, encodeValue as webEncode } from "@cinderdb/web/values";
import { RemoteDocStore } from "@cinderdb/rest/remote-store";
import { createDocstoreHandler } from "@cinderdb/rest/server";
import { Timestamp as AdminTimestamp } from "..";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const NASTY = {
  s: "a\u0000b",
  only: "\u0000",
  arr: ["x\u0000", "plain", "\u0000\u0000"],
  "k\u0000ey": 1,
  "\u0001start": "\u0001",
  __t: "ts",
  __fv: "increment",
  tsLike: { __t: "ts", s: 1, n: 2000 },
  fvLike: { __fv: "delete" },
  geoLike: { __t: "geo", lat: 1, lng: 2, "\u0000": { __t: "s0", v: ["a"] } },
};

let db: TestDb;
let store: DocStore;
let fs: Firestore;
let remoteFs: Firestore;
let server: ReturnType<typeof Bun.serve>;
const KEY = "k".repeat(40);

beforeAll(async () => {
  db = await createTestDb();
  store = new DocStore(db.pool);
  await store.ensureSchema();
  fs = createFirestore({ pool: db.pool });
  server = Bun.serve({ port: 0, fetch: createDocstoreHandler({ serverKey: KEY, stores: { "(default)": store as any } }) });
  remoteFs = createFirestore({ pool: db.pool });
  (remoteFs as any)._storeInstance = new RemoteDocStore({ baseUrl: `http://127.0.0.1:${server.port}`, serverKey: KEY });
});

afterAll(async () => {
  server?.stop(true);
  await closeDocstore().catch(() => {});
  await db.drop();
});

const spec = (where: QuerySpec["where"], orderBy: QuerySpec["orderBy"] = []): QuerySpec => ({ parent: "fid", where, orderBy });

describe("engine (wire input)", () => {
  test("stored form never contains U+0000 and decodes back exactly", async () => {
    const enc = encodeValue(NASTY) as Record<string, unknown>;
    expect(JSON.stringify(enc).includes("\\u0000")).toBe(false);
    await store.set("fid/a", enc);
    const got = await store.get("fid/a");
    expect(decodeValue(got!.data)).toEqual(NASTY);
  });

  test("equality, ranges and order on U+0000 strings match compareValues", async () => {
    const vals = ["a", "a\u0000", "a\u0000\u0000", "a\u0000b", "a\u0001", "ab", ""];
    await Promise.all(vals.map((v, i) => store.set(`ord/d${i}`, encodeValue({ v }) as any)));
    const q = (where: any[], orderBy: any[] = []) => store.query({ parent: "ord", where, orderBy });
    const sorted = (await q([], [{ field: "v", dir: "asc" }])).map((d) => decodeValue(d.data.v));
    expect(sorted).toEqual([...vals].sort((x, y) => compareValues(x, y)));
    expect(sorted).toEqual(["", "a", "a\u0000", "a\u0000\u0000", "a\u0000b", "a\u0001", "ab"]);
    const eq = await q([{ field: "v", op: "==", value: encodeValue("a\u0000") }]);
    expect(eq.map((d) => d.path)).toEqual(["ord/d1"]);
    const gt = await q([{ field: "v", op: ">", value: "a" }, { field: "v", op: "<", value: "a\u0001" }]);
    expect(gt.map((d) => decodeValue(d.data.v))).toEqual(["a\u0000", "a\u0000\u0000", "a\u0000b"]);
    const inq = await q([{ field: "v", op: "in", value: [encodeValue("a\u0000b"), "ab"] }]);
    expect(inq.map((d) => d.path).sort()).toEqual(["ord/d3", "ord/d5"]);
  });

  test("filters on escaped field names, in SQL and in the realtime matcher", async () => {
    const data = encodeValue({ __t: "x", m: { "k\u0000": 2 } }) as Record<string, unknown>;
    await store.set("fid/b", data);
    for (const s of [spec([{ field: "__t", op: "==", value: "x" }]), spec([{ field: "m.`k\u0000`", op: "==", value: 2 }])]) {
      expect((await store.query(s)).map((d) => d.path)).toEqual(["fid/b"]);
      expect(matches(s, "fid/b", data)).toBe(true);
    }
  });
});

for (const [label, coll] of [["direct", "adm"], ["remote store over REST", "radm"]] as const)
describe(`admin facade (JS input), ${label}`, () => {
  const F = () => (label === "direct" ? fs : remoteFs);
  test("a user map shaped like a tag stays a map; NUL strings and keys round-trip", async () => {
    const ref = F().collection(coll).doc("a");
    await ref.set(NASTY);
    expect((await ref.get()).data()).toEqual(NASTY);
    expect((await ref.get()).get("tsLike.__t")).toBe("ts");
    const t = AdminTimestamp.fromMillis(1700000000123);
    await F().collection(coll).doc("t").set({ at: t, m: { __t: "ts" } });
    expect((await F().collection(coll).where("at", "==", t).get()).docs.map((d) => d.id)).toEqual(["t"]);
    expect((await F().collection(coll).where("m", "==", { __t: "ts" }).get()).docs.map((d) => d.id)).toEqual(["t"]);
    await F().collection(coll).doc("t").delete();
  });

  test("queries, update and merge through reserved and NUL keys", async () => {
    const ref = F().collection(coll).doc("b");
    await ref.set({ __t: "tag", s: "x\u0000y", m: { __fv: 1 } });
    expect((await F().collection(coll).where("__t", "==", "tag").get()).docs.map((d) => d.id)).toEqual(["b"]);
    expect((await F().collection(coll).where("s", "==", "x\u0000y").get()).docs.map((d) => d.id)).toEqual(["b"]);
    await ref.update({ __t: "changed", "m.__fv": 2 });
    await ref.set({ m: { "\u0000": "z" } }, { merge: true });
    expect((await ref.get()).data()).toEqual({ __t: "changed", s: "x\u0000y", m: { __fv: 2, "\u0000": "z" } });
    const ordered = await F().collection(coll).orderBy("s").get();
    expect(ordered.docs.map((d) => d.id)).toEqual(["a", "b"]);
  });
});

describe("other codecs agree with core", () => {
  const stored = encodeValue(NASTY) as Record<string, unknown>;
  const ctx = { projectId: "p", database: "(default)" };

  test("REST typed JSON", () => {
    const typed = toTypedFields(stored, ctx);
    expect((typed as any).s).toEqual({ stringValue: "a\u0000b" });
    expect(fromTypedFields(typed)).toEqual(stored);
  });

  test("web shim values", () => {
    const ctx2 = { fn: "setDoc", allowSentinels: true, allowDelete: false, ignoreUndefined: false };
    const w = webEncode(NASTY, ctx2);
    expect(w).toEqual(stored);
    expect(webDecode(w, (p) => p)).toEqual(NASTY);
  });
});
