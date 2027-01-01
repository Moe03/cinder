# Storage

`@cinderdb/storage` stores files with the API shape of Cloud Storage for Firebase.
On the server it looks like the `Bucket` and `File` classes you get from `firebase-admin/storage`.
In the browser it looks like the modular `firebase/storage` SDK.

The bytes live wherever you choose: a local directory, any S3-compatible service (AWS S3, Cloudflare R2, MinIO, Backblaze B2 and others), Bunny storage, memory for tests, or your own adapter.
Nothing about files is stored in Postgres.

## The pieces

| Piece | Import | Runs on |
|---|---|---|
| Server API (`getStorage`, `Bucket`, `File`) | `@cinderdb/storage` | Your server |
| Upload and download handler | `@cinderdb/storage/server` (`createStorageHandler`) | Your server |
| Browser API (`ref`, `uploadBytes`, `getDownloadURL`, ...) | `@cinderdb/storage/web` | Browsers |
| Redirect `firebase-admin/storage` to Cinder | `@cinderdb/storage/firebase-admin` (`installForFirebaseAdmin`) | Your server, during a migration |
| Standalone storage server | `cinder-storage serve` command | Its own process or container |
| Object events for storage triggers | `@cinderdb/storage/outbox` (`outboxEventSink`) | Your server |
| Bucket copy from Google Cloud Storage | `cinder-storage-migrate` command | One-off migration |

## On the server

Pick an adapter and configure storage once at startup:

```ts
import { configureStorage, fsAdapter, getStorage } from "@cinderdb/storage";

configureStorage({
  adapter: fsAdapter({ root: "./data/storage", publicBaseUrl: "http://localhost:3000/files" }),
  allowedBuckets: ["my-app.appspot.com"],
});

const bucket = getStorage().bucket("my-app.appspot.com");
await bucket.file("avatars/ada.png").save(pngBytes, { contentType: "image/png" });
const [exists] = await bucket.file("avatars/ada.png").exists();
const [files] = await bucket.getFiles({ prefix: "avatars/" });
```

`configureStorage()` plus `getStorage()` is the style these docs use, because it matches `firebase-admin/storage`.
For several independent configurations in one process (tests, for example), `createStorage(options)` returns a separate instance with the same methods.

The methods return the same tuple shapes as the Google client (`[exists]`, `[files]`, `[metadata]`), so existing destructuring keeps working.
`save`, `download`, `delete`, `exists`, `getMetadata`, `setMetadata`, `copy`, `move`, `createReadStream`, `createWriteStream`, `getSignedUrl`, `makePublic` and `getDownloadURL` are covered.
`createReadStream` and `createWriteStream` stream with backpressure, so objects larger than memory work.
`getFiles` takes `prefix`, `delimiter`, `maxResults`, `pageToken`, `autoPaginate` and `matchGlob`.

With S3-compatible storage:

```ts
import { configureStorage, s3Adapter } from "@cinderdb/storage";

configureStorage({
  adapter: s3Adapter({
    bucket: "my-app-files",
    region: "auto",
    endpoint: process.env.S3_ENDPOINT,
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    publicBaseUrl: "https://files.example.com",
  }),
});
```

Nothing is read from the environment by the library itself: you pass every setting in the options object.

### Private and public buckets

By default each Firebase bucket name becomes a folder in the backend (`{bucket}/` prefix), so one backend can hold several buckets.
Useful options:

- `allowedBuckets` and `blockedBuckets` limit which bucket names can be used at all.
- `privateBuckets` marks buckets whose objects are not world-readable.
  On a public backend such as a CDN without signing, their objects are stored under unguessable per-object keys, so the URL itself is the access grant, as with a Firebase download URL.
  This needs a `capabilitySecret` of at least 32 characters, which must stay the same forever, because existing links depend on it.
- `urlSigner` controls how `getSignedUrl()` signs URLs; by default the adapter's own signing is used when it has one.

## In the browser

Browsers never receive backend credentials.
They ask your server for a short-lived upload token, then send the bytes to your server's handler.

On the server, mount the handler and decide who may do what:

```ts
import { createStorageHandler } from "@cinderdb/storage/server";

const storageHandler = createStorageHandler({
  secret: process.env.STORAGE_UPLOAD_SECRET!, // 32+ random characters
  basePath: "/storage",
  maxBytes: 10 * 1024 * 1024,
  authorize: async ({ request, action, bucket, path, contentType, size }) => {
    const user = await userFromRequest(request); // verify the ID token from the Authorization header
    if (!user) return false;
    // Users may only touch their own folder.
    const own = path.startsWith(`users/${user.uid}/`);
    switch (action) {
      case "upload": // `contentType` and `size` are the signed ones
      case "update": // metadata of an existing object; `contentType` is the requested type, if any
      case "delete":
      case "read": // download URL, metadata and bytes of one object
        return own;
      case "list": // `path` is the folder, "" for the root
        return own || path === `users/${user.uid}`;
      default:
        return false;
    }
  },
});

// Bun.serve({ fetch: (req) => new URL(req.url).pathname.startsWith("/storage") ? storageHandler(req) : ... })
```

The handler is fetch-shaped (`(Request) => Promise<Response>`), so it mounts in `Bun.serve`, a Next.js route handler, Hono, or Express with a small adapter.
Its errors use the same `storage/...` codes as Firebase's `StorageError`.

In the browser:

```ts
import { configureStorageWeb, getDownloadURL, getStorage, ref, uploadBytesResumable } from "@cinderdb/storage/web";

configureStorageWeb({
  endpoint: "https://api.example.com/storage",
  getAuthToken: () => currentUser?.getIdToken() ?? null,
  defaultBucket: "my-app.appspot.com",
});

const task = uploadBytesResumable(ref(getStorage(), `users/${uid}/avatar.png`), file, { contentType: "image/png" });
task.on("state_changed", (s) => console.log(Math.round((100 * s.bytesTransferred) / s.totalBytes), "%"));
await task;
const url = await getDownloadURL(task.snapshot.ref);
```

Download URLs are built in the browser when the backend is public, and come from the server otherwise.

With the app object from `@cinderdb/web/app`, `getStorage(app)` takes the handler URL from `options.cinder.storageUrl` and the bucket from `options.storageBucket`, and sends the ID token of `getAuth(app)`, so `configureStorageWeb` is not needed:

```ts
import { initializeApp } from "@cinderdb/web/app";
import { getStorage } from "@cinderdb/storage/web";

const app = initializeApp({ ...firebaseConfig, cinder: { storageUrl: "https://api.example.com/storage" } });
const storage = getStorage(app);
```

Listing, metadata and reading bytes work as in `firebase/storage`, through the same handler:

| Task | Functions | `authorize` action |
|---|---|---|
| List one folder level | `list(ref, { maxResults, pageToken })` (up to 1000 per page), `listAll(ref)` | `"list"`, with `path` set to the folder |
| Read metadata | `getMetadata(ref)` | `"read"` |
| Change metadata | `updateMetadata(ref, { contentType, cacheControl, contentDisposition, contentEncoding, contentLanguage, customMetadata })` | `"update"` |
| Read the bytes | `getBytes(ref, maxBytes?)`, `getBlob(ref, maxBytes?)`, `getStream(ref, maxBytes?)` | `"read"` |
| Delete | `deleteObject(ref)` | `"delete"` |

```ts
const { items, prefixes } = await listAll(ref(storage, `users/${uid}`));
await updateMetadata(items[0], { cacheControl: "public, max-age=3600", customMetadata: { album: "2026" } });
const firstMegabyte = await getBytes(items[0], 1_000_000);
```

A content type set with `updateMetadata` goes through the same content type policy as an upload, and bytes served by the handler are sent download-only when their type is not on the inline list.

### Upload tokens, content types and download links

- **Upload tokens are single-use.**
  Each one works once, for the exact bucket, path, content type and byte size it was signed for, within 15 minutes (`uploadTokenTtlSec`).
  Used tokens are remembered in the process; with several processes, pass an `uploadTokenStore` backed by shared storage.
- **Active content types are download-only.**
  A browser names its own Content-Type, so an uploaded HTML or SVG file could run script on the origin that serves it.
  The handler keeps the type inline only for images (not SVG), audio, video, fonts, PDF, JSON, CSV and plain text.
  Anything else (HTML, SVG, XML, JavaScript, unknown types) is stored with `Content-Disposition: attachment` (as `application/octet-stream` on Bunny).
  Change the list with `contentTypes: { inline: [...], other: "attachment" | "octet-stream" | "reject" }`, or return `{ allowAnyContentType: true }` from `authorize` for trusted uploaders.
  Serve user uploads from a registrable domain of their own, so content that slips through cannot read your app's cookies.
- **Signed download links last 7 days** by default (`downloadUrlTtlSec`; S3 presigned URLs cannot last longer).
  Firebase download URLs never expire, so set a longer lifetime, or serve objects through `publicBaseUrl` or the handler's `/download` route, if your app stores the URLs it gets.
  Rotating the signing secret (`downloadSecret` accepts a list: the first signs, all verify) revokes links early.

The [package README](../packages/storage/README.md) has the details of each option.

### Storage rules

Firebase Storage security rules are not read.
The `authorize` function above is where those decisions go.
It runs on every request, with `action` set to `"upload"`, `"read"` (download URL, metadata and bytes), `"list"` (one folder), `"update"` (metadata) or `"delete"`.
Answer each action explicitly and return `false` for anything else, so an action added later is denied until you decide on it.
For uploads it also gets what Firebase rules see as `request.resource`: `contentType`, `size`, `customMetadata` (`{}` when there is none) and the `cacheControl`, `contentDisposition`, `contentEncoding` and `contentLanguage` the upload sets.
A resumable upload is decided once, when its session starts; the session carries exactly that metadata, so later chunks cannot change it.
For metadata updates it gets the requested `contentType` and the requested `customMetadata` changes (a `null` value removes a key).
Signed URLs are grants of their own and skip `authorize`, as Cloud Storage signed URLs skip rules.
To run a `storage.rules` file as `authorize`, see `createStorageAuthorize` in [rules.md](rules.md).

## Resumable uploads

`uploadBytesResumable` behaves like the Firebase SDK's upload task, state machine included.
Data up to 256 KiB goes in one request.
Anything larger opens an upload session and goes in chunks that start at 256 KiB and double up to 32 MiB, each acknowledged by the server before the next one.

- **Progress.** An observer hears the current state as soon as it subscribes, then one `running` event per acknowledged chunk.
  `success` goes to the `complete` callback, failures to `error`, as in Firebase.
- **`pause()`** aborts the chunk in flight and answers `true`; the task reports `paused` once that request has settled.
  **`resume()`** asks the server how far it got and continues from that offset, without starting over.
  **`cancel()`** works while running or pausing (not while paused, as in Firebase), rejects the task with `storage/canceled` and drops the session's staged chunks.
- **Dropped connections and server errors** (5xx, 408, 429) are retried with Firebase's backoff (1 s, doubling) until `maxUploadRetryTime` (default 10 minutes), then the task fails with `storage/retry-limit-exceeded`.
  A retry first asks the server for its offset, so a connection cut mid-chunk loses only that chunk.
- **Integrity.** The client sends the CRC-32C of the whole file with the last chunk; the server compares it with the bytes it assembled and stores nothing on a mismatch (`storage/invalid-checksum`).
  The stored object carries its `crc32c`.
- **Resume after a reload.** Pass `uploadSessions: localStorage` (anything with `getItem`, `setItem` and `removeItem`) to `configureStorageWeb`.
  A new task for the same file and path then continues the saved session instead of starting a new one.
  Firebase has no such option; without it the behaviour is Firebase's.

Sessions live in the backend itself, as chunk objects under `_uploads/` (`uploadStagingPrefix`), so any server process can continue a session another one started, and a restart loses nothing.
Sessions last 7 days, as in Cloud Storage (`resumableSessionTtlSec`).
The handler sweeps chunks of expired sessions every 10 minutes (`sweepIntervalSec`); `sweepUploadSessions(storage)` does the same from a cron job.
Listings never show the staging folder.

The session protocol is Cloud Storage's: `PUT` chunks with `Content-Range: bytes first-last/total`, the server answers `308` with a `Range` header until the object is complete, `Content-Range: bytes */total` asks for the offset, and `DELETE` cancels with `499`.

## Generations, metagenerations and preconditions

Every write of an object creates a new `generation` (a decimal string, as in Cloud Storage), with `metageneration` `"1"`.
`setMetadata` keeps the generation and adds one to the metageneration.

Writes, metadata changes and deletes take Cloud Storage's preconditions, either as `preconditionOpts` or as flat options:

```ts
// Create only: fails with 412 if the object exists.
await file.save(data, { preconditionOpts: { ifGenerationMatch: 0 } });

// Compare and swap on the version you read.
const [md] = await file.getMetadata();
await file.save(next, { ifGenerationMatch: md.generation });
await file.setMetadata({ cacheControl: "no-cache" }, { ifMetagenerationMatch: md.metageneration });
await file.delete({ ifGenerationMatch: md.generation });
```

A failed precondition rejects with code `412` and reason `conditionNotMet`, as `@google-cloud/storage` does.
`ifGenerationNotMatch: 0` means "must exist".
`bucket.file(name, { generation })` addresses one generation; once the object is overwritten it reads as not found, because old generations are not kept.

How atomic the check is depends on the backend:

| Backend | Preconditions |
|---|---|
| memory | Atomic |
| fs | Atomic within one process (a lock per object); several processes on one directory can race |
| S3-compatible | Conditional writes on the ETag (`If-None-Match`, `If-Match`); the backend must support them (AWS S3, R2 and MinIO do) |
| Bunny | Not supported: refused with 501 instead of being ignored |

## Content encoding, language and custom metadata

`contentEncoding` and `contentLanguage` can be set on upload and with `setMetadata` / `updateMetadata`, and `null` clears them, as does `null` for any other field.
A gzip object (`contentEncoding: "gzip"`) is stored and returned byte for byte, never decompressed on the way.
Custom metadata keys merge on update, and a `null` value removes a key.
Keys starting with `x-cinder-` are reserved.
Bunny stores neither custom metadata nor content encoding and refuses them with 501.

## Signed URLs for writes and deletes

`getSignedUrl` supports the `write`, `resumable` and `delete` actions of `@google-cloud/storage` when storage is configured with a `writeUrlSigner`, whose URLs point at your handler:

```ts
import { createStorage } from "@cinderdb/storage";
import { writeUrlSigner } from "@cinderdb/storage/server";

const storage = createStorage({
  adapter,
  writeUrlSigner: writeUrlSigner({ baseUrl: "https://files.example.com/storage", secret: process.env.STORAGE_UPLOAD_SECRET! }),
});

const [putUrl] = await storage.bucket().file("uploads/report.pdf").getSignedUrl({
  version: "v4",
  action: "write",
  expires: Date.now() + 15 * 60 * 1000,
  contentType: "application/pdf",
});
// Browser: await fetch(putUrl, { method: "PUT", headers: { "content-type": "application/pdf" }, body: file });
```

- A `write` URL takes one `PUT` of the whole object; a signed `contentType` must match the request's.
  `x-goog-meta-*` headers become custom metadata.
- A `resumable` URL takes a `POST` with `x-goog-resumable: start` and answers `201` with the session URL in `Location`, as in Cloud Storage.
- A `delete` URL takes a `DELETE`.
- URLs expire at `expires`, which may be at most 7 days ahead, as with V4 signing.

For browsers on another origin, give the handler `cors: { origins: ["https://app.example.com"] }`.
It answers preflights and exposes the headers resumable uploads read (`Range`, `Location`, `x-goog-hash`).

## Storage triggers and object events

Every finalized object (save, write stream, upload, copy, move), metadata change and delete produces exactly one event: `storage.object.finalized`, `storage.object.metadataUpdated` or `storage.object.deleted`.
The payload is the Cloud Storage object resource, the subject is `<bucket>/<name>`.
Hand them to the shared `cinder_events` outbox, where the functions host runs `onObjectFinalized`, `onObjectDeleted` and `onObjectMetadataUpdated`:

```ts
import pg from "pg";
import { outboxEventSink } from "@cinderdb/storage/outbox";

const events = new pg.Pool({ connectionString: process.env.CINDER_EVENTS_DATABASE_URL });
configureStorage({ adapter, onEvent: outboxEventSink(events) });
```

It needs the optional peer dependency `@cinderdb/triggers` and a database where the outbox is installed; without it, publishing does nothing.
Files are not in Postgres, so the event is written right after the object, not in one transaction with it.
If the event cannot be written after three attempts, the call rejects with `eventNotRecorded: true` while the object stays written.
`onEvent` takes any function, so events can go elsewhere too.
See [functions.md](functions.md) for the trigger side.

## Running storage as its own server

`cinder-storage serve` runs the handler as a standalone HTTP server, for example as its own container:

```sh
CINDER_STORAGE_SECRET=... CINDER_STORAGE_DOWNLOAD_SECRET=... \
CINDER_STORAGE_BACKEND=s3 CINDER_S3_BUCKET=my-app-files CINDER_S3_ENDPOINT=https://... \
CINDER_S3_ACCESS_KEY_ID=... CINDER_S3_SECRET_ACCESS_KEY=... \
CINDER_STORAGE_PUBLIC_URL=https://files.example.com CINDER_STORAGE_CORS_ORIGINS=https://app.example.com \
cinder-storage serve --config storage.config.ts
```

| Variable | Meaning |
|---|---|
| `CINDER_STORAGE_SECRET` | Upload and signed URL secret, 32+ characters (required) |
| `CINDER_STORAGE_DOWNLOAD_SECRET` | Secret of `/download` URLs; required for the fs and memory backends |
| `CINDER_STORAGE_PUBLIC_URL` | The server's URL as clients reach it, used in the URLs it hands out |
| `CINDER_STORAGE_BACKEND` | `fs` (default), `s3`, `bunny` or `memory`, with `CINDER_STORAGE_FS_ROOT`, `CINDER_S3_*` or `CINDER_BUNNY_*` |
| `CINDER_STORAGE_BUCKET` | Default bucket |
| `CINDER_STORAGE_MAX_BYTES` | Largest object, default 5 GiB |
| `CINDER_STORAGE_CORS_ORIGINS` | Comma-separated browser origins, or `*` |
| `CINDER_EVENTS_DATABASE_URL` | Postgres with the events outbox, for storage triggers |
| `PORT`, `HOST` | Default `8080` and `0.0.0.0` |

The config module's default export can set any server, storage or handler option; `authorize` belongs there:

```ts
// storage.config.ts
export default {
  handler: {
    authorize: async ({ request, action, path }) => (await userFromRequest(request))?.uid === path.split("/")[1],
  },
};
```

Without an `authorize`, client requests are refused and only signed URLs work, which suits a server that only your backend hands out URLs for.
`GET /healthz` answers `{"ok":true}`.
`SIGTERM` stops taking requests and lets uploads in flight finish.
`--dev` starts with random secrets, a local directory, every request allowed and any origin, on 127.0.0.1 only.
In the browser, `connectStorageEmulator(storage, "127.0.0.1", 8080)` points a storage instance at such a server, as it would point Firebase at its emulator.

## Differences from Firebase and Cloud Storage

- Old generations are not kept (no object versioning), so `onObjectArchived` never fires and a generation-addressed read of an overwritten object is not found.
- ACLs are limited to public and private (`makePublic`, `makePrivate`, private buckets).
- Storage security rules are not read; `authorize` decides.
- The handler itself does not speak the Firebase Storage REST API; the wire role (`@cinderdb/wire`) serves it in front of the handler, so the stock `firebase/storage` SDK works through `connectStorageEmulator` ([wire.md](wire.md)).
  The wire role also serves the Cloud Storage JSON API, so `firebase-admin/storage` and `@google-cloud/storage` work behind admin credentials ([wire.md](wire.md#admin-credentials)).
- List pages count items and prefixes together against `maxResults`, in name order, as Cloud Storage does (the Firebase emulator counts only items).
- Objects written to S3 through multipart upload (writes larger than one part, 16 MiB by default) carry a CRC-32C but no MD5, like Cloud Storage composite objects.

## Moving files from Firebase Storage

`cinder-storage-migrate` copies every object of a Google Cloud Storage bucket to a Cinder backend, keeping names, content types, cache control and custom metadata.
It is a dry run unless you pass `--apply`, resumable through a checkpoint file, and safe to run again.

```sh
bun packages/storage/src/cli/bin.ts --source my-app.appspot.com --to fs:./data/storage --checkpoint ./cp.json
bun packages/storage/src/cli/bin.ts --source my-app.appspot.com --to s3 --checkpoint ./cp.json --apply
```

Source credentials are Google's usual Application Default Credentials.
Destination credentials come from environment variables (for example `CINDER_S3_BUCKET`, `CINDER_S3_ACCESS_KEY_ID`, `CINDER_S3_SECRET_ACCESS_KEY`, `CINDER_S3_ENDPOINT`), never from flags, so they stay out of your shell history.
It needs the optional dependency `@google-cloud/storage`.

Download URLs stored in your documents (`https://firebasestorage.googleapis.com/...`) keep pointing at Google until you rewrite them.
`parseGoogleStorageUrl()` and, in the browser, `publicUrlForGoogleUrl()` map such a URL to the same object on your backend, so you can rewrite them on read first and in the data later.

While a server still uses `firebase-admin/storage` call sites, `installForFirebaseAdmin()` routes `getStorage()`, `app.storage()` and `admin.storage()` to Cinder without editing them.
