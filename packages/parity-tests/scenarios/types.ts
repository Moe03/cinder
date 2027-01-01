// Value types and Firestore's cross-type ordering.
import type { Scenario } from "../lib/types";

const ids = (s: any) => s.docs.map((d: any) => d.id);

export const scenarios: Scenario[] = [
  {
    id: "types_roundtrip",
    group: "types",
    async run({ col, rec, attempt, fs, db }) {
      const ref = col().doc("all");
      const fixed = fs.Timestamp.fromDate(new Date("2024-03-01T10:20:30.123Z"));
      await attempt("set all types", () =>
        ref.set({
          str: "s",
          emptyStr: "",
          int: 42,
          neg: -7,
          float: 3.14159,
          big: 9007199254740991,
          zero: 0,
          bool: true,
          nul: null,
          ts: fixed,
          tsNanos: new fs.Timestamp(1700000000, 123456789),
          date: new Date("2023-01-02T03:04:05.678Z"),
          ref: db.doc(`${col().id}/target`),
          bytes: Buffer.from([0, 1, 2, 255]),
          geo: new fs.GeoPoint(30.0444, 31.2357),
          arr: [1, "two", null, { three: 3 }],
          emptyArr: [],
          map: { a: { b: { c: { d: "deep" } } } },
          emptyMap: {},
          nan: NaN,
          inf: Infinity,
          ninf: -Infinity,
          "key with space": 1,
          "dotted.key": "literal dot",
          "日本": "unicode key",
        })
      );
      rec("get", await ref.get());
      const s = await ref.get();
      rec("ts is Timestamp", typeof s.get("ts")?.toMillis === "function");
      rec("date returns Timestamp", typeof s.get("date")?.toMillis === "function");
      rec("ref has path", s.get("ref")?.path);
      rec("bytes is Buffer/Uint8Array", s.get("bytes") instanceof Uint8Array);
      rec("get dotted literal via FieldPath", s.get(new fs.FieldPath("dotted.key")));
      rec("get nested via dot string", s.get("map.a.b.c.d"));
      rec("get missing", s.get("nope.nope"));
      await attempt("undefined value (invalid)", () => col().doc("u").set({ a: undefined }));
      await attempt("nested array (invalid)", () => col().doc("na").set({ a: [[1]] }));
      await attempt("empty field name (invalid)", () => col().doc("ef").set({ "": 1 }));
      await attempt("function value (invalid)", () => col().doc("fn").set({ f: () => 1 } as any));
      await attempt("class instance (invalid)", () => col().doc("ci").set({ c: new (class X { a = 1 })() } as any));
    },
  },
  {
    id: "types_vector",
    group: "types",
    async run({ col, rec, attempt, fs }) {
      const FV: any = fs.FieldValue;
      if (typeof FV.vector !== "function") {
        rec("vector", "FieldValue.vector missing");
        return;
      }
      const ref = col().doc("v");
      await attempt("set vector", () => ref.set({ emb: FV.vector([0.1, 0.2, 0.3]) }));
      rec("get", await ref.get());
    },
  },
  {
    id: "types_cross_type_ordering",
    group: "types",
    async run({ col, attempt, fs, db }) {
      const c = col();
      const values: Record<string, unknown> = {
        t01_null: null,
        t02_false: false,
        t03_true: true,
        t04_nan: NaN,
        t05_ninf: -Infinity,
        t06_neg: -5,
        t07_zero: 0,
        t08_float: 1.5,
        t09_int: 2,
        t10_inf: Infinity,
        t11_ts_old: fs.Timestamp.fromDate(new Date("2001-01-01T00:00:00Z")),
        t12_ts_new: fs.Timestamp.fromDate(new Date("2020-01-01T00:00:00Z")),
        t13_str_empty: "",
        t14_str_B: "B",
        t15_str_a: "a",
        t16_str_ae: "ä",
        t17_str_emoji: "😀",
        t18_bytes: Buffer.from([1]),
        t19_ref: db.doc(`${c.id}/zzz`),
        t20_geo: new fs.GeoPoint(1, 1),
        t21_arr_empty: [],
        t22_arr: [1, 2],
        t23_arr_longer: [1, 2, 0],
        t24_map_empty: {},
        t25_map: { a: 1 },
        t26_map_b: { b: 0 },
      };
      await Promise.all(Object.entries(values).map(([id, v]) => c.doc(id).set({ v })));
      await c.doc("t27_missing").set({ other: 1 });
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("orderBy v asc", () => c.orderBy("v"));
      await q("orderBy v desc", () => c.orderBy("v", "desc"));
      await q("v > 0 (numbers only)", () => c.where("v", ">", 0));
      await q("v >= '' (strings only)", () => c.where("v", ">=", ""));
      await q("v < 'b' (strings only)", () => c.where("v", "<", "b"));
      await q("v == NaN", () => c.where("v", "==", NaN));
      await q("v != false (all but false and missing)", () => c.where("v", "!=", false));
      await q("v > false", () => c.where("v", ">", false));
      await q("v < [3]", () => c.where("v", "<", [3]));
      await q("v > {}", () => c.where("v", ">", {}));
      await q("v >= Timestamp 2010", () => c.where("v", ">=", fs.Timestamp.fromDate(new Date("2010-01-01T00:00:00Z"))));
      await q("v in [1.5, 'a', null]", () => c.where("v", "in", [1.5, "a", null]));
      await q("int and float equality (2 == 2.0)", () => c.where("v", "==", 2.0));
    },
  },
  {
    id: "types_string_byte_order",
    group: "types",
    async run({ col, attempt }) {
      const c = col();
      const words = ["b", "B", "a", "A", "ab", "a b", "Z", "z", "é", "e", "10", "9", "_", "-", "😀", "日"];
      await Promise.all(words.map((w, i) => c.doc(`w${String(i).padStart(2, "0")}`).set({ w })));
      await attempt("orderBy w (UTF-8 byte order, case sensitive)", async () =>
        (await c.orderBy("w").get()).docs.map((d: any) => d.get("w"))
      );
      await attempt("w >= 'a' and < 'b' (prefix scan)", async () =>
        (await c.where("w", ">=", "a").where("w", "<", "b").get()).docs.map((d: any) => d.get("w"))
      );
      await attempt("prefix scan with \\uf8ff", async () =>
        (await c.where("w", ">=", "a").where("w", "<=", "a").get()).docs.map((d: any) => d.get("w"))
      );
    },
  },
  {
    id: "types_large_document",
    group: "types",
    timeoutMs: 45000,
    async run({ col, rec, attempt }) {
      const big = "x".repeat(900 * 1024);
      const ref = col().doc("big");
      await attempt("900 KB string", () => ref.set({ big }));
      const s = await ref.get();
      rec("length back", (s.get("big") as string | undefined)?.length);
      const manyFields: Record<string, number> = {};
      for (let i = 0; i < 2000; i++) manyFields[`f${i}`] = i;
      await attempt("2000 fields", () => col().doc("wide").set(manyFields));
      rec("wide field count", Object.keys((await col().doc("wide").get()).data() ?? {}).length);
      // Firestore rejects documents over 1 MiB, cinder over 8 MiB (a documented difference, docs/compatibility.md),
      // so the shared case is a document over 8 MiB: invalid on both.
      await attempt("over 8 MiB (invalid)", () => col().doc("toobig").set({ big: "y".repeat(9 * 1024 * 1024) }));
      rec("toobig exists", (await col().doc("toobig").get()).exists);
      const longArr = Array.from({ length: 5000 }, (_, i) => i);
      await attempt("5000 element array", () => col().doc("arr").set({ longArr }));
      rec("arr len", ((await col().doc("arr").get()).get("longArr") as number[] | undefined)?.length);
    },
  },
  {
    id: "types_missing_and_null_fields",
    group: "types",
    async run({ col, attempt }) {
      const c = col();
      await c.doc("has_null").set({ f: null, g: 1 });
      await c.doc("has_val").set({ f: "v", g: 2 });
      await c.doc("missing").set({ g: 3 });
      await c.doc("nested_null").set({ m: { f: null }, g: 4 });
      const q = async (label: string, query: () => any) => attempt(label, async () => ids(await query().get()));
      await q("f == null", () => c.where("f", "==", null));
      await q("f != null", () => c.where("f", "!=", null));
      await q("f != 'v'", () => c.where("f", "!=", "v"));
      await q("orderBy f", () => c.orderBy("f"));
      await q("m.f == null", () => c.where("m.f", "==", null));
      await q("f not-in ['x']", () => c.where("f", "not-in", ["x"]));
      await q("f in [null]", () => c.where("f", "in", [null]));
    },
  },
];
