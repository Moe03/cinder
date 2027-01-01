#!/usr/bin/env bun
// cinder-load: load test a cinder server.
//
//   cinder-load seed      --url http://127.0.0.1:8787 [--groups 2000]
//   cinder-load run     --url http://127.0.0.1:8787 [--profile smoke|reference] [--scale 1] [overrides] [--out r.json]
//   cinder-load cleanup --url http://127.0.0.1:8787
//   cinder-load merge     r-0.json r-1.json ...
//
// Target and auth:
//   --url <http(s)://host:port>    server base URL (REST at /docstore/v1, WebSocket at /docstore/ws)
//   --ws-url <ws(s)://...>         WebSocket URL when it is not <url>/docstore/ws
//   --rest-path </docstore/v1>     REST base path
//   --database <id>                database id, default "(default)"
//   server key (REST): env CINDER_SERVER_KEY, or --server-key-file <path>
//   session token (WebSocket hello), pick one; omit to connect signed out:
//     --token-env <NAME>           read a fixed token from an environment variable
//     --token-cmd "<shell>"        run a command per connection, stdout is the token ({conn} = connection number)
//     --token-module <file.ts>     default export (conn: number) => token | Promise<token>
//   --header "Name: value"         extra WebSocket upgrade header (repeatable), e.g. an Origin your gateway checks
//   --allow-remote                 required for any host other than this machine. Only for servers you own.
//
// Workload (profile values unless overridden):
//   --connections N  --query-share 0..1  --ramp S  --duration S
//   --write-rate docs/s  --read-rate docs/s  --client-read-rate reads/s
//   --parts rt,write,sread,cread  --groups N  --collection name  --max-inflight N  --shard i/n
//
// Secrets are never printed: the summary carries the URL, not keys or tokens.

import * as fs from "node:fs";
import { Args } from "./lib/args";
import { assertSafeTarget, commandToken, moduleToken, staticToken, type TargetConfig, type TokenProvider } from "./lib/target";
import { ALL_PARTS, PROFILES, cleanup, mergeResults, runLoad, scaleProfile, seed, type LoadResult, type Part } from "./load";

const a = new Args();

function headerArgs(): Record<string, string> | undefined {
  const argv = process.argv.slice(2);
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--header") continue;
    const v = argv[i + 1] ?? "";
    const k = v.indexOf(":");
    if (k <= 0) throw new Error(`--header expects "Name: value", got ${v}`);
    out[v.slice(0, k).trim()] = v.slice(k + 1).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

async function target(): Promise<TargetConfig> {
  const url = a.str("url");
  if (!url) throw new Error("--url is required, e.g. --url http://127.0.0.1:8787");
  assertSafeTarget(url, a.flag("allow-remote"));
  const wsUrl = a.str("ws-url");
  if (wsUrl) assertSafeTarget(wsUrl.replace(/^ws/, "http"), a.flag("allow-remote"));
  const keyFile = a.str("server-key-file");
  const serverKey = keyFile ? fs.readFileSync(keyFile, "utf8").trim() : process.env.CINDER_SERVER_KEY;
  let token: TokenProvider | undefined;
  const tokenEnv = a.str("token-env");
  const tokenCmd = a.str("token-cmd");
  const tokenModule = a.str("token-module");
  if ([tokenEnv, tokenCmd, tokenModule].filter(Boolean).length > 1) throw new Error("pick one of --token-env, --token-cmd, --token-module");
  if (tokenEnv) {
    const v = process.env[tokenEnv];
    if (!v) throw new Error(`environment variable ${tokenEnv} is empty`);
    token = staticToken(v);
  } else if (tokenCmd) token = commandToken(tokenCmd);
  else if (tokenModule) token = await moduleToken(tokenModule);
  return { url, wsUrl, restPath: a.str("rest-path"), database: a.str("database"), serverKey, token, wsHeaders: headerArgs() };
}

// Only the keys given on the command line, so profile values are not overwritten with undefined.
const data = () => {
  const d: { collection?: string; groups?: number } = {};
  const c = a.str("collection");
  if (c) d.collection = c;
  if (a.str("groups")) d.groups = a.num("groups", 2000);
  return d;
};

async function main() {
  switch (a.cmd) {
    case "seed": {
      const t0 = Date.now();
      const n = await seed(await target(), data());
      console.log(JSON.stringify({ seeded: n, ms: Date.now() - t0 }));
      return;
    }
    case "cleanup": {
      const n = await cleanup(await target(), data());
      console.log(JSON.stringify({ deleted: n }));
      return;
    }
    case "merge": {
      const files = process.argv.slice(3).filter((x) => !x.startsWith("--"));
      const rs = files.map((f) => JSON.parse(fs.readFileSync(f, "utf8")) as LoadResult);
      console.log(JSON.stringify(mergeResults(rs), null, 1));
      return;
    }
    case "run": {
      const name = a.str("profile", "smoke");
      const profile = PROFILES[name];
      if (!profile) throw new Error(`unknown profile ${name}; known: ${Object.keys(PROFILES).join(", ")}`);
      const p = scaleProfile(profile, a.num("scale", 1));
      const [si, sn] = a.str("shard", "0/1").split("/").map(Number);
      const parts = a.str("parts", ALL_PARTS.join(",")).split(",") as Part[];
      for (const x of parts) if (!ALL_PARTS.includes(x)) throw new Error(`unknown part ${x}`);
      const result = await runLoad({
        ...p,
        ...data(),
        target: await target(),
        connections: a.num("connections", p.connections),
        querySubShare: a.num("query-share", p.querySubShare),
        rampSeconds: a.num("ramp", p.rampSeconds),
        durationSeconds: a.num("duration", p.durationSeconds),
        writeDocsPerSec: a.num("write-rate", p.writeDocsPerSec),
        readDocsPerSec: a.num("read-rate", p.readDocsPerSec),
        clientReadsPerSec: a.num("client-read-rate", p.clientReadsPerSec),
        maxInflight: a.num("max-inflight", 400),
        parts,
        shard: { index: si, count: sn },
        onTick: (line) => console.log(JSON.stringify(line)),
      });
      const out = a.str("out");
      if (out) fs.writeFileSync(out, JSON.stringify(result, null, 1));
      console.log(JSON.stringify(result, null, 1));
      return;
    }
    default:
      console.error("usage: cinder-load seed|run|cleanup|merge --url <server> [options]  (see the header of src/cli.ts)");
      process.exit(2);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  }
);
