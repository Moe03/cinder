#!/usr/bin/env node
// cinder-storage <command>: "serve" runs the storage server, "migrate" copies a Cloud Storage bucket in.
import { main as migrateMain } from "./migrate-gcs.js";
import { serveMain } from "./serve.js";

const [command, ...rest] = process.argv.slice(2);
const run = command === "serve" ? serveMain(rest) : command === "migrate" ? migrateMain(rest) : null;
if (!run) {
  console.error("Usage: cinder-storage serve [--config <file>] [--port <n>] [--host <addr>] [--dev]\n       cinder-storage migrate --help");
  process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 2);
}
run!.then(
  (code) => process.exit(code),
  (e) => {
    console.error(`cinder-storage: ${e?.message || e}`);
    process.exit(1);
  }
);
