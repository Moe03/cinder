// The @firebase/rules-unit-testing-shaped helper.
import { afterAll, describe, expect, test } from "bun:test";
import { assertFails, assertSucceeds, increment, initializeTestEnvironment, serverTimestamp } from "../testing";

const env = await initializeTestEnvironment({
  projectId: "demo-unit",
  firestore: {
    rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{uid} {
      allow read: if request.auth != null;
      allow write: if request.auth.uid == uid && request.resource.data.createdAt == request.time;
    }
    match /posts/{id} {
      allow read: if resource.data.public == true || request.auth.token.admin == true;
      allow update: if request.resource.data.likes == resource.data.likes + 1;
    }
    match /{path=**}/notes/{n} { allow list: if resource.data.owner == request.auth.uid; }
  }
}`,
  },
  storage: {
    rules: `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /avatars/{uid} {
      allow read;
      allow create: if request.auth.uid == uid && request.resource.size < 100 && request.resource.contentType == 'image/png';
      allow delete: if firestore.get(/databases/(default)/documents/users/$(request.auth.uid)).data.admin == true;
    }
  }
}`,
  },
});
afterAll(() => env.cleanup());

describe("firestore", () => {
  test("seeding with rules disabled, then reads", async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc("posts/p1").set({ public: true, likes: 0 });
      await ctx.firestore().doc("posts/p2").set({ public: false, likes: 0 });
      await ctx.firestore().doc("users/root").set({ admin: true });
      await ctx.firestore().doc("a/b/notes/n1").set({ owner: "alice" });
    });
    const alice = env.authenticatedContext("alice").firestore();
    const admin = env.authenticatedContext("root", { admin: true }).firestore();
    const nobody = env.unauthenticatedContext().firestore();
    expect((await assertSucceeds(alice.doc("posts/p1").get())).data()).toEqual({ public: true, likes: 0 });
    await assertFails(alice.doc("posts/p2").get());
    await assertSucceeds(admin.doc("posts/p2").get());
    await assertFails(nobody.doc("users/root").get());
    const q = await assertSucceeds(alice.collection("posts").where("public", "==", true).get());
    expect(q.docs.map((d) => d.id)).toEqual(["p1"]);
    await assertFails(alice.collection("posts").get());
    expect((await assertSucceeds(alice.collectionGroup("notes").where("owner", "==", "alice").get())).size).toBe(1);
    await assertFails(alice.collectionGroup("notes").get());
  });

  test("writes with field values", async () => {
    const alice = env.authenticatedContext("alice").firestore();
    await assertSucceeds(alice.doc("users/alice").set({ createdAt: serverTimestamp() }));
    await assertFails(alice.doc("users/bob").set({ createdAt: serverTimestamp() }));
    await assertFails(alice.doc("users/alice").set({ createdAt: { __t: "ts", s: 1, n: 0 } }));
    await assertSucceeds(alice.doc("posts/p1").update({ likes: increment(1) }));
    await assertFails(alice.doc("posts/p1").update({ likes: increment(2) }));
    const batch = alice.batch();
    batch.update(alice.doc("posts/p1"), { likes: 2 });
    await assertSucceeds(batch.commit());
  });

  test("assertFails rejects a success, assertSucceeds rethrows a denial", async () => {
    const alice = env.authenticatedContext("alice").firestore();
    await expect(assertFails(alice.doc("posts/p1").get())).rejects.toThrow("succeeded");
    await expect(assertSucceeds(alice.doc("posts/p2").get())).rejects.toMatchObject({ code: "permission-denied" });
  });
});

describe("storage", () => {
  test("upload, read, delete with firestore.get()", async () => {
    const alice = env.authenticatedContext("alice").storage();
    await assertSucceeds(alice.upload("avatars/alice", 10, { contentType: "image/png" }));
    await assertFails(alice.upload("avatars/bob", 10, { contentType: "image/png" }));
    await assertFails(alice.upload("avatars/alice", 1000, { contentType: "image/png" }));
    expect((await assertSucceeds(env.unauthenticatedContext().storage().getMetadata("avatars/alice"))).contentType).toBe("image/png");
    await assertFails(alice.delete("avatars/alice"));
    await assertSucceeds(env.authenticatedContext("root").storage().delete("avatars/alice"));
  });
});

test("bad rules fail like a deploy", async () => {
  await expect(initializeTestEnvironment({ firestore: { rules: "rules_version = '2'; service cloud.firestore { match /a/{b} { allow read: if ; } }" } })).rejects.toThrow();
});
