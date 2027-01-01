import { describe, expect, test } from "bun:test";
import { normalize, type Value, getAt } from "../node";
import { applyQuery, fromRest, fromWire, queryChildren } from "../query";
import { canRead, canWrite, parseExpression, parseRulesText, validates, writeSource, type EvalContext } from "../rules";

const data: any = normalize({
  users: { alice: { name: "Alice", age: 31 }, bob: { name: "Bob", age: 17 } },
  scores: { a: 5, b: 1, c: 9, d: 5 },
  posts: { p1: { author: "alice", text: "hi" } },
});

const reader = (root: Value) => async (p: readonly string[]) => getAt(root, p);

function ctx(uid: string | null, writes: Array<{ path: string[]; value: Value }> = []): EvalContext {
  return {
    auth: uid ? { uid, provider: "password", token: { email: `${uid}@example.com`, admin: uid === "root" } } : null,
    now: 1000,
    source: writeSource(reader(data), writes),
  };
}

describe("queries", () => {
  test("orderByValue with limits and ranges", () => {
    const keys = (q: any) => queryChildren(data.scores as Value, fromWire(q)).map(([k]) => k);
    expect(keys({ i: ".value" })).toEqual(["b", "a", "d", "c"]);
    expect(keys({ i: ".value", l: 2, vf: "l" })).toEqual(["b", "a"]);
    expect(keys({ i: ".value", l: 2, vf: "r" })).toEqual(["d", "c"]);
    expect(keys({ i: ".value", sp: 5, sin: true, ep: 5, ein: true })).toEqual(["a", "d"]);
    // startAfter(5) without a name steps over every 5.
    expect(keys({ i: ".value", sp: 5, sn: "[MAX_NAME]", sin: false })).toEqual(["c"]);
    expect(keys({ i: ".value", sp: 5, sn: "a", sin: false })).toEqual(["d", "c"]);
  });
  test("orderByChild and orderByKey", () => {
    const users = data.users as Value;
    expect(queryChildren(users, fromWire({ i: "age", l: 1, vf: "l" })).map(([k]) => k)).toEqual(["bob"]);
    expect(queryChildren(users, fromWire({ i: ".key", sp: "b", sin: true })).map(([k]) => k)).toEqual(["bob"]);
  });
  test("query results carry no priority on the node itself", () => {
    expect(applyQuery({ a: 1, ".priority": 3 } as Value, fromWire({ l: 5, vf: "l" }))).toEqual({ a: 1 });
  });
  test("REST parameters", () => {
    const q = fromRest(new URLSearchParams('orderBy="$value"&startAt=2&limitToFirst=2'))!;
    expect(queryChildren(data.scores as Value, q).map(([k]) => k)).toEqual(["a", "d"]);
    const eq = fromRest(new URLSearchParams('orderBy="age"&equalTo=31'))!;
    expect(queryChildren(data.users as Value, eq).map(([k]) => k)).toEqual(["alice"]);
    expect(() => fromRest(new URLSearchParams("limitToFirst=1"))).toThrow();
  });
});

describe("rules expressions", () => {
  test("parse precedence, strings, regexes", () => {
    expect(() => parseExpression("auth != null && (data.val() + 1 > 2 || !newData.exists()) ? true : false")).not.toThrow();
    expect(() => parseExpression("auth.token.email.matches(/.*@example\\.com$/i)")).not.toThrow();
    expect(() => parseExpression("auth ===")).toThrow();
  });
});

describe("rules evaluation", () => {
  const rules = parseRulesText(`{
    // comments are allowed
    "rules": {
      "users": {
        "$uid": {
          ".read": "auth != null && auth.uid === $uid",
          ".write": "auth != null && auth.uid === $uid",
          ".validate": "newData.hasChildren(['name'])",
          "age": { ".validate": "newData.isNumber() && newData.val() >= 0" },
          "$other": { ".validate": "$other === 'name' || $other === 'nick'" }
        }
      },
      "scores": { ".read": true, ".indexOn": ".value" },
      "posts": {
        ".read": "query.orderByChild === 'author' && query.equalTo === auth.uid",
        "$id": { ".write": "!data.exists() && newData.child('author').val() === auth.uid" }
      },
      "admin": { ".read": "auth.token.admin === true", ".write": "root.child('users').child(auth.uid).exists()" }
    }
  }`);
  test(".read cascades and binds wildcards", async () => {
    expect(await canRead(rules, ["users", "alice"], ctx("alice"))).toBe(true);
    expect(await canRead(rules, ["users", "alice", "age"], ctx("alice"))).toBe(true);
    expect(await canRead(rules, ["users", "alice"], ctx("bob"))).toBe(false);
    expect(await canRead(rules, ["users"], ctx("alice"))).toBe(false);
    expect(await canRead(rules, ["users", "alice"], ctx(null))).toBe(false);
    expect(await canRead(rules, ["scores"], ctx(null))).toBe(true);
  });
  test("query-based read rules", async () => {
    const c = ctx("alice");
    c.query = { orderByChild: "author", equalTo: "alice" };
    expect(await canRead(rules, ["posts"], c)).toBe(true);
    c.query = { orderByChild: "author", equalTo: "bob" };
    expect(await canRead(rules, ["posts"], c)).toBe(false);
  });
  test(".write and .validate", async () => {
    const w = (path: string[], value: unknown, uid: string | null) => {
      const writes = [{ path, value: normalize(value) }];
      return { c: ctx(uid, writes), writes };
    };
    let t = w(["users", "alice"], { name: "A", age: 3 }, "alice");
    expect(await canWrite(rules, t.writes[0].path, t.c)).toBe(true);
    expect(await validates(rules, [t.writes[0].path], t.c)).toBe(true);
    t = w(["users", "alice"], { age: 3 }, "alice");
    expect(await validates(rules, [t.writes[0].path], t.c)).toBe(false);
    t = w(["users", "alice"], { name: "A", age: -1 }, "alice");
    expect(await validates(rules, [t.writes[0].path], t.c)).toBe(false);
    t = w(["users", "alice"], { name: "A", extra: 1 }, "alice");
    expect(await validates(rules, [t.writes[0].path], t.c)).toBe(false);
    // Writing one child validates the parent too: it still has a name.
    t = w(["users", "alice", "age"], 40, "alice");
    expect(await validates(rules, [t.writes[0].path], t.c)).toBe(true);
    // Deletes are not validated.
    t = w(["users", "alice"], null, "alice");
    expect(await validates(rules, [t.writes[0].path], t.c)).toBe(true);
    t = w(["users", "bob"], { name: "B" }, "alice");
    expect(await canWrite(rules, t.writes[0].path, t.c)).toBe(false);
    t = w(["posts", "p2"], { author: "alice" }, "alice");
    expect(await canWrite(rules, t.writes[0].path, t.c)).toBe(true);
    t = w(["posts", "p1"], { author: "alice" }, "alice");
    expect(await canWrite(rules, t.writes[0].path, t.c)).toBe(false);
    t = w(["admin", "x"], 1, "alice");
    expect(await canWrite(rules, t.writes[0].path, t.c)).toBe(true);
    t = w(["admin", "x"], 1, "carol");
    expect(await canWrite(rules, t.writes[0].path, t.c)).toBe(false);
  });
  test("errors make a rule false", async () => {
    const r = parseRulesText('{"rules": {".read": "auth.uid === \'x\'"}}');
    expect(await canRead(r, [], ctx(null))).toBe(false);
  });
  test("invalid rules are refused with a message", () => {
    expect(() => parseRulesText('{"rules": {".read": "$nope === 1"}}')).toThrow(/unknown variable/);
    expect(() => parseRulesText('{"rules": {".read": "newData.exists()"}}')).toThrow(/newData/);
    expect(() => parseRulesText('{"rules": {".bogus": true}}')).toThrow(/unknown rule/);
    expect(() => parseRulesText("{}")).toThrow();
  });
});
