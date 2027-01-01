// List (query) cases: Firestore judges a query from its constraints, not from the documents it returns.

import type { RulesCase, RulesSuite } from "../oracle/harness";
import type { OracleFilter, OracleQuery } from "../oracle/firestore";

const RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /own/{id} { allow list: if resource.data.owner == request.auth.uid; }
    match /pub/{id} { allow list: if resource.data.visibility == 'public' || resource.data.owner == request.auth.uid; }
    match /age/{id} { allow list: if resource.data.age > 18; }
    match /agege/{id} { allow list: if resource.data.age >= 18; }
    match /agelt/{id} { allow list: if resource.data.age < 65; }
    match /mem/{id} { allow list: if request.auth.uid in resource.data.members; }
    match /lim/{id} { allow list: if request.query.limit <= 10; }
    match /limnull/{id} { allow list: if request.query.limit == null; }
    match /off/{id} { allow list: if request.query.offset == null; }
    match /obmap/{id} { allow list: if request.query.orderBy is map; }
    match /oblist/{id} { allow list: if request.query.orderBy is list; }
    match /obnull/{id} { allow list: if request.query.orderBy == null; }
    match /inq/{id} { allow list: if resource.data.status in ['a', 'b']; }
    match /eqin/{id} { allow list: if resource.data.status == 'a'; }
    match /ne/{id} { allow list: if resource.data.x != 'secret'; }
    match /neg/{id} { allow list: if !(resource.data.x == 'secret'); }
    match /idv/{id} { allow list: if id == 'x'; }
    match /rid/{id} { allow list: if resource.id == 'x'; }
    match /rname/{id} { allow list: if resource.__name__ == /databases/$(database)/documents/rname/x; }
    match /nest/{id} { allow list: if resource.data.a.b == 1; }
    match /rpath/{id} { allow list: if request.path == /databases/$(database)/documents/rpath; }
    match /rpath2/{id} { allow list: if request.path == /databases/$(database)/documents/rpath2/$(id); }
    match /rnn/{id} { allow list: if resource != null; }
    match /keys/{id} { allow list: if resource.data.keys().hasAll(['a']); }
    match /typ/{id} { allow list: if resource.data.age is int; }
    match /getq/{id} { allow list: if get(/databases/$(database)/documents/groups/$(resource.data.group)).data.open == true; }
    match /auth/{id} { allow list: if request.auth != null; }
    match /both/{id} { allow list: if resource.data.owner == request.auth.uid && resource.data.status == 'a'; }
    match /dataget/{id} { allow list: if resource.data.get('owner', null) == request.auth.uid; }
    match /size/{id} { allow list: if resource.data.tags.size() < 5; }
    match /bool/{id} { allow list: if resource.data.published; }
    match /mixed/{id} { allow list: if resource.data.published == true && request.query.limit <= 20; }
    match /ac/{id} { allow list: if 'x' in resource.data.tags; }
    match /{path=**}/posts/{post} { allow list: if resource.data.published == true; }
    match /users/{uid}/notes/{note} { allow list: if request.auth.uid == uid; }
    match /{path=**}/notes/{note} { allow list: if resource.data.shared == true; }
    match /{path=**}/items/{item} { allow list: if path != null; }
    match /deep/{a}/sub/{b} { allow list: if a == 'x'; }
    match /{path=**}/cg0/{x} { allow list: if path != null; }
    match /{path=**}/cg1/{x} { allow list: if path == null; }
    match /{path=**}/cg2/{x} { allow list: if path is path; }
    match /{path=**}/cg3/{x} { allow list: if path is string; }
    match /{path=**}/cg4/{x} { allow list: if string(path) == ''; }
    match /{path=**}/cg5/{x} { allow list: if path == /a/b; }
    match /{path=**}/cg6/{x} { allow list: if path[0] == 'a'; }
    match /{path=**}/cg7/{x} { allow list: if x != null; }
    match /{path=**}/cg8/{x} { allow list: if database == '(default)'; }
    match /{path=**}/cg9/{x} { allow list: if request.path != null; }
    match /{path=**}/cg10/{x} { allow list: if true; }
  }
}
`;

const U1 = { uid: "u1" };
const where = (field: string, op: string, value: unknown): OracleFilter => ({ field, op, value: value as never });
const q = (parent: string, w: OracleFilter[] = [], extra: Partial<OracleQuery> = {}): OracleQuery => ({ parent, where: w, ...extra });

function c(name: string, query: OracleQuery, auth: RulesCase["auth"] = U1, policyEngineDiffers?: string): RulesCase {
  return { name, auth, op: { kind: "list", query }, ...(policyEngineDiffers ? { policyEngineDiffers } : {}) };
}

const NAME = "the @cinderdb/policy engine answers __name__ queries with the get rule";

export const querySuite: RulesSuite = {
  name: "queries",
  rules: RULES,
  seed: { "groups/g1": { open: true }, "groups/g2": { open: false }, "own/a": { owner: "u1" } },
  cases: [
    c("own: no filter", q("own")),
    c("own: owner == uid", q("own", [where("owner", "==", "u1")])),
    c("own: owner == other", q("own", [where("owner", "==", "u2")])),
    c("own: owner in [uid]", q("own", [where("owner", "in", ["u1"])])),
    c("own: owner in [uid, other]", q("own", [where("owner", "in", ["u1", "u2"])])),
    c("own: owner == uid, anonymous", q("own", [where("owner", "==", "u1")]), null),
    c("own: owner == uid and other filter", q("own", [where("owner", "==", "u1"), where("x", ">", 1)])),
    c("own: or(owner == uid, owner == uid)", q("own", [{ op: "or", filters: [where("owner", "==", "u1"), where("owner", "==", "u1")] }])),
    c("own: or(owner == uid, x == 1)", q("own", [{ op: "or", filters: [where("owner", "==", "u1"), where("x", "==", 1)] }])),
    c("own: owner >= uid", q("own", [where("owner", ">=", "u1")])),
    c("own: owner != other", q("own", [where("owner", "!=", "u2")])),
    c("pub: visibility == public", q("pub", [where("visibility", "==", "public")])),
    c("pub: owner == uid", q("pub", [where("owner", "==", "u1")])),
    c("pub: visibility == private", q("pub", [where("visibility", "==", "private")])),
    c("pub: or(public, mine)", q("pub", [{ op: "or", filters: [where("visibility", "==", "public"), where("owner", "==", "u1")] }])),
    c("pub: or(public, private)", q("pub", [{ op: "or", filters: [where("visibility", "==", "public"), where("visibility", "==", "private")] }])),
    c("pub: visibility in [public]", q("pub", [where("visibility", "in", ["public"])])),
    c("age: age > 18", q("age", [where("age", ">", 18)])),
    c("age: age > 20", q("age", [where("age", ">", 20)])),
    c("age: age >= 19", q("age", [where("age", ">=", 19)])),
    c("age: age >= 18", q("age", [where("age", ">=", 18)])),
    c("age: age > 10", q("age", [where("age", ">", 10)])),
    c("age: age == 30", q("age", [where("age", "==", 30)])),
    c("age: age == 5", q("age", [where("age", "==", 5)])),
    c("age: age in [20, 30]", q("age", [where("age", "in", [20, 30])])),
    c("age: age in [20, 3]", q("age", [where("age", "in", [20, 3])])),
    c("age: none", q("age")),
    c("age: age < 30", q("age", [where("age", "<", 30)])),
    c("age: age > 18.5", q("age", [where("age", ">", 18.5)])),
    c("agege: age > 18", q("agege", [where("age", ">", 18)])),
    c("agege: age >= 18", q("agege", [where("age", ">=", 18)])),
    c("agege: age > 17", q("agege", [where("age", ">", 17)])),
    c("agelt: age < 65", q("agelt", [where("age", "<", 65)])),
    c("agelt: age <= 64", q("agelt", [where("age", "<=", 64)])),
    c("agelt: age <= 65", q("agelt", [where("age", "<=", 65)])),
    c("agelt: age > 1 and age < 30", q("agelt", [where("age", ">", 1), where("age", "<", 30)])),
    c("mem: members array-contains uid", q("mem", [where("members", "array-contains", "u1")])),
    c("mem: members array-contains other", q("mem", [where("members", "array-contains", "u2")])),
    c("mem: members array-contains-any [uid]", q("mem", [where("members", "array-contains-any", ["u1"])])),
    c("mem: members array-contains-any [uid, other]", q("mem", [where("members", "array-contains-any", ["u1", "u2"])])),
    c("mem: none", q("mem")),
    c("lim: limit 5", q("lim", [], { limit: 5 })),
    c("lim: limit 10", q("lim", [], { limit: 10 })),
    c("lim: limit 11", q("lim", [], { limit: 11 })),
    c("lim: no limit", q("lim")),
    c("limnull: no limit", q("limnull")),
    c("limnull: limit 3", q("limnull", [], { limit: 3 })),
    c("off: no offset", q("off")),
    c("off: offset 2", q("off", [], { offset: 2 })),
    c("obmap: orderBy a", q("obmap", [], { orderBy: [{ field: "a", dir: "asc" }] })),
    c("obmap: none", q("obmap")),
    c("oblist: orderBy a", q("oblist", [], { orderBy: [{ field: "a", dir: "asc" }] })),
    c("obnull: none", q("obnull")),
    c("obnull: orderBy a", q("obnull", [], { orderBy: [{ field: "a", dir: "asc" }] })),
    c("inq: status == a", q("inq", [where("status", "==", "a")])),
    c("inq: status in [a, b]", q("inq", [where("status", "in", ["a", "b"])])),
    c("inq: status in [a, c]", q("inq", [where("status", "in", ["a", "c"])])),
    c("inq: none", q("inq")),
    c("eqin: status in [a]", q("eqin", [where("status", "in", ["a"])])),
    c("eqin: status in [a, a]", q("eqin", [where("status", "in", ["a", "a"])])),
    c("ne: x != secret", q("ne", [where("x", "!=", "secret")])),
    c("ne: x not-in [secret, y]", q("ne", [where("x", "not-in", ["secret", "y"])])),
    c("ne: x == public", q("ne", [where("x", "==", "public")])),
    c("ne: none", q("ne")),
    c("neg: x != secret", q("neg", [where("x", "!=", "secret")])),
    c("neg: x == public", q("neg", [where("x", "==", "public")])),
    c("idv: none", q("idv")),
    c("idv: __name__ == x", q("idv", [where("__name__", "==", "idv/x")]), U1, NAME),
    c("rid: __name__ == x", q("rid", [where("__name__", "==", "rid/x")]), U1, NAME),
    c("rid: none", q("rid")),
    c("rname: __name__ == x", q("rname", [where("__name__", "==", "rname/x")]), U1, NAME),
    c("nest: a.b == 1", q("nest", [where("a.b", "==", 1)])),
    c("nest: a == {b: 1}", q("nest", [where("a", "==", { b: 1 })])),
    c("nest: a.b == 2", q("nest", [where("a.b", "==", 2)])),
    c("nest: none", q("nest")),
    c("rpath: none", q("rpath")),
    c("rpath2: none", q("rpath2")),
    c("rnn: none", q("rnn")),
    c("keys: none", q("keys")),
    c("keys: a == 1", q("keys", [where("a", "==", 1)])),
    c("typ: age == 5", q("typ", [where("age", "==", 5)])),
    c("typ: age > 5", q("typ", [where("age", ">", 5)])),
    c("getq: group == g1", q("getq", [where("group", "==", "g1")])),
    c("getq: group == g2", q("getq", [where("group", "==", "g2")])),
    c("getq: group in [g1, g2]", q("getq", [where("group", "in", ["g1", "g2"])])),
    c("getq: none", q("getq")),
    c("auth: signed in", q("auth")),
    c("auth: anonymous", q("auth"), null),
    c("both: owner and status", q("both", [where("owner", "==", "u1"), where("status", "==", "a")])),
    c("both: owner only", q("both", [where("owner", "==", "u1")])),
    c("dataget: owner == uid", q("dataget", [where("owner", "==", "u1")])),
    c("size: none", q("size")),
    c("bool: published == true", q("bool", [where("published", "==", true)])),
    c("bool: published == false", q("bool", [where("published", "==", false)])),
    c("mixed: published, limit 20", q("mixed", [where("published", "==", true)], { limit: 20 })),
    c("mixed: published, limit 21", q("mixed", [where("published", "==", true)], { limit: 21 })),
    c("mixed: published, no limit", q("mixed", [where("published", "==", true)])),
    c("ac: tags array-contains x", q("ac", [where("tags", "array-contains", "x")])),
    c("ac: tags array-contains y", q("ac", [where("tags", "array-contains", "y")])),
    c("group posts: published", { parent: "", collectionId: "posts", allDescendants: true, where: [where("published", "==", true)] }, U1),
    c("group posts: none", { parent: "", collectionId: "posts", allDescendants: true }, U1),
    c("plain posts: published", q("posts", [where("published", "==", true)])),
    c("nested posts: published", q("users/u1/posts", [where("published", "==", true)])),
    c("nested posts: none", q("users/u1/posts")),
    c("notes: own user", q("users/u1/notes")),
    c("notes: other user", q("users/u2/notes")),
    c("notes: other user shared", q("users/u2/notes", [where("shared", "==", true)])),
    c("group notes: shared", { parent: "", collectionId: "notes", allDescendants: true, where: [where("shared", "==", true)] }, U1),
    c("group notes: none", { parent: "", collectionId: "notes", allDescendants: true }, U1),
    c("group notes under users/u1", { parent: "users/u1", collectionId: "notes", allDescendants: true }, U1),
    c("group items: path wildcard", { parent: "", collectionId: "items", allDescendants: true }, U1),
    c("items: path wildcard", q("a/b/items")),
    c("items: root", q("items")),
    c("deep: a == x", q("deep/x/sub")),
    c("deep: a == y", q("deep/y/sub")),
    c("unmatched collection", q("nothing")),
    c("cg0 path != null: group at root", { parent: "", collectionId: "cg0", allDescendants: true }, U1),
    c("cg0 path != null: group under a/b", { parent: "a/b", collectionId: "cg0", allDescendants: true }, U1),
    c("cg0 path != null: plain a/b/cg0", q("a/b/cg0")),
    c("cg1 path == null: group at root", { parent: "", collectionId: "cg1", allDescendants: true }, U1),
    c("cg1 path == null: group under a/b", { parent: "a/b", collectionId: "cg1", allDescendants: true }, U1),
    c("cg1 path == null: plain a/b/cg1", q("a/b/cg1")),
    c("cg2 path is path: group at root", { parent: "", collectionId: "cg2", allDescendants: true }, U1),
    c("cg2 path is path: group under a/b", { parent: "a/b", collectionId: "cg2", allDescendants: true }, U1),
    c("cg2 path is path: plain a/b/cg2", q("a/b/cg2")),
    c("cg3 path is string: group at root", { parent: "", collectionId: "cg3", allDescendants: true }, U1),
    c("cg3 path is string: group under a/b", { parent: "a/b", collectionId: "cg3", allDescendants: true }, U1),
    c("cg3 path is string: plain a/b/cg3", q("a/b/cg3")),
    c("cg4 string(path) == '': group at root", { parent: "", collectionId: "cg4", allDescendants: true }, U1),
    c("cg4 string(path) == '': group under a/b", { parent: "a/b", collectionId: "cg4", allDescendants: true }, U1),
    c("cg4 string(path) == '': plain a/b/cg4", q("a/b/cg4")),
    c("cg5 path == /a/b: group at root", { parent: "", collectionId: "cg5", allDescendants: true }, U1),
    c("cg5 path == /a/b: group under a/b", { parent: "a/b", collectionId: "cg5", allDescendants: true }, U1),
    c("cg5 path == /a/b: plain a/b/cg5", q("a/b/cg5")),
    c("cg6 path[0] == 'a': group at root", { parent: "", collectionId: "cg6", allDescendants: true }, U1),
    c("cg6 path[0] == 'a': group under a/b", { parent: "a/b", collectionId: "cg6", allDescendants: true }, U1),
    c("cg6 path[0] == 'a': plain a/b/cg6", q("a/b/cg6")),
    c("cg7 x != null: group at root", { parent: "", collectionId: "cg7", allDescendants: true }, U1),
    c("cg7 x != null: group under a/b", { parent: "a/b", collectionId: "cg7", allDescendants: true }, U1),
    c("cg7 x != null: plain a/b/cg7", q("a/b/cg7")),
    c("cg8 database == '(default)': group at root", { parent: "", collectionId: "cg8", allDescendants: true }, U1),
    c("cg8 database == '(default)': group under a/b", { parent: "a/b", collectionId: "cg8", allDescendants: true }, U1),
    c("cg8 database == '(default)': plain a/b/cg8", q("a/b/cg8")),
    c("cg9 request.path != null: group at root", { parent: "", collectionId: "cg9", allDescendants: true }, U1),
    c("cg9 request.path != null: group under a/b", { parent: "a/b", collectionId: "cg9", allDescendants: true }, U1),
    c("cg9 request.path != null: plain a/b/cg9", q("a/b/cg9")),
    c("cg10 true: group at root", { parent: "", collectionId: "cg10", allDescendants: true }, U1),
    c("cg10 true: group under a/b", { parent: "a/b", collectionId: "cg10", allDescendants: true }, U1),
    c("cg10 true: plain a/b/cg10", q("a/b/cg10")),
  ],
};
