#!/usr/bin/env bun
// cinder-functions: runs an existing Firebase functions folder (or entry file) on Cinder.
//
//   CINDER_DATABASE_URL=postgres://... cinder-functions ./functions
//
// Serves every exported function: onRequest / onCall over HTTP (PORT, default 8080), Firestore triggers and
// schedules off the Postgres change feed, auth and storage triggers off the cinder_events outbox, and blocking
// functions on the endpoint the auth server calls. firebase-functions and firebase-admin imports in the folder's
// own files resolve to Cinder without edits.
//
// Options:
//   --port N          HTTP port (default PORT, else 8080; 0 = any free port)
//   --host H          bind address (default 0.0.0.0)
//   --root v1|v2      what bare "firebase-functions" means (default: from the folder's firebase-functions version)
//   --keep-admin      leave firebase-admin imports alone (when @cinderdb/switch handles them)
//   --no-shim         do not rewrite any import
//
// Env: CINDER_DATABASE_URL, CINDER_LISTEN_URL, CINDER_EVENTS_DATABASE_URL, CINDER_FUNCTIONS_HOOK_SECRET,
// CINDER_PROJECT_ID, CINDER_STORAGE_BUCKET, CINDER_TRIGGERS_SCHEDULES, CINDER_FUNCTIONS_POOL_MAX, and the
// @cinderdb/auth/admin settings used to verify callable ID tokens (CINDER_AUTH_DATABASE_URL or CINDER_AUTH_JWKS_URL).
import { FunctionsHost } from "./host";
import { loadFunctionsModule } from "./load";

const USAGE = "usage: cinder-functions [--port N] [--host H] [--root v1|v2] [--keep-admin] [--no-shim] <functions-folder-or-entry>\n";

const args = process.argv.slice(2);
let target: string | undefined;
let port: number | undefined;
let hostname: string | undefined;
let rootApi: "v1" | "v2" | undefined;
let admin = true;
let shim = true;
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--port") port = Number(args[++i]);
  else if (a === "--host") hostname = args[++i];
  else if (a === "--root") {
    const v = args[++i];
    if (v !== "v1" && v !== "v2") {
      process.stderr.write(USAGE);
      process.exit(64);
    }
    rootApi = v;
  } else if (a === "--keep-admin") admin = false;
  else if (a === "--no-shim") shim = false;
  else if (a === "-h" || a === "--help") {
    process.stdout.write(USAGE);
    process.exit(0);
  } else if (a.startsWith("-")) {
    process.stderr.write(`unknown option ${a}\n${USAGE}`);
    process.exit(64);
  } else target = a;
}
if (!target || (port !== undefined && !Number.isInteger(port))) {
  process.stderr.write(USAGE);
  process.exit(64);
}

const loaded = await loadFunctionsModule(target, { shim, rootApi, admin });
const host = new FunctionsHost({ module: loaded.module, port, hostname });
if (!host.functions.length) {
  process.stderr.write(`${loaded.entry} exports no functions\n`);
  process.exit(65);
}

let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  process.stderr.write(JSON.stringify({ level: "info", svc: "cinder-functions", msg: "stopping", sig }) + "\n");
  await host.stop().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await host.start();
