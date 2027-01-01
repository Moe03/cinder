# @cinderdb/rest

The HTTP API trusted servers use to reach a cinder database, its client (`RemoteDocStore`), and helpers for Firestore's REST JSON format.
Use it when a process has no direct Postgres access (serverless functions, edge workers), or when one server owns a database and others read it.
Browsers never use this API: they talk to the WebSocket gateway, which applies your access policy.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firestore is a trademark of Google LLC.

## Quick start

Server side, usually mounted for you by `@cinderdb/server`:

```ts
import { createServer } from "node:http";
import { DocStore } from "@cinderdb/core";
import { createDocstoreHandler, toNodeHandler } from "@cinderdb/rest";

const handler = createDocstoreHandler({ serverKey: process.env.CINDER_SERVER_TOKEN!, stores: { "(default)": new DocStore(pool) } });
createServer(toNodeHandler(handler)).listen(7101, "127.0.0.1");
```

Client side, `@cinderdb/admin` switches to it by itself when `CINDER_REMOTE_URL` and `CINDER_SERVER_TOKEN` are set.
Directly:

```ts
import { RemoteDocStore } from "@cinderdb/rest";
const store = new RemoteDocStore({ baseUrl: "https://db.example.com", serverKey: process.env.CINDER_SERVER_TOKEN! });
```

The routes and their bodies are listed in [docs/PROTOCOL.md](../../docs/PROTOCOL.md#rest-api).
`createDocstoreHandler` takes a standard `Request` and returns a `Response`, so it also runs on Bun, Deno and Workers; `toNodeHandler` adapts it to `node:http`.

## Security

- Every request needs the server key (`x-docstore-key` or `authorization: Bearer`), at least 32 characters, compared in constant time.
- `serverKey` may be a list, so you can accept the old and the new key while you rotate.
- There is no access policy on this path: a key holder can read and write every database the handler serves.
  Keep it on a private network or behind your own TLS proxy, and never ship the key to a browser.
- Bodies are capped at 32 MiB, also for chunked uploads.

## Tests

```sh
bun test
```

## What does not work

- One key grants everything: there are no per-key scopes (read-only keys, per-database keys) yet.
- `findNearest` (vector search) is not accepted in `structuredQuery` bodies.
- The JSON format is cinder's own; Google's Firestore REST and gRPC clients use `@cinderdb/wire` instead ([docs/wire.md](../../docs/wire.md)).
