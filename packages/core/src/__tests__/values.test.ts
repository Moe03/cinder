import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import {
  DocStore,
  GeoPoint,
  RefValue,
  Timestamp,
  VectorValue,
  canonicalFieldPath,
  encodeInteger,
  encodeRef,
  encodeString,
  incrementValue,
  segmentSortKey,
  compareSegments,
  escapeKey,
  unescapeKey,
  compareFieldPaths,
  comparePaths,
  compareUtf8,
  compareValues,
  decodeValue,
  encodeValue,
  parseFieldPath,
  valuesEqual,
  type Encoded,
} from "..";
import { createTestDb, type TestDb, pgGate } from "../testing";

// The in-memory tests always run; the SQL block is skipped, not failed, when no local Postgres is running.
const describe = _describe;
const test = _test;
const pg = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const ts = (s: number, n = 0) => ({ __t: "ts", s, n }) as Encoded;
const ref = (p: string) => ({ __t: "ref", p }) as Encoded;
const int = (n: bigint) => encodeInteger(n) as Encoded;
const bytes = (arr: number[]) => encodeValue(new Uint8Array(arr)) as Encoded;
const geo = (lat: number, lng: number) => ({ __t: "geo", lat, lng }) as Encoded;
const vec = (v: number[]) => ({ __t: "vec", v }) as Encoded;
const NaNv = { __t: "num", v: "NaN" } as Encoded;
const Inf = { __t: "num", v: "Infinity" } as Encoded;
const NInf = { __t: "num", v: "-Infinity" } as Encoded;

/** Values in strict Firestore order (each strictly less than the next). */
const ORDERED: Encoded[] = [
  null,
  false,
  true,
  NaNv,
  NInf,
  -1e300,
  int(-(2n ** 63n) + 1n),
  int(-(2n ** 53n) - 1n),
  int(-(2n ** 53n)),
  -5,
  -1.5,
  0,
  1e-10,
  1,
  2.5,
  3,
  Number.MAX_SAFE_INTEGER,
  2 ** 53,
  int(2n ** 53n + 1n),
  2 ** 53 + 2,
  int(2n ** 60n - 1n),
  2 ** 60,
  int(2n ** 60n + 1n),
  int(2n ** 63n - 2n),
  int(2n ** 63n - 1n),
  2 ** 63,
  1e300,
  Inf,
  ts(-100, 0),
  ts(0, 0),
  ts(0, 1),
  ts(1, 0),
  ts(1700000000, 999999999),
  "",
  "A",
  "B",
  "a",
  encodeString("a\u0000"),
  encodeString("a\u0000\u0000"),
  encodeString("a\u0000b"),
  "a\u0001",
  "ab",
  "abc",
  "b",
  "é",
  "￿",
  "😀",
  bytes([]),
  bytes([0]),
  bytes([0, 0]),
  bytes([0, 1]),
  bytes([1]),
  bytes([255]),
  encodeRef("a/__id-9223372036854775808__"),
  encodeRef("a/__id-7__"),
  encodeRef("a/__id7__"),
  encodeRef("a/__id7__/c/__id2__"),
  encodeRef("a/__id7__/c/d"),
  encodeRef("a/__id10__"),
  encodeRef("a/\u0001"),
  encodeRef("a/\u0001a"),
  ref("a/\u0002"),
  ref("a/b"),
  ref("a/b/c/d"),
  ref("a/c"),
  ref("a-c/a"),
  ref("b/a"),
  geo(-10, 0),
  geo(0, -5),
  geo(0, 5),
  geo(10, -180),
  [],
  [null],
  [1],
  [1, 2],
  [1, "a"],
  [2],
  ["a"],
  vec([9]),
  vec([1, 2]),
  vec([1, 3]),
  vec([0, 0, 0]),
  {},
  encodeValue({ "\u0000": 1 }) as Encoded,
  encodeValue({ "\u0000a": 0 }) as Encoded,
  encodeValue({ "\u0001": 0 }) as Encoded,
  encodeValue({ _: 0 }) as Encoded,
  encodeValue({ __fv: 0 }) as Encoded,
  encodeValue({ __t: 0 }) as Encoded,
  { a: 1 },
  { a: 1, b: 1 },
  { a: 2 },
  { b: 0 },
  { ba: 0 },
];

describe("encoding", () => {
  test("round-trips Firestore types", () => {
    const input = {
      s: "x",
      n: 1.5,
      i: 3,
      b: true,
      z: null,
      t: new Timestamp(123, 456789),
      d: new Date(1500),
      g: new GeoPoint(1, 2),
      v: new VectorValue([1, 2, 3]),
      r: new RefValue("users/u1"),
      by: new Uint8Array([1, 2, 255]),
      nan: NaN,
      inf: Infinity,
      ninf: -Infinity,
      arr: [1, { a: [2] }],
      map: { nested: { deep: "x" } },
    };
    const enc = encodeValue(input) as any;
    expect(enc.t).toEqual({ __t: "ts", s: 123, n: 456000 }); // microsecond precision, like Firestore
    expect(enc.d).toEqual({ __t: "ts", s: 1, n: 500000000 });
    expect(enc.g).toEqual({ __t: "geo", lat: 1, lng: 2 });
    expect(enc.v).toEqual({ __t: "vec", v: [1, 2, 3] });
    expect(enc.r).toEqual({ __t: "ref", p: "users/u1" });
    expect(enc.by).toEqual({ __t: "bytes", b: "AQL/" });
    expect(enc.nan).toEqual({ __t: "num", v: "NaN" });
    expect(JSON.parse(JSON.stringify(enc))).toEqual(enc);
    const dec = decodeValue(enc) as any;
    expect(dec.t).toBeInstanceOf(Timestamp);
    expect(dec.t.isEqual(new Timestamp(123, 456000))).toBe(true);
    expect(dec.g).toBeInstanceOf(GeoPoint);
    expect(dec.v.toArray()).toEqual([1, 2, 3]);
    expect(dec.r.path).toBe("users/u1");
    expect(Array.from(dec.by)).toEqual([1, 2, 255]);
    expect(Number.isNaN(dec.nan)).toBe(true);
    expect(dec.inf).toBe(Infinity);
    expect(dec.ninf).toBe(-Infinity);
    expect(dec.arr).toEqual([1, { a: [2] }]);
  });

  test("wire mode rejects a U+0001 key that is not a canonical escape (protected-field bypass)", () => {
    // "\u0001isAdmin" would read back as "isAdmin" while the rules saw another name.
    expect(() => encodeValue({ "\u0001isAdmin": true }, { mode: "wire" })).toThrow(/Invalid escaped field name/);
    expect(() => encodeValue({ internal: { "\u0001tier": "x" } }, { mode: "wire" })).toThrow(/Invalid escaped field name/);
    expect(() => encodeValue({ list: [{ "\u0001ownerID": "v" }] }, { mode: "wire" })).toThrow(/Invalid escaped field name/);
    // Canonical escapes still pass, at any depth.
    for (const k of ["__t", "__fv", "\u0001", "\u0001x", "a\u0000b"]) {
      const wireKey = escapeKey(k);
      expect(encodeValue({ m: { [wireKey]: 1 } }, { mode: "wire" })).toEqual({ m: { [wireKey]: 1 } } as any);
    }
    // js mode still escapes user keys that start with U+0001 (they stay distinct from the plain name).
    expect(Object.keys(encodeValue({ "\u0001isAdmin": true }) as any)[0]).not.toBe("isAdmin");
  });

  test("wire mode passes tags through and rejects unknown tags; js mode keeps user maps", () => {
    expect(encodeValue({ t: { __t: "ts", s: 1, n: 2000 } }, { mode: "wire" })).toEqual({ t: { __t: "ts", s: 1, n: 2000 } });
    expect(() => encodeValue({ t: { __t: "ts", s: "x" } }, { mode: "wire" })).toThrow(/Invalid tagged value/);
    const enc = encodeValue({ t: { __t: "ts", s: 1, n: 2 } }) as any;
    expect(enc.t.__t).toBeUndefined(); // escaped, not a tag
    expect(decodeValue(enc)).toEqual({ t: { __t: "ts", s: 1, n: 2 } });
  });

  test("NUL characters in strings and keys round-trip", () => {
    const input = {
      s: "a\u0000b",
      lead: "\u0000x",
      only: "\u0000",
      twice: "\u0000\u0000",
      arr: ["x\u0000", "plain"],
      "k\u0000ey": 1,
      "\u0001start": 2,
      "\u0001\u0000mix\u0001": 3,
      __t: "user field",
      __fv: "increment",
      nested: { __t: "geo", lat: 1, lng: 2, "\u0000": { __t: "s0" } },
    };
    const enc = encodeValue(input) as any;
    expect(JSON.stringify(enc)).not.toContain("\\u0000");
    expect(enc.s).toEqual({ __t: "s0", v: ["a", "b"] });
    expect(enc.only).toEqual({ __t: "s0", v: ["", ""] });
    expect(decodeValue(enc)).toEqual(input);
    // wire input that is already stored form is unchanged
    expect(encodeValue(enc, { mode: "wire" })).toEqual(enc);
    expect(escapeKey("plain")).toBe("plain");
    for (const k of ["__t", "__fv", "\u0001", "\u0001\u0001", "\u0000\u0001\u0002", "a\u0000"]) {
      expect(escapeKey(k).includes("\u0000")).toBe(false);
      expect(unescapeKey(escapeKey(k))).toBe(k);
    }
  });

  test("rejects undefined, nested arrays, custom classes", () => {
    expect(() => encodeValue({ a: undefined })).toThrow(/undefined/);
    expect(encodeValue({ a: undefined, b: 1 }, { ignoreUndefinedProperties: true })).toEqual({ b: 1 });
    expect(() => encodeValue({ a: [[1]] })).toThrow(/array value in an array/);
    expect(() => encodeValue({ "": 1 })).toThrow(/must not be empty/);
    class Foo {
      x = 1;
    }
    expect(() => encodeValue({ a: new Foo() })).toThrow(/custom prototypes/);
  });
});

describe("ordering in memory", () => {
  test("ORDERED list is strictly increasing under compareValues", () => {
    for (let i = 0; i < ORDERED.length; i++) {
      for (let j = 0; j < ORDERED.length; j++) {
        const c = compareValues(ORDERED[i], ORDERED[j]);
        const want = i < j ? -1 : i > j ? 1 : 0;
        if (Math.sign(c) !== want) throw new Error(`compare(${JSON.stringify(ORDERED[i])}, ${JSON.stringify(ORDERED[j])}) = ${c}, want ${want}`);
      }
    }
  });

  test("equality: 1 == 1.0, -0 == 0, NaN == NaN", () => {
    expect(valuesEqual(1, 1.0)).toBe(true);
    expect(valuesEqual(-0, 0)).toBe(true);
    expect(valuesEqual(NaNv, NaNv)).toBe(true);
    expect(valuesEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
  });

  test("utf8 and path comparisons", () => {
    expect(compareUtf8("￿", "😀")).toBe(-1); // BMP max before astral
    expect(compareUtf8("a", "ab")).toBe(-1);
    expect(comparePaths("a/b", "a-c/a")).toBe(-1); // segment-wise, not string-wise
    expect("a/b" < "a-c/a").toBe(false);
  });

  test("field path parsing", () => {
    expect(parseFieldPath("a.b.c")).toEqual(["a", "b", "c"]);
    expect(parseFieldPath("`a.b`.c")).toEqual(["a.b", "c"]);
    expect(parseFieldPath("`we\\`ird`")).toEqual(["we`ird"]);
    expect(canonicalFieldPath(["a.b", "c", "x y", "ok_1"])).toBe("`a.b`.c.`x y`.ok_1");
    expect(parseFieldPath(canonicalFieldPath(["a.b", "we`ird\\x", "1"]))).toEqual(["a.b", "we`ird\\x", "1"]);
    expect(compareFieldPaths(["a"], ["a", "b"])).toBeLessThan(0);
    expect(() => parseFieldPath("a..b")).toThrow();
  });
});

pg.describe("SQL docstore_key matches compareValues", () => {
  let db: TestDb;
  pg.beforeAll(async () => {
    db = await createTestDb();
    await new DocStore(db.pool).ensureSchema();
  });
  pg.afterAll(async () => {
    await db.drop();
  });

  pg.test("every pair compares the same in SQL and JS", async () => {
    const r = await db.pool.query(
      `select i, public.docstore_key(v) as k from jsonb_array_elements($1::jsonb) with ordinality as x(v, i)`,
      [JSON.stringify(ORDERED)]
    );
    const keys: Buffer[] = r.rows.sort((a: any, b: any) => Number(a.i) - Number(b.i)).map((x: any) => x.k);
    for (let i = 0; i < keys.length - 1; i++) {
      const c = Buffer.compare(keys[i], keys[i + 1]);
      if (c >= 0) throw new Error(`SQL key order wrong between ${JSON.stringify(ORDERED[i])} and ${JSON.stringify(ORDERED[i + 1])}`);
    }
  });

  pg.test("increments and sort keys come out the same in SQL and JS, near every limit", async () => {
    const edges = [0n, 1n, -1n, 5n, 2n ** 53n - 1n, 2n ** 53n, 2n ** 53n + 1n, 2n ** 60n, 2n ** 63n - 1n, 1n - 2n ** 53n, -(2n ** 53n) - 1n, -(2n ** 63n)];
    const values: Encoded[] = [...edges.map(int), 0.5, 2 ** 53, 2 ** 63, 1e300, NaNv, Inf, "text"];
    const pairs = values.flatMap((a) => values.filter((b) => b !== "text").map((b) => [a, b] as const));
    const r = await db.pool.query(
      `select public.docstore_incr64(v->0, v->1) as inc, 
              case when public.docstore_key(v->0) < public.docstore_key(v->1) then -1 when public.docstore_key(v->0) = public.docstore_key(v->1) then 0 else 1 end as c
         from jsonb_array_elements($1::jsonb) with ordinality x(v, i) order by i`,
      [JSON.stringify(pairs)]
    );
    for (const [i, [a, b]] of pairs.entries()) {
      expect([a, b, r.rows[i].inc]).toEqual([a, b, incrementValue(a, b)]);
      expect([a, b, r.rows[i].c]).toEqual([a, b, Math.sign(compareValues(a, b))]);
    }
    const ids = ["__id7__", "__id-7__", "__id10__", "__id9223372036854775807__", "__id-9223372036854775808__", "__id0__", "__id007__", "\u0001", "\u0001\u0001x", "\u0002", "a", "__id7", "é", "😀"];
    const k = await db.pool.query(`select public.docstore_seg(x) as k from unnest($1::text[]) with ordinality u(x, i) order by i`, [ids]);
    expect(k.rows.map((x: any) => x.k)).toEqual(ids.map(segmentSortKey));
    for (const a of ids) for (const b of ids) expect(Math.sign(compareUtf8(segmentSortKey(a), segmentSortKey(b)))).toBe(Math.sign(compareSegments(a, b)));
  });

  pg.test("equal values have equal keys", async () => {
    const pairs: [Encoded, Encoded][] = [
      [1, 1.0],
      [0, -0],
      [{ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }],
      [NaNv, NaNv],
      [5, 5.0],
    ];
    for (const [a, b] of pairs) {
      const r = await db.pool.query(`select public.docstore_key($1::jsonb) = public.docstore_key($2::jsonb) as eq`, [
        JSON.stringify(a),
        // "5.0" as JSON text keeps the decimal in jsonb, which must not matter.
        typeof b === "number" && Number.isInteger(b) ? `${b}.0` : JSON.stringify(b),
      ]);
      expect(r.rows[0].eq).toBe(true);
    }
  });

  pg.test("random values sort identically in SQL and JS", async () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const gen = (depth: number): Encoded => {
      const k = Math.floor(rnd() * (depth > 1 ? 9 : 11));
      switch (k) {
        case 0:
          return null;
        case 1:
          return rnd() < 0.5;
        case 2:
          return Math.round((rnd() - 0.5) * 1000) / (rnd() < 0.5 ? 1 : 7);
        case 3:
          return ts(Math.floor(rnd() * 100) - 50, Math.floor(rnd() * 3));
        case 4:
          return ["", "a", "b", "ab", "B", "é", "😀"][Math.floor(rnd() * 7)];
        case 5:
          return bytes([Math.floor(rnd() * 3), Math.floor(rnd() * 2)].slice(0, Math.floor(rnd() * 3)));
        case 6:
          return ref(["a/b", "a/b/c/d", "a-c/x", "b/a"][Math.floor(rnd() * 4)]);
        case 7:
          return geo(Math.floor(rnd() * 3), Math.floor(rnd() * 3));
        case 8:
          return vec([1, 2, 3].slice(0, 1 + Math.floor(rnd() * 3)).map(() => Math.floor(rnd() * 3)));
        case 9:
          return Array.from({ length: Math.floor(rnd() * 3) }, () => gen(depth + 1)).filter((x) => !Array.isArray(x));
        default: {
          const o: Record<string, Encoded> = {};
          for (const key of ["a", "b", "c"]) if (rnd() < 0.5) o[key] = gen(depth + 1);
          return o;
        }
      }
    };
    const values = Array.from({ length: 300 }, () => gen(0));
    const r = await db.pool.query(
      `select (i - 1)::int as i from jsonb_array_elements($1::jsonb) with ordinality as x(v, i) order by public.docstore_key(v), i`,
      [JSON.stringify(values)]
    );
    const sqlOrder = r.rows.map((x: any) => x.i);
    const jsOrder = values.map((_, i) => i).sort((a, b) => compareValues(values[a], values[b]) || a - b);
    expect(sqlOrder).toEqual(jsOrder);
  });
});
