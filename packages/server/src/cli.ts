#!/usr/bin/env bun
// Runs the server commands of `cinder` straight from this package (the Docker image and local development use it).
// The `cinder` binary itself belongs to @cinderdb/cli, which forwards everything but `cinder migrate` here.
// See command.ts for the commands and settings (`bun src/cli.ts help`).
import { runServerCommand } from "./command";

runServerCommand(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`cinder: ${(e as Error)?.stack ?? e}\n`);
    process.exit(1);
  }
);
