import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  RtdbError,
  compareNodes,
  doubleToIEEE754String,
  hashNode,
  mergeAt,
  nameCompare,
  normalize,
  plainValue,
  resolveServerValues,
  setAt,
  type Value,
} from "../node";
import { flatten, unflatten } from "../storage";

describe("normalize (the SDK's nodeFromJSON)", () => {
  test("arrays become objects, empties vanish, priorities are kept", () => {
    expect(normalize([1, null, { a: {} }, "x"])).toEqual({ "0": 1, "3": "x" });
    expect(normalize({ a: {}, b: null })).toBeNull();
    expect(normalize({ ".value": 5, ".priority": 2 })).toEqual({ ".value": 5, ".priority": 2 });
    expect(normalize({ ".value": 5 })).toBe(5);
    expect(normalize({ a: 1, ".priority": "p" })).toEqual({ a: 1, ".priority": "p" });
    expect(normalize({ ".priority": "p" })).toBeNull();
    expect(normalize({ ".value": { a: 1 }, ".priority": 1 })).toEqual({ a: 1, ".priority": 1 });
  });
  test("refuses invalid keys, numbers and priorities", () => {
    for (const bad of [{ "a.b": 1 }, { "a/b": 1 }, { "a#": 1 }, { $x: 1 }, { "[": 1 }, { ".foo": 1 }, NaN, Infinity, { a: 1, ".priority": true }]) {
      expect(() => normalize(bad)).toThrow(RtdbError);
    }
  });
  test("server values stay as placeholders until resolved", () => {
    const v = normalize({ t: { ".sv": "timestamp" }, n: { ".sv": { increment: 2 } } });
    const r = resolveServerValues(v, ["x"], 1000, (p) => (p.join("/") === "x/n" ? 40 : null));
    expect(r).toEqual({ t: 1000, n: 42 });
    expect(() => normalize({ ".sv": "bogus" })).toThrow(RtdbError);
  });
});

describe("tree updates", () => {
  test("writing below a leaf replaces it and keeps its priority", () => {
    const v: Value = { ".value": 5, ".priority": 3 };
    expect(setAt(v, ["a"], 1)).toEqual({ a: 1, ".priority": 3 });
  });
  test("removing the last child empties the node and drops its priority", () => {
    expect(setAt({ a: 1, ".priority": 3 }, ["a"], null)).toBeNull();
  });
  test("priority writes on an empty node are ignored", () => {
    expect(setAt(null, [".priority"], 4)).toBeNull();
    expect(setAt({ a: 1 }, [".priority"], 4)).toEqual({ a: 1, ".priority": 4 });
  });
  test("merges apply multi-segment keys in order", () => {
    expect(mergeAt({ a: { b: 1, c: 2 } }, [], { "a/b": null, d: 3 })).toEqual({ a: { c: 2 }, d: 3 });
  });
});

describe("ordering", () => {
  test("nameCompare puts 32-bit integer keys first, numerically", () => {
    const keys = ["b", "10", "a", "2", "-1", "002", "2147483648", "1"];
    expect([...keys].sort(nameCompare)).toEqual(["-1", "1", "2", "002", "10", "2147483648", "a", "b"]);
  });
  test("node order: null < false < true < numbers < strings < objects", () => {
    const vals: Value[] = [{ a: 1 }, "b", "a", 3, -1, true, false, null];
    expect([...vals].sort(compareNodes)).toEqual([null, false, true, -1, 3, "a", "b", { a: 1 }]);
  });
});

describe("hashes (what transactions compare)", () => {
  const sha1 = (s: string) => createHash("sha1").update(s).digest("base64");
  test("leaves and children, as the SDK computes them", () => {
    expect(hashNode(null)).toBe("");
    expect(hashNode("x")).toBe(sha1("string:x"));
    expect(hashNode(true)).toBe(sha1("boolean:true"));
    expect(hashNode(1)).toBe(sha1("number:" + doubleToIEEE754String(1)));
    expect(hashNode({ ".value": "x", ".priority": 2 })).toBe(sha1("priority:number:" + doubleToIEEE754String(2) + ":string:x"));
    expect(hashNode({ b: "x", a: "y" })).toBe(sha1(":a:" + sha1("string:y") + ":b:" + sha1("string:x")));
  });
  // The SDK's routine overflows Math.pow for exponents near the ends of the range (so does this copy, on purpose:
  // the hashes must match the client's); in the ordinary range it is the real bit pattern.
  test("doubleToIEEE754String matches the real IEEE 754 bits for ordinary numbers", () => {
    for (const n of [1, -1, 0.5, 3.14159, 1e100, -2.5e-100, 123456789, 2 ** 53]) {
      const b = Buffer.alloc(8);
      b.writeDoubleBE(n);
      expect(doubleToIEEE754String(n)).toBe(b.toString("hex"));
    }
  });
});

describe("rows", () => {
  test("flatten and unflatten round-trip values with priorities", () => {
    const v = normalize({ a: { b: 1, c: { ".value": "x", ".priority": 2 }, ".priority": "p" }, d: true, ".priority": 9 });
    const rows = flatten(v, "root/x").map(([path, value]) => ({ path, value }));
    expect(rows.map((r) => r.path).sort()).toEqual(["root/x/.priority", "root/x/a/.priority", "root/x/a/b", "root/x/a/c", "root/x/a/c/.priority", "root/x/d"]);
    expect(unflatten(rows, "root/x")).toEqual(v);
    expect(unflatten(flatten("leaf", "").map(([path, value]) => ({ path, value })), "")).toBe("leaf");
  });
  test("strings with U+0000 survive", () => {
    const rows = flatten({ s: "a\u0000b" }, "").map(([path, value]) => ({ path, value: JSON.parse(JSON.stringify(value)) }));
    expect(unflatten(rows, "")).toEqual({ s: "a\u0000b" });
  });
  test("plainValue turns array-like objects into arrays", () => {
    expect(plainValue({ "0": "a", "1": "b", "3": "d" })).toEqual(["a", "b", null, "d"]);
    expect(plainValue({ "0": "a", "9": "b" })).toEqual({ "0": "a", "9": "b" });
    expect(plainValue({ ".value": 1, ".priority": 2 })).toBe(1);
  });
});
