// Write cases: create / update / delete, transforms, request.resource, diff(), batches and getAfter().

import type { RulesCase, RulesSuite } from "../oracle/harness";
import type { OracleWrite, Wire } from "../oracle/firestore";

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function self(coll, id) { return /databases/$(database)/documents/$(coll)/$(id); }
    match /w_create/{id} { allow create: if request.resource.data.owner == request.auth.uid; }
    match /w_keys/{id} { allow create: if request.resource.data.keys().hasOnly(['a', 'b']) && request.resource.data.keys().hasAll(['a']); }
    match /w_upd/{id} { allow update: if request.resource.data.diff(resource.data).affectedKeys().hasOnly(['count']); }
    match /w_ts/{id} { allow create: if request.resource.data.createdAt == request.time; }
    match /w_inc/{id} { allow update: if request.resource.data.count == resource.data.count + 1; }
    match /w_del/{id} { allow delete: if resource.data.owner == request.auth.uid; }
    match /w_delnull/{id} { allow delete: if resource == null; }
    match /w_anon/{id} { allow create: if request.auth == null; }
    match /w_id/{id} { allow create: if request.resource.id == id && request.resource.__name__ == self('w_id', id); }
    match /w_method/{id} { allow write: if request.method == 'create'; }
    match /w_counter/{id} { allow update: if true; }
    match /w_after/{id} {
      allow create: if getAfter(self('w_counter', 'c')).data.n == get(self('w_counter', 'c')).data.n + 1;
    }
    match /w_partner/{id} { allow create: if true; }
    match /w_existsAfter/{id} { allow create: if existsAfter(self('w_partner', id)); }
    match /w_size/{id} { allow create: if request.resource.data.size() <= 3; }
    match /w_type/{id} {
      allow create: if request.resource.data.n is int && request.resource.data.f is float && request.resource.data.t is timestamp;
    }
    match /w_merge/{id} { allow update: if request.resource.data.a == resource.data.a; }
    match /w_nested/{id} {
      allow update: if request.resource.data.settings.diff(resource.data.settings).affectedKeys().hasOnly(['theme']);
    }
    match /w_unchanged/{id} { allow update: if request.resource.data.diff(resource.data).unchangedKeys().hasAll(['owner']); }
    match /w_arr/{id} { allow update: if request.resource.data.tags.size() <= 3; }
    match /w_resnull/{id} { allow create: if resource == null; }
    match /w_resdata/{id} { allow create: if resource.data == null; }
    match /w_reqpath/{id} { allow create: if request.path == self('w_reqpath', id); }
    match /w_self/{id} { allow create: if get(self('w_self', id)) == null && getAfter(self('w_self', id)).data.x == 1; }
    match /w_gone/{id} { allow delete: if !existsAfter(self('w_gone', id)); }
    match /w_future/{id} { allow create: if request.resource.data.when > request.time; }
    match /w_upd_ts/{id} {
      allow update: if request.resource.data.updatedAt == request.time
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['title', 'updatedAt']);
    }
    match /w_query/{id} { allow create: if request.query == null; }
    match /w_rr/{id} { allow update: if request.resource.data.x == 2 && resource.data.x == 1; }
    match /w_nofield/{id} { allow create: if !('secret' in request.resource.data); }
    match /w_both/{id} {
      allow create: if request.resource.data.v == 1;
      allow update: if request.resource.data.v == resource.data.v + 1;
    }
    match /w_or/{id} {
      allow update: if request.resource.data.owner == resource.data.owner;
      allow update: if request.auth.token.admin == true;
    }
    match /w_wildget/{id} {
      allow create: if get(/databases/$(database)/documents/w_roles/$(request.auth.uid)).data.role == 'writer';
    }
    match /w_roles/{id} { allow read: if true; }
  }
}
`;

const ts = (s: number): Wire => ({ __t: "ts", s, n: 0 });
const U1 = { uid: "u1" };
const U2 = { uid: "u2" };
const ADMIN = { uid: "boss", claims: { admin: true } };
const NOW_PLUS_YEAR = Math.floor(Date.now() / 1000) + 365 * 86400;
const BATCH = "the @cinderdb/policy engine checks each document of a batch alone, so getAfter() of another document sees the stored version";

const set = (path: string, data: Record<string, Wire>, merge?: true | string[]): OracleWrite => ({ op: "set", path, data, ...(merge ? { merge } : {}) });
const update = (path: string, data: Record<string, Wire>): OracleWrite => ({ op: "update", path, data });
const del = (path: string): OracleWrite => ({ op: "delete", path });
const fv = (k: string, v?: Wire): Wire => ({ __fv: k, ...(v !== undefined ? { v } : {}) });

function w(name: string, writes: OracleWrite[], auth: RulesCase["auth"] = U1, policyEngineDiffers?: string): RulesCase {
  return { name, auth, op: { kind: "write", writes }, ...(policyEngineDiffers ? { policyEngineDiffers } : {}) };
}

export const writeSuite: RulesSuite = {
  name: "writes",
  rules: RULES,
  seed: {
    "w_create/existing": { owner: "u1" },
    "w_upd/a": { count: 1, name: "x" },
    "w_inc/a": { count: 1 },
    "w_del/a": { owner: "u1" },
    "w_del/b": { owner: "u2" },
    "w_delnull/a": { x: 1 },
    "w_method/a": { x: 1 },
    "w_counter/c": { n: 1 },
    "w_merge/a": { a: 1, b: 2 },
    "w_nested/a": { settings: { theme: "dark", lang: "en" } },
    "w_unchanged/a": { owner: "u1", x: 1 },
    "w_arr/a": { tags: ["a"] },
    "w_gone/a": { x: 1 },
    "w_upd_ts/a": { title: "t", updatedAt: ts(1600000000), owner: "u1" },
    "w_rr/a": { x: 1 },
    "w_both/a": { v: 1 },
    "w_or/a": { owner: "u1", n: 1 },
    "w_roles/u1": { role: "writer" },
    "w_roles/u2": { role: "reader" },
  },
  cases: [
    w("create owned by me", [set("w_create/x", { owner: "u1" })]),
    w("create owned by someone else", [set("w_create/x", { owner: "u2" })]),
    w("create, anonymous", [set("w_create/x", { owner: "u1" })], null),
    w("set on an existing doc is an update", [set("w_create/existing", { owner: "u1" })]),
    w("create with the create op", [{ op: "create", path: "w_create/y", data: { owner: "u1" } }]),
    w("keys hasOnly: a, b", [set("w_keys/x", { a: 1, b: 2 })]),
    w("keys hasOnly: a, c", [set("w_keys/x", { a: 1, c: 2 })]),
    w("keys hasAll a: only b", [set("w_keys/x", { b: 2 })]),
    w("diff: update count", [update("w_upd/a", { count: 2 })]),
    w("diff: update name", [update("w_upd/a", { name: "y" })]),
    w("diff: set same name, new count", [set("w_upd/a", { count: 2, name: "x" })]),
    w("diff: set dropping name", [set("w_upd/a", { count: 2 })]),
    w("diff: merge count", [set("w_upd/a", { count: 2 }, true)]),
    w("diff: merge fields [count]", [set("w_upd/a", { count: 5, name: "zzz" }, ["count"])]),
    w("diff: delete name field", [update("w_upd/a", { name: fv("delete") })]),
    w("diff: unchanged update", [update("w_upd/a", { count: 1 })]),
    w("serverTimestamp == request.time", [set("w_ts/x", { createdAt: fv("serverTimestamp") })]),
    w("fixed timestamp != request.time", [set("w_ts/x", { createdAt: ts(1600000000) })]),
    w("increment by 1", [update("w_inc/a", { count: fv("increment", 1) })]),
    w("increment by 2", [update("w_inc/a", { count: fv("increment", 2) })]),
    w("set count 2", [set("w_inc/a", { count: 2 })]),
    w("set count 2.5", [set("w_inc/a", { count: 2.5 })]),
    w("delete my doc", [del("w_del/a")]),
    w("delete someone else's doc", [del("w_del/b")]),
    w("delete a missing doc", [del("w_del/missing")]),
    w("delete missing, rule resource == null", [del("w_delnull/missing")], U1, "the @cinderdb/policy engine denies deleting a missing document"),
    w("delete existing, rule resource == null", [del("w_delnull/a")]),
    w("anonymous create allowed for anonymous", [set("w_anon/x", { a: 1 })], null),
    w("anonymous rule, signed in", [set("w_anon/x", { a: 1 })]),
    w("request.resource.id and __name__", [set("w_id/abc", { a: 1 })]),
    w("method create on new doc", [set("w_method/new", { a: 1 })]),
    w("method create on existing doc", [set("w_method/a", { a: 1 })]),
    w("method on delete", [del("w_method/a")]),
    w("getAfter: batch with counter bump", [update("w_counter/c", { n: 2 }), set("w_after/x", { a: 1 })], U1, BATCH),
    w("getAfter: batch with counter +2", [update("w_counter/c", { n: 3 }), set("w_after/x", { a: 1 })], U1, BATCH),
    w("getAfter: alone", [set("w_after/x", { a: 1 })]),
    w("getAfter: batch with increment", [update("w_counter/c", { n: fv("increment", 1) }), set("w_after/y", { a: 1 })], U1, BATCH),
    w("existsAfter: partner in the same batch", [set("w_partner/p", { a: 1 }), set("w_existsAfter/p", { a: 1 })], U1, BATCH),
    w("existsAfter: alone", [set("w_existsAfter/p", { a: 1 })]),
    w("existsAfter: partner after in the batch order", [set("w_existsAfter/q", { a: 1 }), set("w_partner/q", { a: 1 })], U1, BATCH),
    w("size <= 3: three fields", [set("w_size/x", { a: 1, b: 2, c: 3 })]),
    w("size <= 3: four fields", [set("w_size/x", { a: 1, b: 2, c: 3, d: 4 })]),
    w("types ok", [set("w_type/x", { n: 1, f: 1.5, t: ts(1600000000) })]),
    w("types: n is a float", [set("w_type/x", { n: 1.5, f: 1.5, t: ts(1600000000) })]),
    w("types: t serverTimestamp", [set("w_type/x", { n: 1, f: 1.5, t: fv("serverTimestamp") })]),
    w("merge keeps a: update b", [update("w_merge/a", { b: 3 })]),
    w("merge keeps a: update a", [update("w_merge/a", { a: 2 })]),
    w("merge keeps a: set merge b", [set("w_merge/a", { b: 3 }, true)]),
    w("merge keeps a: set without a", [set("w_merge/a", { b: 3 })]),
    w("nested: settings.theme", [update("w_nested/a", { "settings.theme": "light" })]),
    w("nested: settings.lang", [update("w_nested/a", { "settings.lang": "fr" })]),
    w("nested: merge settings.theme", [set("w_nested/a", { settings: { theme: "x" } }, true)]),
    w("nested: replace settings", [set("w_nested/a", { settings: { theme: "x" } })]),
    w("nested: delete settings.lang", [update("w_nested/a", { "settings.lang": fv("delete") })]),
    w("unchanged owner: x", [update("w_unchanged/a", { x: 2 })]),
    w("unchanged owner: owner", [update("w_unchanged/a", { owner: "u2" })]),
    w("arrayUnion two", [update("w_arr/a", { tags: fv("arrayUnion", ["b", "c"]) })]),
    w("arrayUnion three", [update("w_arr/a", { tags: fv("arrayUnion", ["b", "c", "d"]) })]),
    w("arrayUnion with a duplicate", [update("w_arr/a", { tags: fv("arrayUnion", ["a", "b", "c"]) })]),
    w("arrayRemove", [update("w_arr/a", { tags: fv("arrayRemove", ["a"]) })]),
    w("resource == null on create", [set("w_resnull/x", { a: 1 })]),
    w("resource.data on create", [set("w_resdata/x", { a: 1 })]),
    w("request.path on create", [set("w_reqpath/x", { a: 1 })]),
    w("get self null, getAfter self", [set("w_self/x", { x: 1 })]),
    w("get self null, getAfter self wrong", [set("w_self/x", { x: 2 })]),
    w("!existsAfter on delete", [del("w_gone/a")]),
    w("future timestamp", [set("w_future/x", { when: ts(NOW_PLUS_YEAR) })]),
    w("past timestamp", [set("w_future/x", { when: ts(1600000000) })]),
    w("updatedAt serverTimestamp", [update("w_upd_ts/a", { title: "new", updatedAt: fv("serverTimestamp") })]),
    w("updatedAt fixed", [update("w_upd_ts/a", { title: "new", updatedAt: ts(1700000000) })]),
    w("updatedAt and owner", [update("w_upd_ts/a", { owner: "u2", updatedAt: fv("serverTimestamp") })]),
    w("request.query on a write", [set("w_query/x", { a: 1 })]),
    w("request.resource vs resource", [update("w_rr/a", { x: 2 })]),
    w("no secret field", [set("w_nofield/x", { a: 1 })]),
    w("secret field", [set("w_nofield/x", { secret: 1 })]),
    w("create v == 1", [set("w_both/new", { v: 1 })]),
    w("create v == 2", [set("w_both/new", { v: 2 })]),
    w("update v + 1", [update("w_both/a", { v: 2 })]),
    w("update v + 2", [update("w_both/a", { v: 3 })]),
    w("two update statements: owner kept", [update("w_or/a", { n: 2 })]),
    w("two update statements: owner changed", [update("w_or/a", { owner: "u3" })]),
    w("two update statements: admin", [update("w_or/a", { owner: "u3" })], ADMIN),
    w("role from another doc: writer", [set("w_wildget/x", { a: 1 })]),
    w("role from another doc: reader", [set("w_wildget/x", { a: 1 })], U2),
    w("role from another doc: anonymous", [set("w_wildget/x", { a: 1 })], null),
    w("batch: one allowed, one denied", [set("w_create/m", { owner: "u1" }), set("w_create/n", { owner: "u2" })]),
    w("batch: both allowed", [set("w_create/m", { owner: "u1" }), set("w_keys/n", { a: 1 })]),
    w("batch: two increments on one doc", [update("w_inc/a", { count: fv("increment", 1) }), update("w_inc/a", { count: fv("increment", 1) })]),
    w("batch: set then update same doc", [set("w_size/z", { a: 1 }), update("w_size/z", { b: 2 })]),
  ],
};
