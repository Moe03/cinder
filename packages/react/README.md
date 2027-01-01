# @cinderdb/react

React hooks for `@cinderdb/web`, with the same names and return shapes as `react-firebase-hooks/firestore`.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase and Firestore are trademarks of Google LLC.

## Quick start

```tsx
import { collection, getFirestore, query, where } from "@cinderdb/web";
import { useCollectionData } from "@cinderdb/react";

export function Posts() {
  const [posts, loading, error] = useCollectionData(query(collection(getFirestore(), "posts"), where("published", "==", true)));
  if (loading) return <p>Loading</p>;
  if (error) return <p>{error.message}</p>;
  return <ul>{posts!.map((p) => <li key={p.title}>{p.title}</li>)}</ul>;
}
```

Hooks: `useCollection`, `useCollectionOnce`, `useCollectionData`, `useCollectionDataOnce`, `useDocument`, `useDocumentOnce`, `useDocumentData`, `useDocumentDataOnce`.
Each takes the same options as in `react-firebase-hooks` (`snapshotListenOptions`, `snapshotOptions`, `initialValue`, `getOptions`).

## Tests

```sh
bun test
```

## What does not work

- Firestore hooks only: there are no auth, storage, database or messaging hooks.
- The hooks work with `@cinderdb/web` objects; references from the Firebase SDK are not accepted.
