#!/usr/bin/env bun
// cinder-triggers: runs the triggers and schedules exported by your functions module.
//
//   CINDER_DATABASE_URL=postgres://... cinder-triggers ./functions.ts
//
// The module exports definitions made with onDocumentCreated / onDocumentUpdated / onDocumentDeleted /
// onDocumentWritten / onSchedule (from @cinderdb/triggers); the export name becomes the handler's durable
// cursor name unless the definition sets `name`.
//
// Env:
//   CINDER_DATABASE_URL           pool connection (required)
//   CINDER_LISTEN_URL             direct connection for LISTEN when the pool goes through PgBouncer
//   CINDER_TRIGGERS_POOL_MAX      pool size (default 10)
//   CINDER_TRIGGERS_SCHEDULES     "off" to run document triggers only
//   CINDER_PROJECT_ID             project id shown in event `source` / `resource` names (default "cinder")
import pg from "pg";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { collectDefinitions } from "./functions";
import { TriggerRunner } from "./runner";
import { collectEventDefinitions, EventRunner } from "./event-runner";
import { cinderEnv } from "@cinderdb/core/routing";

const modulePath = process.argv[2];
const url = cinderEnv().DOCSTORE_DATABASE_URL;
if (!modulePath || !url) {
  process.stderr.write("usage: CINDER_DATABASE_URL=postgres://... cinder-triggers <functions-module>\n");
  process.exit(64);
}
const mod = await import(pathToFileURL(resolve(modulePath)).href);
const definitions = collectDefinitions(mod);
const eventDefinitions = collectEventDefinitions(mod);
if (!definitions.length && !eventDefinitions.length) {
  process.stderr.write(`${modulePath} exports no trigger or schedule definitions\n`);
  process.exit(65);
}
const pool = new pg.Pool({ connectionString: url, max: Number(cinderEnv().DOCSTORE_TRIGGERS_POOL_MAX || 10) });
pool.on("error", () => {});
const runner = new TriggerRunner({ pool, listen: cinderEnv().DOCSTORE_LISTEN_URL || url, definitions });
// Outbox events (auth, storage) are read from the same database here; cinder-functions can use another one.
const events = new EventRunner({ pool, listen: cinderEnv().DOCSTORE_LISTEN_URL || url, definitions: eventDefinitions });

let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  process.stderr.write(JSON.stringify({ level: "info", svc: "cinder-triggers", msg: "stopping", sig }) + "\n");
  await Promise.allSettled([runner.stop(), events.stop()]);
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await Promise.all([runner.start(), events.start()]);
