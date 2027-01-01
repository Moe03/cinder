#!/usr/bin/env node
// The cinder-sync command (see main.ts for the commands and options).
import { main } from "./main";

main().then((code) => process.exit(code));
