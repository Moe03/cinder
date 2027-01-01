#!/usr/bin/env node
import { main } from "./migrate-gcs.js";

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e?.message || e);
    process.exit(1);
  }
);
