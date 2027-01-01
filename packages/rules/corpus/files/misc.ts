// Realistic rules files, part 3: legacy v1, test-mode deadlines, games, validation-heavy forms, config, IoT.

import type { RulesSuite } from "../../oracle/harness";
import {
  allow,
  anon,
  daysFromNow,
  del,
  deny,
  geo,
  get,
  group,
  increment,
  list,
  serverTimestamp,
  set,
  ts,
  update,
  user,
  verified,
  where,
  write,
} from "../dsl";

const alice = user("alice");
const bob = user("bob");

/** The console's "test mode" default: everything open until a fixed date. */
export const testMode: RulesSuite = {
  name: "test-mode-deadline",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if request.time < timestamp.date(2099, 1, 1);
    }
    match /expired/{id} {
      allow read: if request.time < timestamp.date(2020, 1, 1);
    }
  }
}`,
  seed: { "a/b": { x: 1 }, "expired/e": { x: 1 }, "a/b/c/d": { y: 2 } },
  cases: [
    get("read anything", anon, "a/b", allow),
    get("read nested", anon, "a/b/c/d", allow),
    list("list anything", anon, "a", [], {}, allow),
    write("write anything", alice, [set("x/y", { z: 1 })], allow),
    write("write anything, anonymous", anon, [set("x/y", { z: 1 })], allow),
    write("delete anything", alice, [del("a/b")], allow),
    get("expired block still allowed by the catch-all", anon, "expired/e", allow),
    group("collection group under the catch-all", anon, "c", [], {}, allow),
  ],
};

/** A rules_version 1 file: recursive wildcards only at the end, wildcard bound to a string. */
export const legacyV1: RulesSuite = {
  name: "legacy-v1",
  rules: `service cloud.firestore {
  match /databases/{database}/documents {
    match /public/{rest=**} {
      allow read: if rest is path && rest[0] != 'hidden';
    }
    match /users/{userId} {
      allow read, write: if request.auth.uid == userId;
      match /{sub=**} {
        allow read: if request.auth.uid == userId && sub[0] == 'notes';
      }
    }
    match /cities/{city} {
      allow read: if city.matches('[A-Z].*');
    }
  }
}`,
  seed: {
    "public/a": { x: 1 },
    "public/a/b/c": { x: 1 },
    "users/alice": { name: "A" },
    "users/alice/notes/n1": { t: "x" },
    "cities/Paris": { pop: 2 },
    "cities/paris": { pop: 2 },
  },
  cases: [
    get("public doc", anon, "public/a", allow),
    get("public nested doc", anon, "public/a/b/c", allow),
    get("public hidden doc", anon, "public/hidden", deny),
    list("public list (the wildcard has no value for a query)", anon, "public", [], {}, deny),
    get("own user doc", alice, "users/alice", allow),
    get("other user doc", bob, "users/alice", deny),
    get("own nested note", alice, "users/alice/notes/n1", allow),
    get("other nested note", bob, "users/alice/notes/n1", deny),
    write("write own user doc", alice, [set("users/alice", { name: "B" })], allow),
    write("write own nested note (no write rule)", alice, [set("users/alice/notes/n2", { t: "y" })], deny),
    get("capital city", anon, "cities/Paris", allow),
    get("lowercase city", anon, "cities/paris", deny),
  ],
};

/** A game leaderboard: score submissions validated with math, rate limited by a lastPlayed timestamp. */
export const leaderboard: RulesSuite = {
  name: "game-leaderboard",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /scores/{uid} {
      allow read: if true;
      allow create: if request.auth.uid == uid
        && request.resource.data.score is int
        && request.resource.data.score >= 0
        && request.resource.data.score <= 1000000
        && request.resource.data.score % 10 == 0
        && request.resource.data.lastPlayed == request.time;
      allow update: if request.auth.uid == uid
        && request.resource.data.score > resource.data.score
        && request.resource.data.score - resource.data.score <= 5000
        && request.time > resource.data.lastPlayed + duration.value(30, 's')
        && request.resource.data.lastPlayed == request.time;
    }
    match /stats/global {
      allow read: if true;
      allow update: if request.auth != null
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['games'])
        && request.resource.data.games == resource.data.games + 1;
    }
    match /levels/{level} {
      allow read: if int(level) <= get(/databases/$(database)/documents/scores/$(request.auth.uid)).data.unlocked;
    }
  }
}`,
  seed: {
    "scores/alice": { score: 100, lastPlayed: ts(1600000000), unlocked: 3 },
    "scores/bob": { score: 100, lastPlayed: daysFromNow(0), unlocked: 1 },
    "stats/global": { games: 10, top: "alice" },
    "levels/1": { name: "One" },
    "levels/3": { name: "Three" },
    "levels/4": { name: "Four" },
  },
  cases: [
    write("first score", user("carol"), [set("scores/carol", { score: 50, lastPlayed: serverTimestamp })], allow),
    write("first score not a multiple of 10", user("carol"), [set("scores/carol", { score: 55, lastPlayed: serverTimestamp })], deny),
    write("first score negative", user("carol"), [set("scores/carol", { score: -10, lastPlayed: serverTimestamp })], deny),
    write("first score too high", user("carol"), [set("scores/carol", { score: 1000010, lastPlayed: serverTimestamp })], deny),
    write("first score float", user("carol"), [set("scores/carol", { score: 50.5, lastPlayed: serverTimestamp })], deny),
    write("first score for someone else", user("carol"), [set("scores/dave", { score: 50, lastPlayed: serverTimestamp })], deny),
    write("better score after a while", alice, [update("scores/alice", { score: 200, lastPlayed: serverTimestamp })], allow),
    write("worse score", alice, [update("scores/alice", { score: 90, lastPlayed: serverTimestamp })], deny),
    write("suspicious jump", alice, [update("scores/alice", { score: 10000, lastPlayed: serverTimestamp })], deny),
    write("better score too soon", bob, [update("scores/bob", { score: 200, lastPlayed: serverTimestamp })], deny),
    write("better score with an old timestamp", alice, [update("scores/alice", { score: 200, lastPlayed: ts(1700000000) })], deny),
    write("increment games", alice, [update("stats/global", { games: increment(1) })], allow),
    write("increment games by 2", alice, [update("stats/global", { games: increment(2) })], deny),
    write("change top", alice, [update("stats/global", { games: increment(1), top: "bob" })], deny),
    write("increment games, anonymous", anon, [update("stats/global", { games: increment(1) })], deny),
    list("top 10", anon, "scores", [], { orderBy: [{ field: "score", dir: "desc" }], limit: 10 }, allow),
    get("unlocked level", alice, "levels/1", allow),
    get("last unlocked level", alice, "levels/3", allow),
    get("locked level", alice, "levels/4", deny),
    get("level for a player without a score", user("carol"), "levels/1", deny),
  ],
};

/** A contact form and signups: string validation with regexes, sizes, lists and a hashed invite code. */
export const forms: RulesSuite = {
  name: "forms-validation",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isEmail(s) { return s is string && s.matches('^[^@\\\\s]+@[^@\\\\s]+\\\\.[a-z]{2,}$'); }
    function trimmedNonEmpty(s) { return s is string && s.trim().size() > 0; }

    match /contact/{id} {
      allow create: if isEmail(request.resource.data.email)
        && trimmedNonEmpty(request.resource.data.message)
        && request.resource.data.message.size() <= 2000
        && request.resource.data.keys().hasOnly(['email', 'message', 'topic'])
        && (!request.resource.data.keys().hasAny(['topic']) || request.resource.data.topic in ['sales', 'support', 'other']);
      allow read, update, delete: if false;
    }
    match /signups/{uid} {
      allow create: if request.auth.uid == uid
        && request.auth.token.email_verified == true
        && request.auth.token.email.lower().matches('.*@(example\\\\.com|example\\\\.org)$')
        && hashing.sha256(request.resource.data.invite).toHexString() == 'A665A45920422F9D417E4867EFDC4FB8A04A1F3FFF1FA07E998E86F7F7A27AE3' // leak-scan:allow SHA-256 of the test invite code "123"
        && request.resource.data.interests is list
        && request.resource.data.interests.size() <= 5
        && request.resource.data.interests.hasOnly(['web', 'mobile', 'ml', 'games', 'iot']);
      allow get: if request.auth.uid == uid;
    }
    match /slugs/{slug} {
      allow create: if slug.size() >= 3 && slug.size() <= 30 && slug == slug.lower() && slug.matches('[a-z0-9]+(-[a-z0-9]+)*')
        && request.resource.data.title.split(' ').size() <= 8;
    }
  }
}`,
  seed: {},
  cases: [
    write("valid contact", anon, [set("contact/a", { email: "a@b.test", message: "hello" })], allow),
    write("valid contact, signed in", alice, [set("contact/a", { email: "a@b.test", message: "hello", topic: "sales" })], allow),
    write("bad email", alice, [set("contact/a", { email: "a@b", message: "hello" })], deny),
    write("email with a space", alice, [set("contact/a", { email: "a b@c.test", message: "hello" })], deny),
    write("blank message", alice, [set("contact/a", { email: "a@b.test", message: "   " })], deny),
    write("long message", alice, [set("contact/a", { email: "a@b.test", message: "m".repeat(2001) })], deny),
    write("unknown topic", alice, [set("contact/a", { email: "a@b.test", message: "hi", topic: "spam" })], deny),
    write("extra field", alice, [set("contact/a", { email: "a@b.test", message: "hi", admin: true })], deny),
    get("read contact", alice, "contact/a", deny),
    write("signup ok", verified("alice", "Alice@Example.com"), [set("signups/alice", { invite: "123", interests: ["web", "ml"] })], allow),
    write("signup wrong invite", verified("alice", "alice@example.com"), [set("signups/alice", { invite: "124", interests: ["web"] })], deny),
    write("signup wrong domain", verified("alice", "alice@evil.test"), [set("signups/alice", { invite: "123", interests: ["web"] })], deny),
    write("signup lookalike domain", verified("alice", "alice@example.com.evil.test"), [set("signups/alice", { invite: "123", interests: ["web"] })], deny),
    write("signup unverified", user("alice", { email: "alice@example.com", email_verified: false }), [set("signups/alice", { invite: "123", interests: [] })], deny),
    write("signup bad interest", verified("alice", "alice@example.org"), [set("signups/alice", { invite: "123", interests: ["web", "crypto"] })], deny),
    write("signup too many interests", verified("alice", "alice@example.org"), [set("signups/alice", { invite: "123", interests: ["web", "mobile", "ml", "games", "iot", "web"] })], deny),
    write("signup interests not a list", verified("alice", "alice@example.org"), [set("signups/alice", { invite: "123", interests: "web" })], deny),
    write("signup without an email claim", alice, [set("signups/alice", { invite: "123", interests: [] })], deny),
    write("slug ok", alice, [set("slugs/my-first-post", { title: "My first post" })], allow),
    write("slug with capitals", alice, [set("slugs/My-Post", { title: "x" })], deny),
    write("slug with a double dash", alice, [set("slugs/my--post", { title: "x" })], deny),
    write("slug too short", alice, [set("slugs/ab", { title: "x" })], deny),
    write("title too many words", alice, [set("slugs/long-title", { title: "one two three four five six seven eight nine" })], deny),
  ],
};

/** App config readable by everyone, editable by admins identified by email domain claim; feature flags by tier. */
export const appConfig: RulesSuite = {
  name: "config-and-flags",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isStaff() {
      return request.auth != null && request.auth.token.email_verified == true
        && request.auth.token.email.split('@')[1] == 'corp.example';
    }
    function tier() { return request.auth.token.get('tier', 'free'); }
    match /config/{doc} {
      allow read: if true;
      allow write: if isStaff();
    }
    match /flags/{flag} {
      allow get: if resource.data.tiers.hasAny([tier()]);
      allow list: if false;
    }
    match /secrets/{doc} {
      allow read, write: if false;
    }
    match /audit/{entry} {
      allow create: if isStaff() && request.resource.data.by == request.auth.token.email
        && request.resource.data.at == request.time;
      allow read: if isStaff();
      allow update, delete: if false;
    }
  }
}`,
  seed: {
    "config/app": { minVersion: "1.2.0" },
    "flags/beta": { tiers: ["pro", "enterprise"] },
    "flags/basic": { tiers: ["free", "pro", "enterprise"] },
    "secrets/key": { v: "x" },
    "audit/a1": { by: "ops@corp.example" },
  },
  cases: [
    get("read config", anon, "config/app", allow),
    write("staff edits config", verified("ops", "ops@corp.example"), [update("config/app", { minVersion: "1.3.0" })], allow),
    write("staff with an unverified email", user("ops", { email: "ops@corp.example", email_verified: false }), [update("config/app", { minVersion: "1" })], deny),
    write("outsider edits config", verified("eve", "eve@corp.example.evil.test"), [update("config/app", { minVersion: "0" })], deny),
    write("user edits config", alice, [update("config/app", { minVersion: "0" })], deny),
    get("free flag, free user", alice, "flags/basic", allow),
    get("beta flag, free user", alice, "flags/beta", deny),
    get("beta flag, pro user", user("p", { tier: "pro" }), "flags/beta", allow),
    get("beta flag, anonymous", anon, "flags/beta", deny),
    list("list flags", user("p", { tier: "pro" }), "flags", [], {}, deny),
    get("read a secret", verified("ops", "ops@corp.example"), "secrets/key", deny),
    write("staff writes an audit entry", verified("ops", "ops@corp.example"), [set("audit/a2", { by: "ops@corp.example", at: serverTimestamp })], allow),
    write("staff forges the author", verified("ops", "ops@corp.example"), [set("audit/a2", { by: "boss@corp.example", at: serverTimestamp })], deny),
    write("staff edits an audit entry", verified("ops", "ops@corp.example"), [update("audit/a1", { by: "x" })], deny),
    list("staff lists audit", verified("ops", "ops@corp.example"), "audit", [], {}, allow),
    list("user lists audit", alice, "audit", [], {}, deny),
  ],
};

/** IoT: devices owned by users report readings; geo points and bounded numbers. */
export const iot: RulesSuite = {
  name: "iot-devices",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /devices/{deviceId} {
      function owns() { return request.auth.uid == resource.data.owner; }
      allow read, delete: if owns();
      allow create: if request.resource.data.owner == request.auth.uid
        && request.resource.data.location is latlng
        && request.resource.data.location.latitude() > 0;
      allow update: if owns() && request.resource.data.owner == resource.data.owner;

      match /readings/{readingId} {
        function device() { return get(/databases/$(database)/documents/devices/$(deviceId)).data; }
        allow read: if request.auth.uid == device().owner;
        allow create: if request.auth.uid == device().owner
          && request.resource.data.temp is number
          && math.abs(request.resource.data.temp) < 100
          && request.resource.data.at <= request.time
          && request.resource.data.at > request.time - duration.value(1, 'h');
      }
    }
    match /{path=**}/readings/{readingId} {
      allow read: if request.auth.token.role == 'analyst';
    }
  }
}`,
  seed: {
    "devices/d1": { owner: "alice", location: geo(52.5, 13.4), name: "Kitchen" },
    "devices/d1/readings/r1": { temp: 21.5, at: ts(1700000000) },
  },
  cases: [
    get("owner reads a device", alice, "devices/d1", allow),
    get("stranger reads a device", bob, "devices/d1", deny),
    list("my devices", alice, "devices", [where("owner", "==", "alice")], {}, allow),
    list("someone's devices", bob, "devices", [where("owner", "==", "alice")], {}, deny),
    write("register a device", bob, [set("devices/d2", { owner: "bob", location: geo(40, -3) })], allow),
    write("register in the south", bob, [set("devices/d2", { owner: "bob", location: geo(-33, 151) })], deny),
    write("register without a location", bob, [set("devices/d2", { owner: "bob", location: "Berlin" })], deny),
    write("rename my device", alice, [update("devices/d1", { name: "Hall" })], allow),
    write("give my device away", alice, [update("devices/d1", { owner: "bob" })], deny),
    write("post a reading", alice, [set("devices/d1/readings/r2", { temp: 22, at: serverTimestamp })], allow),
    write("post a float reading", alice, [set("devices/d1/readings/r2", { temp: -12.25, at: serverTimestamp })], allow),
    write("post an absurd reading", alice, [set("devices/d1/readings/r2", { temp: 150, at: serverTimestamp })], deny),
    write("post an old reading", alice, [set("devices/d1/readings/r2", { temp: 20, at: ts(1700000000) })], deny),
    write("post a reading to someone's device", bob, [set("devices/d1/readings/r2", { temp: 20, at: serverTimestamp })], deny),
    get("owner reads a reading", alice, "devices/d1/readings/r1", allow),
    get("analyst reads a reading", user("an", { role: "analyst" }), "devices/d1/readings/r1", allow),
    group("analyst queries all readings", user("an", { role: "analyst" }), "readings", [], {}, allow),
    group("owner queries all readings", alice, "readings", [], {}, deny),
    write("owner deletes the device", alice, [del("devices/d1")], allow),
  ],
};

/** Inventory with stock reservations, using let bindings in functions and ternaries. */
export const inventory: RulesSuite = {
  name: "inventory-let",
  rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function stockAfter(sku) {
      let before = get(/databases/$(database)/documents/stock/$(sku)).data.qty;
      let after = getAfter(/databases/$(database)/documents/stock/$(sku)).data.qty;
      return before - after;
    }
    match /stock/{sku} {
      allow read: if true;
      allow update: if request.resource.data.qty >= 0
        && request.resource.data.qty < resource.data.qty
        && existsAfter(/databases/$(database)/documents/reservations/$(request.auth.uid + '-' + sku));
    }
    match /reservations/{id} {
      allow read: if resource.data.uid == request.auth.uid;
      allow create: if request.resource.data.uid == request.auth.uid
        && id == request.auth.uid + '-' + request.resource.data.sku
        && stockAfter(request.resource.data.sku) == request.resource.data.qty
        && request.resource.data.qty <= (request.auth.token.vip == true ? 10 : 2);
    }
  }
}`,
  seed: {
    "stock/apple": { qty: 5 },
    "stock/pear": { qty: 1 },
  },
  cases: [
    write("reserve 2, token without vip (a missing claim is an error, so deny)", alice, [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 2 }), update("stock/apple", { qty: 3 })], deny),
    write("reserve 2 with increment, vip", user("alice", { vip: true }), [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 2 }), update("stock/apple", { qty: increment(-2) })], { expect: "allow", policy: "the @cinderdb/policy engine checks each document of a batch alone" }),
    write("reserve 1, vip false", user("alice", { vip: false }), [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 1 }), update("stock/apple", { qty: 4 })], { expect: "allow", policy: "the @cinderdb/policy engine checks each document of a batch alone" }),
    write("reserve 3, not vip", alice, [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 3 }), update("stock/apple", { qty: 2 })], deny),
    write("reserve 3, vip", user("alice", { vip: true }), [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 3 }), update("stock/apple", { qty: 2 })], { expect: "allow", policy: "the @cinderdb/policy engine checks each document of a batch alone" }),
    write("reserve more than in stock", alice, [set("reservations/alice-pear", { uid: "alice", sku: "pear", qty: 2 }), update("stock/pear", { qty: -1 })], deny),
    write("reserve with a mismatched stock change", alice, [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 1 }), update("stock/apple", { qty: 3 })], deny),
    write("reserve without the stock change", alice, [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: 1 })], deny),
    write("stock change without a reservation", alice, [update("stock/apple", { qty: 4 })], deny),
    write("reserve for someone else", alice, [set("reservations/bob-apple", { uid: "bob", sku: "apple", qty: 1 }), update("stock/apple", { qty: 4 })], deny),
    write("raise the stock", alice, [set("reservations/alice-apple", { uid: "alice", sku: "apple", qty: -1 }), update("stock/apple", { qty: 6 })], deny),
    get("read stock", anon, "stock/apple", allow),
  ],
};
