# Security rules (firestore.rules and storage.rules)

`@cinderdb/rules` runs Firebase security rules files on Cinder without rewriting them.
It parses the rules language (rules_version 1 and 2), evaluates it with the semantics of Firebase's rules engine, and plugs into the two places Cinder makes access decisions: the realtime gateway's policy and the storage handler's `authorize` callback.
Every behaviour described here was checked against the Firestore and Storage emulators, and the differential suite that does this ships with the package.

## Using it

### Firestore

```ts
import { createRulesPolicy } from "@cinderdb/rules";

const policy = createRulesPolicy(firestoreRulesSource, { data: trustedReader });
startStandaloneGateway({ policy, allowCollectionGroupList: true, allowAnonymousWrites: true /* ... */ });
```

`createRulesPolicy` returns a gateway policy (`check`, `checkWrites`, `redact`).
`data` is a trusted document reader (`getDoc(path)`), used for `resource`, `get()`, `exists()`, `getAfter()` and `existsAfter()`.
Turn on the gateway's `allowCollectionGroupList` when the rules have `match /{path=**}/...` list rules, and `allowAnonymousWrites` when they let signed-out users write.
With those flags off the gateway refuses such requests before the rules run.

`compileFirestorePolicyRules(source)` returns the same rules as a `Rule[]` for `@cinderdb/policy`'s `createPolicy()`, so a rules file can sit next to hand-written TypeScript rules.
It is one catch-all rule (pattern `**`) with `read`, `list`, `listGroup`, `create`, `update` and `delete` hooks.
Pass `allowAnonymousWrites: true` to `createPolicy()` as well when the rules allow signed-out writes.
The policy engine adds a few limits of its own, listed under [Known differences](#known-differences).

### Storage

```ts
import { createStorageAuthorize, metadataReader } from "@cinderdb/rules";

createStorageHandler({
  secret,
  storage,
  authorize: createStorageAuthorize(storageRulesSource, {
    auth: (request) => verifyIdToken(request),
    getMetadata: metadataReader(storage),
    firestore: trustedReader,
  }),
});
```

`auth` turns the request into `{ uid, claims }` (claims are the ID token payload) or null.
`getMetadata` returns a stored object's metadata or null; `metadataReader(storage)` builds one from any `@google-cloud/storage`-shaped client, including Cinder's.
`firestore` serves `firestore.get()` and `firestore.exists()`.
`allowAnyContentType: true` keeps uploaded types inline even where Cinder's content type policy would serve them as downloads, which is what Firebase does; only use it when the rules check the content type.

### Checking a file

`cinder-rules check <file>...` reports, as `file:line:col: severity: message`:

- syntax errors;
- the compile errors Firebase reports at deploy time: a function defined twice in one scope, recursion and call cycles, a `let` that rebinds a name, an invalid regular expression literal, an out-of-range int literal, an empty match body, two recursive wildcards in one path;
- calls of functions, namespace members or methods that do not exist (Firebase accepts them at deploy time and fails them at runtime);
- storage conditions on upload fields Cinder cannot see (see below), and `get()` in storage rules or `firestore.get()` in Firestore rules.

Warnings cover undefined names, unknown method names in `allow` (Firebase ignores them) and `request.method` in storage rules.
The command exits 1 when there is an error, or with `--strict` when there is any problem, and `--json` prints a machine-readable report.

### Unit testing rules

`@cinderdb/rules/testing` mirrors `@firebase/rules-unit-testing`: `initializeTestEnvironment`, `authenticatedContext(uid, claims)`, `unauthenticatedContext()`, `withSecurityRulesDisabled`, `clearFirestore`, `clearStorage`, `cleanup`, `assertSucceeds` and `assertFails`.
Contexts have an in-memory `firestore()` (documents, collections, queries, collection groups, batches) and `storage()` (upload, getMetadata, updateMetadata, delete, list) that run through the same engine as production.
Field values are in Cinder's wire encoding; the module exports `serverTimestamp()`, `increment()`, `arrayUnion()`, `arrayRemove()`, `deleteField()`, `timestamp(date)` and `docRef(path)`.

## Semantics

### Matching

Every `allow` statement whose path matches the request and whose method covers it is tried, and the request is allowed when any of them is true.
An error inside a condition makes that statement false and nothing else.
`&&` and `||` are error tolerant on the side that does not decide the result, in either order, like Firebase.
In rules_version 2 a recursive wildcard matches zero or more segments anywhere in a path and binds a path; in version 1 it matches one or more trailing segments.
`{name=*}` is accepted as a one-segment wildcard, as the emulator does.

### Values

Integers are 64-bit with overflow errors, truncating division and a remainder with the sign of the dividend; float division by zero is infinite.
`1 == 1.0` is true at the top level, but lists and maps compare their elements strictly (`[1] != [1.0]`), and `in`, `hasAll`, `hasAny`, `hasOnly` and `removeAll` on lists are strict too, while sets and `diff()` compare numbers loosely.
Strings are UTF-16 for `size()` and indexing, compare by UTF-8 bytes like Firestore, and `lower()` / `upper()` only change ASCII letters.
Regular expressions are RE2: inline flags, named groups, POSIX classes and Unicode classes are translated to JavaScript, and lookaround, backreferences and repetition counts above 1000 are compile errors.
`replace()` uses Java replacement syntax (`$1`, `${name}`), and `string()` of a float prints like Java's `Double.toString`.
Timestamps keep microseconds, `math.round` rounds half up like Java, `math.floor` and `math.ceil` return floats, and `hashing.crc32` / `crc32c` return little-endian bytes.

### Queries

A `list` rule must hold for every document the query could return, so it is decided from the query alone, as in Firestore.
`resource.data` in a list rule is the map of fields the query constrains: an `==` filter gives a concrete value, range, `!=` and `not-in` filters give a value whose comparisons are decided only when the filters imply the answer, and an `int` bound in the rule is not proven by a `float` bound in the query.
`or`, `in` and `array-contains-any` filters are split into branches (at most 30), and every branch must be allowed.
`resource.id` and the document wildcard are unknown in a list rule, except when the query has a single `__name__ ==` filter.
`request.query.limit` is null without a limit, `offset` defaults to 0 and `orderBy` is a map of field to `ASC` or `DESC`.
For a collection-group query the recursive wildcard is a path whose segments are unknown: `path != null` holds and reading its segments is an error.

### Writes and batches

Each document of a batch is judged with `resource` (before) and `request.resource` (after all of the batch's writes to that document), and `getAfter()` / `existsAfter()` see every write of the batch.
`serverTimestamp()` equals `request.time`, and transforms (`increment`, `arrayUnion`, `arrayRemove`) are applied before the rules run.
Deleting a missing document runs the delete rule with `resource == null`.
A request may read at most 10 documents per operation and 20 per batch through `get()` and friends, counting repeated reads of one path once.

### Storage

The service root is `match /b/{bucket}/o` and `request.path` is `/b/<bucket>/o/<object path>`.
Reads of an object (download URL, metadata, bytes) are `get`, listing a folder is `list` (with an unknown file name, and never allowed by a rules_version 1 file), every upload is `create` (with `resource` set when it overwrites an object), a metadata update is `update` and a delete is `delete`; updates and deletes of missing objects run with `resource == null`.
`resource` is the stored metadata: name, bucket, generation, metageneration, size, timeCreated, updated, md5Hash, crc32c, etag, contentType, contentDisposition, contentEncoding, contentLanguage, cacheControl and the custom `metadata` map.
`request.resource` of an upload has name, bucket, size, contentType, timeCreated and updated; for a metadata update it is the stored object with the new content type.
`request.method` does not exist in storage rules.

## Known differences

These are the places where Cinder cannot match Firebase, and what happens instead.

- An upload's md5Hash, crc32c and etag are not known when it is signed, so `request.resource.md5Hash` and the like are errors and deny; `cinder-rules check` reports them.
  `request.resource.metadata` works: `@cinderdb/storage` passes the custom metadata of uploads (resumable ones at session start, which the chunks cannot change) and of metadata updates to `authorize`.
- Cinder stores numbers as JSON numbers, so a stored float with an integral value (`1.0`) reads back as an int and `x is float` is false for it.
- Through `compileFirestorePolicyRules` and `createPolicy`, the policy engine checks each document of a batch on its own (so `getAfter()` of another document in the batch sees the stored version), answers `__name__` queries with the get rule, denies deletes of missing documents and resolves `serverTimestamp()` to whole seconds (request.time is truncated to match).
  `createRulesPolicy` has none of these limits.
- `firestore.get()` and `firestore.exists()` in storage rules are covered by unit tests but not by the emulator diff, which would need the two emulators linked.
- Constructs that do not exist in Firebase (unknown functions and methods) fail at runtime on both, and `cinder-rules check` flags them.

## Parity suite

`bun run test:emulator` in `packages/rules` runs three differential suites; it needs the Firestore emulator on 127.0.0.1:18680 and the Storage emulator on 127.0.0.1:19698.

- `oracle/run-diff.ts`: 25 Firestore rules files and 1244 request cases (gets, queries, collection groups, writes, batches), each decided by the emulator, by `createRulesPolicy` and, for 1223 of them, by `createPolicy(compileFirestorePolicyRules(...))`.
  21 of the files are modelled on real apps (the Friendly Chat and Friendly Eats codelabs, the role-based access sample from the Firebase docs, multi-tenant SaaS, shops, chat rooms, usernames, leaderboards, IoT, a rules_version 1 file and others); the rest cover the expression language (523 expressions), query proving and write edge cases.
- `oracle/run-compile.ts`: 118 rules files the emulator accepts or rejects; `compileRules` must agree on each.
- `oracle/run-storage.ts`: 6 storage rules files and 91 request cases through the Storage emulator and `createStorageAuthorize`.

All three currently report zero mismatches.
The unit tests (`bun test src`) do not need an emulator and include end-to-end runs through the web SDK and the gateway (with local Postgres) and through `createStorageHandler`.
