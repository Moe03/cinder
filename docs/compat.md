# Compat (v8) API

`@cinderdb/compat` is the namespaced Firebase API, the one you know from Firebase v8 and from `firebase/compat/*`.
It covers `firebase.initializeApp`, `firebase.firestore()`, `firebase.auth()` and `firebase.storage()`, on top of the modular Cinder packages.
An app written against the v8 API moves to Cinder by changing its imports.

## Install and import

```sh
bun add @cinderdb/compat @cinderdb/web @cinderdb/auth @cinderdb/storage
```

`@cinderdb/web` is required.
`@cinderdb/auth` and `@cinderdb/storage` are optional peers: install the ones whose services you use.

| Firebase | Cinder |
|---|---|
| `import firebase from "firebase/compat/app"` | `import firebase from "@cinderdb/compat/app"` |
| `import "firebase/compat/firestore"` | `import "@cinderdb/compat/firestore"` |
| `import "firebase/compat/auth"` | `import "@cinderdb/compat/auth"` |
| `import "firebase/compat/storage"` | `import "@cinderdb/compat/storage"` |
| `import firebase from "firebase/compat"` (everything) | `import firebase from "@cinderdb/compat"` |

As in Firebase, each service module adds itself to `firebase` when you import it, so import the ones you use once, at startup.

## Configure

Pass your Firebase config as before, plus the URLs of your Cinder servers in `cinder`:

```ts
import firebase from "@cinderdb/compat/app";
import "@cinderdb/compat/auth";
import "@cinderdb/compat/firestore";
import "@cinderdb/compat/storage";

firebase.initializeApp({
  apiKey: "...",
  projectId: "my-app",
  storageBucket: "my-app.appspot.com",
  cinder: {
    firestoreUrl: "wss://db.example.com/docstore/ws",
    authUrl: "https://auth.example.com",
    storageUrl: "https://files.example.com/storage",
  },
});
```

From there the v8 code is unchanged:

```ts
const db = firebase.firestore();
const user = (await firebase.auth().signInWithEmailAndPassword(email, password)).user;

await db.collection("restaurants").doc("golden-wok").set({ name: "Golden Wok", avgRating: 0, numRatings: 0 });
const unsubscribe = db
  .collection("restaurants")
  .where("city", "==", "Cairo")
  .orderBy("avgRating", "desc")
  .limit(10)
  .onSnapshot((snap) => render(snap.docs));

await db.runTransaction(async (tx) => {
  const r = await tx.get(db.doc("restaurants/golden-wok"));
  tx.update(r.ref, { numRatings: r.get("numRatings") + 1 });
});

await firebase.storage().ref(`avatars/${user!.uid}.png`).put(file);
```

## One instance with the modular API

Every compat object wraps a modular one, exactly as Firebase's compat layer does.
`firebase.firestore()` is a thin wrapper around `getFirestore(app)` from `@cinderdb/web`, so both see the same cache, the same listeners and the same pending writes.
That means you can migrate one screen at a time from v8 to modular calls.

```ts
import { getModularInstance } from "@cinderdb/compat";
import { doc, onSnapshot } from "@cinderdb/web";

const db = firebase.firestore();
onSnapshot(doc(getModularInstance(db), "rooms/r1"), (s) => console.log(s.data()));
db.doc("rooms/r1").set({ topic: "hello" }); // the modular listener sees it at once, with hasPendingWrites
```

`getModularInstance` works on apps, Firestore, references, queries, snapshots, Auth, users, Storage and storage references.
`Timestamp` and `GeoPoint` are the modular classes themselves, and `Blob`, `FieldPath` and `FieldValue` wrap their modular counterparts.

## What is covered

Firestore:

- `firebase.firestore()` and `app.firestore()`, `settings()` (before first use), `enablePersistence()`, `clearPersistence()`, `enableNetwork()`, `disableNetwork()`, `waitForPendingWrites()`, `onSnapshotsInSync()`, `terminate()`.
- `loadBundle()` (a bundle built by `@cinderdb/admin` or firebase-admin) and `namedQuery()`, which gives a compat `Query`.
- `collection()`, `doc()`, `collectionGroup()`, `batch()`, `runTransaction()`.
- `DocumentReference` with `get({ source })`, `set` (merge and mergeFields), `update` (object and field-value pairs), `delete`, `onSnapshot` (all four call forms), `collection`, `parent`, `isEqual`, `withConverter`.
- `Query` with `where`, `orderBy`, `limit`, `limitToLast`, `startAt`, `startAfter`, `endAt`, `endBefore` (values or snapshots), `get`, `onSnapshot`, `isEqual`, `withConverter`.
- `DocumentSnapshot` (`exists` is a property, as in v8), `QuerySnapshot` with `docs`, `size`, `empty`, `forEach`, `docChanges()`.
- `FieldValue` (`serverTimestamp`, `delete`, `increment`, `arrayUnion`, `arrayRemove`), `FieldPath` (with `documentId()`), `Blob`, `Timestamp`, `GeoPoint`, `FirestoreError` and `CACHE_SIZE_UNLIMITED`.

Auth:

- `firebase.auth()`, `currentUser`, `onAuthStateChanged` and `onIdTokenChanged` (functions or observers), `authStateReady()`.
- Sign-up and sign-in by email and password with `createUserWithEmailAndPassword`, `signInWithEmailAndPassword`, `signInWithCredential` with `EmailAuthProvider.credential`, password reset (`sendPasswordResetEmail`, `verifyPasswordResetCode`, `confirmPasswordReset`) and `applyActionCode`.
- `signInWithCustomToken`, email links (`sendSignInLinkToEmail`, `isSignInWithEmailLink`, `signInWithEmailLink`; a link creates the account, as in Firebase) and `signInWithPopup` / `signInWithRedirect` / `getRedirectResult` with the provider classes in browsers.
- `signInAnonymously`, and `user.linkWithCredential` to upgrade an anonymous user to email and password (same uid), plus `linkWithPopup`, `linkWithRedirect` and `unlink`.
- Phone sign-in: `signInWithPhoneNumber`, `new firebase.auth.PhoneAuthProvider(auth).verifyPhoneNumber` with `PhoneAuthProvider.credential`, `new firebase.auth.RecaptchaVerifier(container, parameters, app)` (the v8 argument order), `user.linkWithPhoneNumber`, `reauthenticateWithPhoneNumber` and `updatePhoneNumber`; `confirm(code)` resolves a v8 `UserCredential`.
- `fetchSignInMethodsForEmail` (with email enumeration protection on, the default, it answers `[]`, as Firebase does), `checkActionCode` and `user.multiFactor`.
- `User` with `isAnonymous`, `providerData`, `getIdToken`, `getIdTokenResult`, `reload`, `updateProfile`, `updatePassword`, `updateEmail`, `verifyBeforeUpdateEmail`, `sendEmailVerification`, `reauthenticateWithCredential`, `delete` and `toJSON`.
- Sign-in methods return the v8 `UserCredential`: `{ user, credential, operationType, additionalUserInfo }`.
- `setPersistence(firebase.auth.Auth.Persistence.LOCAL | SESSION | NONE)`, `languageCode`, `useDeviceLanguage()` and `signOut()`.

Storage:

- `firebase.storage()` and `app.storage(bucketUrl?)`, `ref(path?)`, `refFromURL(gs:// or https://)`, the retry time setters.
- `Reference` with `child`, `parent`, `root`, `put`, `putString` (raw, base64, base64url, data_url), `getDownloadURL`, `getMetadata`, `updateMetadata`, `list`, `listAll` and `delete`.
- `UploadTask` with `on("state_changed", ...)` (observer, callbacks, or a subscribe function), `then`, `catch`, `pause`, `resume`, `cancel` and `snapshot`.
- `TaskState`, `TaskEvent` and `StringFormat`, as values and as types.

## Types

The namespace carries the v8 type names, so code like `firebase.firestore.DocumentReference`, `firebase.User`, `firebase.auth.UserCredential` or `firebase.storage.Reference` compiles unchanged.
The compat objects are also assignable to the published `@firebase/firestore-types` interfaces, so libraries typed against those accept them.

## Where it differs

- `useEmulator` on each service does what the modular `connect*Emulator` of the matching Cinder package does: it points that service at a local Cinder server, not at a Firebase emulator.
  `auth.useEmulator(url)` uses the origin of a Cinder auth server, `storage.useEmulator(host, port)` uses `http://host:port/storage` (what `cinder-storage serve --dev` listens on), and `firestore.useEmulator` changes nothing today, because `@cinderdb/web` takes the gateway URL from `options.cinder.firestoreUrl`.
  So v8 code that calls `useEmulator` with the Firebase emulator ports must pass the local Cinder addresses instead, or drop the calls and rely on `options.cinder`.
- `settings({ host, ssl })` is ignored; point Firestore at the gateway with `options.cinder.firestoreUrl`.
  The other settings work.
- `UserCredential.credential` is `null` and `additionalUserInfo.profile` is `null`: the Cinder auth server does not return provider OAuth credentials or profiles to the client.
- `enablePersistence()` needs IndexedDB, so outside a browser it rejects with `unimplemented`.
- An `orderBy()` direction other than `"asc"` or `"desc"` is accepted when the query is built and rejected with `invalid-argument` when it runs; the Firestore emulator runs such a query.

## Tests

`packages/compat/test` holds a port of the Firebase v8 quickstarts (FriendlyEats, auth and storage) that runs unchanged except for its four import lines.
The same file runs on the real `firebase/compat` SDK against the Firebase emulators, and the test compares the two runs step by step.
Its `useEmulator` calls get the Firebase emulator addresses on the Firebase run and the local Cinder servers' addresses on the Cinder run.
More v8 patterns (document changes, references, transforms, value types and ordering, cursors, batches and transactions, listeners, converters, errors) run the same way.
`bun run test` in `packages/compat` starts the Firestore, Auth and Storage emulators on free ports for the run and stops them afterwards.
The Firebase results are also recorded in `test/golden/`, so a plain `bun test` compares against the recordings when no emulator is running.
Refresh the recordings with `CINDER_UPDATE_GOLDEN=1 bun run test`.
