// Realistic rules files, part 1: chat, blog, profiles, social.

import type { RulesSuite } from "../../oracle/harness";
import { allow, anon, arrayUnion, del, deleteField, deny, get, group, increment, list, serverTimestamp, set, ts, update, user, verified, where, write, CROSS_DOC, or } from "../dsl";

const alice = user("alice");
const bob = user("bob");
const carol = user("carol");

/** Friendly Chat (the Firebase codelab): public messages, sender-only writes, size limits. */
export const friendlyChat: RulesSuite = {
  name: "friendlychat",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /messages/{messageId} {
      allow read;
      allow create: if signedInAndOwner() && isValidMessage();
      allow update: if signedInAndOwner() && isValidMessage() && resource.data.name == request.resource.data.name;
      allow delete: if request.auth != null && resource.data.uid == request.auth.uid;

      function signedInAndOwner() {
        return request.auth != null && request.resource.data.uid == request.auth.uid;
      }
      function isValidMessage() {
        return request.resource.data.name is string
          && request.resource.data.text is string
          && request.resource.data.text.size() > 0
          && request.resource.data.text.size() <= 300
          && request.resource.data.keys().hasOnly(['name', 'text', 'uid', 'profilePicUrl', 'timestamp', 'imageUrl']);
      }
    }
    match /fcmTokens/{token} {
      allow read: if false;
      allow write: if request.auth != null && request.resource.data.uid == request.auth.uid;
    }
  }
}`,
  seed: {
    "messages/m1": { name: "Alice", text: "hi", uid: "alice", timestamp: ts(1700000000) },
    "messages/m2": { name: "Bob", text: "yo", uid: "bob", timestamp: ts(1700000100) },
  },
  cases: [
    get("anyone reads a message", anon, "messages/m1", allow),
    list("anyone lists messages", anon, "messages", [], { orderBy: [{ field: "timestamp", dir: "desc" }], limit: 12 }, allow),
    write("post a message", alice, [set("messages/m3", { name: "Alice", text: "hello", uid: "alice", timestamp: serverTimestamp })], allow),
    write("post as someone else", alice, [set("messages/m3", { name: "Alice", text: "hello", uid: "bob" })], deny),
    write("post anonymously", anon, [set("messages/m3", { name: "x", text: "hello", uid: "alice" })], deny),
    write("empty text", alice, [set("messages/m3", { name: "Alice", text: "", uid: "alice" })], deny),
    write("text too long", alice, [set("messages/m3", { name: "Alice", text: "x".repeat(301), uid: "alice" })], deny),
    write("text at the limit", alice, [set("messages/m3", { name: "Alice", text: "x".repeat(300), uid: "alice" })], allow),
    write("extra field", alice, [set("messages/m3", { name: "Alice", text: "a", uid: "alice", admin: true })], deny),
    write("text is a number", alice, [set("messages/m3", { name: "Alice", text: 5, uid: "alice" })], deny),
    write("edit own message", alice, [update("messages/m1", { text: "edited" })], allow),
    write("edit and rename", alice, [update("messages/m1", { name: "Mallory" })], deny),
    write("edit someone else's", bob, [update("messages/m1", { text: "edited" })], deny),
    write("delete own", alice, [del("messages/m1")], allow),
    write("delete someone else's", bob, [del("messages/m1")], deny),
    get("read a token", alice, "fcmTokens/t1", deny),
    write("store own token", alice, [set("fcmTokens/t1", { uid: "alice" })], allow),
    write("store token for bob", alice, [set("fcmTokens/t1", { uid: "bob" })], deny),
  ],
};

/** Chat rooms with member lists; messages readable by members only (get() of the parent room). */
export const chatRooms: RulesSuite = {
  name: "chat-rooms",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function room(roomId) { return get(/databases/$(database)/documents/rooms/$(roomId)).data; }
    function isMember(roomId) { return request.auth.uid in room(roomId).members; }

    match /rooms/{roomId} {
      allow get: if request.auth != null && request.auth.uid in resource.data.members;
      allow list: if request.auth != null && request.auth.uid in resource.data.members;
      allow create: if request.auth != null
        && request.resource.data.owner == request.auth.uid
        && request.auth.uid in request.resource.data.members
        && request.resource.data.members.size() <= 50;
      allow update: if request.auth.uid == resource.data.owner
        && request.resource.data.owner == resource.data.owner;
      allow delete: if request.auth.uid == resource.data.owner;

      match /messages/{messageId} {
        allow read: if isMember(roomId);
        allow create: if isMember(roomId)
          && request.resource.data.from == request.auth.uid
          && request.resource.data.sentAt == request.time;
        allow update, delete: if false;
      }
    }
  }
}`,
  seed: {
    "rooms/r1": { owner: "alice", members: ["alice", "bob"], title: "Team" },
    "rooms/r2": { owner: "carol", members: ["carol"], title: "Private" },
    "rooms/r1/messages/a": { from: "alice", text: "hi", sentAt: ts(1700000000) },
  },
  cases: [
    get("member reads the room", bob, "rooms/r1", allow),
    get("outsider reads the room", carol, "rooms/r1", deny),
    get("anonymous reads the room", anon, "rooms/r1", deny),
    list("rooms I am in", bob, "rooms", [where("members", "array-contains", "bob")], {}, allow),
    list("rooms of someone else", bob, "rooms", [where("members", "array-contains", "carol")], {}, deny),
    list("all rooms", bob, "rooms", [], {}, deny),
    get("member reads a message", bob, "rooms/r1/messages/a", allow),
    get("outsider reads a message", carol, "rooms/r1/messages/a", deny),
    list("member lists messages", bob, "rooms/r1/messages", [], { limit: 50 }, allow),
    list("outsider lists messages", carol, "rooms/r1/messages", [], {}, deny),
    list("messages of a missing room", bob, "rooms/nope/messages", [], {}, deny),
    write("member sends", bob, [set("rooms/r1/messages/b", { from: "bob", text: "yo", sentAt: serverTimestamp })], allow),
    write("member sends with a client time", bob, [set("rooms/r1/messages/b", { from: "bob", text: "yo", sentAt: ts(1700000000) })], deny),
    write("member sends as alice", bob, [set("rooms/r1/messages/b", { from: "alice", sentAt: serverTimestamp })], deny),
    write("outsider sends", carol, [set("rooms/r1/messages/b", { from: "carol", sentAt: serverTimestamp })], deny),
    write("edit a message", alice, [update("rooms/r1/messages/a", { text: "x" })], deny),
    write("create a room", carol, [set("rooms/r3", { owner: "carol", members: ["carol", "alice"], title: "New" })], allow),
    write("create a room I am not in", carol, [set("rooms/r3", { owner: "carol", members: ["alice"] })], deny),
    write("create a room for alice", carol, [set("rooms/r3", { owner: "alice", members: ["carol"] })], deny),
    write("owner adds a member", alice, [update("rooms/r1", { members: arrayUnion("carol") })], allow),
    write("member adds a member", bob, [update("rooms/r1", { members: arrayUnion("carol") })], deny),
    write("owner gives the room away", alice, [update("rooms/r1", { owner: "bob" })], deny),
    write("owner deletes the room", alice, [del("rooms/r1")], allow),
    write("member deletes the room", bob, [del("rooms/r1")], deny),
  ],
};

/** A blog: published posts are public, drafts only for their author, admins (custom claim) can do anything. */
export const blog: RulesSuite = {
  name: "blog",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isAdmin() { return request.auth != null && request.auth.token.admin == true; }
    function isAuthor() { return request.auth != null && resource.data.authorId == request.auth.uid; }

    match /posts/{postId} {
      allow read: if resource.data.published == true || isAuthor() || isAdmin();
      allow create: if request.auth != null
        && request.resource.data.authorId == request.auth.uid
        && request.resource.data.published == false
        && request.resource.data.title is string
        && request.resource.data.title.size() >= 3;
      allow update: if (isAuthor() && request.resource.data.authorId == resource.data.authorId) || isAdmin();
      allow delete: if isAuthor() || isAdmin();

      match /comments/{commentId} {
        allow read: if get(/databases/$(database)/documents/posts/$(postId)).data.published == true;
        allow create: if request.auth != null
          && request.auth.token.email_verified == true
          && request.resource.data.uid == request.auth.uid
          && request.resource.data.body.size() < 1000;
        allow delete: if request.auth.uid == resource.data.uid || isAdmin();
      }
    }
  }
}`,
  seed: {
    "posts/p1": { authorId: "alice", published: true, title: "Hello" },
    "posts/p2": { authorId: "alice", published: false, title: "Draft" },
    "posts/p1/comments/c1": { uid: "bob", body: "nice" },
    "posts/p2/comments/c2": { uid: "bob", body: "early" },
  },
  cases: [
    get("published post, anonymous", anon, "posts/p1", allow),
    get("draft, anonymous", anon, "posts/p2", deny),
    get("draft, author", alice, "posts/p2", allow),
    get("draft, other user", bob, "posts/p2", deny),
    get("draft, admin", user("root", { admin: true }), "posts/p2", allow),
    list("published posts", anon, "posts", [where("published", "==", true)], {}, allow),
    list("all posts, anonymous", anon, "posts", [], {}, deny),
    list("my posts", alice, "posts", [where("authorId", "==", "alice")], {}, allow),
    list("bob lists alice's posts", bob, "posts", [where("authorId", "==", "alice")], {}, deny),
    list("bob lists alice's published posts", bob, "posts", [where("authorId", "==", "alice"), where("published", "==", true)], {}, allow),
    list("admin lists everything", user("root", { admin: true }), "posts", [], {}, allow),
    list("published or mine", alice, "posts", [or(where("published", "==", true), where("authorId", "==", "alice"))], {}, allow),
    write("create a draft", alice, [set("posts/p3", { authorId: "alice", published: false, title: "New one" })], allow),
    write("create published", alice, [set("posts/p3", { authorId: "alice", published: true, title: "New one" })], deny),
    write("short title", alice, [set("posts/p3", { authorId: "alice", published: false, title: "No" })], deny),
    write("author publishes", alice, [update("posts/p2", { published: true })], allow),
    write("author changes author", alice, [update("posts/p2", { authorId: "bob" })], deny),
    write("other user publishes", bob, [update("posts/p2", { published: true })], deny),
    write("admin reassigns", user("root", { admin: true }), [update("posts/p2", { authorId: "bob" })], allow),
    get("comment on a published post", anon, "posts/p1/comments/c1", allow),
    get("comment on a draft", anon, "posts/p2/comments/c2", deny),
    list("comments on a published post", anon, "posts/p1/comments", [], {}, allow),
    write("verified user comments", verified("bob", "bob@example.com"), [set("posts/p1/comments/c3", { uid: "bob", body: "hi" })], allow),
    write("unverified user comments", user("bob", { email: "bob@example.com", email_verified: false }), [set("posts/p1/comments/c3", { uid: "bob", body: "hi" })], deny),
    write("comment too long", verified("bob", "bob@example.com"), [set("posts/p1/comments/c3", { uid: "bob", body: "x".repeat(1000) })], deny),
    write("delete own comment", bob, [del("posts/p1/comments/c1")], allow),
    write("delete someone's comment", carol, [del("posts/p1/comments/c1")], deny),
  ],
};

/** User profiles: public profile, private settings, strict field validation, immutable createdAt. */
export const profiles: RulesSuite = {
  name: "profiles",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isSelf(uid) { return request.auth != null && request.auth.uid == uid; }
    function validProfile(d) {
      return d.keys().hasAll(['displayName', 'createdAt'])
        && d.keys().hasOnly(['displayName', 'bio', 'photoURL', 'createdAt', 'website'])
        && d.displayName is string && d.displayName.size() > 0 && d.displayName.size() <= 40
        && (!('bio' in d) || (d.bio is string && d.bio.size() <= 160))
        && (!('website' in d) || d.website.matches('https://.+'));
    }

    match /users/{uid} {
      allow read: if true;
      allow create: if isSelf(uid) && validProfile(request.resource.data) && request.resource.data.createdAt == request.time;
      allow update: if isSelf(uid) && validProfile(request.resource.data)
        && request.resource.data.createdAt == resource.data.createdAt;
      allow delete: if false;

      match /private/{doc} {
        allow read, write: if isSelf(uid);
      }
    }
  }
}`,
  seed: {
    "users/alice": { displayName: "Alice", createdAt: ts(1700000000), bio: "hi" },
    "users/alice/private/settings": { theme: "dark" },
  },
  cases: [
    get("read a profile", anon, "users/alice", allow),
    list("list profiles", anon, "users", [], {}, allow),
    write("create my profile", bob, [set("users/bob", { displayName: "Bob", createdAt: serverTimestamp })], allow),
    write("create with a client createdAt", bob, [set("users/bob", { displayName: "Bob", createdAt: ts(1700000000) })], deny),
    write("create someone else's profile", bob, [set("users/carol", { displayName: "C", createdAt: serverTimestamp })], deny),
    write("create without a name", bob, [set("users/bob", { createdAt: serverTimestamp })], deny),
    write("name too long", bob, [set("users/bob", { displayName: "x".repeat(41), createdAt: serverTimestamp })], deny),
    write("unknown field", bob, [set("users/bob", { displayName: "Bob", createdAt: serverTimestamp, role: "admin" })], deny),
    write("bio too long", bob, [set("users/bob", { displayName: "Bob", createdAt: serverTimestamp, bio: "b".repeat(161) })], deny),
    write("http website", bob, [set("users/bob", { displayName: "Bob", createdAt: serverTimestamp, website: "http://x.y" })], deny),
    write("https website", bob, [set("users/bob", { displayName: "Bob", createdAt: serverTimestamp, website: "https://x.y" })], allow),
    write("update my bio", alice, [update("users/alice", { bio: "new bio" })], allow),
    write("remove my bio", alice, [update("users/alice", { bio: deleteField })], allow),
    write("change createdAt", alice, [update("users/alice", { createdAt: ts(1) })], deny),
    write("blank name", alice, [update("users/alice", { displayName: "" })], deny),
    write("update someone else", bob, [update("users/alice", { bio: "hacked" })], deny),
    write("delete my profile", alice, [del("users/alice")], deny),
    get("read my settings", alice, "users/alice/private/settings", allow),
    get("read alice's settings", bob, "users/alice/private/settings", deny),
    list("list my private docs", alice, "users/alice/private", [], {}, allow),
    write("write my settings", alice, [set("users/alice/private/settings", { theme: "light" })], allow),
    write("write alice's settings", bob, [set("users/alice/private/settings", { theme: "light" })], deny),
  ],
};

/** Likes and follows with composite ids, counters kept in step with getAfter(). */
export const likes: RulesSuite = {
  name: "likes-follows",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function post(id) { return /databases/$(database)/documents/posts/$(id); }

    match /posts/{postId} {
      allow read: if true;
      // Only the like counter may change, and only together with a like doc.
      allow update: if request.resource.data.diff(resource.data).affectedKeys().hasOnly(['likes'])
        && (
          (request.resource.data.likes == resource.data.likes + 1
            && existsAfter(/databases/$(database)/documents/likes/$(postId + '_' + request.auth.uid))
            && !exists(/databases/$(database)/documents/likes/$(postId + '_' + request.auth.uid)))
          ||
          (request.resource.data.likes == resource.data.likes - 1
            && !existsAfter(/databases/$(database)/documents/likes/$(postId + '_' + request.auth.uid))
            && exists(/databases/$(database)/documents/likes/$(postId + '_' + request.auth.uid)))
        );
    }
    match /likes/{likeId} {
      allow read: if true;
      allow create: if likeId == request.resource.data.postId + '_' + request.auth.uid
        && request.resource.data.uid == request.auth.uid
        && getAfter(post(request.resource.data.postId)).data.likes == get(post(request.resource.data.postId)).data.likes + 1;
      allow delete: if resource.data.uid == request.auth.uid
        && getAfter(post(resource.data.postId)).data.likes == get(post(resource.data.postId)).data.likes - 1;
    }
    match /users/{uid}/following/{other} {
      allow read: if true;
      allow create: if request.auth.uid == uid && other != uid
        && exists(/databases/$(database)/documents/users/$(other));
      allow delete: if request.auth.uid == uid;
    }
    match /users/{uid} { allow read: if true; }
  }
}`,
  seed: {
    "posts/p1": { likes: 1, title: "x" },
    "likes/p1_bob": { postId: "p1", uid: "bob" },
    "users/alice": { name: "Alice" },
    "users/bob": { name: "Bob" },
    "users/bob/following/alice": { at: ts(1700000000) },
  },
  cases: [
    write("like with the counter", alice, [set("likes/p1_alice", { postId: "p1", uid: "alice" }), update("posts/p1", { likes: increment(1) })], { expect: "allow", policy: CROSS_DOC }),
    write("like without the counter", alice, [set("likes/p1_alice", { postId: "p1", uid: "alice" })], deny),
    write("counter without the like", alice, [update("posts/p1", { likes: increment(1) })], deny),
    write("like twice the counter", alice, [set("likes/p1_alice", { postId: "p1", uid: "alice" }), update("posts/p1", { likes: increment(2) })], deny),
    write("like for someone else", alice, [set("likes/p1_carol", { postId: "p1", uid: "carol" }), update("posts/p1", { likes: increment(1) })], deny),
    write("like with a wrong id", alice, [set("likes/whatever", { postId: "p1", uid: "alice" }), update("posts/p1", { likes: increment(1) })], deny),
    write("unlike with the counter", bob, [del("likes/p1_bob"), update("posts/p1", { likes: increment(-1) })], { expect: "allow", policy: CROSS_DOC }),
    write("unlike without the counter", bob, [del("likes/p1_bob")], deny),
    write("unlike someone else's like", alice, [del("likes/p1_bob"), update("posts/p1", { likes: increment(-1) })], deny),
    write("change the title with the counter", alice, [set("likes/p1_alice", { postId: "p1", uid: "alice" }), update("posts/p1", { likes: increment(1), title: "y" })], deny),
    write("follow alice", bob, [set("users/carol/following/alice", { at: serverTimestamp })], deny),
    write("carol follows alice", carol, [set("users/carol/following/alice", { at: serverTimestamp })], allow),
    write("follow myself", carol, [set("users/carol/following/carol", { at: serverTimestamp })], deny),
    write("follow a missing user", carol, [set("users/carol/following/ghost", { at: serverTimestamp })], deny),
    write("unfollow", bob, [del("users/bob/following/alice")], allow),
    write("unfollow for someone else", alice, [del("users/bob/following/alice")], deny),
    list("who bob follows", anon, "users/bob/following", [], {}, allow),
    group("everyone's follows", anon, "following", [], {}, deny),
  ],
};

/** Collection-group reads of reviews published under any product; ownership checked with the recursive path. */
export const reviews: RulesSuite = {
  name: "reviews-group",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /products/{productId} {
      allow read: if true;
      match /reviews/{reviewId} {
        allow create: if request.auth != null
          && request.resource.data.uid == request.auth.uid
          && request.resource.data.stars is int
          && request.resource.data.stars >= 1 && request.resource.data.stars <= 5
          && request.resource.data.status == 'pending';
        allow update: if request.auth.token.moderator == true
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status']);
      }
    }
    match /{path=**}/reviews/{reviewId} {
      allow read: if resource.data.status == 'approved' || request.auth.token.moderator == true;
    }
  }
}`,
  seed: {
    "products/a": { name: "A" },
    "products/a/reviews/r1": { uid: "bob", stars: 5, status: "approved" },
    "products/a/reviews/r2": { uid: "carol", stars: 1, status: "pending" },
  },
  cases: [
    get("approved review", anon, "products/a/reviews/r1", allow),
    get("pending review", anon, "products/a/reviews/r2", deny),
    get("pending review, moderator", user("mod", { moderator: true }), "products/a/reviews/r2", allow),
    list("approved reviews of a product", anon, "products/a/reviews", [where("status", "==", "approved")], {}, allow),
    list("all reviews of a product", anon, "products/a/reviews", [], {}, deny),
    group("approved reviews everywhere", anon, "reviews", [where("status", "==", "approved")], {}, allow),
    group("all reviews everywhere", anon, "reviews", [], {}, deny),
    group("all reviews everywhere, moderator", user("mod", { moderator: true }), "reviews", [], {}, allow),
    group("approved or pending", anon, "reviews", [where("status", "in", ["approved", "pending"])], {}, deny),
    write("post a review", bob, [set("products/a/reviews/r3", { uid: "bob", stars: 4, status: "pending" })], allow),
    write("post a 6-star review", bob, [set("products/a/reviews/r3", { uid: "bob", stars: 6, status: "pending" })], deny),
    write("post a 4.5-star review", bob, [set("products/a/reviews/r3", { uid: "bob", stars: 4.5, status: "pending" })], deny),
    write("post pre-approved", bob, [set("products/a/reviews/r3", { uid: "bob", stars: 4, status: "approved" })], deny),
    write("moderator approves", user("mod", { moderator: true }), [update("products/a/reviews/r2", { status: "approved" })], allow),
    write("moderator edits the stars", user("mod", { moderator: true }), [update("products/a/reviews/r2", { stars: 5 })], deny),
    write("author approves own", carol, [update("products/a/reviews/r2", { status: "approved" })], deny),
    get("product", anon, "products/a", allow),
  ],
};

