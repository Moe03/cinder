# @cinderdb/storage

File storage that works with code written for Cloud Storage for Firebase and Google Cloud Storage, on a backend you choose.
Server code keeps the `firebase-admin/storage` / `@google-cloud/storage` shape (`bucket().file().save()`, `getSignedUrl()`, `getFiles()` and so on).
Browser code keeps the `firebase/storage` functions (`ref`, `uploadBytesResumable`, `getDownloadURL`, `deleteObject`).
Objects live on a local folder, any S3-compatible service (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi and others) or Bunny Storage.

Cinder is an independent project.
It is not affiliated with, endorsed by or sponsored by Google.
Firebase is a trademark of Google LLC.

## What you get

- **Admin API** (`@cinderdb/storage/admin`): `Storage`, `Bucket` and `File` with the methods most backends use, including callbacks, write and read streams, byte ranges, metadata, copy and move.
- **Adapters**: `FsAdapter` (dev and tests), `S3Adapter` (SigV4 signing built in, no AWS SDK), `BunnyAdapter` (with pull zone token auth and CDN purge), `MemoryAdapter`, or your own `StorageAdapter`.
- **Browser client** (`@cinderdb/storage/web`): the `firebase/storage` functions (uploads, download URLs, `list` / `listAll`, `getMetadata` / `updateMetadata`, `getBytes` / `getBlob` / `getStream`, `deleteObject`), with the same error codes (`storage/unauthorized`, `storage/object-not-found` and so on) and upload task events.
- **Upload handler** (`@cinderdb/storage/server`): a `fetch`-style handler that signs browser uploads after your `authorize` callback says yes, and can serve signed downloads.
- **Private buckets on a public CDN**: objects are stored under unguessable capability keys, so a link works but cannot be guessed from the object name.
- **Migration** (`@cinderdb/storage/migrate` and the `cinder-storage-migrate` CLI): copies a Google Cloud Storage / Firebase bucket with paths and metadata, resumable and checksum-verified, and rewrites stored Google URLs in your data.

## Quick start

You need Node 20.19+ or Bun 1.4+.

```sh
npm install @cinderdb/storage
```

Not on npm yet: until the first release, the install above 404s.
Add the package from a clone of the repository as [getting started](../../docs/getting-started.md#using-cinder-from-your-own-app) describes, and run its commands with `bunx` from your app.

### Local folder (development and tests)

Configure storage once at startup, then use `getStorage()` as you would in `firebase-admin/storage`:

```ts
import { configureStorage, fsAdapter, getStorage } from "@cinderdb/storage";

configureStorage({
  adapter: fsAdapter({ root: "./.data/storage" }),
  defaultBucket: "my-app.appspot.com",
});

const file = getStorage().bucket().file("avatars/u1.png");
await file.save(pngBytes, { contentType: "image/png" });
const [bytes] = await file.download();
```

Objects are written to `./.data/storage/objects/<bucket>/<name>`, and their metadata to `./.data/storage/meta/`.
Pass `publicBaseUrl` if something serves that folder over HTTP, so `getSignedUrl()` and `getDownloadURL()` can return links.

### S3, R2, MinIO and other S3-compatible services

```ts
import { configureStorage, getStorage, s3Adapter } from "@cinderdb/storage";

configureStorage({
  adapter: s3Adapter({
    bucket: "my-files",
    region: "auto", // R2; use the provider's region elsewhere
    endpoint: "https://<account>.r2.cloudflarestorage.com", // leave out for AWS
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  }),
  defaultBucket: "my-app.appspot.com",
});

const [url] = await getStorage().bucket().file("report.pdf").getSignedUrl({ action: "read", expires: Date.now() + 3600_000 });
```

`getSignedUrl()` returns an S3 presigned URL.
A custom `endpoint` uses path-style URLs; set `forcePathStyle: false` for virtual-hosted style.
Pass `publicBaseUrl` (for example an R2 public bucket domain) and `presign: false` to hand out plain public links instead.

### Bunny Storage

```ts
import { bunnyAdapter, configureStorage } from "@cinderdb/storage";

configureStorage({
  adapter: bunnyAdapter({
    storageZone: "my-zone",
    accessKey: process.env.BUNNY_STORAGE_PASSWORD!,
    cdnBaseUrl: "https://cdn.example.com", // your pull zone
    tokenKey: process.env.BUNNY_TOKEN_KEY, // optional: pull zone token authentication
    purge: { apiKey: process.env.BUNNY_API_KEY! }, // optional: purge the CDN on overwrite and delete
  }),
});
```

With `tokenKey`, `getSignedUrl()` returns a token-authenticated pull zone URL.
Without it, links are plain CDN URLs.
Every upload carries a SHA-256 checksum that Bunny verifies.

### One backend for every bucket

Each bucket name becomes a folder in the backend (`prefix`, default `"{bucket}/"`).
`getStorage().bucket("media")` and `getStorage().bucket("gs://media")` are the same bucket, and `"(default)"` or no name means `defaultBucket`.
Use `allowedBuckets` to limit which names work and `blockedBuckets` to refuse some outright.

`getDownloadURL()` works as in `firebase-admin/storage`:

```ts
import { getDownloadURL, getStorage } from "@cinderdb/storage";

const url = await getDownloadURL(getStorage().bucket().file("a.png"));
```

When one process needs several independent configurations (tests, or two backends side by side), `createStorage(options)` returns a separate `Storage` instance with the same methods; pass it as the `storage` option of `createStorageHandler()` or `copyBucket()`, which otherwise use `getStorage()`.

To leave existing imports of `firebase-admin/storage` untouched, call `installForFirebaseAdmin()` from `@cinderdb/storage/firebase-admin` at startup.
It swaps `getStorage` and `getDownloadURL` in that module for Cinder's.

## Browser uploads and downloads

Browsers never get backend credentials.
They ask your server for a short-lived upload URL, and your `authorize` callback decides.

```ts
// server
import { createStorageHandler } from "@cinderdb/storage/server";

const handler = createStorageHandler({
  secret: process.env.STORAGE_UPLOAD_SECRET!, // 32+ characters
  // storage: defaults to getStorage(), as configured above
  authorize: async ({ request, action, bucket, path, size }) => {
    const user = await userFromRequest(request);
    if (!user) return false;
    const own = path.startsWith(`users/${user.id}/`);
    if (action === "upload") return own ? { maxBytes: 10_000_000 } : false;
    if (action === "update" || action === "delete") return own;
    if (action === "read") return true; // download URL, metadata and bytes of one object
    if (action === "list") return own || path === `users/${user.id}`; // `path` is the folder
    return false; // an action this callback does not know yet
  },
});

Bun.serve({ fetch: (req) => (new URL(req.url).pathname.startsWith("/storage/") ? handler(req) : app(req)) });
```

```ts
// browser
import { configureStorageWeb, getStorage, ref, uploadBytesResumable, getDownloadURL } from "@cinderdb/storage/web";

configureStorageWeb({
  endpoint: "https://api.example.com/storage",
  getAuthToken: () => currentUser?.getIdToken(),
  defaultBucket: "my-app.appspot.com",
});

const task = uploadBytesResumable(ref(getStorage(), `users/${uid}/photo.jpg`), file);
task.on("state_changed", (s) => setProgress(s.bytesTransferred / s.totalBytes));
await task;
const url = await getDownloadURL(task.snapshot.ref);
```

With the app object from `@cinderdb/web/app`, `getStorage(app)` takes the endpoint from `options.cinder.storageUrl` and the bucket from `options.storageBucket`, and sends the ID token of `getAuth(app)` unless `configureStorageWeb({ getAuthToken })` says otherwise.

```ts
const s = getStorage(app);
const { items, prefixes } = await listAll(ref(s, `users/${uid}`));
const meta = await updateMetadata(items[0], { cacheControl: "public, max-age=3600", customMetadata: { album: "2026" } });
const bytes = await getBytes(items[0], 1_000_000); // at most the first 1 MB
```

`authorize` replaces Firebase security rules.
Its `action` is `"upload"`, `"read"` (download URL, metadata and bytes), `"list"` (one folder; `path` is the folder, `""` for the root), `"update"` (metadata, with the requested `contentType`) or `"delete"`.
Whatever it returns as `context` is signed into the upload token and passed to `runUpload`, so the write can run as that tenant or user.

If nothing serves your backend publicly, give the handler a `downloadSecret` (different from `secret`) and use `downloadUrlSigner()` as the `urlSigner`.
Download links then go through the handler's `/download` route, with Range support, `nosniff` and a sandboxing CSP.
The download secret can be a list: the first entry signs, every entry verifies.

### Content types of uploads

A browser upload names its own Content-Type, so an uploaded HTML or SVG file could run script on the origin that serves it.
The handler therefore keeps the type only for an inline allowlist: images (not SVG), audio, video, fonts, PDF, JSON, CSV and plain text.
Anything else (HTML, XHTML, SVG, XML, JavaScript, unknown types) is stored download-only.
On the fs, memory and S3 adapters it keeps its type and gets `Content-Disposition: attachment`.
On Bunny, which cannot store a disposition, it is stored as `application/octet-stream`.
The `/download` route also sends `Content-Disposition: attachment` for those types, whoever wrote the object.
Only the type named in the sign request counts: the Content-Type header of the upload itself never decides it.
Without a signed type, the type is guessed from the object name, and anything not on the list is stored download-only.
`allowAnyContentType` only applies to a type the sign request named, so check `contentType` in `authorize` before granting it.

```ts
createStorageHandler({
  // ...
  contentTypes: {
    inline: ["image/*", "text/markdown"], // replaces the default list
    other: "reject", // "attachment" (default), "octet-stream" or "reject" (415)
  },
  // or per request: return { allowAnyContentType: true } from authorize for trusted uploaders
});
```

Serve user uploads from their own registrable domain (for example `example-usercontent.com`, not `files.example.com`), so that even content that slips through cannot read your app's cookies or count as same-site.

### Upload tokens and download links

Each upload URL works once, for the exact bucket, path, content type and byte size it was signed for, and for 15 minutes (`uploadTokenTtlSec`).
Used tokens are remembered per process by default (`memoryUploadTokenStore()`): behind a load balancer, a token could be used once on each process.
If you run several processes, pass an `uploadTokenStore` backed by shared storage (for example Redis `SET NX` with the token's expiry).

Signed download links last 7 days by default (`downloadUrlTtlSec` on the handler, and in the storage options for `getDownloadURL()`).
Firebase download URLs never expire, so set a longer lifetime if your app stores the URLs it gets.
A signed link is not tied to the object version: it keeps working, until it expires, for whatever object is later written at the same path.
To revoke links before they expire, rotate the signing secret.
For the handler's `/download` route, list the new secret first and drop the old one when its links may lapse, or drop it at once to revoke them all.
For S3 presigned URLs, rotate the access key; for Bunny token links, rotate the pull zone token key.
Capability links (private buckets) and plain public links do not expire; they stop working when the object is deleted, moved or made private.

## Private buckets on a public CDN

List buckets in `privateBuckets` and set a `capabilitySecret` (32+ characters, the same in every process).
Their objects are stored at `_cap/<bucket>/<dir>/<token>_<name>`, where the token is an HMAC of the bucket and name.
The link from `getSignedUrl()` works for as long as the object exists, but nobody can derive it from the object name, and a leaked link does not reveal its neighbours.
`publicPaths` keeps some names (for example build bundles) at their plain public key.

## Migrating from Google Cloud Storage

Install the Google client next to this package (`npm install @google-cloud/storage`) and sign in with credentials that can read the source bucket.
The CLI does a dry run unless you pass `--apply`.

```sh
export GOOGLE_APPLICATION_CREDENTIALS=./source-reader.json
cinder-storage-migrate --source my-app.appspot.com --to fs:./.data/storage --checkpoint ./copy.json
cinder-storage-migrate --source my-app.appspot.com --to s3 --checkpoint ./copy.json --apply
```

`--to s3` reads `CINDER_S3_BUCKET`, `CINDER_S3_ACCESS_KEY_ID`, `CINDER_S3_SECRET_ACCESS_KEY`, `CINDER_S3_REGION` and `CINDER_S3_ENDPOINT`.
`--to bunny` reads `CINDER_BUNNY_STORAGE_ZONE`, `CINDER_BUNNY_ACCESS_KEY` and `CINDER_BUNNY_ENDPOINT`.
`--private` needs `CINDER_CAPABILITY_SECRET`.
Run `cinder-storage-migrate --help` for every flag.

The copy keeps object names, content type, cache control and custom metadata (including `firebaseStorageDownloadTokens`).
It verifies each download against the source MD5, or CRC32C for composite objects, and never writes bytes that do not match.
The checkpoint file records the listing position and every failure, so an interrupted run resumes where it stopped, and `--retry-failed` retries only the failures.
Objects stored gzip-encoded are written decompressed, and counted.
Objects that were public on Google (ACL `allUsers`) stay at their public key in a private destination bucket.

From code:

```ts
import { Storage as GcsStorage } from "@google-cloud/storage";
import { copyBucket, rewriteUrlsInValue } from "@cinderdb/storage/migrate";

const cp = await copyBucket({ source: new GcsStorage().bucket("my-app.appspot.com"), checkpointPath: "./copy.json" });
console.log(cp.copied, cp.skipped, cp.failed.length, cp.metadataDropped);

// Stored links (firebasestorage.googleapis.com, storage.googleapis.com, signed URLs) in your documents:
const { value, report } = await rewriteUrlsInValue(doc, { storage });
```

Signed Google links keep their expiry.
Firebase token links (`?alt=media&token=...`) never expired, so on a signing backend they get a long-lived link (`longLivedTtlSec`, default 10 years) that only rotating the signing secret revokes; pick a shorter value if your app can refresh links.
In a private bucket, unsigned links never granted access, so they are left as they are and counted in the report.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `adapter` | required | The backend. |
| `defaultBucket` | none | Bucket for `bucket()`, `"(default)"` and `getStorage()` without a name. |
| `aliases` | none | Extra names for the same bucket, for example `{ "my-app.firebasestorage.app": "my-app.appspot.com" }`. |
| `prefix` | `"{bucket}/"` | Backend folder per bucket. Without `{bucket}` only `defaultBucket` is allowed. |
| `allowedBuckets` | any | Only these bucket names work. |
| `blockedBuckets` | none | These bucket names are refused with 403. |
| `privateBuckets` | none | Buckets whose objects get capability keys. |
| `capabilitySecret` | none | HMAC secret for capability keys, 32+ characters. |
| `capabilityPrefix` | `"_cap/{bucket}/"` | Backend folder of capability keys. |
| `publicPaths` | none | Names that stay public inside private buckets. |
| `publicBaseUrl` | adapter's | Base URL that serves backend keys. |
| `urlSigner` | adapter's | How `getSignedUrl()` signs a backend key. |
| `publicRead` | auto | Whether public keys are world-readable, so `makePublic()` and `isPublic()` mean something. |
| `downloadUrlTtlSec` | 7 days | Lifetime of `getDownloadURL()` links when a signer is used (S3 caps presigned URLs at 7 days). |

## Not supported

- Resumable uploads: uploads are one request, so `pause()` and `resume()` return `false`, and very large browser uploads need a different path.
- Signed URLs for anything but `action: "read"`: write, delete and resumable signed URLs throw; browsers upload through the handler.
- Revoking one download link (Firebase can revoke a single download token), and links bound to one object version: rotate the signing secret instead.
- Content type rules for server code: `file.save()` stores the type you give it; the content type policy applies to browser uploads through the handler.
- `matchGlob`, object generations and versioning, and preconditions (`ifGenerationMatch` and the like).
- ACLs beyond public and private, and IAM.
- Gzip transcoding: objects are served as stored, and the migration stores gzip-encoded objects decompressed.
- Firebase security rules: write an `authorize` callback instead.
- Custom metadata on Bunny: Bunny cannot store it, so writes that carry it fail with 501, and the migration drops it and counts it in `metadataDropped`.
- S3 metadata keys are lower-cased and values must be ASCII.
- S3 presigned URLs last at most 7 days, so long-lived download links on S3 need `publicBaseUrl` or the handler's download route.
- S3 listings do not return content type or custom metadata, so files from `getFiles()` on S3 carry them only after `getMetadata()`.
- The filesystem adapter cannot hold both `a` and `a/b` (one is a file, the other a folder), and fails such writes with 409.
- In the browser, `getDownloadURL()` builds public links locally and does not check that the object exists.
- `list({ maxResults })` counts objects; the folders of the page come on top of them (Cloud Storage counts both).
- `updateMetadata` cannot set `contentEncoding` or `contentLanguage` (`storage/invalid-argument`), and the content type policy still decides the stored type and disposition: a page type such as HTML stays download-only whatever `contentDisposition` the browser asks for.
- `getBlob` returns `application/octet-stream` for types outside the inline list, so an object URL of an uploaded page cannot run on your origin.
- `connectStorageEmulator` is accepted and does nothing: point `configureStorageWeb({ endpoint })` or the app's `storageUrl` at a local handler instead.
- The official `firebase/storage` SDK connects through `@cinderdb/wire` (the wire role of `cinder serve`), not to this handler directly; see [docs/wire.md](../../docs/wire.md).

## Development

```sh
bun install
bun test        # runs against the filesystem adapter and local fakes of S3 and Bunny; no network or cloud account
bun run build   # writes dist/
```

## License

Apache-2.0
