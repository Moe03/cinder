# @cinderdb/web

A browser SDK that works with code written for the Firestore web SDK (`firebase/firestore`, modular API), talking to your own cinder server over one WebSocket.
Live listeners, offline writes, latency compensation, transactions and IndexedDB persistence behave as your app expects.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Firestore are trademarks of Google LLC.

## Quick start

```ts
import { configureDocstoreWeb, setDocstoreAuthTokenProvider, getFirestore, collection, query, where, onSnapshot, addDoc } from "@cinderdb/web";

configureDocstoreWeb({ url: "wss://db.example.com/docstore/ws" });
// The token the server's authenticate() verifies, e.g. from @cinderdb/auth or Firebase Auth.
setDocstoreAuthTokenProvider(async ({ forceRefresh }) => (await auth.currentUser?.getIdToken(forceRefresh)) ?? null);

const db = getFirestore();
onSnapshot(query(collection(db, "posts"), where("published", "==", true)), (snap) => render(snap.docs));
await addDoc(collection(db, "posts"), { title: "Hello", published: false });
```

Call `notifyDocstoreAuthChanged()` from your auth library's token-change callback.
A new token for the same user is sent on the open socket; a different user (or signing out) reconnects with a fresh session.

## Apps (`firebase/app`)

`@cinderdb/web/app` stands in for `firebase/app`, so a typical `firebase.ts` only changes its import paths:

```ts
import { initializeApp } from "@cinderdb/web/app";
import { getFirestore } from "@cinderdb/web";
import { getAuth } from "@cinderdb/auth/web";
import { getStorage } from "@cinderdb/storage/web";

const app = initializeApp({
  ...firebaseConfig,
  cinder: {
    firestoreUrl: "wss://db.example.com/docstore/ws",
    authUrl: "https://auth.example.com",
    storageUrl: "https://api.example.com/storage",
  },
});
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);
```

| Function | Notes |
|---|---|
| `initializeApp(options, name?)` / `initializeApp(options, { name, automaticDataCollectionEnabled })` | The same name with the same options returns the same app; other options throw `app/duplicate-app`. |
| `getApp(name?)`, `getApps()` | `app/no-app` for a name never initialized. |
| `deleteApp(app)` | Terminates the app's Firestore instances and stops its auth; its properties then throw `app/app-deleted`. |
| `registerVersion`, `setLogLevel`, `onLog`, `SDK_VERSION`, `FirebaseError` | Accepted for import compatibility. |

Each URL in `options.cinder` is optional: without `firestoreUrl` the app uses `configureDocstoreWeb({ url })`, and likewise for auth and storage.
`getAuth(app)` hands its signed-in user's ID token to that app's Firestore (and Storage), as Firebase does: no `setDocstoreAuthTokenProvider` call is needed, and only a change of user reconnects the socket.
A token provider you set yourself keeps priority.
Pass the app to `getAuth(app)` once (usually in `firebase.ts`); later `getAuth()` calls return the same instance.

## Tests

```sh
bun run test
```

The end-to-end suites run against a real gateway on a local Postgres.
The oracle suite compares results with Google's Firestore emulator, which `bun run test` starts on a free port (it needs Java 11 or later).
A plain `bun test` uses an emulator at `DOCSTORE_ORACLE_EMULATOR` (default `127.0.0.1:8489`) and skips the oracle suite when none runs there.

## What does not work

- `loadBundle`, `namedQuery`, `getAggregateFromServer` with `sum()` / `average()` (only counts), and `findNearest` are not available.
- Collection-group queries are always denied by `@cinderdb/policy` for browsers.
- Multi-tab persistence is one shared IndexedDB store with a memory cache per tab; there is no leader tab, so each tab keeps its own socket.
- Offline persistence needs IndexedDB; without it `enableIndexedDbPersistence` rejects with `unimplemented`, as in Firestore.
- `initializeApp()` without options (Firebase Hosting auto-configuration), `initializeServerApp`, and other Firebase products (Analytics, Messaging, Functions, Remote Config) on the app.
- `connectFirestoreEmulator` is accepted and does nothing: point `configureDocstoreWeb({ url })` at a local cinder server instead.
