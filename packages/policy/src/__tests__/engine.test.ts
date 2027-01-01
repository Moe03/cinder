import { describe, expect, test } from "bun:test";
import { blogRules } from "../../examples/blog-policy";
import { createPolicy, matchRule, splitPath, type Doc, type PolicyContext, type QuerySpec, type Rule } from "../index";
import { affectedKeys, applyWrite, splitFieldPath } from "../writes";

class MemoryData {
  docs = new Map<string, Doc>();
  reads: string[] = [];
  async getDoc(path: string): Promise<Doc | null> {
    this.reads.push(path);
    return this.docs.get(path) ?? null;
  }
}

const alice: PolicyContext = { uid: "alice", claims: { email: "Alice@Example.com", email_verified: true } };
const bob: PolicyContext = { uid: "bob", claims: {} };
const anon: PolicyContext = { uid: null, claims: {} };

function q(parent: string, ...where: QuerySpec["where"]): QuerySpec {
  return { parent, where, orderBy: [] };
}

function make() {
  const data = new MemoryData();
  data.docs.set("users/alice", { name: "Alice", role: "user", apiKey: "k-alice" });
  data.docs.set("posts/p1", { authorId: "alice", published: true, title: "Hello" });
  data.docs.set("posts/p2", { authorId: "alice", published: false, title: "Draft" });
  data.docs.set("posts/p1/comments/c1", { authorId: "bob", text: "nice" });
  const p = createPolicy({ rules: blogRules, data });
  return { p, data };
}

describe("createPolicy", () => {
  test("requires rules and a reader", () => {
    expect(() => createPolicy({} as never)).toThrow(/rules/);
    expect(() => createPolicy({ rules: [] } as never)).toThrow(/getDoc/);
  });

  test("an empty rule list denies everything", async () => {
    const p = createPolicy({ rules: [], data: new MemoryData() });
    expect(await p.check(alice, "read", "users/alice")).toBe(false);
    expect(await p.check(alice, "list", q("posts"))).toBe(false);
    expect(await p.check(alice, "write", "posts/x", { authorId: "alice" })).toBe(false);
  });
});

describe("paths and patterns", () => {
  test("splitPath rejects malformed paths", () => {
    expect(splitPath("users//x")).toBeNull();
    expect(splitPath("users/../x")).toBeNull();
    expect(splitPath(42)).toBeNull();
    expect(splitPath("/users/a/")).toEqual(["users", "a"]);
  });

  test("matchRule binds params and supports a final **", () => {
    const rules: Rule[] = [{ name: "deep", pattern: "a/{id}/**" }, { name: "b", pattern: "b/{x}" }];
    expect(matchRule(["a", "1", "c", "2"], rules)?.params).toEqual({ id: "1" });
    expect(matchRule(["a", "1"], rules)).toBeNull();
    expect(matchRule(["b", "y"], rules)?.rule.name).toBe("b");
    expect(matchRule(["b", "y", "z", "w"], rules)).toBeNull();
  });
});

describe("blog example", () => {
  const { p, data } = make();

  test("malformed requests deny", async () => {
    expect(await p.check(alice, "read", "users")).toBe(false); // collection path for a get
    expect(await p.check(alice, "read", "users/alice/../bob")).toBe(false);
    expect(await p.check(alice, "list", "posts")).toBe(false); // not a spec
    expect(await p.check(alice, "list", q("posts/p1"))).toBe(false); // doc path as parent
    expect(await p.check(alice, "write", "posts/p1", "string")).toBe(false);
    expect(await p.check(alice, "write", "posts/p1", { op: "update", path: "posts/p2", data: {} })).toBe(false);
    expect(await p.check(alice, "bogus" as never, "users/alice")).toBe(false);
  });

  test("profiles: own only", async () => {
    expect(await p.check(alice, "read", "users/alice")).toBe(true);
    expect(await p.check(bob, "read", "users/alice")).toBe(false);
    expect(await p.check(anon, "read", "users/alice")).toBe(false);
  });

  test("profiles: a protected field cannot be changed", async () => {
    expect(await p.check(alice, "write", "users/alice", { op: "update", path: "users/alice", data: { name: "A" } })).toBe(true);
    expect(await p.check(alice, "write", "users/alice", { op: "update", path: "users/alice", data: { role: "admin" } })).toBe(false);
    expect(await p.check(bob, "write", "users/bob", { op: "create", path: "users/bob", data: { role: "admin" } })).toBe(false);
    expect(await p.check(bob, "write", "users/bob", { op: "create", path: "users/bob", data: { name: "Bob" } })).toBe(true);
  });

  test("write-only fields are redacted but stay writable", async () => {
    const out: Record<string, unknown> = await p.redact("users/alice", { name: "Alice", apiKey: "k" } as Record<string, unknown>, alice);
    expect(out).toEqual({ name: "Alice" });
    expect(await p.check(alice, "write", "users/alice", { op: "set", path: "users/alice", data: { apiKey: "new" }, merge: true })).toBe(true);
  });

  test("secret fields cannot be queried", async () => {
    expect(await p.check(alice, "list", q("users", { field: "apiKey", op: ">=", value: "k" }))).toBe(false);
    expect(await p.check(alice, "list", { ...q("users"), orderBy: [{ field: "apiKey", dir: "asc" }] })).toBe(false);
  });

  test("posts: reads and queries", async () => {
    expect(await p.check(anon, "read", "posts/p1")).toBe(true);
    expect(await p.check(anon, "read", "posts/p2")).toBe(false);
    expect(await p.check(alice, "read", "posts/p2")).toBe(true);
    expect(await p.check(anon, "list", q("posts"))).toBe(false);
    expect(await p.check(anon, "list", q("posts", { field: "published", op: "==", value: true }))).toBe(true);
    expect(await p.check(bob, "list", q("posts", { field: "authorId", op: "==", value: "alice" }))).toBe(false);
    expect(await p.check(alice, "list", q("posts", { field: "authorId", op: "in", value: ["alice"] }))).toBe(true);
    // An OR branch does not restrict the result set.
    expect(
      await p.check(anon, "list", q("posts", { op: "or", filters: [{ field: "published", op: "==", value: true }, { field: "x", op: "==", value: 1 }] }))
    ).toBe(false);
  });

  test("__name__ queries are checked document by document", async () => {
    expect(await p.check(anon, "list", q("posts", { field: "__name__", op: "==", value: "p1" }))).toBe(true);
    expect(await p.check(anon, "list", q("posts", { field: "__name__", op: "in", value: ["p1", "p2"] }))).toBe(false);
  });

  test("posts: writes", async () => {
    expect(await p.check(alice, "write", "posts/p3", { op: "create", path: "posts/p3", data: { authorId: "alice" } })).toBe(true);
    expect(await p.check(alice, "write", "posts/p3", { op: "create", path: "posts/p3", data: { authorId: "bob" } })).toBe(false);
    expect(await p.check(bob, "write", "posts/p1", { op: "update", path: "posts/p1", data: { title: "x" } })).toBe(false);
    expect(await p.check(alice, "write", "posts/p1", { op: "update", path: "posts/p1", data: { authorId: "bob" } })).toBe(false);
    expect(await p.check(alice, "write", "posts/p1", { op: "delete", path: "posts/p1" })).toBe(true);
    expect(await p.check(alice, "write", "posts/p1", { op: "create", path: "posts/p1", data: { authorId: "alice" } })).toBe(false); // exists
    expect(await p.check(alice, "write", "posts/none", { op: "update", path: "posts/none", data: { authorId: "alice" } })).toBe(false);
    expect(await p.check(alice, "write", "posts/none", { op: "delete", path: "posts/none" })).toBe(false);
  });

  test("subcollections can look at the parent document", async () => {
    expect(await p.check(anon, "list", q("posts/p1/comments"))).toBe(true);
    expect(await p.check(anon, "list", q("posts/p2/comments"))).toBe(false);
    expect(await p.check(bob, "write", "posts/p1/comments/c2", { op: "create", path: "posts/p1/comments/c2", data: { authorId: "bob" } })).toBe(true);
    expect(await p.check(bob, "write", "posts/p2/comments/c2", { op: "create", path: "posts/p2/comments/c2", data: { authorId: "bob" } })).toBe(false);
  });

  test("collection group queries are always denied", async () => {
    const cg = { parent: "", collectionId: "comments", allDescendants: true, where: [], orderBy: [] };
    expect(await p.check(alice, "list", cg)).toBe(false);
  });

  test("lookups are memoised within one check", async () => {
    data.reads = [];
    await p.check(bob, "write", "posts/p1/comments/c3", { op: "create", path: "posts/p1/comments/c3", data: { authorId: "bob" } });
    expect(data.reads.filter((r) => r === "posts/p1").length).toBe(1);
  });

  test("redact passes through non-objects and paths without redaction hooks", async () => {
    expect(await p.redact("posts/p1", { title: 1 }, alice)).toEqual({ title: 1 });
    expect(await p.redact("users/alice", null, alice)).toBeNull();
  });
});

describe("errors deny", () => {
  test("a throwing reader denies checks, and redact rejects", async () => {
    const rules: Rule[] = [
      { name: "x", pattern: "x/{id}", read: async (r) => !!(await r.L.get("y/1")), hidden: async (r) => ((await r.L.get("y/1")) ? [] : ["a"]), secretFields: ["a"] },
    ];
    const bad = createPolicy({ rules, data: { getDoc: async () => { throw new Error("db down"); } } });
    expect(await bad.check(alice, "read", "x/1")).toBe(false);
    await expect(bad.redact("x/1", { a: 1 }, alice)).rejects.toThrow();
  });

  test("hidden fields are stripped and cannot be written", async () => {
    const data = new MemoryData();
    data.docs.set("notes/n1", { owner: "alice", text: "t", internal: "secret" });
    const rules: Rule[] = [
      {
        name: "notes",
        pattern: "notes/{id}",
        read: (r, d) => d?.owner === r.v.uid,
        update: (r, before) => before.owner === r.v.uid,
        hidden: () => ["internal"],
        secretFields: ["internal"],
      },
    ];
    const p = createPolicy({ rules, data });
    expect(await p.redact("notes/n1", data.docs.get("notes/n1"), alice)).toEqual({ owner: "alice", text: "t" });
    expect(await p.check(alice, "write", "notes/n1", { op: "update", path: "notes/n1", data: { text: "u" } })).toBe(true);
    expect(await p.check(alice, "write", "notes/n1", { op: "update", path: "notes/n1", data: { internal: "x" } })).toBe(false);
    // A full set without the hidden field would wipe it unseen.
    expect(await p.check(alice, "write", "notes/n1", { op: "set", path: "notes/n1", data: { owner: "alice", text: "u" } })).toBe(false);
  });
});

describe("hardening", () => {
  test("a rule with hidden or writeOnly must declare secretFields", () => {
    const data = new MemoryData();
    expect(() => createPolicy({ rules: [{ name: "h", pattern: "h/{id}", hidden: () => ["salary"] }], data })).toThrow(/secretFields/);
    expect(() => createPolicy({ rules: [{ name: "w", pattern: "w/{id}", writeOnly: () => ["k"] }], data })).toThrow(/secretFields/);
    const p = createPolicy({ rules: [{ name: "h", pattern: "h/{id}", list: () => true, hidden: () => ["salary"], secretFields: ["salary"] }], data });
    return expect(p.check(alice, "list", { parent: "h", where: [{ field: "salary", op: ">=", value: 1 }], orderBy: [] })).resolves.toBe(false);
  });

  test("ops on one document in a batch are folded: repeating an allowed +1 is refused", async () => {
    const data = new MemoryData();
    data.docs.set("polls/p1", { votes: 3 });
    const rules: Rule[] = [
      {
        name: "polls",
        pattern: "polls/{id}",
        update: (_r, before, after, w) => w.changed.size === 1 && w.changed.has("votes") && after.votes === (before.votes as number) + 1,
      },
    ];
    const p = createPolicy({ rules, data });
    const inc = { op: "update" as const, path: "polls/p1", data: { votes: { __fv: "increment", v: 1 } } };
    expect(await p.checkWrites(alice, [inc])).toBe(true);
    expect(await p.checkWrites(alice, [inc, inc])).toBe(false);
    expect(await p.checkWrites(alice, Array(50).fill(inc))).toBe(false);
    // check() of one op agrees with checkWrites of a one-op batch.
    expect(await p.check(alice, "write", "polls/p1", inc)).toBe(true);
    // A batch is all or nothing: one denied document denies it.
    expect(await p.checkWrites(alice, [inc, { op: "update", path: "other/x", data: { a: 1 } }])).toBe(false);
    // create then update of the same new document is judged as one create.
    const created: Rule[] = [{ name: "c", pattern: "c/{id}", create: (r, after) => after.owner === r.v.uid && after.n === 2 }];
    const pc = createPolicy({ rules: created, data });
    expect(
      await pc.checkWrites(alice, [
        { op: "create", path: "c/1", data: { owner: "alice", n: 1 } },
        { op: "update", path: "c/1", data: { n: 2 } },
      ])
    ).toBe(true);
  });

  test("reads report the version of every document a check looked at", async () => {
    const docs = new Map<string, { data: Record<string, unknown>; version: number }>([
      ["teams/t1", { data: { members: ["alice"] }, version: 7 }],
      ["teams/t1/notes/n1", { data: { text: "a" }, version: 9 }],
    ]);
    const data = {
      getDoc: async (path: string) => docs.get(path)?.data ?? null,
      getDocWithVersion: async (path: string) => docs.get(path) ?? { data: null, version: 0 },
    };
    const rules: Rule[] = [
      {
        name: "notes",
        pattern: "teams/{t}/notes/{n}",
        create: async (r) => ((await r.L.get(`teams/${r.params.t}`))?.members as string[] | undefined)?.includes(r.v.uid!) === true,
        update: async (r) => ((await r.L.get(`teams/${r.params.t}`))?.members as string[] | undefined)?.includes(r.v.uid!) === true,
      },
    ];
    const p = createPolicy({ rules, data });
    const reads = new Map<string, number>();
    expect(
      await p.checkWrites(alice, [{ op: "update", path: "teams/t1/notes/n1", data: { text: "b" } }, { op: "create", path: "teams/t1/notes/n2", data: { text: "c" } }], { reads })
    ).toBe(true);
    expect(Object.fromEntries(reads)).toEqual({ "teams/t1": 7, "teams/t1/notes/n1": 9, "teams/t1/notes/n2": 0 });
  });
});

describe("secret fields cannot be reached by another spelling or filter shape", () => {
  const data = new MemoryData();
  data.docs.set("emps/e1", { name: "a", salary: 91000, settings: { apiKey: "k", theme: "dark" } });
  const rules: Rule[] = [
    {
      name: "emps",
      pattern: "emps/{id}",
      read: () => true,
      list: () => true,
      hidden: (r) => (r.v.claims.admin === true ? [] : ["salary"]),
      writeOnly: () => ["settings.apiKey"],
      secretFields: ["salary", "settings.apiKey"],
    },
  ];
  const p = createPolicy({ rules, data });
  const list = (where: unknown[], orderBy: unknown[] = []) => p.check(alice, "list", { parent: "emps", where, orderBy } as any);

  test("every spelling core reads as a secret is denied, in filters and in orderBy", async () => {
    const spellings = ["salary", "`salary`", "sal``ary", "s`alary`", "`sal\\ary`", "`s`alary", "``salary"];
    for (const field of spellings) {
      expect(await list([{ field, op: ">=", value: 50000 }])).toBe(false);
      expect(await list([], [{ field, dir: "desc" }])).toBe(false);
      expect(await list([{ op: "or", filters: [{ field: "name", op: "==", value: "a" }, { field, op: ">=", value: 1 }] }])).toBe(false);
    }
    for (const field of ["settings.apiKey", "settings.`apiKey`", "settings.api``Key", "`settings`.a`piKey`", "settings", "`settings`"]) {
      expect(await list([{ field, op: ">=", value: "m" }])).toBe(false);
    }
    // Neighbours of a secret stay queryable.
    expect(await list([{ field: "name", op: "==", value: "a" }])).toBe(true);
    expect(await list([{ field: "settings.theme", op: "==", value: "dark" }])).toBe(true);
    expect(await list([{ field: "salaryBand", op: "==", value: 1 }])).toBe(true);
  });

  test("filters whose shape core could read differently are denied", async () => {
    // core reads this as a plain field filter on salary (it is composite only for op and / or).
    expect(await list([{ field: "salary", op: ">=", value: 50000, filters: [] }])).toBe(false);
    expect(await list([{ field: "name", op: "==", value: "a", filters: [] }])).toBe(false);
    expect(await list([{ op: ">=", filters: [{ field: "name", op: "==", value: "a" }] }])).toBe(false);
    expect(await list([{ op: "and", filters: {} }])).toBe(false);
    expect(await list([{ op: "==", value: 1 }])).toBe(false);
    expect(await list([{ field: "a..b", op: "==", value: 1 }])).toBe(false);
    expect(await list([{ op: "and", filters: [{ field: "name", op: "==", value: "a" }] }])).toBe(true);
  });

  test("the blog example's write-only apiKey cannot be queried by any spelling, even next to __name__", async () => {
    const { blogRules } = await import("../../examples/blog-policy");
    const bp = createPolicy({ rules: blogRules, data: { getDoc: async (path) => (path === "users/alice" ? { name: "A", apiKey: "sk-123" } : null) } });
    for (const field of ["apiKey", "`apiKey`", "api``Key", "a`piKey`", "`api\\Key`"]) {
      const spec = { parent: "users", where: [{ field: "__name__", op: "==", value: "alice" }, { field, op: ">=", value: "m" }], orderBy: [] };
      expect(await bp.check(alice, "list", spec)).toBe(false);
    }
    const decoy = { parent: "users", where: [{ field: "__name__", op: "==", value: "alice" }, { field: "apiKey", op: ">=", value: "m", filters: [] }], orderBy: [] };
    expect(await bp.check(alice, "list", decoy as any)).toBe(false);
  });

  test("hidden() or writeOnly() returning an undeclared field fails redact and denies writes", async () => {
    const leaky = createPolicy({
      rules: [{ name: "x", pattern: "x/{id}", read: () => true, update: () => true, hidden: () => ["salary", "bonus"], writeOnly: () => ["tokens.refresh"], secretFields: ["salary", "tokens"] }],
      data: { getDoc: async () => ({ salary: 1, bonus: 2 }) },
    });
    await expect(leaky.redact("x/1", { salary: 1, bonus: 2 }, alice)).rejects.toThrow(/bonus.*secretFields/);
    expect(await leaky.check(alice, "write", "x/1", { op: "update", path: "x/1", data: { a: 1 } })).toBe(false);
    const wo = createPolicy({ rules: [{ name: "y", pattern: "y/{id}", read: () => true, writeOnly: () => ["tokens.refresh", "other.k"], secretFields: ["tokens"] }], data: new MemoryData() });
    await expect(wo.redact("y/1", { tokens: { refresh: "r" } }, alice)).rejects.toThrow(/other\.k/);
    // Covered by a parent map in secretFields: fine.
    const ok = createPolicy({ rules: [{ name: "z", pattern: "z/{id}", read: () => true, writeOnly: () => ["tokens.refresh"], secretFields: ["tokens"] }], data: new MemoryData() });
    expect(await ok.redact("z/1", { tokens: { refresh: "r", n: 1 } } as Record<string, unknown>, alice)).toEqual({ tokens: { n: 1 } });
  });

  test("an invalid secretFields entry is refused at createPolicy", () => {
    expect(() => createPolicy({ rules: [{ name: "b", pattern: "b/{id}", hidden: () => ["s"], secretFields: ["a..b"] }], data: new MemoryData() })).toThrow(/secretFields/);
  });
});

describe("write simulation", () => {
  test("applyWrite resolves transforms and merges", () => {
    const before = { a: 1, m: { x: 1, y: 2 }, arr: [1, 2] };
    expect(applyWrite(before, { op: "update", path: "d/1", data: { "m.x": 5, a: { __fv: "increment", v: 2 } } })).toEqual({ a: 3, m: { x: 5, y: 2 }, arr: [1, 2] });
    expect(applyWrite(before, { op: "set", path: "d/1", data: { m: { z: 1 } }, merge: true })).toEqual({ a: 1, m: { x: 1, y: 2, z: 1 }, arr: [1, 2] });
    expect(applyWrite(before, { op: "set", path: "d/1", data: { arr: { __fv: "arrayUnion", v: [2, 3] } }, merge: ["arr"] })).toEqual({ a: 1, m: { x: 1, y: 2 }, arr: [1, 2, 3] });
    expect(applyWrite(before, { op: "update", path: "d/1", data: { a: { __fv: "delete" } } })).toEqual({ m: { x: 1, y: 2 }, arr: [1, 2] });
    expect(applyWrite(before, { op: "delete", path: "d/1" })).toBeNull();
  });

  test("affectedKeys and splitFieldPath", () => {
    expect([...affectedKeys({ a: 1, b: { c: 1 } }, { a: 1, b: { c: 2 }, d: 1 })].sort()).toEqual(["b", "d"]);
    expect(splitFieldPath("a.`b.c`.d")).toEqual(["a", "b.c", "d"]);
    expect(() => splitFieldPath("a..b")).toThrow();
  });
});

describe("collection-group queries and signed-out writes (opt-in)", () => {
  const cg = (parent: string, collectionId: string, ...where: QuerySpec["where"]): QuerySpec => ({ parent, collectionId, allDescendants: true, where, orderBy: [] });
  const rules: Rule[] = [
    { name: "rooms", pattern: "rooms/{room}", read: () => true, list: () => true },
    {
      name: "guestbook",
      pattern: "guestbook/{id}",
      create: (r, after) => r.v.uid === null ? typeof after.text === "string" : after.by === r.v.uid,
    },
    {
      name: "messages-group",
      pattern: "**", // last: the first matching pattern wins for documents
      secretFields: ["secret"],
      hidden: () => ["secret"],
      listGroup: (r) =>
        r.spec.collectionId === "messages" && r.spec.where.some((f) => "field" in f && f.field === "author" && f.op === "==" && f.value === r.v.uid),
    },
  ];

  test("a collection-group list is allowed only by a listGroup hook that proves it", async () => {
    const p = createPolicy({ rules, data: new MemoryData() });
    expect(await p.check(alice, "list", cg("", "messages", { field: "author", op: "==", value: "alice" }))).toBe(true);
    expect(await p.check(alice, "list", cg("rooms/r1", "messages", { field: "author", op: "==", value: "alice" }))).toBe(true);
    expect(await p.check(alice, "list", cg("", "messages"))).toBe(false);
    expect(await p.check(alice, "list", cg("", "messages", { field: "author", op: "==", value: "bob" }))).toBe(false);
    expect(await p.check(alice, "list", cg("", "rooms"))).toBe(false); // the rooms rule has list, not listGroup
    expect(await p.check(alice, "list", cg("rooms", "messages", { field: "author", op: "==", value: "alice" }))).toBe(false); // odd parent
    // Secret fields stay unqueryable through the group as well.
    expect(await p.check(alice, "list", { ...cg("", "messages", { field: "author", op: "==", value: "alice" }), orderBy: [{ field: "secret", dir: "asc" }] })).toBe(false);
  });

  test("without listGroup hooks every collection-group query is denied", async () => {
    const p = createPolicy({ rules: [{ name: "all", pattern: "**", list: () => true, read: () => true }], data: new MemoryData() });
    expect(await p.check(alice, "list", cg("", "anything"))).toBe(false);
  });

  test("signed-out writes need allowAnonymousWrites, then the rule decides", async () => {
    const strict = createPolicy({ rules, data: new MemoryData() });
    expect(await strict.check(anon, "write", "guestbook/g1", { op: "create", path: "guestbook/g1", data: { text: "hi" } })).toBe(false);
    const open = createPolicy({ rules, data: new MemoryData(), allowAnonymousWrites: true });
    expect(await open.check(anon, "write", "guestbook/g1", { op: "create", path: "guestbook/g1", data: { text: "hi" } })).toBe(true);
    expect(await open.check(anon, "write", "guestbook/g1", { op: "create", path: "guestbook/g1", data: { text: 1 } })).toBe(false);
    expect(await open.checkWrites(anon, [{ op: "create", path: "guestbook/g2", data: { text: "x" } }])).toBe(true);
    expect(await open.check(alice, "write", "guestbook/g3", { op: "create", path: "guestbook/g3", data: { by: "alice" } })).toBe(true);
  });
});
