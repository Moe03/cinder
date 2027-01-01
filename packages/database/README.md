# @cinderdb/database

A Firebase Realtime Database server stored in PostgreSQL: the WebSocket protocol (and its long-polling fallback) of the official `firebase/database` SDKs, the REST API, and Realtime Database security rules.
Most apps run it through `@cinderdb/server` (the `database` role); use this package directly to mount it on your own HTTP server.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase is a trademark of Google LLC.

## Quick start

```ts
import pg from "pg";
import { createDatabaseServer } from "@cinderdb/database";

const pool = new pg.Pool({ connectionString: process.env.CINDER_DATABASE_URL });
const server = createDatabaseServer({
  pool,
  listenUrl: process.env.CINDER_LISTEN_URL!, // a direct connection for LISTEN
  namespaces: ["my-app"],
  authenticate: async (token) => verifyYourIdToken(token), // { uid, claims, expiresAt? } or null
  adminTokens: [process.env.DATABASE_ADMIN_TOKEN!],
});
await server.listen(9000);
```

Then, in the app:

```ts
import { connectDatabaseEmulator, getDatabase } from "firebase/database";

connectDatabaseEmulator(getDatabase(app), "localhost", 9000);
```

See [docs/database.md](../../docs/database.md) for the protocols, rules, storage and running several processes.
