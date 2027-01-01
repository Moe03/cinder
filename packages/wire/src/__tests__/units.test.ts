// Pure unit tests: proto3 JSON mapping, value conversion, field paths, write planning, resume tokens, error mapping.
import { describe, expect, test } from "bun:test";
import { decodeToJson, encodeJson, lookupType, serviceMethods } from "../proto";
import { formatRfc3339, parseRfc3339 } from "../proto";
import { fromFields, fromValue, toFields, toValue, documentName, parseName, splitFieldPath, joinFieldPath, maskData } from "../values";
import { planWrite } from "../writes";
import { parseResumeToken, resumeToken } from "../listen";
import { WireError, codeOf, grpcStatusOf, restErrorBody, publicMessage } from "../errors";
import { translateQuery, translateAggregations } from "../query";

const db = { projectId: "p", databaseId: "(default)" };

describe("proto", () => {
  test("the Firestore service has every v1 method", () => {
    const names = [...serviceMethods("google.firestore.v1.Firestore").keys()].sort();
    for (const m of ["GetDocument", "ListDocuments", "BatchGetDocuments", "Commit", "BeginTransaction", "Rollback", "RunQuery", "RunAggregationQuery", "Write", "Listen", "ListCollectionIds", "PartitionQuery", "BatchWrite", "CreateDocument", "UpdateDocument", "DeleteDocument"]) expect(names).toContain(m);
  });
  test("proto3 JSON round trip keeps timestamps, int64 strings and bytes", () => {
    const T = lookupType("google.firestore.v1.Document");
    const doc = { name: "projects/p/databases/(default)/documents/a/b", fields: { n: { integerValue: "9007199254740993" }, b: { bytesValue: "AAH/" }, t: { timestampValue: "2024-01-02T03:04:05.123456Z" } }, updateTime: "2024-01-02T03:04:05.000001Z" };
    const back = decodeToJson(T, encodeJson(T, doc));
    expect(back.fields.n.integerValue).toBe("9007199254740993");
    expect(back.fields.b.bytesValue).toBe("AAH/");
    expect(back.fields.t.timestampValue).toBe("2024-01-02T03:04:05.123456Z");
    expect(back.updateTime).toBe("2024-01-02T03:04:05.000001Z");
  });
  test("the verify write (field 5) the web SDK sends is decoded", () => {
    const T = lookupType("google.firestore.v1.Write");
    const w = decodeToJson(T, encodeJson(T, { verify: "projects/p/databases/(default)/documents/a/b", currentDocument: { exists: true } }));
    expect(w.verify).toBe("projects/p/databases/(default)/documents/a/b");
  });
  test("RFC 3339 parsing handles offsets and nanos", () => {
    expect(parseRfc3339("1970-01-01T01:00:00.5+01:00")).toEqual({ seconds: 0, nanos: 500000000 });
    expect(formatRfc3339({ seconds: 0, nanos: 1000 })).toBe("1970-01-01T00:00:00.000001Z");
    expect(parseRfc3339("nope")).toBeNull();
  });
});

describe("values", () => {
  test("every Firestore value type round trips", () => {
    const fields = {
      s: { stringValue: "x" },
      i: { integerValue: "42" },
      d: { doubleValue: 1.5 },
      b: { booleanValue: true },
      n: { nullValue: "NULL_VALUE" },
      t: { timestampValue: "2024-01-02T03:04:05.123456Z" },
      g: { geoPointValue: { latitude: 1, longitude: 2 } },
      y: { bytesValue: "AAH/" },
      r: { referenceValue: "projects/p/databases/(default)/documents/c/d" },
      a: { arrayValue: { values: [{ integerValue: "1" }, { stringValue: "a" }] } },
      m: { mapValue: { fields: { deep: { stringValue: "v" }, "__t": { stringValue: "escaped" } } } },
    };
    const back = toFields(fromFields(fields, db), db);
    expect(back.s).toEqual({ stringValue: "x" });
    expect(back.i).toEqual({ integerValue: "42" });
    expect(back.d).toEqual({ doubleValue: 1.5 });
    expect(back.t).toEqual({ timestampValue: "2024-01-02T03:04:05.123456Z" });
    expect(back.g).toEqual({ geoPointValue: { latitude: 1, longitude: 2 } });
    expect(back.y).toEqual({ bytesValue: "AAH/" });
    expect(back.r).toEqual({ referenceValue: "projects/p/databases/(default)/documents/c/d" });
    expect(back.a).toEqual({ arrayValue: { values: [{ integerValue: "1" }, { stringValue: "a" }] } });
    expect(back.m.mapValue.fields.__t).toEqual({ stringValue: "escaped" });
  });
  test("malformed values are INVALID_ARGUMENT", () => {
    expect(() => fromValue({}, db)).toThrow(WireError);
    expect(() => fromValue({ stringValue: "a", integerValue: "1" }, db)).toThrow(/more than one/);
    expect(() => fromValue({ integerValue: "1.5" }, db)).toThrow(/integerValue/);
    expect(() => fromValue({ referenceValue: "projects/other/databases/(default)/documents/a/b" }, db)).toThrow();
    expect(() => fromValue({ arrayValue: { values: [{ arrayValue: { values: [] } }] } }, db)).toThrow();
  });
  test("names", () => {
    expect(documentName(db, "a/b")).toBe("projects/p/databases/(default)/documents/a/b");
    expect(parseName("projects/p/databases/(default)/documents/a/b")).toEqual({ projectId: "p", databaseId: "(default)", path: "a/b" });
  });
  test("field paths quote and unquote like Firestore", () => {
    expect(splitFieldPath("a.`b.c`.d")).toEqual(["a", "b.c", "d"]);
    expect(splitFieldPath("`a\\`b`")).toEqual(["a`b"]);
    expect(joinFieldPath(["a", "b.c", "1x"])).toBe("a.`b.c`.`1x`");
    expect(maskData({ a: { b: 1, c: 2 }, d: 3 }, ["a.b", "z"])).toEqual({ a: { b: 1 } });
  });
});

describe("write planning", () => {
  const name = "projects/p/databases/(default)/documents/c/d";
  test("set, create, merge and update", () => {
    expect(planWrite({ update: { name, fields: { a: { integerValue: "1" } } } }, db).op).toMatchObject({ op: "set", path: "c/d" });
    expect(planWrite({ update: { name, fields: {} }, currentDocument: { exists: false } }, db).op).toMatchObject({ op: "create" });
    const merge = planWrite({ update: { name, fields: { a: { integerValue: "1" } } }, updateMask: { fieldPaths: ["a", "b"] } }, db);
    expect(merge.op).toMatchObject({ op: "set", merge: ["a", "b"] });
    const upd = planWrite({ update: { name, fields: { a: { integerValue: "1" } } }, updateMask: { fieldPaths: ["a", "b"] }, currentDocument: { exists: true } }, db);
    expect(upd.op).toMatchObject({ op: "update", data: { a: 1, b: { __fv: "delete" } } });
  });
  test("transforms become sentinels; max/min need a number", () => {
    const p = planWrite({ transform: { document: name, fieldTransforms: [{ fieldPath: "n", increment: { integerValue: "2" } }] } }, db);
    expect(p.transforms.length).toBe(1);
    const m = planWrite({ transform: { document: name, fieldTransforms: [{ fieldPath: "n", maximum: { integerValue: "2" } }] } }, db);
    expect(m.transforms).toEqual([{ segs: ["n"], kind: "maximum" }]);
    expect(() => planWrite({ transform: { document: name, fieldTransforms: [{ fieldPath: "n", minimum: { stringValue: "x" } }] } }, db)).toThrow(/minimum needs a number/);
  });
  test("a write needs exactly one operation", () => {
    expect(() => planWrite({ delete: name, verify: name }, db)).toThrow(/exactly one/);
    expect(() => planWrite({ verify: name }, db)).toThrow(/precondition/);
  });
});

describe("queries", () => {
  test("cursor, filters and limit", () => {
    const t = translateQuery("", { from: [{ collectionId: "c" }], where: { fieldFilter: { field: { fieldPath: "a" }, op: "GREATER_THAN", value: { integerValue: "1" } } }, orderBy: [{ field: { fieldPath: "a" }, direction: "DESCENDING" }], limit: 3 }, db);
    expect(t.spec).toMatchObject({ parent: "c", limit: 3, where: [{ field: "a", op: ">", value: 1 }], orderBy: [{ field: "a", dir: "desc" }] });
  });
  test("kindless queries and too many aggregations are refused", () => {
    expect(() => translateQuery("", { from: [] }, db)).toThrow();
    expect(() => translateAggregations(Array.from({ length: 6 }, (_, i) => ({ alias: `a${i}`, count: {} })))).toThrow();
  });
});

describe("resume tokens and errors", () => {
  test("resume tokens carry the feed version", () => {
    expect(parseResumeToken(resumeToken(123456789))).toBe(123456789);
    expect(parseResumeToken("garbage")).toBeNull();
    expect(parseResumeToken(Buffer.from("xx12345678").toString("base64"))).toBeNull();
  });
  test("errors map to gRPC and Google REST shapes", () => {
    expect(grpcStatusOf(new WireError("permission-denied", "x"))).toBe(7);
    expect(codeOf(Object.assign(new Error("ser"), { code: "40001" }))).toBe("aborted");
    expect(restErrorBody(new WireError("not-found", "gone"))).toEqual({ status: 404, body: { error: { code: 404, message: "gone", status: "NOT_FOUND" } } });
    expect(publicMessage(new Error("secret internal detail"))).not.toContain("secret");
  });
});
