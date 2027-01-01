#!/usr/bin/env node
// cinder: the one Cinder command.
//
//   cinder migrate ...     move a Firebase project to Cinder (./migrate/cli.ts; `cinder migrate --help`)
//   cinder serve ...       run the server (gateway, REST, auth, storage, functions, ttl, console)
//   cinder db migrate      create or upgrade the server's schema, then exit (`cinder serve --migrate` still works)
//   cinder backup / restore
//   cinder emulators:start|exec   emulator-compatible development stack from firebase.json (./emulators.ts)
//   cinder deploy                 rules and indexes from firebase.json into a Cinder database (./deploy.ts)
//
// Everything but `migrate` is a server command of @cinderdb/server (an optional peer dependency), run in this process.

const USAGE = `usage: cinder <command>

  migrate ...       move a Firebase project to Cinder (cinder migrate --help)
  serve             run the server (default; cinder serve --help lists roles and settings)
  db migrate        create or upgrade the server's schema, then exit
  backup, restore   Firestore-format export and import of the documents
  emulators:start   development stack from firebase.json, emulator-compatible (cinder emulators:start --help)
  emulators:exec    start it, run a command against it, stop it
  deploy            firestore.rules, storage.rules and firestore.indexes.json from firebase.json (cinder deploy --help)
`;

async function server(args: string[]): Promise<number> {
  let mod: typeof import("@cinderdb/server/command");
  try {
    mod = await import("@cinderdb/server/command");
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (module|package) ['"]@cinderdb\/server/.test(String((e as Error)?.message))) {
      process.stderr.write("cinder: install @cinderdb/server for `cinder serve`, `cinder db migrate`, `cinder backup` and `cinder restore` (this install only has `cinder migrate`)\n");
      return 64;
    }
    throw e;
  }
  return mod.runServerCommand(args);
}

async function main(args: string[]): Promise<number> {
  if (args[0] === "migrate") {
    const { main: migrate } = await import("./migrate/cli");
    return migrate(args.slice(1));
  }
  if (args[0] === "emulators:start" || args[0] === "emulators:exec") {
    const { runEmulatorsCommand } = await import("./emulators");
    return runEmulatorsCommand(args[0] === "emulators:start" ? "start" : "exec", args.slice(1));
  }
  if (args[0] === "deploy") {
    const { runDeployCommand } = await import("./deploy");
    return runDeployCommand(args.slice(1));
  }
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  return server(args);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`cinder: ${(e as Error)?.stack ?? e}\n`);
    process.exit(1);
  }
);
