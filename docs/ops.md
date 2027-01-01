# Operating Cinder: roles, Docker, Kubernetes, metrics, backups and the console

One `cinder` process can serve every part of Cinder, or only some of them.
This page covers how to run it, watch it and back it up.

## Roles

`cinder serve --roles <list>` (or `CINDER_ROLES`) picks what a process serves.

| Role | What it serves | Needs |
| --- | --- | --- |
| `gateway` | WebSocket gateway on `/docstore/ws`, REST API on `/docstore/v1` | `rules` in the config |
| `wire` | Google's protocols on a port of its own (`CINDER_WIRE_PORT`, default 7102): Firestore gRPC and REST v1, plus the Identity Toolkit with `auth` and Firebase Storage REST with `storage`, for the official SDKs ([wire.md](wire.md)) | `rules` in the config; `CINDER_WIRE_ADMIN_TOKEN` for trusted servers |
| `auth` | Firebase-shaped auth on `/api/auth/*`, admin RPC on `/admin/v1` | `BETTER_AUTH_SECRET` |
| `storage` | browser uploads and downloads on `/storage/*` | `CINDER_STORAGE_SECRET`, `CINDER_STORAGE_DIR` or `CINDER_STORAGE_S3_*` |
| `functions` | your functions folder: HTTPS and callable functions on `/functions/{name}`, document, auth and storage triggers, schedules | `CINDER_FUNCTIONS` or `functions` in the config |
| `ttl` | deletes documents whose TTL field has passed | TTL field overrides in `indexesFile` |
| `console` | the admin console on `/console` | `CINDER_CONSOLE_TOKEN` (32+ characters) |

`all` means every role whose requirements are configured: `functions` only with a functions folder, `ttl` only with TTL policies, `wire` only with `CINDER_WIRE_PORT` or `wire` in the config.
A leading `-` removes a role, so `all,-ttl` is everything but the sweeper.
Every process also serves `/healthz` and, unless `CINDER_METRICS=off`, `/metrics`, on the main port; the wire port answers `Ok` on `/`, as the emulators do.

Processes with different roles share one database.
A common split is `gateway,auth,storage,console` behind the load balancer and one `functions,ttl` worker.
Several `functions` processes coordinate through Postgres leases, so a second one is a hot standby.
Several `ttl` processes are safe too, since every delete is conditional on the document being unchanged, but one is enough.

### Functions

The functions role runs the `@cinderdb/functions` host in the same process (see [functions.md](functions.md)).
`CINDER_FUNCTIONS` (or `functions` in the config) names your existing Firebase functions folder; its `firebase-functions` and `firebase-admin` imports resolve to Cinder.
HTTPS and callable functions answer on `/functions/{name}`, and callables see the caller's ID token, verified in process when the auth role runs alongside.
Document triggers and schedules read the docstore change log; auth and storage triggers read the `cinder_events` outbox.
`CINDER_TRIGGERS_SCHEDULES=off` turns schedules off on a process, and `CINDER_FUNCTIONS_HOOK_SECRET` enables the blocking-function endpoint.
`cinder db migrate` with the functions role installs the trigger tables.
With any of the auth, storage or functions roles it installs the `cinder_events` outbox in `CINDER_EVENTS_DATABASE_URL` (default `CINDER_DATABASE_URL`).
The auth role publishes `auth.user.created` and `auth.user.deleted` there, the storage role publishes object finalize, metadata and delete events, and with the functions role in the same process the auth role runs its `beforeUserCreated` and `beforeUserSignedIn` blocking functions in process (otherwise it calls `CINDER_FUNCTIONS_URL` with `CINDER_FUNCTIONS_HOOK_SECRET`, when both are set).

### TTL

The ttl role reads the TTL policies (`fieldOverrides` entries with `"ttl": true`) of the config's `indexesFile`, the same `firestore.indexes.json` Firebase uses.
It deletes expired documents of every configured database every `CINDER_TTL_INTERVAL_MS` (default 60000).
`cinder db migrate` builds the collection-group index each policy needs.

## Docker

> **Untested.** The image and the compose stack have never been built or run with Docker; only the steps inside the image were run by hand, without it.
> Test them yourself before you rely on them.

`deploy/Dockerfile` builds one image with every role, from the repository root:

```sh
docker build -f deploy/Dockerfile -t cinder .
docker run --rm -e CINDER_DATABASE_URL=postgres://... cinder db migrate
docker run -p 7101:7101 -e CINDER_DATABASE_URL=postgres://... -e CINDER_CONSOLE_TOKEN=... cinder
```

The image runs as the unprivileged `bun` user, listens on port 7101, keeps local storage in the `/data` volume and has a `HEALTHCHECK` on `/healthz`.
It also exposes port 7102 for the wire role, which stays off until you set `CINDER_WIRE_PORT`:

```sh
docker run -p 7101:7101 -p 7102:7102 -e CINDER_DATABASE_URL=postgres://... \
  -e CINDER_WIRE_PORT=7102 -e CINDER_WIRE_ADMIN_TOKEN=<32+ random characters> cinder
```

Setting `CINDER_WIRE_PORT` adds `wire` to `CINDER_ROLES=all`, and the default config gives it the gateway's rules.
It defaults to `CINDER_ROLES=all` and the config in `deploy/cinder.config.ts`, which reads the gateway rules from the module `CINDER_RULES_MODULE` names.
For anything more, mount your own `cinder.config.ts` and set `CINDER_CONFIG` to its path.

### Compose

`docker compose -f deploy/compose.yml up --build` starts PostgreSQL, a one-shot migration, Cinder with every role and the React guestbook from `examples/react-live`, with nothing installed on the host but Docker.
The guestbook is on <http://localhost:3000>, the console on <http://localhost:7101/console>, and the wire role on `localhost:7102` (for example `FIRESTORE_EMULATOR_HOST=localhost:7102` for `firebase-admin`, with the `CINDER_WIRE_ADMIN_TOKEN` of that file as its bearer token).
The secrets in that file are for local development only.

## Kubernetes

> **Untested.** The chart has been linted but never installed on a cluster, and the image it runs has never been built with Docker.

`deploy/helm/cinder` is a Helm chart.

- Each entry of `roleGroups` is a Deployment and a Service running `cinder --roles <roles>`: `api` (gateway, auth, storage, console) is on by default, `worker` (functions, ttl) is off.
- Migrations run as a Job in a `pre-install` and `pre-upgrade` hook, so a release only rolls out once its schema is in place.
- Each group can have a HorizontalPodAutoscaler and a PodDisruptionBudget; the api group has both by default, and scales down slowly so WebSocket clients are not bounced around.
- Readiness and startup probes use `/healthz`; liveness only checks the port, so a Postgres outage does not restart every pod.
- `helm test` checks `/healthz` and `/metrics` of every group.
- An optional ServiceMonitor scrapes `/metrics` for the Prometheus Operator.
- The chart creates no secrets: put `CINDER_DATABASE_URL`, `BETTER_AUTH_SECRET`, `CINDER_STORAGE_SECRET`, `CINDER_CONSOLE_TOKEN` and friends in a Secret and name it in `existingSecret`.
- Use S3-compatible storage (`CINDER_STORAGE_S3_*`) on Kubernetes; the `/data` volume of each pod is an `emptyDir`.

### The wire port on Kubernetes

`wire.enabled: true` runs the wire role in the role group `wire.group` (default `api`): its pods get `CINDER_WIRE_PORT` (`wire.port`, default 7102) and `wire` in their roles, expose a container port named `wire`, and the group's Service gets a second port named `wire` (`wire.service.port`, default 7102, `appProtocol: kubernetes.io/h2c`).
`helm test` then also checks that the wire port answers.
Put `CINDER_WIRE_ADMIN_TOKEN` in the secret if trusted servers (`firebase-admin`, Google Cloud clients) connect.
`wire.adminFrom` (CIDRs, becomes `CINDER_WIRE_ADMIN_FROM`) admits `firebase-admin`'s Auth and Storage clients, which send no token through their emulator host variables, from those pod-level addresses; `wire.publicUrl` sets `CINDER_WIRE_PUBLIC_URL`.

gRPC needs HTTP/2 end to end, which most ingress controllers only offer with TLS on the ingress.
`wire.ingress.enabled: true` adds an Ingress of its own for the wire port, on `wire.ingress.host`, with `nginx.ingress.kubernetes.io/backend-protocol: GRPC` by default (change `wire.ingress.annotations` for another controller):

```yaml
wire:
  enabled: true
  ingress:
    enabled: true
    className: nginx
    host: firestore.example.com
    tls:
      - hosts: [firestore.example.com]
        secretName: firestore-example-com-tls
```

Clients then connect with `host: "firestore.example.com:443", ssl: true`.
With a gRPC backend protocol only gRPC calls pass that Ingress; REST clients of the wire port (Firestore REST v1, the Identity Toolkit, Firebase Storage REST) need a second Ingress with the plain HTTP backend protocol, or a load balancer that passes TCP through to the `wire` Service port.
Inside the cluster no Ingress is needed: point clients at `<release>-cinder-api:7102`.

## Metrics

`/metrics` serves the Prometheus text format; `CINDER_METRICS_TOKEN` makes it require a bearer token.

| Area | Metrics |
| --- | --- |
| process | `cinder_build_info`, `cinder_role_enabled`, `process_*`, `nodejs_eventloop_lag_seconds` |
| Postgres | `cinder_pg_up`, `cinder_pg_ping_seconds`, `cinder_pg_pool_connections` |
| gateway | `cinder_gateway_connections`, `cinder_gateway_sessions`, `cinder_gateway_parked_sessions`, `cinder_gateway_subscriptions`, `cinder_gateway_messages_total`, `cinder_gateway_request_duration_seconds`, `cinder_gateway_writes_total`, `cinder_gateway_write_ops_total`, `cinder_gateway_unauthenticated_total` |
| policy | `cinder_policy_denies_total` by access kind |
| REST | `cinder_rest_requests_total`, `cinder_rest_request_duration_seconds`, `cinder_rest_write_ops_total` |
| auth, storage, console, functions | `cinder_http_requests_total`, `cinder_http_request_duration_seconds` by role |
| change feed | `cinder_changefeed_head_version`, `cinder_changefeed_watermark`, `cinder_changefeed_lag_versions`, `cinder_changefeed_lag_seconds`, `cinder_changefeed_events_total`, `cinder_changefeed_reconnects_total` |
| functions | `cinder_functions_delivered_total`, `cinder_functions_failed_total`, `cinder_functions_dead_lettered_total`, `cinder_functions_schedule_runs_total`, `cinder_events_delivered_total`, `cinder_events_failed_total`, `cinder_events_dead_lettered_total` |
| TTL | `cinder_ttl_sweeps_total`, `cinder_ttl_deleted_total`, `cinder_ttl_skipped_total`, `cinder_ttl_sweep_duration_seconds` |

Good first alerts: `cinder_pg_up == 0`, `cinder_changefeed_lag_seconds > 5`, a rising `cinder_functions_dead_lettered_total` or `cinder_events_dead_lettered_total`, and `cinder_ttl_sweeps_total{outcome="failed"}`.

## Backup and restore

`cinder backup --out <dir>` writes every document in Firestore's managed export format, which `gcloud firestore import` and the Firestore emulator read.
Next to the export, in a `cinder/` folder that Google's import ignores, it also keeps what that format leaves out: each document's create and update time, and the auth users.
With `--storage-metadata` it also records the metadata of every storage object (content type, cache control, custom metadata, hashes), but never the bytes.
`cinder restore --from <dir>` loads a Cinder backup or a Firestore export into an empty database, puts all of that back, and then compares every document with the export; it exits non-zero on any difference.

```sh
cinder backup --out ./backup-2026-12-26 [--database <id>] [--collections a,b] [--project <id>] [--no-auth] [--storage-metadata]
cinder db migrate --roles gateway,auth    # on a new database, before restoring auth users
cinder restore --from ./backup-2026-12-26 [--database <id>] [--merge] [--no-verify] [--no-auth] [--storage-metadata]
```

What a backup holds:

- Every live document and field with its type, timestamps to the microsecond, and each document's create and update time (`cinder/document-times.ndjson.gz`).
  A restore gives documents those times back, so `createTime`, `updateTime` and queries on them match the source; a plain Firestore export, which has no times, restores with the export's snapshot time.
- The auth users (`cinder/auth/`): the `user`, `account`, `twoFactor` and `cinder_mfa_factor` rows, so users keep their uid, password, providers, custom claims, disabled flag and second factors.
  They are read from the documents' database in the same snapshot, or from `CINDER_AUTH_DATABASE_URL` when auth has its own database.
  Sessions, sign-in codes and signing keys are not kept, so users sign in again after a restore.
  The restore target needs the auth tables first (`cinder db migrate` with the auth role); a restore refuses a database that already has users unless you pass `--merge`.
  These files hold password hashes, second-factor secrets and OAuth tokens: keep the backup folder as private as the database.
- With `--storage-metadata`, one line per storage object (`cinder/storage-objects.ndjson.gz`), from the backend in the config or `CINDER_STORAGE_DIR` / `CINDER_STORAGE_S3_*`.
  Copy the bytes yourself (the storage directory or bucket); `cinder restore --storage-metadata` then puts the backed-up metadata back on every object the store holds, and fails, listing them in its report, if any object is missing or has a different size.

Limits:

- Trigger cursors, dead letters and the events outbox are not part of a backup.
- The document times are read into memory on restore (about 100 bytes per document).

## Upgrading

Run `cinder db migrate` with every role the database serves, from the new release, then replace the processes.
It creates what is missing, installs the SQL functions and triggers of the release and builds new indexes with `CREATE INDEX CONCURRENTLY`.

### Integers beyond 2^53 and numeric document ids

The release that keeps 64-bit integers exact and accepts `__id<number>__` document ids stores those two things in a new form ([PROTOCOL.md](PROTOCOL.md), "Value encoding").
Everything else, all numbers within 2^53 included, is stored as before.

1. Run `cinder db migrate` from the new release while the old processes go on serving.
   Collection-group queries that sort by a field get new indexes; the old ones stay until you drop them, for a rollback.
2. Replace the processes one by one, the new ones with `CINDER_LEGACY_INTEGERS=1`.
   With it they round integers beyond 2^53 as the old release does, so old and new ones can serve side by side.
   Take each old process out of the load balancer and let its running requests finish before you stop it: stopped in the middle of a server transaction's commit, the old release can store only part of it.
   This release finishes such a commit when it is stopped.
   Do not write numeric document ids yet: an old process refuses them itself and pages over them in the wrong order.
3. When the last old process is gone, run `cinder db migrate --upgrade-data`, then restart the processes without `CINDER_LEGACY_INTEGERS`.
   It rewrites the documents an older release left in the old form: imported numeric ids, references to them, and whole numbers past 2^53.
   The old form does not tell a large integer from a large double, so whole numbers between 2^53 and 2^63 become integers, with the same value, unless their digits show that a double was written; a counter then keeps counting exactly.
   It works in small batches while the database serves, takes no table lock, keeps versions and update times, and causes no event for listeners or functions.
   Until it has run, those documents are returned as before, numeric ids in text order.
   Run it once more after the restart: a process with `CINDER_LEGACY_INTEGERS` may have taken a number past 2^53 in between.
   Only a counter that passes 2^53 in just that time can miss an increment, when a restarted process counts on before the second run; stop writes to such a counter for the restart if you have one.
4. Drop the old indexes when you no longer need to go back: `ensureDocstoreIndexes(pool, indexes, { dropUnplanned: true })`.

Never let an old process write once step 3 has begun: its increment does not know the new form and would restart such a counter from the increment.

An integer beyond 2^53 that an older release wrote or imported was rounded then, and the lost digits are not in the database.
Import it again, from Firestore or from an export, to get them back.

To go back to the old release:

1. Stop the new processes.
2. Run `cinder db migrate --rollback-data` from the new release.
   It turns the new forms back into the old ones; integers keep their digits in the database, but the old release reads them rounded.
3. Run `cinder db migrate` from the old release and start its processes.
4. If step 2 reported changed documents, run `REINDEX INDEX CONCURRENTLY` on the `docstore_ix_*` indexes over fields that hold such integers, because the old release computes their index keys differently.

## Admin console

The console role serves an admin console on `/console`, signed in with `CINDER_CONSOLE_TOKEN`.
Sessions are signed HttpOnly cookies that last 12 hours; set `CINDER_CONSOLE_SECURE_COOKIES=1` behind HTTPS.
Every change is a same-origin request with a CSRF header, and sign-in is rate limited per address.

![Overview](images/console-overview.png)

- **Data**: collections, documents and subcollections in three columns, typed field editing, adding and deleting documents (with their subcollections, after a confirmation) and structured queries.
- **Users**: search, create, disable, set custom claims, revoke sessions and delete accounts of the auth role.
- **Storage**: browse buckets by folder, preview images and text, download, upload and delete.
- **Live changes**: every write in commit order from the change feed, filterable by path prefix.
- **Migration**: write authority, per-collection counts of documents copied from Firestore and written on Postgres, live-copy lag and backfill jobs.
- **Functions**: dead letters of document triggers and of auth and storage triggers in one list, plus each handler's position, backlog and last error.
  A dead letter can be replayed from its dialog, or several at once (selected, or every open one), each after a confirmation.

![Data browser](images/console-data.png)

![Functions](images/console-functions.png)

### Replaying dead letters

A replay asks for the handler to run once more on the event exactly as it was when it failed, so the handler may repeat work it already did; make handlers idempotent with `event.id`.
The console does not run handlers itself: it marks the dead letters (`replay_requested_at` and `replay_requested_by`), and a process with the `functions` role that runs the handler picks them up on its next poll (every 2 seconds by default), under a lease so a crash mid-delivery lets another process take over.
Each dead letter then shows `replayed`, or `replay failed` with the new error, and can be replayed again.
Until a functions host runs the handler, the request shows as `replay waiting`.

Every console session is an admin session (it signed in with one of the admin tokens), and replay, like every change, also needs the console's CSRF header.
Each replay request is audited: a row in `cinder_console_audit` (action, actor as `admin-token-<n>/<session id>`, client address, what was asked for and how many were marked) is written in the same transaction as the request, and `cinder serve` also logs it as `console.audit`.
The HTTP API is `POST /console/api/functions/dead-letters/replay` (document triggers, `?db=<database id>`) and `POST /console/api/functions/event-dead-letters/replay` (auth and storage events), with `{"ids": [...]}` (up to 500) or `{"all": true}` (up to 1,000 open ones, optionally `"handler": "<name>"`).
The replay columns come with `cinder db migrate` (or the first start of an upgraded functions host).
