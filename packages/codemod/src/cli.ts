#!/usr/bin/env node
// cinder-codemod: rewrite firebase/*, firebase-admin/* and firebase-functions imports to Cinder.
//
//   cinder-codemod [paths...]                     dry run: print the diff and every unsupported call, write nothing
//   cinder-codemod --write [paths...]             write the changed files
//   options: --root DIR (default .), --admin switch|direct (default switch), --json,
//            --firestore-url URL --auth-url URL --storage-url URL (literal URLs in the initializeApp cinder block;
//            without them it reads process.env.<prefix>CINDER_*_URL), --env-prefix NEXT_PUBLIC_, --no-initialize-app
//
// Exit codes: 0 nothing unsupported, 1 something stays on Firebase (listed), 2 usage.

import { parseArgs } from "node:util";
import { formatReport, runCodemod } from "./run";

const USAGE = `usage: cinder-codemod [--write] [--root DIR] [--admin switch|direct] [--json] [paths...]
  --firestore-url URL --auth-url URL --storage-url URL   URLs for the initializeApp cinder block
  --env-prefix P        read process.env.<P>CINDER_*_URL instead (e.g. NEXT_PUBLIC_)
  --no-initialize-app   leave initializeApp calls alone`;

async function main(argv = process.argv.slice(2)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        write: { type: "boolean", default: false },
        root: { type: "string", default: "." },
        admin: { type: "string", default: "switch" },
        json: { type: "boolean", default: false },
        "firestore-url": { type: "string" },
        "auth-url": { type: "string" },
        "storage-url": { type: "string" },
        "env-prefix": { type: "string" },
        "no-initialize-app": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const v = parsed.values;
  if (v.help) {
    console.log(USAGE);
    return 0;
  }
  if (v.admin !== "switch" && v.admin !== "direct") {
    console.error(`--admin must be switch or direct\n${USAGE}`);
    return 2;
  }
  const urls = v["firestore-url"] || v["auth-url"] || v["storage-url"] ? { firestoreUrl: v["firestore-url"], authUrl: v["auth-url"], storageUrl: v["storage-url"] } : undefined;
  const report = await runCodemod({
    root: v.root!,
    paths: parsed.positionals,
    write: v.write,
    admin: v.admin,
    urls,
    envPrefix: v["env-prefix"],
    initializeApp: !v["no-initialize-app"],
  });
  if (v.json) console.log(JSON.stringify(report, null, 2));
  else {
    if (report.diffs) for (const d of Object.values(report.diffs)) process.stdout.write(d);
    console.log(formatReport(report));
  }
  return report.unsupported.length ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => {
  console.error(`cinder-codemod: ${(e as Error)?.stack ?? e}`);
  process.exit(2);
});
