# @cinderdb/rules

Runs your existing `firestore.rules` and `storage.rules` on Cinder.
It is a parser and evaluator for the Firebase security rules language (rules_version 1 and 2), checked against the Firestore and Storage emulators' rules engines.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Firestore are trademarks of Google LLC.

## Firestore rules as the gateway policy

```ts
import { readFileSync } from "node:fs";
import { createRulesPolicy } from "@cinderdb/rules";

const policy = createRulesPolicy(readFileSync("firestore.rules", "utf8"), { data: trustedReader });

startStandaloneGateway({
  policy,
  allowCollectionGroupList: true, // only if your rules have {path=**} list rules
  allowAnonymousWrites: true, // only if your rules let signed-out users write
  // ...
});
```

`trustedReader` is any `PolicyData` (`getDoc(path)`), the same reader `@cinderdb/policy` uses; it serves `get()`, `exists()`, `getAfter()` and `existsAfter()`.
`createRulesPolicy` is the exact implementation: batches see each other's writes in `getAfter()`, queries are proven from their constraints like Firestore does, and signed-out callers reach the rules when the gateway lets them.

To mix rules files with hand-written TypeScript rules, `compileFirestorePolicyRules(source)` returns a `Rule[]` for `createPolicy()` (pass `allowAnonymousWrites: true` there too).
That path inherits the policy engine's limits; see [docs/rules.md](../../docs/rules.md).

## Storage rules as the storage `authorize`

```ts
import { createStorageHandler } from "@cinderdb/storage/server";
import { createStorageAuthorize, metadataReader } from "@cinderdb/rules";

createStorageHandler({
  secret,
  storage,
  authorize: createStorageAuthorize(readFileSync("storage.rules", "utf8"), {
    auth: (request) => verifyIdToken(request), // { uid, claims } or null
    getMetadata: metadataReader(storage),
    firestore: trustedReader, // for firestore.get() / firestore.exists()
  }),
});
```

## Checking a rules file

```sh
npx cinder-rules check firestore.rules storage.rules
```

It prints `file:line:col: severity: message` for syntax errors, the compile errors Firebase reports at deploy time, and everything Cinder cannot run, and exits 1 when there is an error (`--strict` also fails on warnings, `--json` prints a report).

## Unit tests without an emulator

`@cinderdb/rules/testing` has the shape of `@firebase/rules-unit-testing`:

```ts
import { assertFails, assertSucceeds, initializeTestEnvironment, serverTimestamp } from "@cinderdb/rules/testing";

const env = await initializeTestEnvironment({ firestore: { rules }, storage: { rules: storageRules } });
await env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc("posts/p1").set({ owner: "alice" }));
const alice = env.authenticatedContext("alice", { admin: true });
await assertSucceeds(alice.firestore().doc("posts/p1").get());
await assertFails(env.unauthenticatedContext().firestore().collection("posts").get());
```

## Parity

`bun run test:emulator` (with the Firestore emulator on 127.0.0.1:18680 and the Storage emulator on 127.0.0.1:19698) diffs every case of the corpus against the emulators.
See [docs/rules.md](../../docs/rules.md) for the numbers and the known differences.
