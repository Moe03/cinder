// createRulesPolicy (the exact engine) and compileFirestorePolicyRules (contract B, through @cinderdb/policy).
import { describe, expect, test } from "bun:test";
import { createPolicy } from "@cinderdb/policy";
import { compileFirestorePolicyRules, createRulesPolicy } from "../firestore";
import { anon, memory, user } from "./helpers";

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isMember(roomId) {
      return request.auth.uid in get(/databases/$(database)/documents/rooms/$(roomId)).data.members;
    }
    match /posts/{postId} {
      allow get: if resource.data.published == true || resource.data.owner == request.auth.uid;
      allow list: if resource.data.owner == request.auth.uid || resource.data.published == true;
      allow create: if request.resource.data.owner == request.auth.uid
        && request.resource.data.keys().hasOnly(['owner', 'title', 'published', 'at'])
        && request.resource.data.at == request.time;
      allow update: if resource.data.owner == request.auth.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['title', 'published']);
      allow delete: if resource.data.owner == request.auth.uid;
    }
    match /rooms/{roomId} {
      allow read: if request.auth.uid in resource.data.members;
      match /messages/{m} {
        allow read: if isMember(roomId);
        allow create: if isMember(roomId) && request.resource.data.from == request.auth.uid;
      }
    }
    match /{path=**}/messages/{m} {
      allow list: if resource.data.to == request.auth.uid;
    }
    match /guestbook/{id} {
      allow create: if request.auth == null && request.resource.data.text is string;
    }
    match /counters/{id} {
      allow update: if request.resource.data.n == resource.data.n + 1
        && getAfter(/databases/$(database)/documents/log/$(id)).data.n == request.resource.data.n;
    }
    match /log/{id} {
      allow write: if existsAfter(/databases/$(database)/documents/counters/$(id));
    }
  }
}`;

const seed = {
  "posts/p1": { owner: "alice", published: false, title: "draft" },
  "posts/p2": { owner: "bob", published: true, title: "hello" },
  "rooms/r1": { members: ["alice"] },
  "rooms/r1/messages/m1": { from: "alice", to: "bob" },
  "counters/c": { n: 1 },
};

const engines = {
  rules: () => createRulesPolicy(RULES, { data: memory(seed).data }),
  policy: () => createPolicy({ rules: compileFirestorePolicyRules(RULES), data: memory(seed).data, allowAnonymousWrites: true }),
};

for (const [name, make] of Object.entries(engines)) {
  describe(`${name}: reads`, () => {
    test("get: owner, published, stranger, missing", async () => {
      const p = make();
      expect(await p.check(user("alice"), "read", "posts/p1")).toBe(true);
      expect(await p.check(user("carol"), "read", "posts/p2")).toBe(true);
      expect(await p.check(user("carol"), "read", "posts/p1")).toBe(false);
      expect(await p.check(user("carol"), "read", "posts/none")).toBe(false);
    });

    test("list: proven by the query's constraints, not by the results", async () => {
      const p = make();
      const q = (where: unknown[]) => ({ parent: "posts", where, orderBy: [] }) as never;
      expect(await p.check(user("alice"), "list", q([{ field: "owner", op: "==", value: "alice" }]))).toBe(true);
      expect(await p.check(user("alice"), "list", q([{ field: "published", op: "==", value: true }]))).toBe(true);
      expect(await p.check(user("alice"), "list", q([]))).toBe(false);
      expect(await p.check(user("alice"), "list", q([{ field: "owner", op: "==", value: "bob" }]))).toBe(false);
      expect(await p.check(user("alice"), "list", q([{ op: "or", filters: [{ field: "owner", op: "==", value: "alice" }, { field: "published", op: "==", value: true }] }]))).toBe(true);
      expect(await p.check(user("alice"), "list", q([{ field: "owner", op: "in", value: ["alice", "bob"] }]))).toBe(false);
    });

    test("get() of another document", async () => {
      const p = make();
      expect(await p.check(user("alice"), "read", "rooms/r1/messages/m1")).toBe(true);
      expect(await p.check(user("bob"), "read", "rooms/r1/messages/m1")).toBe(false);
    });

    test("collection group: {path=**} rules see the query", async () => {
      const p = make();
      const cg = (where: unknown[]) => ({ parent: "", collectionId: "messages", allDescendants: true, where, orderBy: [] }) as never;
      expect(await p.check(user("bob"), "list", cg([{ field: "to", op: "==", value: "bob" }]))).toBe(true);
      expect(await p.check(user("bob"), "list", cg([]))).toBe(false);
    });
  });

  describe(`${name}: writes`, () => {
    test("create: owner, keys and serverTimestamp() == request.time", async () => {
      const p = make();
      const ok = { owner: "alice", title: "t", published: false, at: { __fv: "serverTimestamp" } };
      expect(await p.checkWrites!(user("alice"), [{ op: "set", path: "posts/p3", data: ok }])).toBe(true);
      expect(await p.checkWrites!(user("alice"), [{ op: "set", path: "posts/p3", data: { ...ok, extra: 1 } }])).toBe(false);
      expect(await p.checkWrites!(user("alice"), [{ op: "set", path: "posts/p3", data: { ...ok, at: { __t: "ts", s: 1, n: 0 } } }])).toBe(false);
      expect(await p.checkWrites!(user("alice"), [{ op: "set", path: "posts/p3", data: { ...ok, owner: "bob" } }])).toBe(false);
    });

    test("update: diff().affectedKeys()", async () => {
      const p = make();
      expect(await p.checkWrites!(user("alice"), [{ op: "update", path: "posts/p1", data: { title: "x" } }])).toBe(true);
      expect(await p.checkWrites!(user("alice"), [{ op: "update", path: "posts/p1", data: { owner: "bob" } }])).toBe(false);
      expect(await p.checkWrites!(user("bob"), [{ op: "update", path: "posts/p1", data: { title: "x" } }])).toBe(false);
    });

    test("signed-out writes are decided by the rules", async () => {
      const p = make();
      expect(await p.checkWrites!(anon, [{ op: "set", path: "guestbook/g", data: { text: "hi" } }])).toBe(true);
      expect(await p.checkWrites!(anon, [{ op: "set", path: "guestbook/g", data: { text: 1 } }])).toBe(false);
      expect(await p.checkWrites!(user("alice"), [{ op: "set", path: "guestbook/g", data: { text: "hi" } }])).toBe(false);
    });
  });
}

describe("rules engine only: batches", () => {
  test("getAfter() and existsAfter() see the other writes of the batch", async () => {
    const p = engines.rules();
    const bump = [
      { op: "update" as const, path: "counters/c", data: { n: 2 } },
      { op: "set" as const, path: "log/c", data: { n: 2 } },
    ];
    expect(await p.checkWrites(user("alice"), bump)).toBe(true);
    expect(await p.checkWrites(user("alice"), [bump[0]])).toBe(false);
    expect(await p.checkWrites(user("alice"), [bump[0], { op: "set", path: "log/c", data: { n: 3 } }])).toBe(false);
    expect(await p.checkWrites(user("alice"), [{ op: "update", path: "counters/c", data: { n: { __fv: "increment", v: 1 } } }, bump[1]])).toBe(true);
  });

  test("delete of a missing document runs the delete rule with resource == null", async () => {
    const p = createRulesPolicy(`rules_version = '2';
service cloud.firestore { match /databases/{database}/documents { match /x/{id} { allow delete: if resource == null; } } }`, { data: memory().data });
    expect(await p.checkWrites(user("a"), [{ op: "delete", path: "x/none" }])).toBe(true);
  });

  test("onDecision reports the trace", async () => {
    const seen: string[] = [];
    const p = createRulesPolicy(RULES, { data: memory(seed).data, onDecision: (d) => seen.push(`${d.method} ${d.path} ${d.decision.allowed}`) });
    await p.check(user("alice"), "read", "posts/p1");
    expect(seen).toEqual(["get posts/p1 true"]);
  });
});
