// Realistic rules files, part 2: multi-tenant SaaS, RBAC, e-commerce, todo apps, restaurants, documents.

import type { RulesSuite } from "../../oracle/harness";
import {
  allow,
  anon,
  arrayRemove,
  arrayUnion,
  CROSS_DOC,
  daysFromNow,
  del,
  deny,
  get,
  group,
  increment,
  list,
  serverTimestamp,
  set,
  ts,
  update,
  user,
  where,
  write,
} from "../dsl";

const alice = user("alice");
const bob = user("bob");
const carol = user("carol");

/** Multi-tenant SaaS: orgs with member docs (role per member), checked with exists() / get(). */
export const saasOrgs: RulesSuite = {
  name: "saas-orgs",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /orgs/{orgId} {
      function member() { return get(/databases/$(database)/documents/orgs/$(orgId)/members/$(request.auth.uid)); }
      function isMember() { return request.auth != null && exists(/databases/$(database)/documents/orgs/$(orgId)/members/$(request.auth.uid)); }
      function hasRole(roles) { return isMember() && member().data.role in roles; }

      allow read: if isMember();
      allow update: if hasRole(['owner']);
      allow create: if request.auth != null && request.resource.data.createdBy == request.auth.uid;

      match /members/{memberId} {
        allow read: if isMember();
        allow create, update: if hasRole(['owner', 'admin']) && request.resource.data.role in ['admin', 'editor', 'viewer'];
        allow delete: if hasRole(['owner', 'admin']) || request.auth.uid == memberId;
      }
      match /projects/{projectId} {
        allow read: if isMember();
        allow create: if hasRole(['owner', 'admin', 'editor']) && request.resource.data.orgId == orgId;
        allow update: if hasRole(['owner', 'admin', 'editor']) && request.resource.data.orgId == resource.data.orgId;
        allow delete: if hasRole(['owner', 'admin']);
        match /{rest=**} {
          allow read: if isMember();
          allow write: if hasRole(['owner', 'admin', 'editor']);
        }
      }
    }
  }
}`,
  seed: {
    "orgs/acme": { name: "Acme", createdBy: "alice" },
    "orgs/acme/members/alice": { role: "owner" },
    "orgs/acme/members/bob": { role: "editor" },
    "orgs/acme/members/carol": { role: "viewer" },
    "orgs/acme/projects/p1": { orgId: "acme", name: "Site" },
    "orgs/acme/projects/p1/tasks/t1": { title: "Do it" },
    "orgs/other/members/dave": { role: "owner" },
  },
  cases: [
    get("member reads the org", carol, "orgs/acme", allow),
    get("outsider reads the org", user("dave"), "orgs/acme", deny),
    get("anonymous reads the org", anon, "orgs/acme", deny),
    write("owner renames the org", alice, [update("orgs/acme", { name: "Acme Inc" })], allow),
    write("editor renames the org", bob, [update("orgs/acme", { name: "Bobco" })], deny),
    write("create an org", user("dave"), [set("orgs/new", { name: "New", createdBy: "dave" })], allow),
    write("create an org for alice", user("dave"), [set("orgs/new", { name: "New", createdBy: "alice" })], deny),
    list("members of my org", carol, "orgs/acme/members", [], {}, allow),
    list("members of another org", carol, "orgs/other/members", [], {}, deny),
    write("owner adds an editor", alice, [set("orgs/acme/members/erin", { role: "editor" })], allow),
    write("owner adds an owner", alice, [set("orgs/acme/members/erin", { role: "owner" })], deny),
    write("editor adds a member", bob, [set("orgs/acme/members/erin", { role: "viewer" })], deny),
    write("viewer promotes self", carol, [update("orgs/acme/members/carol", { role: "admin" })], deny),
    write("viewer leaves", carol, [del("orgs/acme/members/carol")], allow),
    write("viewer removes bob", carol, [del("orgs/acme/members/bob")], deny),
    write("owner removes bob", alice, [del("orgs/acme/members/bob")], allow),
    get("viewer reads a project", carol, "orgs/acme/projects/p1", allow),
    list("viewer lists projects", carol, "orgs/acme/projects", [], { limit: 20 }, allow),
    write("editor creates a project", bob, [set("orgs/acme/projects/p2", { orgId: "acme", name: "App" })], allow),
    write("editor creates a project for another org ({rest=**} also matches the project itself)", bob, [set("orgs/acme/projects/p2", { orgId: "other", name: "App" })], allow),
    write("viewer creates a project", carol, [set("orgs/acme/projects/p2", { orgId: "acme" })], deny),
    write("editor moves a project ({rest=**} also matches)", bob, [update("orgs/acme/projects/p1", { orgId: "other" })], allow),
    write("editor deletes a project ({rest=**} also matches)", bob, [del("orgs/acme/projects/p1")], allow),
    write("owner deletes a project", alice, [del("orgs/acme/projects/p1")], allow),
    get("viewer reads a nested task", carol, "orgs/acme/projects/p1/tasks/t1", allow),
    get("outsider reads a nested task", user("dave"), "orgs/acme/projects/p1/tasks/t1", deny),
    write("editor writes a nested task", bob, [set("orgs/acme/projects/p1/tasks/t2", { title: "More" })], allow),
    write("viewer writes a nested task", carol, [set("orgs/acme/projects/p1/tasks/t2", { title: "More" })], deny),
    write("editor writes a deeply nested doc", bob, [set("orgs/acme/projects/p1/tasks/t1/notes/n1", { text: "x" })], allow),
    list("viewer lists deeply nested docs", carol, "orgs/acme/projects/p1/tasks/t1/notes", [], {}, allow),
  ],
};

/** Role-based access with a roles map on each document (the pattern from the Firebase docs). */
export const rbacStories: RulesSuite = {
  name: "rbac-roles-map",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /stories/{story} {
      function isSignedIn() { return request.auth != null; }
      function getRole(rsc) { return rsc.data.roles[request.auth.uid]; }
      function isOneOfRoles(rsc, array) { return isSignedIn() && (getRole(rsc) in array); }
      function isValidNewStory() {
        return resource == null && request.resource.data.roles[request.auth.uid] == 'owner';
      }
      function onlyContentChanged() {
        return request.resource.data.title == resource.data.title
          && request.resource.data.roles == resource.data.roles;
      }

      allow write: if isValidNewStory() || isOneOfRoles(resource, ['owner']);
      allow update: if isOneOfRoles(resource, ['owner', 'writer']) && onlyContentChanged();
      allow read: if isOneOfRoles(resource, ['owner', 'writer', 'commenter', 'reader']);

      match /comments/{comment} {
        allow read: if isOneOfRoles(get(/databases/$(database)/documents/stories/$(story)), ['owner', 'writer', 'commenter', 'reader']);
        allow create: if isOneOfRoles(get(/databases/$(database)/documents/stories/$(story)), ['owner', 'writer', 'commenter'])
          && request.resource.data.user == request.auth.uid;
      }
    }
  }
}`,
  seed: {
    "stories/s1": { title: "T", content: "c", roles: { alice: "owner", bob: "writer", carol: "commenter", dave: "reader" } },
    "stories/s1/comments/c1": { user: "carol", text: "hm" },
  },
  cases: [
    get("owner reads", alice, "stories/s1", allow),
    get("reader reads", user("dave"), "stories/s1", allow),
    get("stranger reads", user("erin"), "stories/s1", deny),
    get("anonymous reads", anon, "stories/s1", deny),
    get("missing story", alice, "stories/none", deny),
    list("stories where I am owner", alice, "stories", [where("roles.alice", "==", "owner")], {}, allow),
    list("stories where I am reader or writer", bob, "stories", [where("roles.bob", "in", ["reader", "writer"])], {}, allow),
    list("stories where erin is owner, by bob", bob, "stories", [where("roles.erin", "==", "owner")], {}, deny),
    list("all stories", alice, "stories", [], {}, deny),
    write("create a story as owner", user("erin"), [set("stories/s2", { title: "N", roles: { erin: "owner" } })], allow),
    write("create a story as writer", user("erin"), [set("stories/s2", { title: "N", roles: { erin: "writer" } })], deny),
    write("writer edits content", bob, [update("stories/s1", { content: "new" })], allow),
    write("writer edits the title", bob, [update("stories/s1", { title: "new" })], deny),
    write("writer grants a role", bob, [update("stories/s1", { "roles.erin": "reader" })], deny),
    write("owner grants a role", alice, [update("stories/s1", { "roles.erin": "reader" })], allow),
    write("commenter edits content", carol, [update("stories/s1", { content: "new" })], deny),
    write("owner deletes", alice, [del("stories/s1")], allow),
    write("writer deletes", bob, [del("stories/s1")], deny),
    get("reader reads a comment", user("dave"), "stories/s1/comments/c1", allow),
    list("reader lists comments", user("dave"), "stories/s1/comments", [], {}, allow),
    write("commenter comments", carol, [set("stories/s1/comments/c2", { user: "carol", text: "x" })], allow),
    write("reader comments", user("dave"), [set("stories/s1/comments/c2", { user: "dave", text: "x" })], deny),
    write("commenter comments as bob", carol, [set("stories/s1/comments/c2", { user: "bob", text: "x" })], deny),
  ],
};

/** A shop: public catalog, customer orders with a fixed initial state, staff-only status changes. */
export const shop: RulesSuite = {
  name: "shop-orders",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isStaff() { return request.auth.token.role in ['staff', 'manager']; }

    match /products/{sku} {
      allow read: if resource.data.active == true || isStaff();
      allow write: if request.auth.token.role == 'manager'
        && request.resource.data.price is number && request.resource.data.price >= 0;
    }
    match /orders/{orderId} {
      allow read: if request.auth.uid == resource.data.customer || isStaff();
      allow create: if request.auth != null
        && request.resource.data.customer == request.auth.uid
        && request.resource.data.status == 'pending'
        && request.resource.data.items is list
        && request.resource.data.items.size() > 0
        && request.resource.data.items.size() <= 20
        && request.resource.data.total is number
        && request.resource.data.total > 0
        && request.resource.data.createdAt == request.time;
      allow update: if isStaff()
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'updatedAt'])
        && request.resource.data.status in ['paid', 'shipped', 'cancelled'];
      allow update: if request.auth.uid == resource.data.customer
        && resource.data.status == 'pending'
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status'])
        && request.resource.data.status == 'cancelled';
      allow delete: if false;
    }
  }
}`,
  seed: {
    "products/apple": { active: true, price: 1.5 },
    "products/pear": { active: false, price: 2 },
    "orders/o1": { customer: "alice", status: "pending", items: ["apple"], total: 1.5 },
    "orders/o2": { customer: "alice", status: "paid", items: ["apple"], total: 1.5 },
  },
  cases: [
    get("active product", anon, "products/apple", allow),
    get("inactive product", anon, "products/pear", deny),
    get("inactive product, staff", user("s", { role: "staff" }), "products/pear", allow),
    list("active products", anon, "products", [where("active", "==", true)], {}, allow),
    list("all products", anon, "products", [], {}, deny),
    list("all products, staff", user("s", { role: "staff" }), "products", [], {}, allow),
    write("manager sets a price", user("m", { role: "manager" }), [update("products/apple", { price: 2 })], allow),
    write("manager sets a negative price", user("m", { role: "manager" }), [update("products/apple", { price: -1 })], deny),
    write("manager sets a string price", user("m", { role: "manager" }), [update("products/apple", { price: "2" })], deny),
    write("staff sets a price", user("s", { role: "staff" }), [update("products/apple", { price: 2 })], deny),
    get("my order", alice, "orders/o1", allow),
    get("someone's order", bob, "orders/o1", deny),
    get("an order, staff", user("s", { role: "staff" }), "orders/o1", allow),
    list("my orders", alice, "orders", [where("customer", "==", "alice")], { orderBy: [{ field: "createdAt", dir: "desc" }] }, allow),
    list("alice's orders, by bob", bob, "orders", [where("customer", "==", "alice")], {}, deny),
    list("pending orders, staff", user("s", { role: "staff" }), "orders", [where("status", "==", "pending")], {}, allow),
    write("place an order", bob, [set("orders/o3", { customer: "bob", status: "pending", items: ["apple"], total: 1.5, createdAt: serverTimestamp })], allow),
    write("place a paid order", bob, [set("orders/o3", { customer: "bob", status: "paid", items: ["apple"], total: 1.5, createdAt: serverTimestamp })], deny),
    write("place an empty order", bob, [set("orders/o3", { customer: "bob", status: "pending", items: [], total: 1, createdAt: serverTimestamp })], deny),
    write("place a free order", bob, [set("orders/o3", { customer: "bob", status: "pending", items: ["a"], total: 0, createdAt: serverTimestamp })], deny),
    write("place an order for alice", bob, [set("orders/o3", { customer: "alice", status: "pending", items: ["a"], total: 1, createdAt: serverTimestamp })], deny),
    write("staff ships", user("s", { role: "staff" }), [update("orders/o2", { status: "shipped", updatedAt: serverTimestamp })], allow),
    write("staff changes the total", user("s", { role: "staff" }), [update("orders/o2", { total: 0 })], deny),
    write("staff sets an unknown status", user("s", { role: "staff" }), [update("orders/o2", { status: "lost" })], deny),
    write("customer cancels a pending order", alice, [update("orders/o1", { status: "cancelled" })], allow),
    write("customer cancels a paid order", alice, [update("orders/o2", { status: "cancelled" })], deny),
    write("customer marks paid", alice, [update("orders/o1", { status: "paid" })], deny),
    write("nobody deletes", user("m", { role: "manager" }), [del("orders/o1")], deny),
  ],
};

/** Per-user todos under users/{uid} with a recursive wildcard for everything below. */
export const todos: RulesSuite = {
  name: "todos-recursive",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /users/{userId}/todos/{todoId} {
      allow create: if request.resource.data.title.size() > 0 && request.resource.data.done == false;
    }
    match /shared/{todoId} {
      allow read: if request.auth.uid in resource.data.sharedWith;
      allow update: if request.auth.uid in resource.data.sharedWith
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['done']);
    }
  }
}`,
  seed: {
    "users/alice": { name: "Alice" },
    "users/alice/todos/t1": { title: "Milk", done: false },
    "users/alice/todos/t1/steps/s1": { text: "buy" },
    "shared/x": { title: "Party", done: false, sharedWith: ["alice", "bob"] },
  },
  cases: [
    get("my user doc", alice, "users/alice", allow),
    get("my todo", alice, "users/alice/todos/t1", allow),
    get("my todo step", alice, "users/alice/todos/t1/steps/s1", allow),
    get("bob reads my todo", bob, "users/alice/todos/t1", deny),
    list("my todos", alice, "users/alice/todos", [], {}, allow),
    list("my open todos", alice, "users/alice/todos", [where("done", "==", false)], {}, allow),
    list("alice's todos, by bob", bob, "users/alice/todos", [], {}, deny),
    write("add a todo", alice, [set("users/alice/todos/t2", { title: "Eggs", done: false })], allow),
    write("add a done todo", alice, [set("users/alice/todos/t2", { title: "Eggs", done: true })], allow),
    write("bob adds an empty todo for bob", bob, [set("users/bob/todos/t2", { title: "", done: false })], allow),
    write("anonymous adds an empty todo", anon, [set("users/bob/todos/t2", { title: "", done: false })], deny),
    write("anonymous adds a valid todo", anon, [set("users/bob/todos/t2", { title: "x", done: false })], allow),
    write("bob adds to alice's todos", bob, [set("users/alice/todos/t2", { title: "Eggs", done: true })], deny),
    write("complete my todo", alice, [update("users/alice/todos/t1", { done: true })], allow),
    write("delete my todo", alice, [del("users/alice/todos/t1")], allow),
    write("delete my user doc", alice, [del("users/alice")], allow),
    group("everyone's todos", alice, "todos", [], {}, deny),
    get("shared todo, member", bob, "shared/x", allow),
    get("shared todo, outsider", carol, "shared/x", deny),
    list("todos shared with me", bob, "shared", [where("sharedWith", "array-contains", "bob")], {}, allow),
    list("todos shared with alice, by bob", bob, "shared", [where("sharedWith", "array-contains", "alice")], {}, deny),
    write("member ticks a shared todo", bob, [update("shared/x", { done: true })], allow),
    write("member renames a shared todo", bob, [update("shared/x", { title: "Rave" })], deny),
    write("member removes alice", bob, [update("shared/x", { sharedWith: arrayRemove("alice") })], deny),
  ],
};

/** Friendly Eats (Firebase codelab): restaurants with ratings; the average is updated in the same batch. */
export const friendlyEats: RulesSuite = {
  name: "friendlyeats",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /restaurants/{restaurantId} {
      allow read;
      allow create: if request.auth != null;
      allow update: if request.auth != null
        && request.resource.data.name == resource.data.name
        && request.resource.data.numRatings == resource.data.numRatings + 1
        && existsAfter(/databases/$(database)/documents/restaurants/$(restaurantId)/ratings/$(request.auth.uid));
      allow delete: if false;

      match /ratings/{ratingId} {
        allow read;
        allow create: if request.auth != null
          && ratingId == request.auth.uid
          && request.resource.data.userId == request.auth.uid
          && request.resource.data.rating is int
          && request.resource.data.rating >= 1 && request.resource.data.rating <= 5
          && getAfter(/databases/$(database)/documents/restaurants/$(restaurantId)).data.numRatings
             == get(/databases/$(database)/documents/restaurants/$(restaurantId)).data.numRatings + 1;
        allow update, delete: if false;
      }
    }
  }
}`,
  seed: {
    "restaurants/r1": { name: "Diner", numRatings: 2, avgRating: 4, city: "SF", category: "Burgers", price: 1 },
    "restaurants/r1/ratings/bob": { userId: "bob", rating: 4 },
  },
  cases: [
    get("read a restaurant", anon, "restaurants/r1", allow),
    list("restaurants in SF by rating", anon, "restaurants", [where("city", "==", "SF")], { orderBy: [{ field: "avgRating", dir: "desc" }], limit: 50 }, allow),
    list("ratings", anon, "restaurants/r1/ratings", [], {}, allow),
    write("add a restaurant", alice, [set("restaurants/r2", { name: "Cafe", numRatings: 0, avgRating: 0 })], allow),
    write("add a restaurant, anonymous", anon, [set("restaurants/r2", { name: "Cafe" })], deny),
    write("rate with the average update", alice, [set("restaurants/r1/ratings/alice", { userId: "alice", rating: 5 }), update("restaurants/r1", { numRatings: 3, avgRating: 4.33 })], { expect: "allow", policy: CROSS_DOC }),
    write("rate without the average update", alice, [set("restaurants/r1/ratings/alice", { userId: "alice", rating: 5 })], deny),
    write("update the average without rating", alice, [update("restaurants/r1", { numRatings: 3, avgRating: 5 })], deny),
    write("rate twice in one count", alice, [set("restaurants/r1/ratings/alice", { userId: "alice", rating: 5 }), update("restaurants/r1", { numRatings: 4 })], deny),
    write("rate with increment", alice, [set("restaurants/r1/ratings/alice", { userId: "alice", rating: 5 }), update("restaurants/r1", { numRatings: increment(1) })], { expect: "allow", policy: CROSS_DOC }),
    write("rate with a 6", alice, [set("restaurants/r1/ratings/alice", { userId: "alice", rating: 6 }), update("restaurants/r1", { numRatings: 3 })], deny),
    write("rate as bob", alice, [set("restaurants/r1/ratings/bob2", { userId: "bob", rating: 5 }), update("restaurants/r1", { numRatings: 3 })], deny),
    write("rename while rating", alice, [set("restaurants/r1/ratings/alice", { userId: "alice", rating: 5 }), update("restaurants/r1", { numRatings: 3, name: "X" })], deny),
    write("change a rating", bob, [update("restaurants/r1/ratings/bob", { rating: 1 })], deny),
    write("delete a restaurant", alice, [del("restaurants/r1")], deny),
  ],
};

/** Shared documents: owner, editors and viewers lists, invitations that expire. */
export const sharedDocs: RulesSuite = {
  name: "shared-docs",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function signedIn() { return request.auth != null; }
    match /docs/{docId} {
      function canView() { return signedIn() && (resource.data.owner == request.auth.uid
        || request.auth.uid in resource.data.editors || request.auth.uid in resource.data.viewers); }
      function canEdit() { return signedIn() && (resource.data.owner == request.auth.uid || request.auth.uid in resource.data.editors); }
      function sharingUnchanged() {
        return !request.resource.data.diff(resource.data).affectedKeys().hasAny(['owner', 'editors', 'viewers']);
      }
      allow get: if canView() || resource.data.public == true;
      allow list: if signedIn() && (resource.data.owner == request.auth.uid
        || request.auth.uid in resource.data.viewers || request.auth.uid in resource.data.editors);
      allow create: if signedIn() && request.resource.data.owner == request.auth.uid
        && request.resource.data.editors is list && request.resource.data.viewers is list;
      allow update: if resource.data.owner == request.auth.uid
        || (canEdit() && sharingUnchanged());
      allow delete: if resource.data.owner == request.auth.uid;
    }
    match /invites/{code} {
      allow get: if signedIn() && resource.data.expiresAt > request.time;
      allow list: if false;
      allow create: if signedIn()
        && get(/databases/$(database)/documents/docs/$(request.resource.data.docId)).data.owner == request.auth.uid
        && request.resource.data.expiresAt > request.time
        && request.resource.data.expiresAt < request.time + duration.value(7, 'd');
    }
  }
}`,
  seed: {
    "docs/d1": { owner: "alice", editors: ["bob"], viewers: ["carol"], public: false, body: "secret" },
    "docs/d2": { owner: "alice", editors: [], viewers: [], public: true, body: "open" },
    "invites/live": { docId: "d1", expiresAt: daysFromNow(2) },
    "invites/dead": { docId: "d1", expiresAt: daysFromNow(-2) },
  },
  cases: [
    get("owner reads", alice, "docs/d1", allow),
    get("editor reads", bob, "docs/d1", allow),
    get("viewer reads", carol, "docs/d1", allow),
    get("stranger reads", user("dave"), "docs/d1", deny),
    get("stranger reads a public doc", user("dave"), "docs/d2", allow),
    get("anonymous reads a public doc", anon, "docs/d2", allow),
    list("docs I own", alice, "docs", [where("owner", "==", "alice")], {}, allow),
    list("docs I can view", carol, "docs", [where("viewers", "array-contains", "carol")], {}, allow),
    list("docs I can edit", bob, "docs", [where("editors", "array-contains", "bob")], {}, allow),
    list("public docs", user("dave"), "docs", [where("public", "==", true)], {}, deny),
    list("docs alice owns, by carol", carol, "docs", [where("owner", "==", "alice")], {}, deny),
    write("editor edits the body", bob, [update("docs/d1", { body: "edited" })], allow),
    write("editor adds a viewer", bob, [update("docs/d1", { viewers: arrayUnion("dave") })], deny),
    write("owner adds a viewer", alice, [update("docs/d1", { viewers: arrayUnion("dave") })], allow),
    write("viewer edits", carol, [update("docs/d1", { body: "x" })], deny),
    write("editor deletes", bob, [del("docs/d1")], deny),
    write("owner deletes", alice, [del("docs/d1")], allow),
    write("create a doc", user("dave"), [set("docs/d3", { owner: "dave", editors: [], viewers: [] })], allow),
    write("create a doc with a string editors", user("dave"), [set("docs/d3", { owner: "dave", editors: "bob", viewers: [] })], deny),
    get("live invite", bob, "invites/live", allow),
    get("expired invite", bob, "invites/dead", deny),
    list("list invites", alice, "invites", [], {}, deny),
    write("owner invites for 3 days", alice, [set("invites/new", { docId: "d1", expiresAt: daysFromNow(3) })], allow),
    write("owner invites for 30 days", alice, [set("invites/new", { docId: "d1", expiresAt: daysFromNow(30) })], deny),
    write("owner invites in the past", alice, [set("invites/new", { docId: "d1", expiresAt: daysFromNow(-1) })], deny),
    write("editor invites", bob, [set("invites/new", { docId: "d1", expiresAt: daysFromNow(3) })], deny),
    write("invite to a missing doc", alice, [set("invites/new", { docId: "nope", expiresAt: daysFromNow(3) })], deny),
  ],
};

/** Unique usernames: a username doc and the user doc are written together and must point at each other. */
export const usernames: RulesSuite = {
  name: "unique-usernames",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{uid} {
      allow read: if true;
      allow create: if request.auth.uid == uid
        && getAfter(/databases/$(database)/documents/usernames/$(request.resource.data.username)).data.uid == uid;
      allow update: if request.auth.uid == uid
        && (request.resource.data.username == resource.data.username
          || (getAfter(/databases/$(database)/documents/usernames/$(request.resource.data.username)).data.uid == uid
            && !existsAfter(/databases/$(database)/documents/usernames/$(resource.data.username))));
    }
    match /usernames/{name} {
      allow read: if true;
      allow create: if request.auth != null
        && request.resource.data.uid == request.auth.uid
        && name.matches('^[a-z0-9_]{3,15}$')
        && getAfter(/databases/$(database)/documents/users/$(request.auth.uid)).data.username == name;
      allow delete: if request.auth.uid == resource.data.uid
        && getAfter(/databases/$(database)/documents/users/$(request.auth.uid)).data.username != name;
    }
  }
}`,
  seed: {
    "users/alice": { username: "alice", name: "Alice" },
    "usernames/alice": { uid: "alice" },
  },
  cases: [
    write("claim a name with the profile", bob, [set("users/bob", { username: "bobby" }), set("usernames/bobby", { uid: "bob" })], { expect: "allow", policy: CROSS_DOC }),
    write("claim a name without the profile", bob, [set("usernames/bobby", { uid: "bob" })], deny),
    write("profile without the name", bob, [set("users/bob", { username: "bobby" })], deny),
    write("claim a taken name", bob, [set("users/bob", { username: "alice" }), set("usernames/alice", { uid: "bob" })], deny),
    write("claim a name with capitals", bob, [set("users/bob", { username: "Bobby" }), set("usernames/Bobby", { uid: "bob" })], deny),
    write("claim a short name", bob, [set("users/bob", { username: "bo" }), set("usernames/bo", { uid: "bob" })], deny),
    write("claim for someone else", bob, [set("users/carol", { username: "cc" }), set("usernames/ccc", { uid: "carol" })], deny),
    write("rename keeping the name", alice, [update("users/alice", { name: "Alicia" })], allow),
    write("rename to a new name", alice, [update("users/alice", { username: "ally" }), set("usernames/ally", { uid: "alice" }), del("usernames/alice")], { expect: "allow", policy: CROSS_DOC }),
    write("rename but keep the old name doc", alice, [update("users/alice", { username: "ally" }), set("usernames/ally", { uid: "alice" })], deny),
    write("release my name while keeping it", alice, [del("usernames/alice")], deny),
    write("release someone's name", bob, [del("usernames/alice")], deny),
    get("look up a name", anon, "usernames/alice", allow),
  ],
};

/** Events with time windows and durations; RSVPs only before the start. */
export const events: RulesSuite = {
  name: "events-time",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /events/{eventId} {
      allow read: if true;
      allow create: if request.auth != null
        && request.resource.data.host == request.auth.uid
        && request.resource.data.startsAt is timestamp
        && request.resource.data.startsAt > request.time
        && request.resource.data.endsAt > request.resource.data.startsAt
        && request.resource.data.endsAt - request.resource.data.startsAt <= duration.value(12, 'h')
        && request.resource.data.capacity is int && request.resource.data.capacity > 0;
      allow update: if request.auth.uid == resource.data.host && resource.data.startsAt > request.time;

      match /rsvps/{uid} {
        function event() { return get(/databases/$(database)/documents/events/$(eventId)).data; }
        allow read: if request.auth.uid == uid || request.auth.uid == event().host;
        allow create: if request.auth.uid == uid && event().startsAt > request.time && event().open == true;
        allow delete: if request.auth.uid == uid;
      }
    }
  }
}`,
  seed: {
    "events/future": { host: "alice", startsAt: daysFromNow(3), endsAt: daysFromNow(3.2), capacity: 10, open: true },
    "events/past": { host: "alice", startsAt: daysFromNow(-3), endsAt: daysFromNow(-2.9), capacity: 10, open: true },
    "events/closed": { host: "alice", startsAt: daysFromNow(3), endsAt: daysFromNow(3.1), capacity: 10, open: false },
    "events/future/rsvps/bob": { at: ts(1700000000) },
  },
  cases: [
    write("create a 4h event", alice, [set("events/e1", { host: "alice", startsAt: daysFromNow(1), endsAt: daysFromNow(1 + 4 / 24), capacity: 5 })], allow),
    write("create a 13h event", alice, [set("events/e1", { host: "alice", startsAt: daysFromNow(1), endsAt: daysFromNow(1 + 13 / 24), capacity: 5 })], deny),
    write("create an event in the past", alice, [set("events/e1", { host: "alice", startsAt: daysFromNow(-1), endsAt: daysFromNow(-0.9), capacity: 5 })], deny),
    write("create an event ending before it starts", alice, [set("events/e1", { host: "alice", startsAt: daysFromNow(2), endsAt: daysFromNow(1), capacity: 5 })], deny),
    write("create with a float capacity", alice, [set("events/e1", { host: "alice", startsAt: daysFromNow(1), endsAt: daysFromNow(1.1), capacity: 5.5 })], deny),
    write("create with a string start", alice, [set("events/e1", { host: "alice", startsAt: "tomorrow", endsAt: daysFromNow(1.1), capacity: 5 })], deny),
    write("host edits a future event", alice, [update("events/future", { capacity: 20 })], allow),
    write("host edits a past event", alice, [update("events/past", { capacity: 20 })], deny),
    write("guest edits an event", bob, [update("events/future", { capacity: 20 })], deny),
    write("rsvp to a future event", carol, [set("events/future/rsvps/carol", { at: serverTimestamp })], allow),
    write("rsvp to a past event", carol, [set("events/past/rsvps/carol", { at: serverTimestamp })], deny),
    write("rsvp to a closed event", carol, [set("events/closed/rsvps/carol", { at: serverTimestamp })], deny),
    write("rsvp for someone else", carol, [set("events/future/rsvps/dave", { at: serverTimestamp })], deny),
    write("rsvp to a missing event", carol, [set("events/none/rsvps/carol", { at: serverTimestamp })], deny),
    get("read my rsvp", bob, "events/future/rsvps/bob", allow),
    get("host reads an rsvp", alice, "events/future/rsvps/bob", allow),
    get("guest reads someone's rsvp", carol, "events/future/rsvps/bob", deny),
    list("host lists rsvps", alice, "events/future/rsvps", [], {}, allow),
    list("guest lists rsvps", carol, "events/future/rsvps", [], {}, deny),
    write("cancel my rsvp", bob, [del("events/future/rsvps/bob")], allow),
    list("upcoming events", anon, "events", [where("startsAt", ">", daysFromNow(0))], { orderBy: [{ field: "startsAt", dir: "asc" }] }, allow),
  ],
};

