#!/usr/bin/env node
// cinder-migrate: the same as `cinder migrate`.
import { main } from "./migrate/cli";

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`cinder migrate: ${(e as Error)?.stack ?? e}\n`);
    process.exit(1);
  }
);
