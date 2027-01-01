// A typical team's Firestore rules tests, written against the published @firebase/rules-unit-testing the way its
// documentation shows. The runner runs this file unchanged against Google's emulators and against Cinder; every
// expectation here holds on the emulator (that run is the reference).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import firebase from "firebase/compat/app";
import "firebase/compat/firestore";

let env: RulesTestEnvironment;
const ts = () => firebase.firestore.FieldValue.serverTimestamp();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-foo",
    firestore: { rules: readFileSync(join(__dirname, "..", "firestore.rules"), "utf8") },
  });
});
afterAll(async () => {
  await env?.cleanup();
});
beforeEach(async () => {
  await env.clearFirestore();
});

const alice = () => env.authenticatedContext("alice").firestore();
const bob = () => env.authenticatedContext("bob").firestore();
const admin = () => env.authenticatedContext("root", { admin: true }).firestore();
const anon = () => env.unauthenticatedContext().firestore();
const seed = (fn: (db: firebase.firestore.Firestore) => Promise<unknown>) => env.withSecurityRulesDisabled(async (c) => void (await fn(c.firestore())));

describe("users: owner-only profiles with a schema", () => {
  test("a user creates their own profile with a server timestamp", async () => {
    await assertSucceeds(alice().doc("users/alice").set({ name: "Alice", email: "a@example.com", createdAt: ts() }));
  });
  test("a client timestamp is refused (createdAt must equal request.time)", async () => {
    await assertFails(alice().doc("users/alice").set({ name: "Alice", createdAt: new Date(0) }));
  });
  test("unknown fields are refused", async () => {
    await assertFails(alice().doc("users/alice").set({ name: "Alice", createdAt: ts(), role: "admin" }));
  });
  test("a name over 40 characters is refused", async () => {
    await assertFails(alice().doc("users/alice").set({ name: "x".repeat(41), createdAt: ts() }));
  });
  test("nobody creates someone else's profile", async () => {
    await assertFails(bob().doc("users/alice").set({ name: "Bob", createdAt: ts() }));
    await assertFails(anon().doc("users/alice").set({ name: "Anon", createdAt: ts() }));
  });
  test("the owner and admins read it, others do not", async () => {
    await seed((db) => db.doc("users/alice").set({ name: "Alice" }));
    await assertSucceeds(alice().doc("users/alice").get());
    await assertSucceeds(admin().doc("users/alice").get());
    await assertFails(bob().doc("users/alice").get());
    await assertFails(anon().doc("users/alice").get());
  });
  test("updates may only touch name", async () => {
    await seed((db) => db.doc("users/alice").set({ name: "Alice", email: "a@example.com" }));
    await assertSucceeds(alice().doc("users/alice").update({ name: "Al" }));
    await assertFails(alice().doc("users/alice").update({ email: "b@example.com" }));
  });
  test("only admins delete", async () => {
    await seed((db) => db.doc("users/alice").set({ name: "Alice" }));
    await assertFails(alice().doc("users/alice").delete());
    await assertSucceeds(admin().doc("users/alice").delete());
  });
});

describe("posts: published or own, list rules proven from the query", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await db.doc("posts/p1").set({ author: "alice", title: "Hello", published: true });
      await db.doc("posts/p2").set({ author: "alice", title: "Draft", published: false });
      await db.doc("posts/p3").set({ author: "bob", title: "Bob's", published: true });
    });
  });
  test("anyone reads a published post; only the author reads a draft", async () => {
    await assertSucceeds(anon().doc("posts/p1").get());
    await assertSucceeds(alice().doc("posts/p2").get());
    await assertFails(bob().doc("posts/p2").get());
    await assertFails(anon().doc("posts/p2").get());
  });
  test("a query for published posts with a limit is allowed", async () => {
    const snap = await assertSucceeds(anon().collection("posts").where("published", "==", true).limit(10).get());
    expect(snap.docs.map((d) => d.id).sort()).toEqual(["p1", "p3"]);
  });
  test("a query without the published filter is refused", async () => {
    await assertFails(anon().collection("posts").limit(10).get());
  });
  test("a query without a limit is refused (request.query.limit)", async () => {
    await assertFails(anon().collection("posts").where("published", "==", true).get());
  });
  test("a query over 20 results is refused", async () => {
    await assertFails(anon().collection("posts").where("published", "==", true).limit(21).get());
  });
  test("the author's own drafts are listable by author filter", async () => {
    await assertSucceeds(alice().collection("posts").where("author", "==", "alice").limit(5).get());
    await assertFails(bob().collection("posts").where("author", "==", "alice").limit(5).get());
  });
  test("create needs the author to be the caller and a title", async () => {
    await assertSucceeds(alice().collection("posts").add({ author: "alice", title: "New", published: false }));
    await assertFails(alice().collection("posts").add({ author: "bob", title: "Spoof" }));
    await assertFails(alice().collection("posts").add({ author: "alice", title: "" }));
    await assertFails(anon().collection("posts").add({ author: "alice", title: "x" }));
  });
  test("the author updates but cannot hand the post over", async () => {
    await assertSucceeds(alice().doc("posts/p1").update({ title: "Hello again" }));
    await assertFails(alice().doc("posts/p1").update({ author: "bob" }));
    await assertFails(bob().doc("posts/p1").update({ title: "Hijack" }));
  });
  test("comments need a published parent post (get())", async () => {
    await assertSucceeds(bob().doc("posts/p1/comments/c1").set({ by: "bob", text: "nice" }));
    await assertFails(bob().doc("posts/p2/comments/c1").set({ by: "bob", text: "early" }));
    await assertFails(bob().doc("posts/p1/comments/c2").set({ by: "alice", text: "spoof" }));
  });
  test("a listener on published posts receives data", async () => {
    const db = anon();
    const ids = await new Promise<string[]>((resolve, reject) => {
      const off = db
        .collection("posts")
        .where("published", "==", true)
        .limit(5)
        .onSnapshot(
          (s) => {
            off();
            resolve(s.docs.map((d) => d.id).sort());
          },
          (e) => reject(e)
        );
    });
    expect(ids).toEqual(["p1", "p3"]);
  });
  test("a listener the rules refuse fails with permission-denied", async () => {
    const db = anon();
    const code = await new Promise<string>((resolve) => {
      db.collection("posts").limit(5).onSnapshot(
        () => resolve("snapshot"),
        (e) => resolve((e as any).code)
      );
    });
    expect(code).toBe("permission-denied");
  });
});

describe("teams: membership through exists()", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await db.doc("teams/t1").set({ name: "Team 1" });
      await db.doc("teams/t1/members/alice").set({ role: "owner" });
      await db.doc("teams/t1/docs/d1").set({ body: "secret" });
    });
  });
  test("members read and write team docs", async () => {
    await assertSucceeds(alice().doc("teams/t1/docs/d1").get());
    await assertSucceeds(alice().doc("teams/t1/docs/d2").set({ body: "new" }));
    await assertSucceeds(alice().doc("teams/t1").get());
  });
  test("non-members do not", async () => {
    await assertFails(bob().doc("teams/t1/docs/d1").get());
    await assertFails(bob().doc("teams/t1/docs/d2").set({ body: "x" }));
    await assertFails(anon().doc("teams/t1").get());
  });
});

describe("batches: getAfter() and existsAfter() see the whole batch", () => {
  beforeEach(async () => {
    await seed((db) => db.doc("counters/c1").set({ n: 1 }));
  });
  test("an increment with its log entry in one batch is allowed", async () => {
    const db = alice();
    const b = db.batch();
    b.update(db.doc("counters/c1"), { n: 2 });
    b.set(db.doc("counterLog/alice"), { last: "c1" });
    await assertSucceeds(b.commit());
  });
  test("the increment alone is refused", async () => {
    await assertFails(alice().doc("counters/c1").update({ n: 2 }));
  });
  test("a wrong increment is refused even with the log entry", async () => {
    const db = alice();
    const b = db.batch();
    b.update(db.doc("counters/c1"), { n: 5 });
    b.set(db.doc("counterLog/alice"), { last: "c1" });
    await assertFails(b.commit());
  });
  test("a transaction that reads then increments is allowed", async () => {
    const db = alice();
    await assertSucceeds(
      db.runTransaction(async (tx) => {
        const s = await tx.get(db.doc("counters/c1"));
        tx.update(db.doc("counters/c1"), { n: (s.data()!.n as number) + 1 });
        tx.set(db.doc("counterLog/alice"), { last: "c1" });
      })
    );
  });
});

describe("collection groups and recursive wildcards", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await db.doc("posts/p1/tags/a").set({ v: 1 });
      await db.doc("teams/t1/tags/b").set({ v: 2 });
    });
  });
  test("a signed-in user queries every tags collection", async () => {
    const s = await assertSucceeds(alice().collectionGroup("tags").get());
    expect(s.size).toBe(2);
  });
  test("signed out, the collection group query is refused", async () => {
    await assertFails(anon().collectionGroup("tags").get());
  });
  test("admin/** is admin-only at any depth", async () => {
    await assertSucceeds(admin().doc("admin/a/b/c").set({ x: 1 }));
    await assertFails(alice().doc("admin/a/b/c").get());
  });
});

describe("the test environment itself", () => {
  test("withSecurityRulesDisabled writes what the rules forbid", async () => {
    await assertSucceeds(env.withSecurityRulesDisabled((c) => c.firestore().doc("admin/x").set({ y: 1 })));
  });
  test("clearFirestore removes every document", async () => {
    await seed((db) => db.doc("posts/p9").set({ author: "alice", title: "t", published: true }));
    await env.clearFirestore();
    let exists = true;
    await env.withSecurityRulesDisabled(async (c) => {
      exists = (await c.firestore().doc("posts/p9").get()).exists;
    });
    expect(exists).toBe(false);
  });
  test("a document nobody may read does not exist either way", async () => {
    await assertFails(anon().doc("nomatch/x").get());
  });
});
