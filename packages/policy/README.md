# @cinderdb/policy

Access rules for browser clients of cinder, written in TypeScript instead of the Firestore rules language.
The gateway (`@cinderdb/realtime`, `@cinderdb/server`) checks every browser read, query and write against them.
Server code (`@cinderdb/admin`, the REST API) is trusted and never goes through a policy.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firestore is a trademark of Google LLC.

## Quick start

```ts
import { createPolicy, someConstraintAllows, type Rule } from "@cinderdb/policy";

const rules: Rule[] = [
  {
    name: "posts",
    pattern: "posts/{postId}",
    read: (r, doc) => !!doc && (doc.published === true || doc.authorId === r.v.uid),
    // Queries must be provable from the query itself, like Firestore's `list` rules.
    list: (r) => someConstraintAllows(r.spec, "published", (v) => v === true),
    create: (r, after) => !!r.v.uid && after.authorId === r.v.uid,
    update: (r, before, after) => before.authorId === r.v.uid && after.authorId === r.v.uid,
    delete: (r, before) => before.authorId === r.v.uid,
  },
];

const policy = createPolicy({ rules, data: trustedReader });
```

`trustedReader` reads documents for rules that look at other documents (`await r.L.get("teams/t1")`).
`@cinderdb/server` passes one for you.
A full example is in [examples/blog-policy.ts](examples/blog-policy.ts).

## How it decides

- Rules are tried in order; the first pattern that matches the path is used.
  Patterns use literal segments, `{name}` (one segment) and a final `**`.
- Deny by default: a path with no rule, a missing hook, malformed input and any thrown error all deny.
- `read(r, doc)`, `list(r)`, `create(r, after)`, `update(r, before, after, { changed })`, `delete(r, before)`.
- `hidden(r, doc)` strips fields from what the caller reads and refuses writes to them.
  `writeOnly(r, doc)` strips fields from reads but keeps them writable (dotted paths allowed).
  A rule with either must list every field they can return in `secretFields`: no query may filter, order or page on those, and `createPolicy` throws if it is missing.
- `checkWrites(ctx, ops)` judges a batch the way Firestore does: several ops on one document are folded into one change, so the rule compares the stored document with the final result.
- With a reader that has `getDocWithVersion`, checks report the version of every document they read; the gateway commits only if none of them changed in between and checks again otherwise.
- Collection-group queries are always denied for browsers.

## Tests

```sh
bun test
```

## What does not work

- This is not the Firestore rules language; to run an existing `firestore.rules` file, use [`@cinderdb/rules`](../rules), which compiles it to a `Rule` for this engine.
- Rules that read other documents see them as they were before the batch (Firestore's `get()`); there is no `getAfter()`.
- Collection-group queries from browsers cannot be allowed.
- `list` rules see only the query, never the results (as in Firestore), so "only return my documents" must be a filter the rule can prove.
